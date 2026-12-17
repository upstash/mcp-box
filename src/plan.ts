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
  keepAlive?: boolean;
  dryRun?: boolean;
  browser?: boolean;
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
  if (p?.startsWith("@playwright/mcp")) return "playwright";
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

async function recipe(src: Source, opts: Options) {
  const file = (name: string) => optionalFile(join(src.dir, name));
  const raw = await file("package.json");
  let command: string[] | undefined,
    build: string | undefined,
    pkgName: string | undefined;
  let python = false;
  if (raw) {
    const pkg = pkgSchema.parse(readJson(raw, "package.json"));
    pkgName = pkg.name;
    const pnpm = !!(
      pkg.packageManager?.startsWith("pnpm@") ||
      (await optionalFile(join(src.root, "pnpm-lock.yaml"))) !== undefined ||
      (await file("pnpm-lock.yaml")) !== undefined
    );
    const npmLock = (await file("package-lock.json")) !== undefined;
    const manager = pnpm ? "pnpm" : "npm";
    const install = pnpm
      ? "pnpm install --frozen-lockfile"
      : (npmLock ? "npm ci" : "npm install") + " --no-audit --no-fund";
    const rootPkg =
      src.dir === src.root
        ? undefined
        : await optionalFile(join(src.root, "package.json"));
    const managerField =
      pkg.packageManager ??
      (rootPkg
        ? pkgSchema.parse(readJson(rootPkg, "package.json")).packageManager
        : undefined);
    const version = managerField?.match(/^pnpm@(\d+\.\d+\.\d+)/)?.[1];
    const pin = version
      ? `npm install --prefix ${state}/manager --no-audit --no-fund pnpm@${version} && `
      : "";
    build =
      pin + install + (pkg.scripts.build ? ` && ${manager} run build` : "");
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
    else if (pkg.scripts.start) command = [manager, "start"];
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
  return { command, pkgName, build, python };
}
export function browserArgs(kind: string, command: string[]) {
  const args = [...command];
  const endpoint = "http://127.0.0.1:9222";
  let managedBrowser = false;
  if (
    kind === "@playwright/mcp" &&
    !args.some((s) =>
      /^--(executable-path|cdp-endpoint|browser|extension|config)(=|$)/.test(s),
    )
  ) {
    args.push("--cdp-endpoint", endpoint);
    managedBrowser = true;
  }
  if (
    kind === "chrome-devtools-mcp" &&
    !args.some((s) =>
      /^--(executablePath|browserUrl|wsEndpoint|autoConnect|channel)(=|$)/.test(
        s,
      ),
    )
  ) {
    args.push("--browserUrl", endpoint, "--no-usage-statistics");
    managedBrowser = true;
  }
  return { args, managedBrowser };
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

  const path = opts.path ?? "/mcp";

  let source: Source | undefined,
    files: string[] = [],
    bytes = 0,
    env: Record<string, string> = {},
    kind = "",
    build = opts.build;
  let name = "",
    python = false;
  if (input) {
    source = await checkout(input, temp, opts.subdir, opts.ref);
    const selection = await sourceFiles(
      source,
      opts.envFile ? [resolve(opts.envFile)] : [],
    );
    files = selection.files;
    bytes = selection.bytes;
    if (!opts.subdir && !opts.start)
      source = await selectPackage(source, files);
    const inferred = await recipe(source, opts);
    name = slug(source.name.replace(/-mcp$/, ""));
    python = inferred.python;
    kind = inferred.pkgName ?? "";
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
    kind =
      cmd
        .find((s) => /^(@playwright\/mcp|chrome-devtools-mcp)(@|$)/.test(s))
        ?.replace(/(?!^)@[^@]+$/, "") ?? "";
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
  const transport =
    opts.transport && opts.transport !== "auto"
      ? opts.transport
      : opts.path ||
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
  const runtime = opts.runtime ?? (python ? "python" : "node");
  const browser =
    !!opts.browser || ["@playwright/mcp", "chrome-devtools-mcp"].includes(kind);
  const { args: launch, managedBrowser } = opts.start
    ? { args: ["sh", "-c", opts.start], managedBrowser: false }
    : browserArgs(kind, cmd);
  if (launch.some((a) => a.includes("\0")))
    throw Error("Invalid command argument");
  const summary = {
    name: validName(opts.name ?? name),
    source:
      source?.github ?? (source ? "local" : opts.config ? "config" : "command"),
    commit: source?.commit,
    subdir: source?.subdir,
    runtime,
    browser,
    size: opts.size ?? "small",
    keepAlive: !!opts.keepAlive,
    transport,
    port,
    path,
    auth: opts.public ? "public" : "bearer",
    fileCount: files.length,
    bytes,
    envKeys: Object.keys(env),
    build: !!build,
    executable: basename(launch[0]),
  };
  return { summary, source, files, launch, env, build, managedBrowser };
}
export type Plan = Awaited<ReturnType<typeof plan>>;
