import { version } from "./version.js";
import type { Box } from "@upstash/box";
import { readFile } from "node:fs/promises";
import type { Credentials } from "./access.js";
import { redisCredentialsGuide } from "./diagnostics.js";
import type { Plan } from "./plan.js";

type Login = NonNullable<Credentials["dashboard"]>;

export function matchesDashboard(
  previews: { url: string; basic_auth: boolean; created_at: number }[],
  login: Login,
) {
  return previews.some(
    (u) =>
      u.basic_auth &&
      new URL(u.url).origin === login.url &&
      u.created_at === login.createdAt,
  );
}

export function redisConfig(plan: Plan) {
  if (!plan.summary.dashboard?.redis) return;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || !/^https:\/\/[a-z0-9.-]+\.upstash\.io\/?$/i.test(url))
    throw Error(
      `For --dashboard-redis, set UPSTASH_REDIS_REST_URL (https://…upstash.io) and UPSTASH_REDIS_REST_TOKEN in your local environment. Get the HTTPS endpoint and write token at ${redisCredentialsGuide}`,
    );
  return { url, token };
}

export async function provisionDashboard(box: Box, port: number) {
  const { url, username, password } = await box.getPublicURL(port, {
    basicAuth: true,
  });
  const row = (await box.listPublicURLs()).publicURLs.find(
    (u) => u.port === port,
  );
  if (
    !row?.basic_auth ||
    row.url !== url ||
    !username ||
    !password ||
    !url.startsWith("https://")
  )
    throw Error("Could not verify dashboard password protection");
  return {
    url: new URL(url).origin,
    username,
    password,
    createdAt: row.created_at,
  };
}

export async function installDashboard(
  write: (name: string, body: string) => Promise<unknown>,
  config: {
    id: string;
    url: string;
    admin: string;
    redis?: ReturnType<typeof redisConfig>;
  },
) {
  for (const file of [
    "gateway.py",
    "discovery.py",
    "oauth_routes.py",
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
  await write("dashboard.json", JSON.stringify({ ...config, version }));
}

export async function checkDashboard(access: Login) {
  const endpoint = access.url + "/api/overview";
  const read = (headers: Record<string, string>) =>
    fetch(endpoint, {
      redirect: "error",
      headers,
      signal: AbortSignal.timeout(20000),
    });
  const anonymous = await read({});
  await anonymous.body?.cancel();
  if (anonymous.status !== 401)
    throw Error("Missing dashboard password challenge");
  const res = await read({
    Authorization:
      "Basic " +
      Buffer.from(access.username + ":" + access.password).toString("base64"),
  });
  if (
    !res.ok ||
    !Array.isArray(((await res.json()) as { tools?: unknown }).tools)
  )
    throw Error("Dashboard health check failed");
}
