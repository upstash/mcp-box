import {
  ui,
  abort,
  interrupted,
  answer,
  choose,
  ask,
  printable,
  type Choice,
} from "./prompts.js";
import { providerSetup, provisionProvider } from "./provider-wizard.js";
import { accent, review } from "./presentation.js";
import { availableName, checkDeploymentName, list, nameOf } from "./boxes.js";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { lstat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import { login, LoginRequired, oauthAccount } from "./login.js";
import { optionalFile } from "./source.js";
import { looksLikePythonMcp, pythonRecipe } from "./python.js";
import {
  configEntry,
  reservedKeys,
  requiresEnvFile,
  plan,
  slug,
  validName,
  type Options,
  type Plan,
} from "./plan.js";
import { z } from "zod";

type Input = {
  dir?: string;
  config?: string;
  server?: string;
  label: string;
  start?: string;
};
async function configChoices(path: string): Promise<Input[]> {
  const raw = await optionalFile(path);
  if (!raw) return [];
  const names = Object.keys(JSON.parse(raw)?.mcpServers ?? {});
  return names.flatMap((server) => {
    try {
      configEntry(raw, server);
      return [
        {
          label: printable(server) + " · " + printable(basename(path)),
          config: path,
          server,
        },
      ];
    } catch {
      return [];
    }
  });
}

// A launchable package isn't necessarily an MCP server.
export async function detect(path: string): Promise<Input[]> {
  const dir = resolve(path);
  if (!(await lstat(dir)).isDirectory()) return configChoices(dir);
  const choices: Input[] = [];
  let pkg;
  try {
    const raw = await optionalFile(join(dir, "package.json"));
    if (raw && JSON.parse(raw)?.name !== "@upstash/mcp-box") pkg = raw;
  } catch {
    ui.log.warn(
      "Could not read package.json. Checking other local MCP inputs.",
    );
  }
  const py = await optionalFile(join(dir, "pyproject.toml"));
  const manifest = await optionalFile(join(dir, "server.json"));
  if (
    manifest ||
    [pkg, py].some(
      (raw) => raw && /modelcontextprotocol|\bmcp\b|fastmcp/i.test(raw),
    ) ||
    (!pkg && (await looksLikePythonMcp(dir, py !== undefined)))
  ) {
    choices.push({ dir, label: printable(basename(dir)) + " · local project" });
  }
  for (const file of [".mcp.json", "mcp.json", "claude_desktop_config.json"]) {
    try {
      choices.push(...(await configChoices(join(dir, file))));
    } catch {
      ui.log.warn(
        `Could not read ${file}. Select a valid local config to use it.`,
      );
    }
  }
  return choices;
}
async function source(initial?: string, start?: string): Promise<Input> {
  let target = initial ?? process.cwd();
  for (;;) {
    try {
      if (target.includes("://"))
        throw Error("Use a local project directory or stdio config file.");
      const path = resolve(target.replace(/^~(?=\/|$)/, homedir()));
      const isDirectory = (await lstat(path)).isDirectory();
      if (start && isDirectory)
        return { dir: path, start, label: printable(basename(path)) };
      const found = await detect(path);
      if (found.length === 1) return found[0];
      if (found.length || (initial && isDirectory)) {
        const options: Choice[] = found.map((c, i) => ({
          label: c.label,
          value: String(i),
        }));
        if (!found.some((c) => c.dir) && isDirectory)
          options.push({
            label: "Use this directory with a custom launch command",
            value: "custom",
          });
        options.push({ value: "other", label: "Choose another path" });
        const selected = await choose(
          `Which server in ${printable(basename(path))} should we deploy?`,
          options,
        );
        if (selected === "custom") {
          const start = await ask(
            "What command starts this server?",
            undefined,
            (v) => (v ? undefined : "Enter a start command"),
          );
          return { dir: path, start, label: printable(basename(path)) };
        }
        if (selected !== "other") return found[Number(selected)];
      } else ui.log.info("No MCP server found in " + printable(path) + ".");
    } catch (error) {
      if (error === abort || error === interrupted) throw error;
      ui.log.warn(
        target.includes("://")
          ? "Clone the repository first, then enter its local path."
          : error instanceof SyntaxError
            ? "Invalid JSON. Check the MCP config or choose another file."
            : "Could not open " +
              printable(target) +
              ". Check the path and permissions.",
      );
    }
    target = await ask(
      "Where is your MCP project or config file?",
      undefined,
      (v) => (v && !v.includes("://") ? undefined : "Enter a local path"),
    );
    initial = target;
  }
}

async function signInForDeployment() {
  let identity;
  try {
    identity = await oauthAccount();
  } catch (error) {
    if (!(error instanceof LoginRequired)) throw error;
  }
  if (!identity || identity.readOnly) {
    ui.log.info(
      "Sign in to Upstash for Box and Redis. Choose an account with write access.",
    );
    identity = await login((url) => {
      ui.log.info("Waiting for browser sign-in…");
      ui.openBrowser(url, () =>
        ui.log.info("Open this link to sign in\n" + url),
      );
    });
  }
  if (identity.readOnly)
    throw Error(
      "Deployment requires write access. Run mcp-box login and turn off read-only access.",
    );
  ui.log.success(
    `Upstash  ${printable(String(identity.email))} · ${printable(String(identity.team))}`,
  );
}

async function deploymentName(
  input: Input,
  dryRun: boolean,
  requested?: string,
) {
  const base =
    requested ??
    (slug((input.server ?? basename(input.dir!)).replace(/-mcp$/, "")) ||
      "server");
  // Always check the wizard's signed-in account, even with a CI key in the shell.
  // The deploy-time check still protects against names claimed during setup.
  const names = new Set(dryRun ? [] : (await list("oauth")).map(nameOf));
  const suggested = availableName(base, names);
  const provided = requested && suggested === base;
  if (suggested !== base && input.dir)
    ui.log.info(
      `To update ${base} and keep its URLs and Redis, cancel and run mcp-box redeploy ${base} in the project directory.`,
    );
  return {
    suggested,
    provided,
    askName: (message: string) =>
      ask(message, suggested, (value) => {
        try {
          validName(value);
        } catch {
          return "Use lowercase letters, digits and hyphens, up to 48 characters.";
        }
        if (names.has(value))
          return `Already in use. Try ${availableName(value, names)}.`;
      }),
  };
}

const packageHints = z.object({
  transport: z.object({ type: z.string() }).optional(),
  environmentVariables: z
    .array(
      z.object({
        name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/),
        isRequired: z.boolean().optional(),
      }),
    )
    .optional(),
});
async function declaredPackage(dir?: string) {
  if (!dir) return;
  const manifest = await optionalFile(join(dir, "server.json"));
  if (!manifest) return;
  let packages;
  try {
    packages = JSON.parse(manifest)?.packages;
  } catch {
    return;
  }
  if (!Array.isArray(packages) || packages.length !== 1) return;
  return packageHints.safeParse(packages[0]).data;
}

