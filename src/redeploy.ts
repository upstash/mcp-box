import type { BoxHandle as Box } from "./control.js";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { dashboardByName, load, anonymousStatus, headers } from "./access.js";
import { check, failureLog, lookup, resolveEndpoint } from "./boxes.js";
import { getBox } from "./control.js";
import { checkDashboard } from "./dashboard.js";
import { lockDeployment } from "./dashboard-login.js";
import { clean, cleanLog } from "./diagnostics.js";
import { initCommand } from "./launcher.js";
import type { Report } from "./logs.js";
import type { UpstashAuth } from "./login.js";
import { app, quote, state, validName } from "./plan.js";
import { rememberProject } from "./recovery.js";
import { archive, localSource, sourceFiles, withTemp } from "./source.js";

const storageWarning =
  "Updates replace the app folder. Keep persistent files outside it, for example in /workspace/home/data.";
const releases = state + "/releases";
const managedStart =
  /^exec sh \/workspace\/home\/\.mcp-box\/releases\/([0-9a-f]{32})\/start\.sh$/;

// Reuse installed build and start commands without fetching secrets or re-reading .env.
function stageSource(dir: string) {
  const prepare = `from pathlib import Path
for name in ("build.sh", "start.sh"):
    src = (Path("${state}") / name).read_text()
    if "\\ncd '${app}/" not in src:
        raise SystemExit("Unsupported launch script")
    src = src.replace("\\ncd '${app}/", "\\ncd '${dir}/app/", 1)
    if "${app}/" in src or "'${app}'" in src:
        raise SystemExit("Use project-relative paths in build and start commands for in-place updates.")
    src = src.replace("${state}/manager", "${dir}/manager")
    if name == "start.sh":
        src = "echo $$ > ${dir}/pid\\n" + src
    (Path("${dir}") / name).write_text(src)`;
  return `set -eu
umask 077
mkdir ${dir}/app
tar -xzf ${dir}/source.tgz -C ${dir}/app
rm ${dir}/source.tgz
python3 -I -c ${quote(prepare)}
exec python3 -I -c ${quote(buildMonitor)} ${dir} ${state}/log_filter.py`;
}

// The CLI signals a unique release directory. Only the spawning process
// can terminate its own build group, never a PID read from uploaded files.
const buildMonitor = `import os, signal, subprocess, sys, time
from pathlib import Path
root, log_filter = map(Path, sys.argv[1:])
cmd = ["sh", str(root / "build.sh")]
if log_filter.is_file():
    cmd = [sys.executable, "-I", "-S", str(log_filter), "--build", *cmd]
if (root / "cancel").exists():
    raise SystemExit(130)
with subprocess.Popen(cmd, start_new_session=True) as build:
    while build.poll() is None:
        if (root / "cancel").exists():
            try:
                os.killpg(build.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise SystemExit(130)
        time.sleep(0.2)
    raise SystemExit(build.returncode)`;

async function buildRelease(
  box: Box,
  dir: string,
  signal: AbortSignal,
  report: Report,
) {
  let stopping: Promise<void> | undefined;
  const stop = () => {
    report("Canceling the build. The current server stays online.", "notice");
    stopping = run(box, `touch ${dir}/cancel`, "Build cancellation").catch(() =>
      report(
        "Could not signal the build. Waiting for it to finish before cleanup.",
        "notice",
      ),
    );
  };
  signal.throwIfAborted();
  signal.addEventListener("abort", stop, { once: true });
  try {
    await run(box, stageSource(dir), "Server build");
  } finally {
    signal.removeEventListener("abort", stop);
    await stopping;
    signal.throwIfAborted();
  }
}

// Match Runtime.missing inside the Box. Environment values never leave it.
async function missingSettings(box: Box): Promise<string[]> {
  const script = `import json
from pathlib import Path
root = Path("${state}")
plan = json.loads((root / "deployment.json").read_text())
required = plan.get("required", []) + plan.get("pending", [])
env = root / "environment.json"
values = json.loads(env.read_text()) if env.exists() else {}
print(json.dumps([k for k in required if not values.get(k, "").strip()]))`;
  const result = await box.exec.command(`python3 -I -c ${quote(script)}`);
  if (result.exitCode === 0) {
    const names: unknown = JSON.parse(result.stdout || "null");
    if (
      Array.isArray(names) &&
      names.every(
        (k) => typeof k === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
      )
    )
      return names;
  }
  throw Error("Could not check required server settings.");
}

async function run(box: Box, script: string, action: string) {
  const result = await box.exec.command(script);
  if (result.exitCode !== 0)
    throw Error(
      `${action} failed. ${cleanLog(result.stderr || result.stdout || "").slice(-750)}`,
    );
}

