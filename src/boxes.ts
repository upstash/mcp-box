import { Box, type BoxData } from "@upstash/box";
import { randomBytes } from "node:crypto";
import {
  matchesDashboard,
  provisionDashboard,
  installDashboard,
  checkDashboard,
  redisConfig,
} from "./dashboard.js";
import { clean } from "./diagnostics.js";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { archive } from "./source.js";
import { app, state, quote, validName, type Plan } from "./plan.js";
import {
  setup,
  launchScript,
  buildScript,
  initCommand,
  setupDir,
  start,
} from "./launcher.js";
import {
  anonymousStatus,
  verifyDashboardOAuth,
  discover,
  forget,
  load,
  save,
  type Endpoint,
} from "./access.js";

const tag = "mcp-box";
const prefix = "mcp-box-";
export const nameOf = (row: BoxData) => row.name!.slice(prefix.length);
export const managed = (r: BoxData) =>
  r.labels?.includes(tag) &&
  r.labels.includes("mcp-v1") &&
  r.name?.startsWith(prefix) &&
  r.status !== "deleted";
export function info(r: BoxData) {
  return {
    name: nameOf(r),
    id: r.id,
    status: r.status,
    runtime: r.runtime,
    size: r.size,
    keepAlive: r.keep_alive,
    browser: r.browser,
    createdAt: r.created_at,
    lastActivity: r.last_activity_at,
    computeUSD: r.total_compute_cost_usd,
  };
}
export async function list() {
  if (!process.env.UPSTASH_BOX_API_KEY)
    throw Error("Set UPSTASH_BOX_API_KEY first.");
  return (await Box.list({ label: tag })).filter(managed);
}
export async function lookup(name: string) {
  validName(name);
  const found = (await list()).filter((r) => nameOf(r) === name);
  if (found.length !== 1)
    throw Error(
      found.length
        ? `Ambiguous deployment name "${name}".`
        : `No mcp-box deployment named "${name}".`,
    );
  return found[0];
}
export async function dashboardAccess(
  row: BoxData,
  box: Box,
  credentials: boolean,
) {
  const login = (await load(row.id))?.dashboard;
  if (!login)
    throw Error(
      "No local dashboard login. Deploy with --dashboard and use the original MCP_BOX_HOME.",
    );
  if (!matchesDashboard((await box.listPublicURLs()).publicURLs, login))
    throw Error(
      "Dashboard URL or protection changed. Refusing to use saved credentials.",
    );
  return credentials ? login : { url: login.url };
}
export async function resolveEndpoint(
  row: BoxData,
  box: Box,
  requireKey = true,
) {
  const port = Number(row.labels?.find((l) => l.startsWith("port-"))?.slice(5));
  const previews = (await box.listPublicURLs()).publicURLs;
  const preview = previews.find((p) => p.port === port);
  if (!preview) throw Error("Deployment public URL is missing");
  const origin = new URL(preview.url).origin;
  const local = await load(row.id);
  if (
    local &&
    (local.origin !== origin || local.createdAt !== preview.created_at)
  )
    throw Error(
      "The public URL has changed. Refusing to reuse stored credentials.",
    );
  let path = local?.path ?? "/mcp";
  let serverAuth = local?.serverAuth;
  let hasDashboard = !!local?.dashboard;
  if (
    !local &&
    (!preview.bearer_token || row.labels?.includes("custom-path"))
  ) {
    const meta = JSON.parse(await box.files.read(state + "/deployment.json"));
    if (typeof meta.path !== "string" || !/^\/(?!\/)[\w./~-]*$/.test(meta.path))
      throw Error("Invalid remote MCP path");
    path = meta.path;
    serverAuth = meta.auth === "server";
    hasDashboard = !!meta.dashboard;
  }
  const token = preview.bearer_token
    ? process.env.MCP_BOX_TOKEN || local?.token
    : undefined;
  if (requireKey && preview.bearer_token && !token)
    throw Error(
      "No local token for this deployment. Set MCP_BOX_TOKEN to the original Box URL token.",
    );
  return {
    url: origin + path,
    dashboardUrl:
      local?.dashboard && matchesDashboard(previews, local.dashboard)
        ? local.dashboard.url
        : undefined,
    token,
    source: local?.source,
    commit: local?.commit,
    subdir: local?.subdir,
    hasDashboard,
    auth: preview.bearer_token ? "bearer" : serverAuth ? "server" : "public",
  };
}
async function exec(box: Box, command: string, step: string) {
  const r = await box.exec.command(command);
  if (r.exitCode !== 0)
    throw Error(
      `${step} failed (${r.exitCode}). ${(r.stderr || r.stdout).slice(-750)}`,
    );
  return r.stdout;
}
export async function tail(box: Box, count: number) {
  return exec(box, `tail -n ${count} ${state}/server.log`, "Reading logs");
}
async function waitForPort(box: Box, port: number) {
  // Probe inside the box before sending any credentials to the endpoint.
  const python = `import socket,time,sys,os
pid = int(open('${state}/pid').read())
for _ in range(180):
 try:
  os.kill(pid,0)
 except ProcessLookupError:
  break
 try:
  socket.create_connection(('127.0.0.1',${port}),1).close()
  sys.exit(0)
 except OSError:
  time.sleep(0.5)
sys.exit(1)`;
  const r = await box.exec.command(`python3 -c ${quote(python)}`);
  if (r.exitCode !== 0) throw Error("Server failed to listen on port " + port);
}

