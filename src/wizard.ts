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
import { oauthOwner } from "./dashboard-login.js";
import { projectChoice } from "./project-choice.js";
import { linkedProjects, projectReceipts } from "./recovery.js";
import { homedir, tmpdir } from "node:os";
import { join, resolve, basename } from "node:path";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import { login, LoginRequired, oauthAccount, upstashAuth } from "./login.js";
import { hasSetupOptions } from "./scripted.js";
import { localSource, optionalFile } from "./source.js";
import { looksLikePythonMcp } from "./python.js";
import {
  configEntry,
  inferName,
  projectSettings,
  plan,
  slug,
  validName,
  type Options,
  type Plan,
} from "./plan.js";
import { serverHints } from "./server-hints.js";
import { createWeather, emptyFolder } from "./weather.js";
export { serverHints };

type Input = {
  dir?: string;
  weather?: boolean;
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
async function source(
  initial: string | undefined,
  start: string | undefined,
  options: { checkLinks: boolean; weather: boolean; dryRun: boolean },
): Promise<Input> {
  let target = initial ?? process.cwd();
  for (;;) {
    try {
      if (target.includes("://"))
        throw Error("Use a local project directory or stdio config file.");
      const path = resolve(target.replace(/^~(?=\/|$)/, homedir()));
      const isDirectory = (await lstat(path)).isDirectory();
      if (start && isDirectory)
        return { dir: path, start, label: printable(basename(path)) };
      const empty = isDirectory && (await emptyFolder(path));
      // Local links take precedence over adjacent client configs. Verify the
      // signed-in owner before selecting an actual deployment.
      const links =
        isDirectory && (options.checkLinks || empty)
          ? await linkedProjects(path)
          : [];
      if (
        !empty &&
        options.checkLinks &&
        links.some((l) => l.upstashAuth === "oauth")
      )
        return { dir: path, label: printable(basename(path)) };
      const found = await detect(path);
      if (found.length === 1) return found[0];
      if (empty && options.weather && !links.length) {
        ui.log.info("No MCP server found in " + printable(path) + ".");
        const choice = await choose("How would you like to get started?", [
          {
            value: "weather",
            label: "Try a sample weather server",
            hint: options.dryRun
              ? "Preview only"
              : "Creates files here · no weather API key",
          },
          { value: "other", label: "Choose an existing MCP project" },
        ]);
        if (choice === "weather")
          return { dir: path, label: "Weather", weather: true };
      } else if (found.length || (initial && isDirectory && !empty)) {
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
      "Deployment requires write access. Run npx @upstash/mcp-box login and turn off read-only access.",
    );
  ui.log.success(
    `Upstash  ${printable(String(identity.email))} · ${printable(String(identity.team))}`,
  );
  return oauthOwner(identity);
}

function deploymentName(base: string, names: Set<string>, requested?: string) {
  const suggested = availableName(base, names);
  const provided = requested && suggested === base;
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

export async function wizard(
  path?: string,
  dryRun = false,
  { env, ...options }: Options & { env?: boolean } = {},
  command: string[] = [],
) {
  ui.intro(accent("MCP Box", 32) + (dryRun ? "  /  Preview" : "  /  Deploy"));
  let previewDir: string | undefined;
  try {
    if (options.name !== undefined) validName(options.name);
    if (env === false && options.envFile !== undefined)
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
    // Explicit setup options are for a fresh deployment. Never silently drop
    // build, runtime or authentication changes on an in-place update.
    if (options.transport === "auto") delete options.transport;
    const setup =
      env === false || hasSetupOptions(options) || command.length > 0;
    if (!!options.config !== !!options.server)
      throw Error("Use --config and --server together");
    if ([!!path, !!options.config, !!command.length].filter(Boolean).length > 1)
      throw Error(
        "Provide one local directory, --config, or -- <command> [args...]",
      );
    if ((options.config || command.length) && (options.start || options.subdir))
      throw Error("--subdir and --start require a local directory");
    const workspace = options.subdir
      ? await localSource(path ?? ".", options.subdir)
      : undefined;
    let input: Input;
    if (options.config && options.server)
      input = {
        config: options.config,
        server: options.server,
        label: printable(options.server),
      };
    else if (command.length) input = { label: inferName(command) };
    else if (workspace)
      input = {
        dir: workspace.root,
        start: options.start,
        label: printable(workspace.name),
      };
    else
      input = await source(path, options.start, {
        checkLinks: !setup,
        weather:
          !options.envFile &&
          !options.serverAuth &&
          !httpOverride &&
          options.transport !== "http",
        dryRun,
      });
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
    if (input.weather) {
      if (dryRun) {
        previewDir = await mkdtemp(join(tmpdir(), "mcp-box-weather-"));
        input.dir = previewDir;
      }
      await createWeather(input.dir!);
      if (!dryRun)
        ui.log.success(
          "Created the weather sample. Edit server.js to customize it.",
        );
    }
    if (dryRun && input.dir && !setup && !input.weather) {
      const links = (await linkedProjects(input.dir)).filter(
        (l) => l.upstashAuth === "oauth",
      );
      if (links.length) {
        const id =
          links.length === 1
            ? links[0].id
            : await choose(
                "Preview which deployment?",
                links.map((l) => ({ label: l.name, value: l.id })),
              );
        const link = links.find((l) => l.id === id);
        if (!link || link.removed)
          throw Error(
            "Deployment removed. Run the wizard without --dry-run to restore or start fresh.",
          );
        ui.outro("Previewing update to " + link.name);
        return {
          target: { ...link, action: "redeploy" as const },
          root: input.dir,
        };
      }
    }
    const auth = upstashAuth(!options.dashboardRedis);
    const principal =
      dryRun || auth !== "oauth" ? undefined : await signInForDeployment();
    const projectName =
      input.server ??
      workspace?.name ??
      (input.dir ? basename(input.dir) : inferName(command));
    const base =
      options.name ??
      (input.weather
        ? "weather"
        : slug(projectName.replace(/-mcp$/, "")) || "server");
    const rows = dryRun ? [] : await list(auth);
    if (input.dir && principal && !setup && !input.weather) {
      const projects = await projectReceipts(input.dir, principal);
      const choice = await projectChoice(input.dir, projects, rows);
      if (choice) return choice;
    }
    const hints = await serverHints(
      input.start ? undefined : (workspace?.dir ?? input.dir),
    );
    const launchMode = (input.start ?? command.join(" ")).match(
      /(?:^|\s)--transport(?:\s+|=)(stdio|http|streamable-http)(?:\s|$)/,
    )?.[1];
    const declared =
      input.config || launchMode === "stdio"
        ? "stdio"
        : launchMode
          ? "http"
          : (hints.transport ?? (command.length ? "stdio" : undefined));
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
        input.weather
          ? "Weather · Open-Meteo · non-commercial demo"
          : input.dir
            ? printable(basename(input.dir))
            : input.label,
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
    const guidedProvider =
      options.oauth && options.issuer === undefined ? options.oauth : undefined;
    const opts: Options = {
      ...options,
      oauth: guidedProvider ? undefined : options.oauth,
      config: input.config,
      server: input.server,
      start: input.start,
      autoEnv:
        !!input.dir &&
        !input.weather &&
        env !== false &&
        options.envFile === undefined,
      createRedis:
        options.createRedis ||
        (!options.dashboardRedis && options.redisDb === undefined),
      dryRun,
      interactive: true,
    };
    const naming = deploymentName(
      base,
      new Set(rows.map(nameOf)),
      options.name,
    );
    opts.name = naming.suggested;
    if (options.oauth && serverAuth)
      throw Error(
        "Use --oauth only for a private MCP without built-in sign-in.",
      );
    // Provider provisioning needs a final name before setup. For ordinary runs,
    // entering the name after the review also authorizes resource creation.
    if (!dryRun && options.oauth && !naming.provided)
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
      preview = await plan(input.dir, command, opts);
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
      preview = await plan(input.dir, command, opts);
    }
    if (opts.public)
      ui.log.warn("Anyone with the URL can call this MCP server.");
    const pending = guidedProvider
      ? await providerSetup(opts, guidedProvider)
      : undefined;
    let p = guidedProvider ? await plan(input.dir, command, opts) : preview;
    const summary = p.summary;
    const { required, missing, deferred } = projectSettings(
      hints.required,
      summary.transport,
      p.env,
      !options.oauth && !opts.public,
    );
    p.required = required;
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
      const updated = await plan(input.dir, command, opts);
      if (!isDeepStrictEqual(p.env, updated.env))
        throw Error(
          "Server settings changed after review. Run the wizard again.",
        );
      p = updated;
    }
    ui.outro("Deploying " + summary.name);
    return { p, opts, claimId, weather: input.weather };
  } catch (error) {
    if (error === interrupted) process.exitCode = 130;
    else if (error !== abort) throw error;
    ui.cancel("Canceled. No deployment created.");
    return;
  } finally {
    if (previewDir) await rm(previewDir, { recursive: true, force: true });
  }
}