// A pause stops the entire old process tree, including detached stdio children.
async function restart(box: Box, port: number, release?: string) {
  if ((await box.getStatus()).status !== "paused") await box.pause();
  for (let i = 0; i < 30; i++) {
    if ((await box.getStatus()).status === "paused") break;
    if (i === 29) throw Error("Timed out pausing the Box.");
    await delay(500);
  }
  await box.resume();
  const probe = `import os,socket,time
from pathlib import Path
marker = ${release ? `Path("${release}/pid")` : "None"}
for _ in range(280):
    try:
        if marker and marker.exists():
            os.kill(int(marker.read_text()), 0)
        if not marker or marker.exists():
            with socket.create_connection(("127.0.0.1", ${port}), 1):
                raise SystemExit(0)
    except ProcessLookupError:
        break
    except (OSError,ValueError):
        pass
    time.sleep(0.5)
raise SystemExit("The gateway did not start. Check the server log.")`;
  await run(box, `python3 -I -c ${quote(probe)}`, "Server startup");
}

export type UpdateTarget = {
  id: string;
  deploymentId: string;
  upstashAuth?: UpstashAuth;
};

async function prepareUpdate(
  name: string,
  path: string,
  target?: UpdateTarget,
) {
  validName(name);
  const id = target?.id ?? (await dashboardByName(name))?.id;
  if (!id)
    throw Error("Redeploy from the original computer with its MCP_BOX_HOME.");
  const original = await load(id);
  const login = original?.dashboard;
  if (
    !login ||
    login.name !== name ||
    (target &&
      (login.deploymentId !== target.deploymentId ||
        login.upstashAuth !== (target.upstashAuth ?? "oauth")))
  )
    throw Error(
      "The selected deployment changed. Check npx @upstash/mcp-box list.",
    );
  if (original.source !== "local")
    throw Error(
      "Redeploy requires a server originally deployed from a local project.",
    );
  const source = await localSource(path, original.subdir);
  const selection = await sourceFiles(
    source,
    [
      ...(original.excludedFiles ?? []),
      ...(original.excludedEnv ? [original.excludedEnv] : []),
    ].map((file) => resolve(source.root, file)),
  );
  return { id, original, login, source, selection };
}

export async function previewUpdate(
  name: string,
  path: string,
  target: UpdateTarget,
) {
  const { id, source, selection } = await prepareUpdate(name, path, target);
  return {
    status: "preview",
    operation: "redeploy",
    name,
    id,
    source: "local",
    subdir: source.subdir,
    fileCount: selection.files.length,
    bytes: selection.bytes,
    warnings: [
      ...selection.warnings,
      storageWarning,
      "Reuses the existing URLs, Redis, build, start command and settings. The server will restart briefly. Local .env changes are skipped.",
    ],
  };
}