// A slow log read must never stand in the way of rollback.
async function bounded<T>(work: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("Operation timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Box.create can fail while polling after the API has allocated a Box. Never
// use the deployment name alone to reclaim it, even if it looked unused.
async function findAttempt(name: string, attempt: string) {
  for (const ms of [0, 350, 1000, 2000]) {
    if (ms) await delay(ms);
    const rows = await Box.list({ label: attempt }).catch(() => []);
    const matches = rows.filter(
      (row) =>
        managed(row) && nameOf(row) === name && row.labels?.includes(attempt),
    );
    if (matches.length > 1) throw Error("Ambiguous deployment attempt");
    if (matches.length === 1) {
      const box = await Box.get(matches[0].id).catch(() => undefined);
      if (box && box.id === matches[0].id) return box;
    }
  }
}

export type Report = (message: string) => void;
export async function deploy(
  plan: Plan,
  temp: string,
  report: Report,
  signal?: AbortSignal,
) {
  const p = plan.summary;
  const redis = redisConfig(plan);
  const publicPort = p.dashboard?.gatewayPort ?? p.port;
  signal?.throwIfAborted();
  const cancelled = new Promise<never>((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
  const wait = <T>(work: Promise<T>) => Promise.race([work, cancelled]);
  if ((await wait(list())).some((row) => nameOf(row) === p.name))
    throw Error(
      `Deployment "${p.name}" already exists. Choose a different --name.`,
    );
  const tar = join(temp, "app.tar.gz");
  if (plan.source) await archive(plan.source.root, plan.files, tar);
  signal?.throwIfAborted();
  const attempt = "try-" + randomBytes(8).toString("hex");
  let allocated: Box | undefined;
  let token: string | undefined;
  let started = false;
  report("Creating Box");
  try {
    const box = await wait(
      Box.create({
        name: prefix + p.name,
        size: p.size,
        keepAlive: p.keepAlive,
        browser: p.browser,
        runtime: p.runtime,
        labels: [
          tag,
          "mcp-v1",
          "port-" + publicPort,
          // Custom paths always imply HTTP. Stay within the five-label limit.
          p.path === "/mcp" ? p.transport : "custom-path",
          attempt,
        ],
        timeout: 600000,
      }),
    );
    allocated = box;
    report("Preparing " + box.id);
    await wait(exec(box, setupDir, "Creating workspace"));
    if (plan.source) {
      await wait(
        box.files.upload([{ path: tar, destination: state + "/source.tgz" }]),
      );
      await wait(
        exec(
          box,
          `tar -xzf ${state}/source.tgz -C ${app} && rm ${state}/source.tgz`,
          "Unpacking source",
        ),
      );
    }
    const write = (name: string, content: string) =>
      wait(box.files.write({ path: state + "/" + name, content }));
    await write("deployment.json", JSON.stringify(p));
    await write("build.sh", buildScript(plan));
    report("Installing dependencies and building server");
    await wait(exec(box, setup(plan), "Installing gateway"));
    await wait(exec(box, `sh ${state}/build.sh`, "Building server"));
    const preview = await wait(
      box.getPublicURL(
        publicPort,
        p.auth === "bearer" ? { bearerToken: true } : {},
      ),
    );
    token = preview.token;
    if (p.auth === "bearer" && !preview.token)
      throw Error("Box did not issue an access token");
    const origin = new URL(preview.url).origin;
    const endpoint: Endpoint = { url: origin + p.path, token: preview.token };
    const previewInfo = (await wait(box.listPublicURLs())).publicURLs.find(
      (u) => u.port === publicPort,
    );
    if (
      !previewInfo ||
      Boolean(previewInfo.bearer_token) !== (p.auth === "bearer")
    )
      throw Error("Could not verify public URL protection");
    const dashboard = p.dashboard
      ? await wait(provisionDashboard(box, p.dashboard.adminPort))
      : undefined;
    if (dashboard) {
      await wait(
        installDashboard(write, {
          id: box.id,
          url: endpoint.url,
          admin: dashboard.url,
          redis,
        }),
      );
      await wait(
        exec(
          box,
          `chmod 600 ${state}/dashboard.json`,
          "Protecting dashboard config",
        ),
      );
      if (redis)
        await wait(
          exec(
            box,
            `${state}/admin/bin/python -I ${state}/gateway.py --check-redis`,
            "Checking dashboard Redis",
          ),
        );
    }
    const dashboardUrl = dashboard?.url;
    const credentials = {
      dashboard,
      origin,
      path: p.path,
      token: preview.token,
      createdAt: previewInfo.created_at,
      source: p.source,
      commit: p.commit,
      subdir: p.subdir,
    };
    await save(box.id, credentials);
    signal?.throwIfAborted();
    const env = { ...plan.env, MCP_BOX_ORIGIN: origin };
    await write(
      "env.sh",
      Object.entries(env)
        .map(([k, v]) => `export ${k}=${quote(v)}`)
        .join("\n") + "\n",
    );
    await write("start.sh", launchScript(plan, new URL(origin).hostname));
    await wait(
      exec(
        box,
        `chmod 600 ${state}/env.sh ${state}/start.sh ${state}/build.sh`,
        "Protecting config",
      ),
    );
    await wait(box.setInitCommand(initCommand));
    report("Starting server and checking MCP endpoint");
    started = true;
    await wait(exec(box, start, "Starting server"));
    await wait(waitForPort(box, publicPort));
    if (dashboard) await wait(checkDashboard(dashboard));
    if (preview.token) {
      const check = await wait(anonymousStatus(endpoint.url, true));
      if (check.status !== 401)
        throw Error(
          "Missing bearer challenge. Refusing to expose an unprotected URL.",
        );
    } else if (p.transport === "http") {
      const probe = await wait(anonymousStatus(endpoint.url));
      if (probe.oauth) {
        if (dashboard) await wait(verifyDashboardOAuth(endpoint.url, probe));
        // Preserve the detected mode for another machine and the next boot.
        if (p.auth === "public")
          await write(
            "deployment.json",
            JSON.stringify({ ...p, auth: "server" }),
          );
        await save(box.id, { ...credentials, serverAuth: true });
        return {
          name: p.name,
          id: box.id,
          url: endpoint.url,
          dashboardUrl,
          auth: "server",
          status: "needs-authentication",
        };
      }
      if (p.auth === "server")
        throw Error(
          "--server-auth expected a 401 Bearer challenge from the MCP server. Check server authentication before deploying.",
        );
    }
    const result = await wait(discover(endpoint));
    return {
      name: p.name,
      id: box.id,
      url: endpoint.url,
      dashboardUrl,
      auth: p.auth,
      status: "connected",
      tools: result.tools.length,
      // Server metadata can contain arbitrary provider-supplied strings.
      server:
        result.server &&
        JSON.parse(
          JSON.stringify(result.server, (_key, value) =>
            typeof value === "string" ? clean(value, plan.env, token) : value,
          ),
        ),
    };
  } catch (error) {
    let message = clean(
      error instanceof Error ? error.message : String(error),
      plan.env,
      token,
    );
    if (allocated && started && !signal?.aborted) {
      // Never wait indefinitely for a dying server or process an unlimited
      // unterminated line. Drop the first (possibly partial) line if capped.
      const recent = await bounded(
        exec(
          allocated,
          `tail -n 20 ${state}/server.log | tail -c 16384`,
          "Reading deployment log",
        ),
        3000,
      ).catch(() => "");
      const logs =
        Buffer.byteLength(recent) >= 16384
          ? recent.replace(/^[^\n]*\n?/, "")
          : recent;
      if (logs.trim())
        message +=
          "\nServer log\n" +
          clean(logs.trimEnd(), plan.env, token).slice(-3000);
    }
    if (!allocated) {
      allocated = await bounded(findAttempt(p.name, attempt), 7000).catch(
        () => undefined,
      );
    }
    if (!allocated) {
      message += `\nCould not confirm cleanup. Check the Box console for ${prefix}${p.name} with label ${attempt}.`;
    } else {
      report("Deploy failed. Cleaning up " + allocated.id);
      try {
        await bounded(allocated.delete(), 10000);
        await forget(allocated.id);
      } catch {
        message += `\nCleanup failed for ${allocated.id}. Check the Box console.`;
      }
    }
    throw Error(message);
  }
}

export async function check(
  row: BoxData,
  box: Box,
  endpoint: Endpoint,
  sleep: boolean,
) {
  if (sleep) {
    if (row.keep_alive) throw Error("Cannot pause a keep-alive Box");
    if (row.status !== "paused") await box.pause();
    for (let i = 0; i < 30; i++) {
      if ((await box.getStatus()).status === "paused") break;
      if (i === 29) throw Error("Box did not pause");
      await delay(500);
    }
  }
  if (endpoint.auth === "server") {
    const probe = await anonymousStatus(endpoint.url);
    if (!probe.oauth)
      throw Error(
        "Expected a 401 Bearer challenge. Check the server's authentication configuration.",
      );
    if (endpoint.hasDashboard || endpoint.dashboardUrl)
      await verifyDashboardOAuth(endpoint.url, probe);
    return {
      name: nameOf(row),
      sleep,
      status: "needs-authentication",
      auth: "server",
    };
  }
  const result = await discover(endpoint);
  return {
    name: nameOf(row),
    sleep,
    status: "connected",
    tools: result.tools.length,
    elapsedMs: result.elapsedMs,
    server: result.server,
  };
}
