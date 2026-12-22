import {
  deploymentOwner,
  lockDeployment,
  reserveDatabase,
  rollbackDatabase,
  releaseDatabase,
} from "./dashboard-login.js";
import { z } from "zod";
import {
  commitDeployment,
  newDeploymentId,
  rememberProject,
  type Restore,
} from "./recovery.js";
import { providerSchema, registration } from "./provider.js";
import type { BoxData } from "@upstash/box";
import type { BoxHandle as Box } from "./control.js";
import { randomBytes } from "node:crypto";
import {
  matchesDashboard,
  provisionDashboard,
  installDashboard,
  checkDashboard,
  resolveRedis,
} from "./dashboard.js";
import { createBox, getBox, listBoxes } from "./control.js";
import { clean, cleanLog, deploymentLog } from "./diagnostics.js";
import { deploymentLogCommand, type Report } from "./logs.js";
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
export async function list(auth?: Plan["upstashAuth"]) {
  return (await listBoxes(tag, auth)).filter(managed);
}
export function availableName(name: string, names: ReadonlySet<string>) {
  if (!names.has(name)) return name;
  let index = 2;
  let suggestion;
  do {
    const suffix = "-" + index++;
    suggestion = name.slice(0, 48 - suffix.length).replace(/-+$/, "") + suffix;
  } while (names.has(suggestion));
  return suggestion;
}
export function checkDeploymentName(name: string, rows: BoxData[]) {
  const suggestion = availableName(name, new Set(rows.map(nameOf)));
  if (suggestion === name) return;
  throw Error(
    `Deployment "${name}" already exists. Use --name ${suggestion} to create a separate deployment. For a local project, use npx @upstash/mcp-box redeploy ${name} to update it in place.`,
  );
}
export async function lookup(name: string, auth?: Plan["upstashAuth"]) {
  validName(name);
  const found = (await list(auth)).filter((r) => nameOf(r) === name);
  if (found.length !== 1)
    throw Error(
      found.length
        ? `Ambiguous deployment name "${name}".`
        : `No mcp-box deployment named "${name}".`,
    );
  return found[0];
}
export async function dashboardAccess(row: BoxData, box: Box) {
  const login = (await load(row.id))?.dashboard;
  if (!login)
    throw Error(
      "No local dashboard login. Use the original MCP_BOX_HOME for this deployment.",
    );
  if (!matchesDashboard((await box.listPublicURLs()).publicURLs, login))
    throw Error(
      "Dashboard URL or protection changed. Refusing to use saved credentials.",
    );
  return { url: login.url };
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
  let oauth = local?.oauth;
  // A dashboard-managed provider has its own preview. Never forward the
  // original Box token to that listener, even on a second computer.
  let target = origin;
  const alternate = local?.alternate;
  const extraPort = previews.some((u) => u.port === 39783 || u.port === 39784);
  if (
    alternate ||
    (!local &&
      (!preview.bearer_token ||
        row.labels?.includes("custom-path") ||
        extraPort))
  ) {
    const meta = JSON.parse(await box.files.read(state + "/deployment.json"));
    if (
      typeof meta.path !== "string" ||
      !/^\/(?!\/)[\w./~-]*$/.test(meta.path) ||
      meta.path.includes("..") ||
      (local && meta.path !== local.path)
    )
      throw Error("Invalid remote MCP path");
    path = meta.path;
    serverAuth = meta.auth === "server";
    if (meta.auth === "oauth") {
      oauth = providerSchema.parse(meta.oauth);
      if (alternate || preview.bearer_token) {
        const port = alternate?.port ?? meta.dashboard?.oauthPort;
        const other = previews.find((u) => u.port === port);
        if (
          ![39783, 39784].includes(port) ||
          !other ||
          other.bearer_token ||
          other.basic_auth ||
          !other.url.startsWith("https://") ||
          !preview.bearer_token ||
          (alternate &&
            (other.created_at !== alternate.createdAt ||
              new URL(other.url).origin !== alternate.origin))
        )
          throw Error("OAuth URL changed. Check the Box before connecting.");
        target = new URL(other.url).origin;
      }
    } else if (alternate && (meta.auth !== "bearer" || !preview.bearer_token))
      throw Error("MCP protection changed. Check the Box before connecting.");
  }
  const token =
    preview.bearer_token && !oauth
      ? process.env.MCP_BOX_TOKEN || local?.token
      : undefined;
  if (requireKey && preview.bearer_token && !oauth && !token)
    throw Error(
      "No local token for this deployment. Set MCP_BOX_TOKEN to the original Box URL token.",
    );
  const dashboardUrl =
    local && matchesDashboard(previews, local.dashboard)
      ? local.dashboard.url
      : undefined;
  return {
    url: target + path,
    dashboardUrl,
    docsUrl: dashboardUrl ? dashboardUrl + "/docs" : undefined,
    token,
    deploymentId: local?.dashboard.deploymentId,
    source: local?.source,
    subdir: local?.subdir,
    auth:
      preview.bearer_token && !oauth
        ? "bearer"
        : oauth
          ? "oauth"
          : serverAuth
            ? "server"
            : "public",
    oauth,
  };
}
async function exec(
  box: Box,
  command: string,
  step: string,
  env?: Plan["env"],
) {
  const r = await box.exec.command(command);
  if (r.exitCode !== 0)
    throw Error(
      `${step} failed (${r.exitCode}). ${cleanLog(r.stderr || r.stdout || "", env).slice(-750)}`,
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

export async function failureLog(box: Box, env: Plan["env"], token?: string) {
  return bounded(
    exec(box, deploymentLogCommand, "Reading deployment log"),
    3000,
  )
    .then((raw) => deploymentLog(raw, env, token))
    .catch(() => "");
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
async function findAttempt(
  name: string,
  attempt: string,
  auth: Plan["upstashAuth"],
) {
  for (const ms of [0, 350, 1000, 2000]) {
    if (ms) await delay(ms);
    const rows = await listBoxes(attempt, auth).catch(() => []);
    const matches = rows.filter(
      (row) =>
        managed(row) && nameOf(row) === name && row.labels?.includes(attempt),
    );
    if (matches.length > 1) throw Error("Ambiguous deployment attempt");
    if (matches.length === 1) {
      const box = await getBox(matches[0].id, auth).catch(() => undefined);
      if (box && box.id === matches[0].id) return box;
    }
  }
}

export async function deploy(
  plan: Plan,
  temp: string,
  report: Report,
  signal?: AbortSignal,
  recovery?: Restore,
) {
  const p = plan.summary;
  const deploymentId = recovery?.receipt.deploymentId ?? newDeploymentId();
  const sessionId = randomBytes(16).toString("hex");
  const pendingKeys = recovery?.pending ?? [];
  const protectedPrimary = p.auth === "bearer" || plan.switchable;
  const publicPort = p.dashboard.gatewayPort;
  signal?.throwIfAborted();
  const cancelled = new Promise<never>((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
  const wait = <T>(work: Promise<T>) => Promise.race([work, cancelled]);
  // Validate explicit environment settings before making any API call.
  const supplied =
    p.dashboard.redisSource === "environment"
      ? await resolveRedis(plan, report, signal)
      : undefined;
  report("Checking deployment name");
  checkDeploymentName(p.name, await wait(list(plan.upstashAuth)));
  const principal = await deploymentOwner(plan.upstashAuth);
  const tar = join(temp, "app.tar.gz");
  if (plan.source) {
    report(
      `Packing ${p.fileCount} local ${p.fileCount === 1 ? "file" : "files"}`,
    );
    await archive(plan.source.root, plan.files, tar);
  }
  signal?.throwIfAborted();
  report("Preparing the dashboard database", "Provision");
  const redis = supplied ?? (await resolveRedis(plan, report, signal));
  signal?.throwIfAborted();
  const redisId =
    "id" in redis && typeof redis.id === "string" ? redis.id : undefined;
  const attempt = "try-" + randomBytes(8).toString("hex");
  let allocated: Box | undefined;
  let token: string | undefined;
  let started = false;
  let removedRedis = false;
  let lock: Awaited<ReturnType<typeof lockDeployment>> | undefined;
  if (recovery) {
    if (
      redis.url !== recovery.receipt.redisUrl ||
      redisId !== recovery.receipt.redisId
    )
      throw Error("The Redis database changed during restore.");
    report("Locking the original deployment for restore");
    lock = await lockDeployment(recovery.id, recovery.previous, {
      redis,
      principal,
    });
  } else {
    report("Checking that the dedicated Redis database is empty");
    await reserveDatabase(redis, attempt);
  }
  try {
    signal?.throwIfAborted();
    report(`Creating Box for ${p.name}`);
    const box = await wait(
      createBox(
        {
          name: prefix + p.name,
          size: p.size,
          attachHeaders: redis.attachHeaders,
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
        },
        signal,
        plan.upstashAuth,
      ),
    );
    allocated = box;
    report("Preparing workspace on " + box.id, "Build");
    await wait(exec(box, setupDir, "Creating workspace"));
    if (plan.source) {
      report("Uploading project files");
      await wait(
        box.files.upload([{ path: tar, destination: state + "/source.tgz" }]),
      );
      report("Unpacking project files");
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
    const oauthPort = plan.switchable
      ? p.port === 39783
        ? 39784
        : 39783
      : undefined;
    const runtimePlan = {
      name: p.name,
      required: plan.required,
      pending: pendingKeys,
      runtime: p.runtime,
      transport: p.transport,
      port: p.port,
      path: p.path,
      auth: p.auth,
      oauth: p.oauth,
      dashboard: {
        features: p.dashboard.features,
        oauthPort,
        gatewayPort: p.dashboard.gatewayPort,
        adminPort: p.dashboard.adminPort,
        allowRoutes: p.dashboard.allowRoutes,
      },
    };

    await write("build.sh", buildScript(plan));
    report("Installing the MCP gateway");
    await wait(exec(box, setup(plan), "Installing gateway"));
    report(
      p.packageManager
        ? `Installing dependencies and building with ${p.packageManager}`
        : plan.build
          ? "Running the server build"
          : "Preparing the server command",
    );
    await wait(exec(box, `sh ${state}/build.sh`, "Building server", plan.env));
    report("Configuring the MCP endpoint", "Configure");
    const preview = await wait(
      box.getPublicURL(
        publicPort,
        protectedPrimary ? { bearerToken: true } : {},
      ),
    );
    token = preview.token;
    if (protectedPrimary && !preview.token)
      throw Error("Box did not issue an access token");
    if (p.oauth && !plan.switchable && preview.token)
      throw Error("Gateway OAuth requires an MCP URL without a Box token.");
    const origin = new URL(preview.url).origin;
    const endpoint: Endpoint = { url: origin + p.path, token: preview.token };
    const previewInfo = (await wait(box.listPublicURLs())).publicURLs.find(
      (u) => u.port === publicPort,
    );
    if (!previewInfo || Boolean(previewInfo.bearer_token) !== protectedPrimary)
      throw Error("Could not verify public URL protection");
    // A Box bearer URL consumes the Authorization header. Reserve a separate
    // origin for optional provider JWTs. It has no active routes until opt-in.
    let alternate;
    if (oauthPort) {
      const port = oauthPort;
      const other = await wait(provisionDashboard(box, port));
      if (other.url === origin) throw Error("Expected a separate OAuth URL");
      alternate = { port, origin: other.url, createdAt: other.createdAt };
    }
    if (alternate && p.oauth) {
      endpoint.url = alternate.origin + p.path;
      endpoint.token = undefined;
    }
    report("Setting up dashboard sign-in and tool docs");
    const dashboard = {
      ...(await wait(provisionDashboard(box, p.dashboard.adminPort))),
      name: p.name,
      deploymentId,
      sessionId,
      upstashAuth: plan.upstashAuth,
      redisUrl: redis.url,
      redisId,
    };
    await wait(
      installDashboard(write, {
        deploymentId,
        sessionId,
        url: origin + p.path,
        admin: dashboard.url,
        alternate,
        redis: { url: redis.url },
      }),
    );
    await wait(
      exec(
        box,
        `chmod 600 ${state}/dashboard.json`,
        "Protecting dashboard config",
      ),
    );
    // Only the one-time Redis initialization needs the starting policy.
    await write(
      "deployment.json",
      JSON.stringify({
        ...runtimePlan,
        dashboard: {
          ...runtimePlan.dashboard,
          disabled: p.dashboard.disabled,
          rateLimit: p.dashboard.rateLimit,
        },
      }),
    );
    const dashboardUrl = dashboard.url;
    const docsUrl = dashboardUrl + "/docs";
    const credentials = {
      dashboard,
      origin,
      alternate,
      path: p.path,
      token: preview.token,
      ...(p.auth === "server" && { serverAuth: true }),
      oauth: plan.switchable ? undefined : p.oauth,
      createdAt: previewInfo.created_at,
      source: p.source,
      subdir: p.subdir,
      excludedEnv: plan.excludedEnv,
      excludedFiles: plan.excludedFiles,
    };
    report("Configuring startup and wake");
    await save(box.id, credentials);
    signal?.throwIfAborted();
    await write("environment.json", JSON.stringify(plan.env));
    await write("start.sh", launchScript(plan, new URL(origin).hostname));
    await wait(
      exec(
        box,
        `chmod 600 ${state}/environment.json ${state}/start.sh ${state}/build.sh`,
        "Protecting config",
      ),
    );
    await wait(box.setInitCommand(initCommand));
    const missing = [...plan.required, ...pendingKeys].filter(
      (k) => !Object.hasOwn(plan.env, k) || !plan.env[k].trim(),
    );
    const deferred = missing.length > 0;
    report(
      deferred
        ? "Starting dashboard for configuration"
        : "Starting the MCP server and gateway",
      "Start",
    );
    started = true;
    await wait(exec(box, start, "Starting server"));
    await wait(waitForPort(box, publicPort));
    report("Verifying dashboard sign-in and tool docs", "Verify");
    await wait(
      checkDashboard(
        dashboard,
        recovery
          ? "existing"
          : p.dashboard.features.publicDocs
            ? "public"
            : "private",
      ),
    );
    if (alternate && !p.oauth) {
      const dormant = await wait(
        anonymousStatus(alternate.origin + p.path, true),
      );
      if (dormant.status !== 404)
        throw Error("Unexpected response on the inactive OAuth URL.");
    }
    let detectedOAuth = false;
    if (preview.token) {
      report("Verifying MCP access protection");
      const check = await wait(anonymousStatus(origin + p.path, true));
      if (check.status !== 401)
        throw Error(
          "Missing bearer challenge. Refusing to expose an unprotected URL.",
        );
    }
    if (!endpoint.token && deferred) {
      const probe = await wait(anonymousStatus(endpoint.url));
      if (probe.status !== 503)
        throw Error("The pending MCP endpoint did not reject requests.");
    } else if (!endpoint.token && (p.oauth || p.transport === "http")) {
      report("Checking MCP authentication");
      const probe = await wait(anonymousStatus(endpoint.url));
      if (probe.oauth) {
        report("Verifying OAuth discovery");
        await wait(verifyDashboardOAuth(endpoint.url, probe, p.oauth));
        detectedOAuth = true;
      } else if (p.oauth)
        throw Error(
          "Missing OAuth challenge from the gateway. Refusing to expose the MCP server.",
        );
      else if (p.auth === "server")
        throw Error(
          "--server-auth expected a 401 Bearer challenge from the MCP server. Check server authentication before deploying.",
        );
    }
    // Anonymous initialization and metadata work before policy creation.
    // Tool listing and calls fail closed until Redis has the initial policy.
    // A rejected issuer or origin should leave the dedicated database empty.
    if (lock) await lock.check();
    report(
      recovery
        ? "Checking existing dashboard policies"
        : "Checking Redis access and saving dashboard policies",
    );
    await wait(
      exec(
        box,
        `${state}/admin/bin/python -I ${state}/gateway.py ${recovery ? "--check-restore" : "--check-redis"}`,
        "Checking dashboard Redis",
      ),
    );
    await write("deployment.json", JSON.stringify(runtimePlan));
    // Bind the new URLs only after every access and discovery check passed.
    // Do not race this final commit against cancellation.
    async function finish<T extends { auth: string }>(result: T) {
      signal?.throwIfAborted();
      report(
        recovery
          ? "Activating the replacement Box"
          : "Saving recovery settings",
      );
      await commitDeployment(
        redis,
        plan,
        result.auth,
        box.id,
        dashboard,
        principal,
        recovery,
        lock?.lease,
      );
      if (plan.source)
        await rememberProject(plan.source.root, box.id, dashboard).catch(() =>
          report("Deployed, but could not link this folder locally.", "notice"),
        );
      // A local cleanup failure cannot roll back an already committed handoff.
      if (recovery && recovery.id !== box.id) {
        try {
          const old = (await load(recovery.id))?.dashboard;
          if (old?.deploymentId === deploymentId) await forget(recovery.id);
        } catch {
          report(
            "Restored. Could not remove the retired local record for " +
              recovery.id,
            "notice",
          );
        }
      }
      return {
        ...result,
        deploymentId,
        ...(recovery ? { restored: true, previousBoxId: recovery.id } : {}),
      };
    }
    const pending = () => ({
      name: p.name,
      id: box.id,
      url: endpoint.url,
      dashboardUrl,
      docsUrl,
      redisId,
      auth: p.auth,
      status: "needs-configuration" as const,
      missing,
      ...(recovery &&
        p.oauth && {
          setup: [
            `After saving settings, run npx @upstash/mcp-box register ${p.name} for the new OAuth URL.`,
          ],
        }),
    });
    if (deferred) return await finish(pending());
    if (detectedOAuth) {
      if (p.oauth) {
        report(
          "Checking provider signing keys and discovering tools inside the Box",
        );
        const checked = await wait(
          exec(
            box,
            `${state}/admin/bin/python -I ${state}/gateway.py --check-mcp`,
            "Checking OAuth and the private MCP server",
          ),
        );
        const capabilities = z
          .object({
            tools: z.number().int().nonnegative(),
            clientRegistration: z.boolean(),
          })
          .parse(JSON.parse(checked));
        return await finish({
          name: p.name,
          id: box.id,
          url: endpoint.url,
          dashboardUrl,
          docsUrl,
          redisId,
          auth: "oauth",
          oauth: p.oauth,
          setup: registration(p.oauth, endpoint.url),
          tools: capabilities.tools,
          ...(p.oauth.provider === "workos" && {
            clientRegistration: capabilities.clientRegistration,
          }),
          status: "needs-authentication",
        });
      }
      // Preserve the detected mode for another machine and the next boot.
      if (p.auth === "public")
        await write(
          "deployment.json",
          JSON.stringify({ ...runtimePlan, auth: "server" }),
        );
      await save(box.id, { ...credentials, serverAuth: true });
      return await finish({
        name: p.name,
        id: box.id,
        url: endpoint.url,
        dashboardUrl,
        docsUrl,
        redisId,
        auth: "server",
        status: "needs-authentication",
      });
    }
    report("Connecting to the MCP server and discovering tools");
    let result;
    try {
      result = await wait(discover(endpoint));
    } catch (error) {
      signal?.throwIfAborted();
      if (!plan.switchable) throw error;
      report(
        "MCP discovery failed. Check Settings and logs in the dashboard.",
        "notice",
      );
      await wait(
        exec(
          box,
          `touch ${state}/discovery-failed`,
          "Marking incomplete setup",
        ),
      );
      return await finish(pending());
    }
    return await finish({
      name: p.name,
      id: box.id,
      url: endpoint.url,
      dashboardUrl,
      docsUrl,
      redisId,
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
    });
  } catch (error) {
    let message = clean(
      error instanceof Error ? error.message : String(error),
      plan.env,
      token,
    );
    if (allocated && started && !signal?.aborted) {
      report("Deployment failed. Collecting server logs", "Cleanup");
      message += await failureLog(allocated, plan.env, token);
    }
    if (!allocated) {
      report("Checking for a partially created Box", "Cleanup");
      allocated = await bounded(
        findAttempt(p.name, attempt, plan.upstashAuth),
        7000,
      ).catch(() => undefined);
    }
    if (!allocated) {
      message += `\nCould not confirm cleanup. Check the Box console for ${prefix}${p.name} with label ${attempt}.`;
    } else {
      report("Cleaning up " + allocated.id, "Cleanup");
      let removedBox = false;
      try {
        await bounded(allocated.delete(), 10000);
        removedBox = true;
        await forget(allocated.id);
        report("Removed Box " + allocated.id, "notice");
      } catch {
        message += `\nCleanup failed for ${allocated.id}. Check the Box console.`;
      }
      if (removedBox && !recovery) {
        report("Cleaning up uncommitted dashboard data", "Cleanup");
        try {
          removedRedis = await rollbackDatabase(
            redis,
            attempt,
            deploymentId,
            sessionId,
            p.dashboard.redisSource === "create" ? redisId : undefined,
          );
          if (removedRedis) report("Removed Redis " + redisId, "notice");
        } catch {
          message +=
            "\nCould not verify Redis cleanup. Check the dedicated database before retrying.";
        }
      }
    }
    if (!removedRedis && p.dashboard.redisSource === "create" && redisId)
      message +=
        "\nRedis " +
        redisId +
        " may remain in your account. Check the Upstash Console. Reuse only an empty database with --redis-db " +
        redisId +
        ".";
    throw Error(message);
  } finally {
    // A committed deployment owns non-expiring state. A failed reservation
    // also expires independently if this process is interrupted.
    if (lock)
      await lock
        .release()
        .catch(() =>
          report("The restore lock will expire automatically.", "notice"),
        );
    else if (!removedRedis)
      await releaseDatabase(redis, attempt).catch(() => {});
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
    // Resolving the endpoint can wake a paused Box by reading deployment.json.
    if ((await box.getStatus()).status !== "paused") await box.pause();
    for (let i = 0; i < 30; i++) {
      if ((await box.getStatus()).status === "paused") break;
      if (i === 29) throw Error("Box did not pause");
      await delay(500);
    }
  }
  if (endpoint.auth === "server" || endpoint.auth === "oauth") {
    const probe = await anonymousStatus(endpoint.url);
    if (!probe.oauth)
      throw Error(
        "Expected a 401 Bearer challenge. Check the server's authentication configuration.",
      );
    await verifyDashboardOAuth(endpoint.url, probe, endpoint.oauth);
    return {
      name: nameOf(row),
      sleep,
      status: "needs-authentication",
      auth: endpoint.auth,
      oauth: endpoint.oauth,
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