export async function redeploy(
  name: string,
  path: string,
  report: Report,
  signal: AbortSignal,
  target?: UpdateTarget,
) {
  report("Checking deployment");
  signal.throwIfAborted();
  const { id, original, login, source, selection } = await prepareUpdate(
    name,
    path,
    target,
  );
  signal.throwIfAborted();
  report(storageWarning, "notice");
  for (const warning of selection.warnings) report(warning, "notice");
  const row = await lookup(name, login.upstashAuth);
  if (row.id !== id)
    throw Error("The saved Box does not match the deployment.");
  if (row.keep_alive)
    throw Error("In-place redeployment requires a Box that can pause.");
  const box = await getBox(id, login.upstashAuth);
  const endpoint = await resolveEndpoint(row, box);
  const port = Number(row.labels?.find((l) => l.startsWith("port-"))?.slice(5));
  const expected =
    original.alternate && endpoint.auth === "oauth"
      ? "oauth"
      : original.token
        ? "bearer"
        : original.serverAuth
          ? "server"
          : original.oauth
            ? "oauth"
            : "public";
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    endpoint.dashboardUrl !== login.url ||
    !endpoint.docsUrl ||
    endpoint.auth !== expected
  )
    throw Error(
      "The deployment's URLs or authentication changed. Refusing to update it.",
    );
  if (expected === "bearer") endpoint.token = original.token;
  const lock = await lockDeployment(id, login);
  try {
    const verify = async () => {
      await checkDashboard(login, "existing");
      if (
        endpoint.token &&
        (await anonymousStatus(endpoint.url, true)).status !== 401
      )
        throw Error("The private MCP URL did not require authentication.");
      const missing = await missingSettings(box);
      if (missing.length) {
        if (endpoint.auth === "public")
          throw Error("Public servers require all settings.");
        const response = await fetch(endpoint.url, {
          method: "POST",
          headers: headers(endpoint),
          redirect: "error",
          signal: AbortSignal.timeout(15000),
        });
        await response.body?.cancel();
        if (response.status !== 503)
          throw Error(
            "Expected MCP access to be blocked until settings are complete.",
          );
        return {
          status: "needs-configuration" as const,
          missing,
          tools: undefined,
          elapsedMs: undefined,
        };
      }
      const verified = await check(row, box, endpoint, false);
      if (endpoint.auth === "oauth")
        await run(
          box,
          `${state}/admin/bin/python -I ${state}/gateway.py --check-mcp`,
          "Private MCP check",
        );
      return verified;
    };
    const previous = await box.getInitCommand();
    const prior = managedStart.exec(previous)?.[1];
    if (previous !== initCommand && !prior)
      throw Error(
        "The Box has a custom startup command. Refusing to replace it.",
      );
    const dir = releases + "/" + randomBytes(16).toString("hex");
    const next = `exec sh ${dir}/start.sh`;
    let switching = false;
    let staged = false;
    let discard = false;
    try {
      signal.throwIfAborted();
      report(`Packing ${selection.files.length} local files`);
      await withTemp(async (temp) => {
        const tar = join(temp, "source.tgz");
        await archive(source.root, selection.files, tar);
        signal.throwIfAborted();
        report("Uploading changes", "Build");
        await run(
          box,
          `umask 077 && mkdir -p ${releases} && mkdir ${dir}`,
          "Release setup",
        );
        staged = true;
        await box.files.upload([
          { path: tar, destination: dir + "/source.tgz" },
        ]);
      });
      signal.throwIfAborted();
      report("Building while the server stays online");
      await buildRelease(box, dir, signal, report);
      signal.throwIfAborted();
      await lock.check();
      if ((await box.getInitCommand()) !== previous)
        throw Error("The Box startup command changed during the build.");
      signal.throwIfAborted();
      report("Starting the new version", "Start");
      switching = true;
      await box.setInitCommand(next);
      await restart(box, port, dir);
      signal.throwIfAborted();
      report("Checking dashboard, docs and MCP access", "Verify");
      const verified = await verify();
      signal.throwIfAborted();
      await lock.check();
      if ((await box.getInitCommand()) !== next)
        throw Error("The Box startup command changed during verification.");
      if (
        verified.status === "connected" ||
        (endpoint.auth === "oauth" &&
          verified.status === "needs-authentication")
      )
        await run(
          box,
          `rm -f ${state}/discovery-failed`,
          "Discovery marker cleanup",
        ).catch(() =>
          report(
            "Could not clear the old discovery warning. Refresh tools in the dashboard.",
            "notice",
          ),
        );
      if (prior) await discardRelease(box, releases + "/" + prior, report);
      await rememberProject(source.root, id, login).catch(() =>
        report("Updated, but could not link this folder locally.", "notice"),
      );
      return {
        name,
        status: verified.status,
        ...("missing" in verified ? { missing: verified.missing } : {}),
        tools: verified.tools,
        elapsedMs: verified.elapsedMs,
        id,
        auth: endpoint.auth,
        url: endpoint.url,
        dashboardUrl: login.url,
        docsUrl: endpoint.docsUrl,
        redisId: login.redisId,
        deploymentId: login.deploymentId,
        redeployed: true,
      };
    } catch (error) {
      let message = clean(
        error instanceof Error ? error.message : "Redeployment failed.",
        {},
        original.token,
      );
      if (!switching) {
        discard = staged;
        throw Error(message);
      }
      // The failed release's log lives in /dev/shm and disappears on pause.
      message += await failureLog(box, {}, original.token);
      report("Restoring the previous version", "Cleanup");
      let pending = false;
      try {
        await lock.check();
        const current = await box.getInitCommand();
        if (current !== previous && current !== next)
          throw Error("Startup command changed.");
        if (current === next) await box.setInitCommand(previous);
        await restart(box, port);
        pending = (await verify()).status === "needs-configuration";
        await lock.check();
        if ((await box.getInitCommand()) !== previous)
          throw Error("Startup command changed.");
        discard = true;
      } catch {
        throw Error(
          `${message}\nCould not verify rollback. Check Box ${id} and run npx @upstash/mcp-box logs ${name}.`,
        );
      }
      report("Restored the previous version", "notice");
      if (pending)
        throw Error(
          message +
            "\nThe previous version was restored and is waiting for settings.",
        );
      throw Error(`${message}\nThe previous version is running again.`);
    } finally {
      if (discard) await discardRelease(box, dir, report);
    }
  } finally {
    await lock
      .release()
      .catch(() =>
        report("The redeploy lock will expire automatically.", "notice"),
      );
  }
}

async function discardRelease(box: Box, dir: string, report: Report) {
  // Only unique directories staged by this CLI. The initial app is never removed.
  await box.files
    .remove(dir, { recursive: true })
    .catch(() =>
      report("Could not remove the old release directory.", "notice"),
    );
}
