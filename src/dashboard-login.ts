import { readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import type { Credentials } from "./access.js";
import { getBox } from "./control.js";
import { matchesDashboard, redisConfig, redisDatabase } from "./dashboard.js";
import { protect } from "./diagnostics.js";
import {
  accessToken,
  LoginRequired,
  upstashRequest,
  oauthAccount,
  teamDisplayName,
  type UpstashAuth,
} from "./login.js";

type Redis = ReturnType<typeof redisConfig>;
export type DashboardLogin = Credentials["dashboard"];
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const reservation = "mcp-box:reservation";

export async function command(redis: Redis, args: (string | number)[]) {
  const host = new URL(redis.url).hostname;
  const response = await fetch(redis.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "Content-Type": "application/json",
      Authorization: redis.attachHeaders[host].Authorization,
    },
    body: JSON.stringify(args),
  });
  if (!response.ok)
    throw Error("Dashboard Redis request failed. Check database access.");
  const reply = (await response.json()) as { result?: unknown };
  if (reply.result === undefined)
    throw Error("Invalid dashboard Redis response.");
  return reply.result;
}

// Never give a new Box access to an existing deployment or unrelated data.
// The short reservation serializes simultaneous deployments to an empty DB.
export async function reserveDatabase(redis: Redis, attempt: string) {
  if (
    (await command(redis, ["DBSIZE"])) !== 0 ||
    (await command(redis, ["SET", reservation, attempt, "NX", "EX", 900])) !==
      "OK"
  )
    throw Error(
      "This Redis database is in use. Choose an empty, dedicated database or use --create-redis.",
    );
}
export async function releaseDatabase(
  redis: Redis,
  attempt: string,
  key = reservation,
) {
  await command(redis, [
    "EVAL",
    "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",
    1,
    key,
    attempt,
  ]);
}

// Called only after the failed Box is gone, never on restore or normal removal.
export async function rollbackDatabase(
  redis: Redis,
  attempt: string,
  deploymentId: string,
  sessionId: string,
  createdId?: string,
) {
  if (
    !/^dep_[a-f0-9]{32}$/.test(deploymentId) ||
    !/^[a-f0-9]{32}$/.test(sessionId)
  )
    throw Error("Invalid deployment identifiers");
  const prefix = "mcp-box:{" + deploymentId + "}:";
  const rollback = await readFile(
    new URL("../redis/rollback.lua", import.meta.url),
    "utf8",
  );
  const removed = await command(redis, [
    "EVAL",
    rollback,
    4,
    prefix + "deployment",
    prefix + "owner",
    prefix + "policy",
    prefix + "scan:" + sessionId,
  ]);
  if (removed !== 1) throw Error("Redis deployment already committed.");
  if (!createdId) return false;
  // Keep the reservation until deletion. Verify both control-plane identity
  // and exclusive use. A supplied, shared or uncertain database must survive.
  if (!/^[a-zA-Z0-9_-]+$/.test(createdId)) return false;
  const current = await redisDatabase(createdId);
  if (
    current.url !== redis.url ||
    (await command(redis, ["GET", reservation])) !== attempt ||
    (await command(redis, ["DBSIZE"])) !== 1
  )
    return false;
  const response = await upstashRequest(
    "redis/database/" + createdId,
    await accessToken(),
    undefined,
    "DELETE",
  );
  await response.body?.cancel();
  return response.ok;
}

// Keep deployment ownership per principal even when the dashboard is
// shared with a team. Only the control plane supplies the current role.
export async function deploymentIdentity(auth: UpstashAuth) {
  if (auth === "box-api-key") return { principal: "automation" };
  const account = await oauthAccount();
  const principal = oauthOwner(account);
  if (account.team === "personal") return { principal };
  if (!["owner", "admin", "dev"].includes(account.role ?? ""))
    throw Error(
      "Dashboard access requires an Upstash Owner, Admin or Dev role.",
    );
  return {
    principal,
    team: digest(JSON.stringify(["upstash-team", account.team])),
    teamId: account.team,
    grant: "team-" + account.role,
  };
}

export async function deploymentOwner(auth: UpstashAuth) {
  return (await deploymentIdentity(auth)).principal;
}

export function oauthOwner(account: Awaited<ReturnType<typeof oauthAccount>>) {
  if (account.readOnly || typeof account.email !== "string" || !account.email)
    throw new LoginRequired(
      "Dashboard sign-in requires Upstash write access to the deployment account or team.",
    );
  return digest(JSON.stringify([account.email.toLowerCase(), account.team]));
}

