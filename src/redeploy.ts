import type { BoxHandle as Box } from "./control.js";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { dashboardByName, load, anonymousStatus } from "./access.js";
import { check, failureLog, lookup, resolveEndpoint } from "./boxes.js";
import { getBox } from "./control.js";
import { checkDashboard } from "./dashboard.js";
import { lockDeployment } from "./dashboard-login.js";
import { clean, cleanLog } from "./diagnostics.js";
import { initCommand } from "./launcher.js";
import type { Report } from "./logs.js";
import { app, quote, state, validName } from "./plan.js";
import { archive, localSource, sourceFiles, withTemp } from "./source.js";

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
if [ -f ${state}/log_filter.py ]; then
  exec python3 -I -S ${state}/log_filter.py --build sh ${dir}/build.sh
fi
sh ${dir}/build.sh`;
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

export async function redeploy(
  name: string,
  path: string,
  report: Report,
  signal: AbortSignal,
) {
  validName(name);
  report("Checking the original deployment");
  const saved = await dashboardByName(name);
  if (!saved)
    throw Error("Redeploy from the original computer with its MCP_BOX_HOME.");
  const { id, login } = saved;
  signal.throwIfAborted();
  const original = await load(id);
  if (!original || original.source !== "local")
    throw Error(
      "Redeploy requires a server originally deployed from a local project.",
    );
  const source = await localSource(path, original.subdir);
  signal.throwIfAborted();
  const selection = await sourceFiles(
    source,
    [
      ...(original.excludedFiles ?? []),
      ...(original.excludedEnv ? [original.excludedEnv] : []),
    ].map((file) => resolve(source.root, file)),
  );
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
        report("Uploading a new release to the existing Box", "Build");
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
      report("Building the new version alongside the running server");
      await run(box, stageSource(dir), "Server build");
      signal.throwIfAborted();
      await lock.check();
      if ((await box.getInitCommand()) !== previous)
        throw Error("The Box startup command changed during the build.");
      signal.throwIfAborted();
      report("Switching the existing Box to the new version", "Start");
      switching = true;
      await box.setInitCommand(next);
      await restart(box, port, dir);
      signal.throwIfAborted();
      report("Checking dashboard, docs and MCP access", "Verify");
      await checkDashboard(login);
      if (
        endpoint.token &&
        (await anonymousStatus(endpoint.url, true)).status !== 401
      )
        throw Error("The private MCP URL did not require authentication.");
      const verified = await check(row, box, endpoint, false);
      if (endpoint.auth === "oauth")
        await run(
          box,
          `${state}/admin/bin/python -I ${state}/gateway.py --check-mcp`,
          "Private MCP check",
        );
      signal.throwIfAborted();
      await lock.check();
      if ((await box.getInitCommand()) !== next)
        throw Error("The Box startup command changed during verification.");
      if (prior) await discardRelease(box, releases + "/" + prior, report);
      return {
        name,
        status: verified.status,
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
      try {
        await lock.check();
        const current = await box.getInitCommand();
        if (current !== previous && current !== next)
          throw Error("Startup command changed.");
        if (current === next) await box.setInitCommand(previous);
        await restart(box, port);
        await checkDashboard(login);
        await check(row, box, endpoint, false);
        await lock.check();
        if ((await box.getInitCommand()) !== previous)
          throw Error("Startup command changed.");
        discard = true;
      } catch {
        throw Error(
          `${message}\nCould not verify rollback. Check Box ${id} and run mcp-box logs ${name}.`,
        );
      }
      report("Restored the previous version", "notice");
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