// A hint for the interactive review only. Never import or run the project.
// The gateway must still verify the challenge and discovery metadata at boot.
async function entryHints(dir: string) {
  if (!(await lstat(join(dir, "package.json")).catch(() => undefined))) {
    const py = await pythonRecipe(dir);
    if (py) return { serverAuth: false, transport: py.listener?.transport };
  }
  let stdio = false;
  let http = false;
  for (const root of [dir, join(dir, "src")]) {
    if (!(await lstat(root).catch(() => undefined))?.isDirectory()) continue;
    for (const name of ["index", "server", "app"]) {
      for (const ext of ["ts", "js", "mjs"]) {
        const path = join(root, name + "." + ext);
        const info = await lstat(path).catch(() => undefined);
        if (!info?.isFile() || info.size > 256 * 1024) continue;
        const source = await optionalFile(path).catch(() => undefined);
        if (!source) continue;
        const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
        stdio ||= /\b(?:new\s+StdioServerTransport|serveStdio)\s*\(/.test(code);
        http ||=
          /\b(?:new\s+(?:WebStandard)?StreamableHTTPServerTransport|createMcpHandler)\s*\(/.test(
            code,
          );
        if (
          (/\bwithMcpAuth\s*\([^)]{0,500}\{[^}]{0,1000}\brequired\s*:\s*true\b/.test(
            code,
          ) &&
            /["'\x60]\/\.well-known\/oauth-protected-resource(?:\/|["'\x60])/.test(
              code,
            )) ||
          (/\brequireBearerAuth\s*\(/.test(code) &&
            /\bmcpAuth(?:Metadata)?Router\s*\(/.test(code))
        )
          return { serverAuth: true, transport: "http" };
      }
    }
  }
  // Servers that support both still need the developer to select a launch mode.
  return {
    serverAuth: false,
    transport: stdio === http ? undefined : stdio ? "stdio" : "http",
  };
}
export async function serverHints(dir?: string) {
  const pkg = await declaredPackage(dir);
  const type = pkg?.transport?.type;
  const transport =
    type === "stdio"
      ? "stdio"
      : type === "streamable-http"
        ? "http"
        : undefined;
  const required = (pkg?.environmentVariables ?? [])
    .filter((item) => item.isRequired)
    .map((item) => item.name);
  const entry = dir && type !== "stdio" ? await entryHints(dir) : undefined;
  const serverAuth = entry?.serverAuth ?? false;
  return {
    transport: serverAuth
      ? "http"
      : (transport ?? (type ? undefined : entry?.transport)),
    required,
    serverAuth,
  };
}

export async function wizard(
  path?: string,
  dryRun = false,
  options: Pick<
    Options,
    | "name"
    | "envFile"
    | "start"
    | "serverAuth"
    | "public"
    | "port"
    | "path"
    | "redisDb"
    | "oauth"
  > & {
    env?: boolean;
    transport?: "stdio" | "http";
  } = {},
) {
  ui.intro(accent("MCP Box", 32) + (dryRun ? "  /  Preview" : "  /  Deploy"));
  try {
    if (options.name !== undefined) validName(options.name);
    if (options.env === false && options.envFile !== undefined)
      throw Error("Choose either --no-env or --env-file.");
    if (options.oauth && (options.public || options.serverAuth))
      throw Error("--oauth cannot be combined with --public or --server-auth.");
    if (options.serverAuth && options.public)
      throw Error("Choose either --public or --server-auth.");
    if (options.serverAuth && options.transport === "stdio")
      throw Error("--server-auth requires an HTTP server.");
    const httpOverride =
      options.port !== undefined || options.path !== undefined;
    if (httpOverride && options.transport === "stdio")
      throw Error("--port and --path require an HTTP server in the wizard.");
    if (!dryRun) await signInForDeployment();
    const input = await source(path, options.start);
    if (
      input.config &&
      (options.start ||
        options.serverAuth ||
        httpOverride ||
        options.transport === "http")
    )
      throw Error(
        "Use a local project directory for a custom command or HTTP server. Config entries run over stdio.",
      );
    const hints = await serverHints(input.start ? undefined : input.dir);
    const launchMode = input.start?.match(
      /(?:^|\s)--transport(?:\s+|=)(stdio|http|streamable-http)(?:\s|$)/,
    )?.[1];
    const declared =
      input.config || launchMode === "stdio"
        ? "stdio"
        : launchMode
          ? "http"
          : hints.transport;
    const inferredAuth =
      hints.serverAuth &&
      !options.public &&
      options.transport !== "stdio" &&
      !options.serverAuth;
    const serverAuth = !!options.serverAuth || inferredAuth;
    const detected =
      serverAuth || httpOverride ? "http" : (options.transport ?? declared);
    ui.log.info(
      [
        input.dir ? printable(basename(input.dir)) : input.label,
        detected === "http" ? "HTTP" : detected,
        inferredAuth
          ? "Detected built-in MCP OAuth"
          : options.serverAuth
            ? "Server OAuth"
            : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    );
    const opts: Options = {
      config: input.config,
      server: input.server,
      start: input.start,
      envFile: options.envFile,
      autoEnv:
        !!input.dir && options.env !== false && options.envFile === undefined,
      port: options.port,
      path: options.path,
      redisDb: options.redisDb,
      createRedis: options.redisDb === undefined,
      dryRun,
      interactive: true,
    };
    const naming = await deploymentName(input, dryRun, options.name);
    opts.name = naming.suggested;
    if (options.oauth && serverAuth)
      throw Error(
        "Use --oauth only for a private MCP without built-in sign-in.",
      );
    // Provider provisioning needs a final name before setup. For ordinary runs,
    // entering the name after the review also authorizes resource creation.
    if (options.oauth && !naming.provided)
      opts.name = await naming.askName("Deployment name");
    const transport =
      detected ??
      (await choose("How do you connect to this server locally?", [
        {
          label: "My client runs a command",
          value: "stdio",
          hint: "stdio · npx, uvx, node…",
        },
        {
          label: "I connect to a URL",
          value: "http",
          hint: "HTTP · localhost:3000/mcp",
        },
      ]));
    opts.transport = transport === "stdio" ? "stdio" : "http";
    opts.public = !!options.public;
    opts.serverAuth = serverAuth;
    let preview: Plan;
    try {
      preview = await plan(input.dir, [], opts);
    } catch (error) {
      if (
        !input.dir ||
        opts.start ||
        !(error instanceof Error) ||
        !error.message.startsWith("Cannot infer")
      )
        throw error;
      ui.log.info(error.message);
      opts.start = await ask(
        "What command starts this server?",
        undefined,
        (v) => (v ? undefined : "Enter a start command"),
      );
      preview = await plan(input.dir, [], opts);
    }
    if (opts.public)
      ui.log.warn("Anyone with the URL can call this MCP server.");
    const pending = options.oauth
      ? await providerSetup(opts, options.oauth)
      : undefined;
    let p = options.oauth ? await plan(input.dir, [], opts) : preview;
    const summary = p.summary;
    const required = [...new Set(hints.required)].filter(
      (name) =>
        ![
          "MCP_BOX_ORIGIN",
          "PATH",
          ...(opts.transport === "http" ? ["HOST", "PORT"] : []),
        ].includes(name),
    );
    const missing = required.filter(
      (name) => !Object.hasOwn(p.env, name) || !p.env[name].trim(),
    );
    // Never defer a provider registration or an anonymous deployment.
    const deferred = !options.oauth && !opts.public;
    if (deferred) {
      // Avoid allocating a Box when setup cannot be finished in the dashboard.
      const reserved = missing.find(
        (key) => reservedKeys.has(key) || key.startsWith("MCP_BOX_"),
      );
      if (reserved)
        throw Error(
          `${reserved} is reserved for deployment. Configure the server to use a separate credential name.`,
        );
      const explicit = missing.filter(requiresEnvFile);
      if (explicit.length)
        throw Error(
          `Use a dedicated --env-file for ${explicit.join(", ")}. These settings cannot be entered in the dashboard.`,
        );
      p.required = required;
    }
    const fromProject = opts.autoEnv && summary.envKeys.length > 0;
    ui.note(
      review(p, fromProject, pending),
      dryRun ? "Deployment preview" : "Review deployment",
    );
    if (pending === "clerk")
      ui.log.info(
        dryRun
          ? "Clerk · sign in and choose or create an app during setup."
          : "Create a Clerk development app and enable audience claims and Client ID Metadata Documents.",
      );
    if (pending === "workos")
      ui.log.info(
        "WorkOS · create an unclaimed sandbox and save credentials locally. New clients may need setup in WorkOS.",
      );
    if (summary.allowClerkSettings)
      ui.log.warn("Clerk settings may change for the entire instance.");
    for (const warning of summary.warnings ?? [])
      ui.log.warn(printable(warning));
    if (missing.length)
      ui.log.warn(
        deferred
          ? "Finish setup in the dashboard · " +
              missing.join(", ") +
              "\nThe MCP endpoint stays offline until you save the required values."
          : "Startup may fail without " +
              missing.join(", ") +
              ". Supply these with --env-file.",
      );
    if (dryRun) {
      ui.outro("Preview only. No resources created.");
      return;
    }
    ui.log.info(
      [
        "Only deploy trusted code. It can access the dashboard database.",
        ...(fromProject
          ? ["The Box will receive the listed .env values."]
          : []),
        opts.createRedis
          ? "Box and Redis usage may incur charges. Redis stays after Box removal."
          : "Box usage may incur charges.",
      ].join("\n"),
    );
    if (!options.oauth && !naming.provided) {
      summary.name = opts.name = await naming.askName(
        "Deployment name · Enter to deploy",
      );
    } else if (
      !(await answer(
        ui.confirm({
          message: `Deploy ${summary.name}?`,
          initialValue: true,
        }),
      ))
    )
      throw abort;
    let claimId: string | undefined;
    if (pending) {
      checkDeploymentName(summary.name, await list(p.upstashAuth));
      claimId = await provisionProvider(pending, opts);
      const updated = await plan(input.dir, [], opts);
      if (!isDeepStrictEqual(p.env, updated.env))
        throw Error(
          "Server settings changed after review. Run the wizard again.",
        );
      p = updated;
    }
    ui.outro("Deploying " + summary.name);
    return { p, opts, claimId };
  } catch (error) {
    if (error === interrupted) process.exitCode = 130;
    else if (error !== abort) throw error;
    ui.cancel("Canceled. No deployment created.");
    return;
  }
}
