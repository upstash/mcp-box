import { basename, dirname, join, resolve, relative } from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { z } from "zod";
import { upstashAuth } from "./login.js";
import { pythonRecipe } from "./python.js";
import { serverHints } from "./server-hints.js";
import { ActionRequired } from "./diagnostics.js";
import { providerOptions, type Provider } from "./provider.js";
import {
  validateRegistration,
  type RegistrationOptions,
} from "./registration.js";
import type { Runtime, BoxSize } from "@upstash/box";
import {
  localSource,
  optionalFile,
  sourceFiles,
  type Source,
} from "./source.js";

export const home = "/workspace/home";
export const state = home + "/.mcp-box";
export const app = home + "/app";
export const quote = (value: string) =>
  "'" + value.replaceAll("'", "'\\''") + "'";
export const argv = (args: string[]) => args.map(quote).join(" ");
export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 45)
    .replace(/-$/, "");
export interface Options extends RegistrationOptions {
  name?: string;
  config?: string;
  server?: string;
  subdir?: string;
  runtime?: Runtime;
  size?: BoxSize;
  envFile?: string;
  excludedFiles?: string[];
  autoEnv?: boolean;
  transport?: "stdio" | "http" | "auto";
  port?: string;
  path?: string;
  build?: string;
  start?: string;
  public?: boolean;
  serverAuth?: boolean;
  oauth?: Provider["provider"];
  issuer?: string;
  oauthOrg?: string;
  allowRoute?: string[];
  keepAlive?: boolean;
  dryRun?: boolean;
  interactive?: boolean;
  detectProject?: boolean;
  browser?: boolean;
  dashboardRedis?: boolean;
  redisDb?: string;
  createRedis?: boolean;
  rateLimit?: string;
  rateLimits?: boolean;
  toolControls?: boolean;
  activity?: boolean;
  publicDocs?: boolean;
  disableTool?: string[];
}
const serverConfig = z.object({
  type: z.literal("stdio").optional(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});
const pkgSchema = z.object({
  name: z.string().optional(),
  packageManager: z.string().optional(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  scripts: z.record(z.string(), z.string()).default({}),
});
const readJson = (s: string, file: string) => {
  try {
    return JSON.parse(s);
  } catch {
    throw Error(`Invalid JSON in ${file}`);
  }
};
export function validName(name: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name))
    throw Error(
      "Name must be 1–48 lowercase letters, digits or hyphens and start with a letter or digit",
    );
  return name;
}
export const reservedKeys = new Set([
  "UPSTASH_BOX_API_KEY",
  "MCP_PROXY_AUTH_TOKEN",
]);
// A project .env may also configure the CLI, its providers or the dashboard.
// Server-specific copies of account credentials require an explicit env file.
const localKeys = new Set([
  ...reservedKeys,
  "RESEND_API_KEY",
  "UPSTASH_API_KEY",
  "UPSTASH_EMAIL",
  "UPSTASH_REDIS_REST_TOKEN",
  "UPSTASH_REDIS_REST_URL",
  "WORKOS_API_KEY",
  "CLERK_SECRET_KEY",
]);

// Keep restore and first-time setup aligned with the dashboard editor.
export function requiresEnvFile(key: string) {
  return (
    key.length > 128 ||
    key.startsWith("MCP_BOX_") ||
    [
      "UPSTASH_REDIS_REST_TOKEN",
      "UPSTASH_REDIS_REST_URL",
      "WORKOS_API_KEY",
      "CLERK_SECRET_KEY",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "PYTHONPATH",
      "PYTHONHOME",
      "BASH_ENV",
      "ENV",
      "NODE_OPTIONS",
    ].includes(key)
  );
}

// Only a private or server-authenticated deployment can wait for dashboard setup.
export function projectSettings(
  names: string[],
  transport: string,
  env: Record<string, string>,
  deferred: boolean,
) {
  const managed = [
    "MCP_BOX_ORIGIN",
    "PATH",
    ...(transport === "http" ? ["HOST", "PORT"] : []),
  ];
  const required = [...new Set(names)].filter((key) => !managed.includes(key));
  const missing = required.filter(
    (key) => !Object.hasOwn(env, key) || !env[key].trim(),
  );
  if (deferred) {
    const reserved = missing.find(
      (key) => reservedKeys.has(key) || key.startsWith("MCP_BOX_"),
    );
    if (reserved)
      throw Error(
        `${reserved} is reserved for deployment. Configure the server to use a separate credential name.`,
      );
    const explicit = missing.filter(requiresEnvFile);
    if (explicit.length)
      throw new ActionRequired(
        `Use a dedicated --env-file for ${explicit.join(", ")}. These settings cannot be entered in the dashboard.`,
        {
          status: "needs-configuration",
          action: "--env-file <file>",
          missing: explicit,
        },
      );
  }
  return { required: deferred ? required : [], missing, deferred };
}

