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

// Only the verified deployment principal can mint owner links. Automation
// requires both authenticated Box access and the original Redis write access.
export async function deploymentOwner(auth: UpstashAuth) {
  if (auth === "box-api-key") return "automation";
  return oauthOwner(await oauthAccount());
}

export function oauthOwner(account: Awaited<ReturnType<typeof oauthAccount>>) {
  if (account.readOnly || typeof account.email !== "string" || !account.email)
    throw new LoginRequired(
      "Dashboard sign-in requires the deployment owner's Upstash account with write access.",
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
if redis.call('HGET',KEYS[1],'owner') ~= ARGV[1] then return 0 end
if not redis.call('SET',KEYS[2],ARGV[1] .. '|owner','EX',60,'NX') then return 0 end
return 1`;

async function issueOwnerAccess(
  id: string,
  login: DashboardLogin,
  kind: "link" | "session",
) {
  const principal = await deploymentOwner(login.upstashAuth);
  const box = await getBox(id, login.upstashAuth);
  const previews = (await box.listPublicURLs()).publicURLs;
  if (!login.url.startsWith("https://") || !matchesDashboard(previews, login))
    throw Error(
      "Dashboard URL or protection changed. Refusing to issue a login link.",
    );
  const redis = await originalDatabase(login);
  const token = randomBytes(32).toString("base64url");
  protect(token);
  const prefix = `mcp-box:{${login.deploymentId}}:`;
  const key =
    prefix + "auth:" + login.sessionId + ":" + kind + ":" + digest(token);
  const owner = ownerId(id, login, principal);
  const issued = await command(redis, [
    "EVAL",
    ISSUE,
    2,
    prefix + "owner",
    key,
    owner,
  ]);
  if (issued !== 1)
    throw Error(
      "Dashboard access denied. Check the deployment owner and Upstash team.",
    );
  return { token, redis, key, owner };
}

export async function dashboardLink(id: string, login: DashboardLogin) {
  const { token } = await issueOwnerAccess(id, login, "link");
  return login.url + "/login#dashboard=" + token;
}

// CLI requests use the dashboard's owner checks without creating a 24-hour
// browser session. The 60-second expiry also bounds interruptions and outages.
export async function withDashboardSession<T>(
  id: string,
  login: DashboardLogin,
  run: (cookie: string) => Promise<T>,
) {
  const { token, redis, key, owner } = await issueOwnerAccess(
    id,
    login,
    "session",
  );
  try {
    return await run("__Host-mcpbox=" + token);
  } finally {
    await releaseDatabase(redis, owner + "|owner", key).catch(() => {});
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

// The same dashboard owner may update the server, without resetting any policy.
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
    throw Error("Only the original dashboard owner can redeploy this server.");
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