export function ownerId(id: string, login: DashboardLogin, principal: string) {
  return digest(
    JSON.stringify([
      id,
      login.url,
      login.createdAt,
      login.upstashAuth,
      login.deploymentId,
      login.sessionId,
      principal,
    ]),
  );
}

const ISSUE = `
local field = ARGV[2] == 'owner' and 'owner' or 'team'
if redis.call('HGET',KEYS[1],field) ~= ARGV[1] then return 0 end
if not redis.call('SET',KEYS[2],ARGV[1] .. '|' .. ARGV[2],'EX',60,'NX') then return 0 end
return 1`;

async function issueDashboardAccess(
  id: string,
  login: DashboardLogin,
  kind: "link" | "session",
) {
  const identity = await deploymentIdentity(login.upstashAuth);
  const box = await getBox(id, login.upstashAuth);
  const previews = (await box.listPublicURLs()).publicURLs;
  if (!login.url.startsWith("https://") || !matchesDashboard(previews, login))
    throw Error(
      "Dashboard URL or protection changed. Refusing to issue a login link.",
    );
  const [redis, name] = await Promise.all([
    originalDatabase(login),
    kind === "link" && identity.teamId ? teamDisplayName(identity.teamId) : "",
  ]);
  const token = randomBytes(32).toString("base64url");
  protect(token);
  const prefix = `mcp-box:{${login.deploymentId}}:`;
  const key =
    prefix + "auth:" + login.sessionId + ":" + kind + ":" + digest(token);
  // The creator still owns local recovery and deploy operations. Only the
  // dashboard follows the team's current role, checked on every new session.
  // The display name expires with the link/session and never determines access.
  const grant = identity.team ? identity.grant + "|" + name : "owner";
  const subject = ownerId(id, login, identity.team ?? identity.principal);
  const issued = await command(redis, [
    "EVAL",
    ISSUE,
    2,
    prefix + "owner",
    key,
    subject,
    grant,
  ]);
  if (issued !== 1)
    throw Error(
      "Dashboard access denied. Check the deployment owner and Upstash team.",
    );
  return { token, redis, key, record: subject + "|" + grant };
}

export async function dashboardLink(id: string, login: DashboardLogin) {
  const { token } = await issueDashboardAccess(id, login, "link");
  return login.url + "/login#dashboard=" + token;
}

// CLI requests use the dashboard's permission checks without creating a
// browser session. The 60-second expiry also bounds interruptions and outages.
export async function withDashboardSession<T>(
  id: string,
  login: DashboardLogin,
  run: (cookie: string) => Promise<T>,
) {
  const { token, redis, key, record } = await issueDashboardAccess(
    id,
    login,
    "session",
  );
  try {
    return await run("__Host-mcpbox=" + token);
  } finally {
    await releaseDatabase(redis, record, key).catch(() => {});
  }
}

export async function originalDatabase(
  login: Pick<DashboardLogin, "redisId" | "redisUrl">,
) {
  const redis = login.redisId
    ? await redisDatabase(login.redisId)
    : redisConfig(
        process.env.UPSTASH_REDIS_REST_URL,
        process.env.UPSTASH_REDIS_REST_TOKEN,
      );
  if (redis.url !== login.redisUrl)
    throw Error("This is not the deployment's original Redis database.");
  return redis;
}

// Updating code requires the original deployer, even for a team dashboard.
export async function lockDeployment(
  id: string,
  login: DashboardLogin,
  supplied?: { redis: Redis; principal: string },
) {
  const principal =
    supplied?.principal ?? (await deploymentOwner(login.upstashAuth));
  const redis = supplied?.redis ?? (await originalDatabase(login));
  const prefix = `mcp-box:{${login.deploymentId}}:`;
  const key = prefix + "redeploy";
  if (
    (await command(redis, ["HGET", prefix + "owner", "owner"])) !==
    ownerId(id, login, principal)
  )
    throw Error("Only the original deployment owner can redeploy this server.");
  const lease = randomBytes(16).toString("hex");
  if ((await command(redis, ["SET", key, lease, "NX", "EX", 1800])) !== "OK")
    throw Error("Another redeployment is in progress. Try again later.");
  return {
    lease,
    async check() {
      if ((await command(redis, ["GET", key])) !== lease)
        throw Error(
          "Deployment lock expired. Check the deployment before retrying.",
        );
    },
    release: () => releaseDatabase(redis, lease, key),
  };
}
