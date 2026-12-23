import { version } from "./version.js";
import type { BoxHandle as Box } from "./control.js";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Credentials } from "./access.js";
import { accessToken, upstash, upstashRequest } from "./login.js";
import { setTimeout as delay } from "node:timers/promises";
import { protect, redisCredentialsGuide } from "./diagnostics.js";
import type { Plan } from "./plan.js";
import type { Report } from "./logs.js";

type Login = Pick<Credentials["dashboard"], "url" | "createdAt">;

export function matchesDashboard(
  previews: {
    url: string;
    basic_auth: boolean;
    bearer_token?: boolean;
    created_at: number;
  }[],
  login: Login,
) {
  return previews.some(
    (u) =>
      !u.bearer_token &&
      !u.basic_auth &&
      new URL(u.url).origin === login.url &&
      u.created_at === login.createdAt,
  );
}

export function redisConfig(url: unknown, token: unknown) {
  if (
    typeof url !== "string" ||
    typeof token !== "string" ||
    !token ||
    /\s/.test(token) ||
    !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.upstash\.io\/?$/i.test(url)
  )
    throw Error(
      `Use a dedicated Redis database with an HTTPS UPSTASH_REDIS_REST_URL and a writable UPSTASH_REDIS_REST_TOKEN. ${redisCredentialsGuide}`,
    );
  const endpoint = new URL(url);
  protect(token);
  // The CLI also uses this header to issue dashboard links directly.
  return {
    url: endpoint.origin,
    attachHeaders: {
      [endpoint.hostname]: { Authorization: "Bearer " + token },
    },
  };
}
// The coordinator returns JSON strings. Also handle plain text and error
// envelopes, but never print an untrusted response body or credential.
async function redisRejection(response: Response) {
  const raw = (await response.text().catch(() => "")).trim();
  let message: unknown = raw;
  try {
    const parsed = JSON.parse(raw);
    message =
      typeof parsed === "string" ? parsed : (parsed?.message ?? parsed?.error);
  } catch {
    // Plain text.
  }
  if (typeof message !== "string") return;
  if (
    /^(?:a )?database with (?:the )?same name already exists\.?$/i.test(
      message.trim(),
    )
  )
    return "duplicate";
  if (/^you cannot have more than \d+ database(?:\(s\)|s)?\./i.test(message))
    return "quota";
}

async function createRedis(
  name: string,
  token: string,
  report: Report,
  signal?: AbortSignal,
) {
  let candidate = name;
  for (;;) {
    signal?.throwIfAborted();
    const response = await upstashRequest("redis/database", token, {
      database_name: candidate,
      region: "global",
      primary_region: "us-east-1",
      tls: true,
      eviction: false,
    });
    if (response.ok) return response.json() as Promise<Record<string, unknown>>;
    const failure = `Could not create Redis database "${candidate}" (HTTP ${response.status}).`;
    if (response.status !== 400 && response.status !== 409) {
      await response.body?.cancel();
      throw Error(failure + " Check the Upstash Console before retrying.");
    }
    const reason = await redisRejection(response);
    // Retry once only after a definite rejection. A timeout or 5xx could
    // mean creation succeeded and retrying would provision two databases.
    if (reason === "duplicate") {
      if (candidate !== name)
        throw Error(
          failure +
            " This name is already in use. Choose a different deployment name.",
        );
      candidate = name + "-" + randomBytes(4).toString("hex");
      report(
        `Redis name "${name}" is taken. Creating "${candidate}" and leaving the existing database untouched.`,
        "notice",
      );
      continue;
    }
    if (reason === "quota")
      throw Error(
        failure +
          " Redis database limit reached. To update an existing local server, use npx @upstash/mcp-box redeploy <name>. For a new server, use --redis-db <id> with an empty dedicated database or check your account limits.",
      );
    throw Error(
      failure +
        " Check your account, region and database limits in the Upstash Console.",
    );
  }
}

