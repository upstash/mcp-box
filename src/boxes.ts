import { Box, type BoxData } from "@upstash/box";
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
export async function resolveEndpoint(
  row: BoxData,
  box: Box,
  requireKey = true,
) {
  const port = Number(row.labels?.find((l) => l.startsWith("port-"))?.slice(5));
  const preview = (await box.listPublicURLs()).publicURLs.find(
    (p) => p.port === port,
  );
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
  if (!local && row.labels?.includes("custom-path")) {
    const meta = JSON.parse(await box.files.read(state + "/deployment.json"));
    if (typeof meta.path !== "string" || !/^\/(?!\/)[\w./~-]*$/.test(meta.path))
      throw Error("Invalid remote MCP path");
    path = meta.path;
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
    token,
    source: local?.source,
    commit: local?.commit,
    subdir: local?.subdir,
    auth: preview.bearer_token ? "bearer" : "public",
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
  if (r.exitCode !== 0)
    throw Error(
      "Server failed to listen on port " +
        port +
        ". " +
        (await tail(box, 8)).slice(-750),
    );
}
export type Report = (message: string) => void;
export async function deploy(plan: Plan, temp: string, report: Report) {
  const p = plan.summary;
  if ((await list()).some((row) => nameOf(row) === p.name))
    throw Error(
      `Deployment "${p.name}" already exists. Choose a different --name.`,
    );
  const tar = join(temp, "app.tar.gz");
  if (plan.source) await archive(plan.source.root, plan.files, tar);
  report("Creating Box");
  const box = await Box.create({
    name: prefix + p.name,
    size: p.size,
    keepAlive: p.keepAlive,
    browser: p.browser,
    runtime: p.runtime,
    labels: [
      tag,
      "mcp-v1",
      "port-" + p.port,
      p.transport,
      ...(p.path === "/mcp" ? [] : ["custom-path"]),
    ],
    timeout: 600000,
  });
  try {
    report("Preparing " + box.id);
    await exec(box, setupDir, "Creating workspace");
    if (plan.source) {
      await box.files.upload([
        { path: tar, destination: state + "/source.tgz" },
      ]);
      await exec(
        box,
        `tar -xzf ${state}/source.tgz -C ${app} && rm ${state}/source.tgz`,
        "Unpacking source",
      );
    }
    const write = (name: string, content: string) =>
      box.files.write({ path: state + "/" + name, content });
    await write("deployment.json", JSON.stringify(p));
    await write("build.sh", buildScript(plan));
    report("Installing dependencies and building server");
    await exec(box, setup(plan), "Installing gateway");
    await exec(box, `sh ${state}/build.sh`, "Building server");
    const preview = await box.getPublicURL(
      p.port,
      p.auth === "public" ? {} : { bearerToken: true },
    );
    if (p.auth === "bearer" && !preview.token)
      throw Error("Box did not issue an access token");
    const origin = new URL(preview.url).origin;
    const endpoint: Endpoint = { url: origin + p.path, token: preview.token };
    const previewInfo = (await box.listPublicURLs()).publicURLs.find(
      (u) => u.port === p.port,
    );
    if (
      !previewInfo ||
      Boolean(previewInfo.bearer_token) !== (p.auth === "bearer")
    )
      throw Error("Could not verify public URL protection");
    await save(box.id, {
      origin,
      path: p.path,
      token: preview.token,
      createdAt: previewInfo.created_at,
      source: p.source,
      commit: p.commit,
      subdir: p.subdir,
    });
    const env = { MCP_BOX_ORIGIN: origin, ...plan.env };
    await write(
      "env.sh",
      Object.entries(env)
        .map(([k, v]) => `export ${k}=${quote(v)}`)
        .join("\n") + "\n",
    );
    await write("start.sh", launchScript(plan, new URL(origin).hostname));
    await exec(
      box,
      `chmod 600 ${state}/env.sh ${state}/start.sh ${state}/build.sh`,
      "Protecting config",
    );
    await box.setInitCommand(initCommand);
    report("Starting server and checking MCP endpoint");
    await exec(box, start, "Starting server");
    await waitForPort(box, p.port);
    if (preview.token) {
      const check = await anonymousStatus(endpoint.url, true);
      if (check.status !== 401)
        throw Error(
          "Missing bearer challenge. Refusing to expose an unprotected URL.",
        );
    } else if (
      p.transport === "http" &&
      (await anonymousStatus(endpoint.url)).oauth
    ) {
      return {
        name: p.name,
        id: box.id,
        url: endpoint.url,
        auth: "server",
        status: "needs-authentication",
      };
    }
    const result = await discover(endpoint);
    return {
      name: p.name,
      id: box.id,
      url: endpoint.url,
      auth: p.auth,
      status: "connected",
      tools: result.tools.length,
      server: result.server,
    };
  } catch (error) {
    // Roll back only the resource allocated by this attempt.
    report("Deploy failed. Cleaning up " + box.id);
    try {
      await box.delete();
    } catch {
      throw Error(
        `${String(error)}. Cleanup failed for ${box.id}. Check the Box console.`,
      );
    }
    await forget(box.id);
    throw error;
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