export function safeEnv(
  env: Record<string, string>,
  source: "config" | "env-file" = "config",
) {
  for (const [k, v] of Object.entries(env)) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ||
      (k === "UPSTASH_API_KEY" && source !== "env-file") ||
      k.startsWith("MCP_BOX_") ||
      reservedKeys.has(k)
    )
      throw Error(
        `Invalid or reserved environment key ${JSON.stringify(k.slice(0, 128))}. Do not pass Box credentials to a server.`,
      );
    if (v.includes("\0")) throw Error("Invalid environment value");
  }
  return env;
}
export function configEntry(raw: string, key: string) {
  const parsed = readJson(raw, "MCP config");
  const item = parsed?.mcpServers?.[key];
  if (!item || item.url)
    throw Error(
      "Select a local stdio server using --server <name>. Existing HTTP URLs cannot be deployed as commands.",
    );
  const result = serverConfig.safeParse(item);
  if (!result.success)
    throw Error(
      "Expected a stdio configuration with command, args and optional string env",
    );
  return result.data;
}
export function inferName(cmd: string[]) {
  const p =
    cmd[0] === "npx" || cmd[0] === "uvx"
      ? cmd.slice(1).find((a) => !a.startsWith("-"))
      : cmd[0];
  const scope = p?.match(/^@([^/]+)\/mcp(?:@.*)?$/)?.[1];
  if (scope) return slug(scope);
  return slug(
    (p || "server")
      .replace(/^@[^/]+\//, "")
      .split("@")[0]
      .replace(/^.*\//, "")
      .replace(/^server-/, "")
      .replace(/-mcp$/, ""),
  );
}

// A registry manifest may describe a different published version. Use only the
// package identity to select a workspace and always build the checked-out source.
async function selectPackage(src: Source, files: string[]): Promise<Source> {
  if (!files.includes("server.json")) return src;
  const raw = await optionalFile(join(src.root, "server.json"));
  if (!raw) return src;
  const parsed = z
    .object({
      packages: z.array(
        z.object({ registryType: z.string(), identifier: z.string() }),
      ),
    })
    .safeParse(readJson(raw, "server.json"));
  if (!parsed.success) return src;
  const targets = parsed.data.packages.filter((p) => p.registryType === "npm");
  if (targets.length !== 1) return src;
  const matches: string[] = [];
  for (const path of files.filter((p) => basename(p) === "package.json")) {
    const file = await optionalFile(join(src.root, path));
    if (!file) continue;
    try {
      if (JSON.parse(file).name === targets[0].identifier)
        matches.push(dirname(path));
    } catch {
      continue;
    }
  }
  if (matches.length !== 1) return src;
  return { ...src, dir: join(src.root, matches[0]), subdir: matches[0] };
}

type Manager = "npm" | "pnpm" | "bun";

function nodeManager(
  field: string | undefined,
  subdir: string,
  files: string[],
) {
  const locks = (prefix: string) => ({
    pnpm: files.includes(prefix + "pnpm-lock.yaml"),
    bun:
      files.includes(prefix + "bun.lock") ||
      files.includes(prefix + "bun.lockb"),
    npm: files.includes(prefix + "package-lock.json"),
    yarn: files.includes(prefix + "yarn.lock"),
  });
  const root = locks("");
  const local = subdir === "." ? root : locks(subdir + "/");
  const detect = (l: typeof root) =>
    l.pnpm ? "pnpm" : l.bun ? "bun" : l.npm ? "npm" : undefined;
  const declared = field?.split("@")[0];
  const manager: Manager =
    declared === "pnpm" || declared === "bun" || declared === "npm"
      ? declared
      : (detect(local) ?? detect(root) ?? "npm");
  // Corepack pins may include an integrity suffix. Never interpolate the raw field.
  const version = field?.match(
    /^(?:pnpm|bun|npm)@(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+sha\d+\.[a-fA-F0-9]+)?$/,
  )?.[1];
  return {
    manager,
    version,
    locked: local[manager] || (manager !== "npm" && root[manager]),
    yarn: declared === "yarn" || local.yarn || root.yarn,
  };
}

function nodeBuild(
  { manager, version, locked }: ReturnType<typeof nodeManager>,
  hasBuild: boolean,
) {
  const steps: string[] = [];
  if (version || manager !== "npm") {
    // Probe outside the project so pnpm cannot switch to the declared version
    // before we inspect the executable on the Box's PATH.
    const missing = version
      ? `[ "$(cd / && ${manager} --version 2>/dev/null)" != ${quote(version)} ]`
      : `! command -v ${manager} >/dev/null 2>&1`;
    const spec = version ? `${manager}@${version}` : manager;
    steps.push(`if ${missing}; then
  npm install --prefix ${state}/manager --no-audit --no-fund ${spec}
  hash -r
fi`);
  }
  const install =
    manager === "npm"
      ? (locked ? "npm ci" : "npm install") + " --no-audit --no-fund"
      : manager + " install" + (locked ? " --frozen-lockfile" : "");
  steps.push(install + (hasBuild ? ` && ${manager} run build` : ""));
  return steps.join("\n");
}

async function recipe(
  src: Source,
  opts: Options,
  files: string[],
  warnings: string[],
) {
  const file = (name: string) => optionalFile(join(src.dir, name));
  const raw =
    opts.runtime === "python" ? undefined : await file("package.json");
  let command: string[] | undefined, build: string | undefined;
  let py: Awaited<ReturnType<typeof pythonRecipe>>;
  let automatic: ReturnType<typeof nodeManager> | undefined;
  if (raw) {
    const pkg = pkgSchema.parse(readJson(raw, "package.json"));
    const rootPkg =
      src.dir === src.root
        ? undefined
        : await optionalFile(join(src.root, "package.json"));
    const managerField =
      pkg.packageManager ??
      (rootPkg
        ? pkgSchema.parse(readJson(rootPkg, "package.json")).packageManager
        : undefined);
    const detected = nodeManager(managerField, src.subdir, files);
    const { manager } = detected;
    if (opts.build === undefined) {
      automatic = detected;
      if (detected.yarn)
        warnings.push(
          `Detected yarn. Automatic builds use ${manager} and ignore yarn lockfiles. Use --build to override installation and build.`,
        );
      build = nodeBuild(detected, !!pkg.scripts.build);
    }
    const bins =
      typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {});
    if (bins.length === 1) command = ["node", bins[0]];
    else if (
      pkg.bin &&
      typeof pkg.bin !== "string" &&
      pkg.name &&
      Object.hasOwn(pkg.bin, basename(pkg.name))
    )
      command = ["node", pkg.bin[basename(pkg.name)]];
    else if (pkg.scripts.start)
      command =
        manager === "bun" ? ["bun", "run", "start"] : [manager, "start"];
  } else if (!opts.runtime || opts.runtime === "python") {
    const prefix = src.subdir === "." ? "" : src.subdir + "/";
    py = await pythonRecipe(src.dir, (name) => files.includes(prefix + name));
    if (py?.ambiguous && !opts.start)
      throw Error(
        'Cannot infer the server command. Found both server.py and main.py. Choose one with --start "python server.py" or --start "python main.py".',
      );
    build = py?.build;
    command = py?.command;
  }
  if (!opts.start && !command)
    throw Error(
      "Cannot infer the server command. Set --start, or select the server package with --subdir.",
    );
  return { command, build, py, automatic };
}
// Mirror the gateway's exact-path rules here so a dry run catches typos.
function validateLoginRoute(route: string, mcp: string) {
  const normalized = route.toLowerCase().replace(/\/$/, "");
  if (
    !/^\/[a-zA-Z0-9._~-]+(?:\/[a-zA-Z0-9._~-]+)*\/?$/.test(route) ||
    normalized
      .split("/")
      .some(
        (part) => part === "." || part === ".." || part === ".well-known",
      ) ||
    normalized === mcp.toLowerCase().replace(/\/$/, "") ||
    /^\/(?:mcp|api\/(?:overview|refresh|policy|settings|features|team|verify|logout|docs)|admin|dashboard(?:\.js|\.css)?)(?:\/|$)/.test(
      normalized,
    )
  )
    throw Error(
      "Invalid --allow-route. Use an exact login path outside the MCP, dashboard, admin, API and discovery routes.",
    );
}
export async function plan(
  input: string | undefined,
  cmd: string[],
  opts: Options,
) {
  if ([!!input, !!cmd.length, !!opts.config].filter(Boolean).length !== 1)
    throw Error(
      "Provide one local directory, --config, or -- <command> [args...]",
    );
  if (!input && (opts.subdir || opts.start))
    throw Error("--subdir and --start require a local directory");
  if (!!opts.config !== !!opts.server)
    throw Error("Use --config and --server together");
  if (opts.rateLimit !== undefined && !/^[1-9][0-9]{0,5}$/.test(opts.rateLimit))
    throw Error("--rate-limit must be 1–999999 tool calls per minute");
  // Keep the server's selected port intact, including servers with a hardcoded port.
  const path = opts.path ?? "/mcp";
  const oauth = providerOptions(opts);
  validateRegistration(oauth, opts);
  const routes = [...new Set(opts.allowRoute)];
  if (routes.length) {
    if (!opts.serverAuth) throw Error("--allow-route requires --server-auth");
    for (const route of routes) validateLoginRoute(route, path);
  }
  if (
    [opts.dashboardRedis, opts.redisDb !== undefined, opts.createRedis].filter(
      Boolean,
    ).length > 1
  )
    throw Error(
      "Choose one of --redis-db, --create-redis or --dashboard-redis.",
    );
  const redisDb =
    opts.redisDb ??
    (!opts.interactive && !opts.dashboardRedis && !opts.createRedis
      ? process.env.MCP_BOX_REDIS_DB || undefined
      : undefined);
  if (redisDb !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(redisDb))
    throw Error("Expected a Redis database ID.");
  const features = {
    rateLimits: opts.rateLimits !== false,
    toolControls: opts.toolControls !== false,
    activity: opts.activity !== false,
    publicDocs: opts.publicDocs !== false,
  };
  if (!features.rateLimits && opts.rateLimit)
    throw Error("--rate-limit conflicts with --no-rate-limits");
  const disabled = [...new Set(opts.disableTool)];
  if (disabled.length && !features.toolControls)
    throw Error("--disable-tool conflicts with --no-tool-controls");
  if (
    disabled.some(
      (name) => !name.trim() || name.length > 512 || /[\x00-\x1f]/.test(name),
    )
  )
    throw Error("Invalid --disable-tool name");
  const dashboard = {
    auth: "cli",
    features,
    disabled,
    rateLimit: Number(opts.rateLimit ?? 0),
    redis: true,
    redisSource: opts.createRedis
      ? "create"
      : redisDb
        ? "database"
        : opts.dashboardRedis
          ? "environment"
          : "required",
    ...(routes.length ? { allowRoutes: routes } : {}),
  };
  const warnings: string[] = [];
  if (opts.dryRun && !opts.interactive && dashboard.redisSource === "required")
    warnings.push(
      upstashAuth() === "box-api-key"
        ? "With UPSTASH_BOX_API_KEY, supply --dashboard-redis and dedicated Redis REST credentials."
        : "Choose --redis-db <id>, --create-redis or --dashboard-redis before deploying.",
    );
  if (opts.createRedis && !opts.interactive)
    warnings.push(
      "Creates a dedicated Redis database in us-east-1. It can incur charges and is managed separately from the Box.",
    );

  let source: Source | undefined,
    files: string[] = [],
    bytes = 0,
    env: Record<string, string> = {},
    build = opts.build;
  let name = "",
    python = false;
  let hints: Awaited<ReturnType<typeof serverHints>> | undefined;
  let py: Awaited<ReturnType<typeof pythonRecipe>>;
  let automatic: ReturnType<typeof nodeManager> | undefined;
  if (input) {
    source = await localSource(input, opts.subdir);
    const { root } = source;
    const selection = await sourceFiles(source, [
      ...(opts.excludedFiles ?? []).map((path) => resolve(root, path)),
      ...(opts.envFile ? [resolve(opts.envFile)] : []),
    ]);
    files = selection.files;
    bytes = selection.bytes;
    warnings.push(...selection.warnings);
    if (!opts.subdir && !opts.start)
      source = await selectPackage(source, files);
    if (
      opts.detectProject &&
      !opts.envFile &&
      (await lstat(join(source.dir, ".env")).catch(() => undefined))?.isFile()
    )
      warnings.push(
        "Skipped local .env. Use --env-file to send only the server settings you need.",
      );
    if (opts.detectProject && !opts.start) {
      hints = await serverHints(source.dir);
      if (source.subdir !== "." && !opts.subdir) {
        // A root server.json may point to a workspace package.
        const root = await serverHints(source.root);
        hints.required.push(...root.required);
        hints.transport ??= root.transport;
      }
    }
    const inferred = await recipe(source, opts, files, warnings);
    name = slug(source.name.replace(/-mcp$/, ""));
    py = inferred.py;
    python =
      !!py ||
      (!inferred.command &&
        /^\s*(?:python3?|uvx?)(?:\s|$)/.test(opts.start ?? ""));
    automatic = inferred.automatic;
    cmd = inferred.command ?? [];
    build ??= inferred.build;
  } else {
    if (opts.config && opts.server) {
      const item = configEntry(
        await readFile(opts.config, "utf8"),
        opts.server,
      );
      cmd = [item.command, ...item.args];
      env = item.env;
    }
    if (cmd[0]?.includes("://"))
      throw Error("Expected a local stdio command, not a URL");
    if (!cmd[0] || cmd[0].startsWith("-"))
      throw Error("Missing executable after --");
    name = opts.server ? slug(opts.server) : inferName(cmd);
    python = ["uvx", "uv", "python", "python3"].includes(cmd[0]);
  }
  safeEnv(env);
  if (opts.interactive && opts.autoEnv && source && !opts.envFile) {
    // Read only the selected server's own regular file, never a parent .env,
    // a config entry's working directory or a developer's shell environment.
    const raw = await optionalFile(join(source.dir, ".env"));
    if (raw) {
      const project = parseEnv(raw) as Record<string, string>;
      const skipped: string[] = [];
      for (const key of Object.keys(project)) {
        if (localKeys.has(key) || key.startsWith("MCP_BOX_")) {
          skipped.push(key);
          delete project[key];
        }
      }
      if (skipped.length)
        warnings.push("Kept local from .env  ·  " + skipped.join(", "));
      env = safeEnv(project);
    }
  }
  if (opts.envFile) {
    const supplied = parseEnv(await readFile(opts.envFile, "utf8")) as Record<
      string,
      string
    >;
    safeEnv(supplied, "env-file");
    if (supplied.UPSTASH_API_KEY) {
      if (opts.public)
        throw Error(
          "An Upstash Developer API key requires a protected MCP endpoint.",
        );
      if (supplied.UPSTASH_API_KEY === process.env.UPSTASH_API_KEY)
        throw Error(
          "Use a dedicated Developer API key for the server. Keep your local account key private.",
        );
      warnings.push(
        "MCP callers can use the dedicated Upstash Developer API key supplied in --env-file through enabled tools.",
      );
    }
    env = { ...env, ...supplied };
  }
  if (Object.hasOwn(env, "PATH")) {
    delete env.PATH;
    warnings.push(
      "Ignored PATH from server configuration. The Box provides its own executable search path.",
    );
  }
  const listener = opts.start ? undefined : py?.listener;
  const serverAuth =
    opts.serverAuth ||
    (hints?.serverAuth && !opts.public && opts.transport !== "stdio");
  if (serverAuth && oauth)
    throw Error("This MCP already handles OAuth. Omit --oauth.");
  const transport =
    opts.transport && opts.transport !== "auto"
      ? opts.transport
      : serverAuth ||
          opts.path ||
          (opts.detectProject && input && opts.port) ||
          /(?:^|\s)--transport(?:\s+|=)(?:http|streamable-http)(?:\s|$)/.test(
            opts.start ?? cmd.join(" "),
          )
        ? "http"
        : (hints?.transport ?? listener?.transport ?? "stdio");
  const port = Number(
    opts.port ?? (transport === "http" ? listener?.port : undefined) ?? 3000,
  );
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid port");
  if (
    !/^\/[\w./~-]*$/.test(path) ||
    path.includes("..") ||
    path.startsWith("//") ||
    (transport === "stdio" && path !== "/mcp")
  )
    throw Error("Use /mcp for stdio or a plain absolute path for HTTP");
  if (serverAuth && (opts.public || transport !== "http"))
    throw Error(
      "--server-auth requires native HTTP and cannot be combined with --public",
    );
  if (
    (serverAuth || opts.public || oauth) &&
    /^\/\.well-known(?:\/|$)/.test(path)
  )
    throw Error(
      "Choose an MCP path outside the reserved /.well-known/ namespace",
    );
  const runtime = opts.runtime ?? (python ? "python" : "node");
  if (oauth && path.split("/").includes("."))
    throw Error("Use a canonical OAuth resource path without dot segments.");
  if (
    transport === "http" &&
    ((env.PORT !== undefined && env.PORT !== String(port)) ||
      (env.HOST !== undefined && env.HOST !== "127.0.0.1"))
  )
    warnings.push(
      `Native HTTP uses HOST=127.0.0.1 and PORT=${port}, overriding conflicting server environment values.`,
    );
  // Keep the project's Python on PATH only inside a custom server command.
  // The supervisor and stdio proxy have separate, private environments.
  const start =
    opts.start && py && opts.build === undefined
      ? 'export PATH="$PWD/.venv/bin:$PATH"\n' + opts.start
      : opts.start;
  const launch = start ? ["sh", "-c", start] : cmd;
  if (opts.register && oauth?.provider === "workos") {
    const key = opts.workosKey ?? process.env.WORKOS_API_KEY;
    if (
      "WORKOS_API_KEY" in env ||
      (key &&
        [...launch, build, ...Object.values(env)].some((value) =>
          value?.includes(key),
        ))
    )
      throw Error(
        "Keep the WorkOS management key local. Remove it from server configuration and commands.",
      );
  }
  const boxKey = process.env.UPSTASH_BOX_API_KEY;
  if (
    boxKey &&
    [...launch, build, ...Object.values(env)].some((value) =>
      value?.includes(boxKey),
    )
  )
    throw Error("Do not pass the Box management key to a server.");
  if (launch.some((a) => a.includes("\0")))
    throw Error("Invalid command argument");
  const { required, missing, deferred } = projectSettings(
    hints?.required ?? [],
    transport,
    env,
    !oauth && !opts.public,
  );
  if (missing.length) {
    const keys = missing.join(", ");
    if (!deferred && !opts.dryRun)
      throw new ActionRequired(
        `Missing required settings: ${keys}. Supply them with --env-file.`,
        { status: "needs-configuration", action: "--env-file <file>", missing },
      );
    warnings.push(
      deferred
        ? `Set ${keys} in the dashboard or pass --env-file. The endpoint stays offline until configured.`
        : `Supply ${keys} with --env-file before deploying.`,
    );
  }
  const summary = {
    name: validName(opts.name ?? name),
    source: source ? "local" : opts.config ? "config" : "command",
    subdir: source?.subdir,
    runtime,
    browser: !!opts.browser,
    size: opts.size ?? "small",
    keepAlive: !!opts.keepAlive,
    dashboard: {
      ...dashboard,
      gatewayPort: port === 39780 ? 39782 : 39780,
      adminPort: port === 39781 ? 39782 : 39781,
    },
    transport,
    port,
    path,
    auth: oauth
      ? "oauth"
      : serverAuth
        ? "server"
        : opts.public
          ? "public"
          : "bearer",
    oauth,
    ...(oauth && { registration: opts.register ? "automatic" : "manual" }),
    ...(opts.register &&
      oauth?.provider === "clerk" && {
        clerkApp: opts.clerkApp,
        clerkInstance: opts.clerkInstance ?? "dev",
        allowClerkSettings: !!opts.allowClerkSettings,
      }),
    fileCount: files.length,
    bytes,
    envKeys: Object.keys(env),
    ...(missing.length ? { missing } : {}),
    build: !!build,
    ...(!opts.start && py?.entry && { entrypoint: py.entry }),
    ...(automatic && { packageManager: automatic.manager }),
    ...(automatic?.version && { packageManagerVersion: automatic.version }),
    executable: basename(launch[0]),
    ...(warnings.length ? { warnings } : {}),
  };
  return {
    summary,
    required,
    customStart: !!opts.start,
    customBuild: opts.build !== undefined,
    excludedFiles: opts.excludedFiles,
    switchable:
      !!opts.interactive &&
      summary.auth === "bearer" &&
      !path.startsWith("/.well-known/") &&
      !path.split("/").includes("."),
    upstashAuth: upstashAuth(opts.interactive && !opts.dashboardRedis),
    excludedEnv:
      source && opts.envFile
        ? relative(source.root, resolve(opts.envFile))
        : undefined,
    source,
    files,
    launch,
    env,
    build,
    redisDb,
  };
}
export type Plan = Awaited<ReturnType<typeof plan>>;