export async function resolveRedis(
  plan: Plan,
  report: Report,
  signal?: AbortSignal,
) {
  const checked = (url: unknown, token: unknown) => {
    const result = redisConfig(url, token);
    if (
      [plan.build, ...plan.launch, ...Object.values(plan.env)].some((value) =>
        value?.includes(String(token)),
      )
    )
      throw Error(
        "Remove the dashboard Redis token from server configuration. Box attaches it separately.",
      );
    return result;
  };
  const source = plan.summary.dashboard.redisSource;
  if (source === "environment")
    return checked(
      process.env.UPSTASH_REDIS_REST_URL,
      process.env.UPSTASH_REDIS_REST_TOKEN,
    );
  if (source === "required")
    throw Error(
      "A dedicated Redis database is required. Use --redis-db <id> or --create-redis after npx @upstash/mcp-box login, or --dashboard-redis with local Redis REST credentials.",
    );
  if (plan.upstashAuth === "box-api-key")
    throw Error(
      "Unset UPSTASH_BOX_API_KEY and use npx @upstash/mcp-box login to select or create Redis in the same account. For automation use --dashboard-redis.",
    );
  report(
    source === "create"
      ? "Creating a Redis database"
      : "Checking the selected Redis database",
  );
  const token = await accessToken();
  const name = "mcp-box-" + plan.summary.name;
  signal?.throwIfAborted();
  let db =
    source === "create"
      ? await createRedis(name, token, report, signal)
      : await upstash("redis/database/" + plan.redisDb, token);
  const id = db.database_id;
  if (
    typeof id !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(id) ||
    (plan.redisDb && plan.redisDb !== id)
  )
    throw Error("Could not verify the Redis database ID.");
  if (source === "create")
    report(
      `Created Redis ${id}. Removing the Box will leave this database in your account.`,
      "notice",
    );
  if (db.state === "creating") report("Waiting for Redis to become available");
  for (let i = 0; db.state === "creating" && i < 45; i++) {
    await delay(2000, undefined, { signal });
    db = await upstash("redis/database/" + id, token);
  }
  if (db.state && db.state !== "active")
    throw Error(`Redis ${id} is not ready. Retry with --redis-db ${id}.`);
  if (db.eviction)
    throw Error("Use a dedicated Redis database with eviction disabled.");
  if (!db.rest_token || !db.endpoint)
    throw Error(
      "Could not obtain the Redis write credentials. Check account permissions and Protect Credentials or use --dashboard-redis.",
    );
  return { ...checked("https://" + db.endpoint, db.rest_token), id };
}

export async function redisDatabase(id: string) {
  const db = await upstash(
    "redis/database/" + encodeURIComponent(id),
    await accessToken(),
  );
  if (
    db.database_id !== id ||
    db.state !== "active" ||
    db.eviction ||
    !db.endpoint
  )
    throw Error("Check the deployment's Redis database and disable eviction.");
  if (typeof db.rest_token !== "string" || !db.rest_token)
    throw Error(
      "Upstash did not return Redis write credentials. Check your account permissions and Protect Credentials in the Upstash Console.",
    );
  return redisConfig("https://" + db.endpoint, db.rest_token);
}

export async function provisionDashboard(box: Box, port: number) {
  const { url } = await box.getPublicURL(port);
  const row = (await box.listPublicURLs()).publicURLs.find(
    (u) => u.port === port,
  );
  if (
    !row ||
    row.basic_auth ||
    row.bearer_token ||
    row.url !== url ||
    !url.startsWith("https://")
  )
    throw Error("Could not verify the dashboard sign-in URL.");
  return {
    url: new URL(url).origin,
    auth: "cli" as const,
    createdAt: row.created_at,
  };
}

export async function installDashboard(
  write: (name: string, body: string) => Promise<unknown>,
  config: {
    redisId?: string;
    deploymentId: string;
    sessionId: string;
    url: string;
    admin: string;
    alternate?: { port: number; origin: string; createdAt: number };
    redis: { url: string };
  },
) {
  for (const file of [
    "gateway.py",
    "log_filter.py",
    "runtime.py",
    "dashboard_auth.py",
    "signin.html",
    "signin.js",
    "docs.html",
    "docs.js",
    "redis_state.py",
    "discovery.py",
    "oauth_routes.py",
    "provider_auth.py",
    "index.html",
    "dashboard.css",
    "dashboard.js",
  ]) {
    const content = await readFile(
      new URL("../dashboard/" + file, import.meta.url),
      "utf8",
    );
    await write(file, content);
  }
  const { url, admin, redis } = config;
  await write(
    "dashboard.json",
    JSON.stringify({
      redisId: config.redisId,
      deploymentId: config.deploymentId,
      sessionId: config.sessionId,
      url,
      admin,
      alternate: config.alternate,
      redis: { url: redis.url },
      version,
    }),
  );
}

export async function checkDashboard(
  access: Login,
  docsAccess: "public" | "private" | "existing" = "public",
) {
  const get = (path: string) =>
    fetch(access.url + path, {
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
  const anonymous = await get("/api/overview");
  await anonymous.body?.cancel();
  if (anonymous.status !== 401)
    throw Error("Dashboard data is missing its authentication check.");
  const dashboard = await get("/");
  if (!dashboard.ok || !(await dashboard.text()).includes('id="signin"'))
    throw Error("Dashboard sign-in page check failed.");
  const docs = await get("/docs");
  const html = await docs.text();
  if (
    !docs.ok ||
    !(
      (docsAccess !== "private" && html.includes("data-public-docs")) ||
      (docsAccess !== "public" && html.includes('id="signin"'))
    )
  )
    throw Error("Documentation access check failed.");
}
