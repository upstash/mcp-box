import { basename, dirname, join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { z } from "zod";
import type { Runtime, BoxSize } from "@upstash/box";
import { checkout, optionalFile, sourceFiles, type Source } from "./source.js";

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
export interface Options {
  name?: string;
  config?: string;
  server?: string;
  ref?: string;
  subdir?: string;
  runtime?: Runtime;
  size?: BoxSize;
  envFile?: string;
  transport?: "stdio" | "http" | "auto";
  port?: string;
  path?: string;
  build?: string;
  start?: string;
  public?: boolean;
  serverAuth?: boolean;
  allowRoute?: string[];
  keepAlive?: boolean;
  dryRun?: boolean;
  browser?: boolean;
  dashboard?: boolean;
  dashboardRedis?: boolean;
  rateLimit?: string;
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
export function safeEnv(env: Record<string, string>) {
  for (const [k, v] of Object.entries(env)) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ||
      [
        "UPSTASH_BOX_API_KEY",
        "MCP_BOX_TOKEN",
        "MCP_BOX_HOME",
        "MCP_PROXY_AUTH_TOKEN",
      ].includes(k)
    )
      throw Error(
        "Invalid or reserved environment key. Do not pass Box credentials to a server.",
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
  const raw = await file("package.json");
  let command: string[] | undefined, build: string | undefined;
  let python = false;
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
  } else if ((await file("pyproject.toml")) !== undefined) {
    python = true;
    const py = await file("pyproject.toml");
    const script = py
      ?.split(/^\[project\.scripts\]\s*$/m)[1]
      ?.split(/^\[/m)[0]
      ?.match(/^\s*["']?([\w.-]+)["']?\s*=/m)?.[1];
    build = "uv sync --no-dev";
    if (script) command = ["uv", "run", "--no-sync", script];
  }
  if (!opts.start && !command)
    throw Error(
      "Cannot infer the server command. Set --start, or select the server package with --subdir.",
    );
  return { command, build, python, automatic };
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
    /^\/(?:mcp|api\/(?:overview|refresh|policy)|admin|dashboard(?:\.js|\.css)?)(?:\/|$)/.test(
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
  temp: string,
) {
  if ([!!input, !!cmd.length, !!opts.config].filter(Boolean).length !== 1)
    throw Error(
      "Provide one GitHub URL, local directory, --config, or -- <command> [args...]",
    );
  if (!input && (opts.ref || opts.subdir || opts.start))
    throw Error(
      "--ref, --subdir and --start require a source directory or repository",
    );
  if (!!opts.config !== !!opts.server)
    throw Error("Use --config and --server together");
  const port = Number(opts.port ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid port");

  if (!opts.dashboard && (opts.dashboardRedis || opts.rateLimit !== undefined))
    throw Error("--dashboard-redis and --rate-limit require --dashboard");
  if (opts.rateLimit !== undefined && !/^[1-9][0-9]{0,5}$/.test(opts.rateLimit))
    throw Error("--rate-limit must be 1–999999 tool calls per minute");
  // Keep the server's selected port intact, including servers with a hardcoded port.
  const path = opts.path ?? "/mcp";
  const routes = [...new Set(opts.allowRoute)];
  if (routes.length) {
    if (!opts.dashboard || !opts.serverAuth)
      throw Error("--allow-route requires --dashboard --server-auth");
    for (const route of routes) validateLoginRoute(route, path);
  }
  const dashboard = opts.dashboard
    ? {
        gatewayPort: port === 39780 ? 39782 : 39780,
        adminPort: port === 39781 ? 39782 : 39781,
        rateLimit: Number(opts.rateLimit ?? 0),
        redis: !!opts.dashboardRedis,
        ...(routes.length ? { allowRoutes: routes } : {}),
      }
    : undefined;
  const warnings: string[] = [];

  let source: Source | undefined,
    files: string[] = [],
    bytes = 0,
    env: Record<string, string> = {},
    build = opts.build;
  let name = "",
    python = false;
  let automatic: ReturnType<typeof nodeManager> | undefined;
  if (input) {
    source = await checkout(input, temp, opts.subdir, opts.ref);
    const selection = await sourceFiles(
      source,
      opts.envFile ? [resolve(opts.envFile)] : [],
    );
    files = selection.files;
    bytes = selection.bytes;
    warnings.push(...selection.warnings);
    if (!opts.subdir && !opts.start)
      source = await selectPackage(source, files);
    const inferred = await recipe(source, opts, files, warnings);
    name = slug(source.name.replace(/-mcp$/, ""));
    python = inferred.python;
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
    if (!cmd[0] || cmd[0].startsWith("-"))
      throw Error("Missing executable after --");
    name = opts.server ? slug(opts.server) : inferName(cmd);
    python = ["uvx", "uv", "python", "python3"].includes(cmd[0]);
  }
  if (opts.envFile)
    env = {
      ...env,
      ...(parseEnv(await readFile(opts.envFile, "utf8")) as Record<
        string,
        string
      >),
    };
  safeEnv(env);
  if (Object.hasOwn(env, "PATH")) {
    delete env.PATH;
    warnings.push(
      "Ignored PATH from server configuration. The Box provides its own executable search path.",
    );
  }
  const transport =
    opts.transport && opts.transport !== "auto"
      ? opts.transport
      : opts.serverAuth ||
          opts.path ||
          /(?:^|\s)--transport(?:\s+|=)(?:http|streamable-http)(?:\s|$)/.test(
            opts.start ?? cmd.join(" "),
          )
        ? "http"
        : "stdio";
  if (
    !/^\/[\w./~-]*$/.test(path) ||
    path.includes("..") ||
    path.startsWith("//") ||
    (transport === "stdio" && path !== "/mcp")
  )
    throw Error("Use /mcp for stdio or a plain absolute path for HTTP");
  if (opts.serverAuth && (opts.public || transport !== "http"))
    throw Error(
      "--server-auth requires native HTTP and cannot be combined with --public",
    );
  if (
    opts.dashboard &&
    (opts.serverAuth || opts.public) &&
    path.startsWith("/.well-known/")
  )
    throw Error(
      "Choose an MCP path outside the reserved /.well-known/ namespace",
    );
  const runtime = opts.runtime ?? (python ? "python" : "node");
  if (
    transport === "http" &&
    ((env.PORT !== undefined && env.PORT !== String(port)) ||
      (env.HOST !== undefined && env.HOST !== "0.0.0.0"))
  )
    warnings.push(
      `Native HTTP uses HOST=0.0.0.0 and PORT=${port}, overriding conflicting server environment values.`,
    );
  const launch = opts.start ? ["sh", "-c", opts.start] : cmd;
  if (launch.some((a) => a.includes("\0")))
    throw Error("Invalid command argument");
  const summary = {
    name: validName(opts.name ?? name),
    source:
      source?.github ?? (source ? "local" : opts.config ? "config" : "command"),
    commit: source?.commit,
    subdir: source?.subdir,
    runtime,
    browser: !!opts.browser,
    size: opts.size ?? "small",
    keepAlive: !!opts.keepAlive,
    ...(dashboard ? { dashboard } : {}),
    transport,
    port,
    path,
    auth: opts.serverAuth ? "server" : opts.public ? "public" : "bearer",
    fileCount: files.length,
    bytes,
    envKeys: Object.keys(env),
    build: !!build,
    ...(automatic && { packageManager: automatic.manager }),
    ...(automatic?.version && { packageManagerVersion: automatic.version }),
    executable: basename(launch[0]),
    ...(warnings.length ? { warnings } : {}),
  };
  return { summary, source, files, launch, env, build };
}
export type Plan = Awaited<ReturnType<typeof plan>>;
