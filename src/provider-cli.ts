import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopEnvironment } from "./local-env.js";
import { promisify } from "node:util";
import { withTemp } from "./source.js";

type Tool = "clerk" | "workos";
const run = promisify(execFile);
const packages = { clerk: "clerk@4.8.0", workos: "workos@0.24.0" };
const installed = new Map<Tool, string>();

export class ClerkLoginRequired extends Error {}

function environment(cli: Tool) {
  const env = desktopEnvironment();
  if (cli === "workos") env.WORKOS_API_URL = "https://api.workos.com";
  else env.CLERK_TELEMETRY_DISABLED = "1";
  return env;
}

// Fetch a pinned CLI only when needed. Keep package resolution outside
// the project, including when the user starts mcp-box from npx.
async function install(cli: Tool, signal?: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "mcp-box-provider-"));
  try {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    await run(
      npm,
      [
        "install",
        "--prefix",
        dir,
        "--ignore-scripts",
        "--no-save",
        "--package-lock=false",
        "--no-fund",
        "--no-audit",
        "--registry=https://registry.npmjs.org",
        packages[cli],
      ],
      {
        env: environment(cli),
        cwd: dir,
        signal,
        timeout: 120000,
        shell: process.platform === "win32",
        windowsHide: true,
      },
    );
    installed.set(cli, dir);
  } catch {
    await rm(dir, { recursive: true, force: true });
    signal?.throwIfAborted();
    throw Error(
      `Could not download ${packages[cli]}. Check npm access or install it on your PATH and retry.`,
    );
  }
}

export async function cleanupProviderTools() {
  for (const dir of installed.values())
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  installed.clear();
}

function executable(cli: Tool, args: string[]): [string, string[]] {
  const dir = installed.get(cli);
  return dir
    ? [
        process.execPath,
        [
          join(
            dir,
            "node_modules",
            cli,
            "bin",
            cli === "clerk" ? "clerk" : "workos.js",
          ),
          ...args,
        ],
      ]
    : [cli, args];
}

export async function clerkLogin() {
  await withTemp(async (cwd) => {
    const [file, args] = executable("clerk", ["auth", "login"]);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(file, args, {
        cwd,
        env: environment("clerk"),
        stdio: "inherit",
        timeout: 360000,
      });
      const fail = () =>
        reject(
          Error("Clerk sign-in did not complete. Start setup again to retry."),
        );
      child.once("error", fail);
      child.once("close", (code) => (code === 0 ? resolve() : fail()));
    });
  });
}

export async function command(
  cli: Tool,
  args: string[],
  signal?: AbortSignal,
  cwd?: string,
): Promise<unknown> {
  // Only a linked Clerk application needs to see the source directory.
  if (!cwd) return withTemp((dir) => command(cli, args, signal, dir));
  const [file, argv] = executable(cli, [...args, "--json"]);
  try {
    const { stdout } = await run(file, argv, {
      signal,
      cwd,
      env: environment(cli),
      timeout: 30000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return JSON.parse(stdout) as unknown;
  } catch (error) {
    signal?.throwIfAborted();
    const { code, stderr } = error as { code?: string; stderr?: string };
    if (code === "ENOENT" && !installed.has(cli)) {
      await install(cli, signal);
      return command(cli, args, signal, cwd);
    }
    if (
      cli === "clerk" &&
      /auth_required|not_logged_in|session_expired/i.test(stderr ?? "")
    )
      throw new ClerkLoginRequired(
        "Sign in with clerk auth login or use the interactive wizard.",
      );
    throw Error(
      cli === "clerk"
        ? "Clerk CLI failed. Check your login, selected application and instance, or use clerk link in the project."
        : "WorkOS CLI failed. Use a WorkOS profile with access to MCP resource indicators or set WORKOS_API_KEY locally.",
    );
  }
}
