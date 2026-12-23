import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { desktopEnvironment } from "./local-env.js";
import lockfile from "proper-lockfile";
import { z } from "zod";
import { credentialDirectory, optionalFile } from "./source.js";
import { boxKeyGuide, protect } from "./diagnostics.js";

// These URLs are deliberately independent of the project, MCP issuer and SDK env.
const issuer = "https://clerk.upstash.com";
const scope = "openid email offline_access";
const redirect = "http://127.0.0.1/callback";
const session = z.object({
  client: z.string().min(1),
  access: z.string().min(1),
  refresh: z.string().min(1),
  expires: z.number(),
});
type Session = z.infer<typeof session>;
const authPath = () => join(credentialDirectory(), ".upstash-login.json");
export class LoginRequired extends Error {}
class InvalidClient extends LoginRequired {}
const signIn = () =>
  new LoginRequired(
    `Run npx @upstash/mcp-box login to sign in to Upstash. For automation set UPSTASH_BOX_API_KEY locally. ${boxKeyGuide}`,
  );

async function readSession() {
  const raw = await optionalFile(authPath());
  if (!raw) return;
  try {
    const data = session.parse(JSON.parse(raw));
    protect(data.access, data.refresh);
    return data;
  } catch {
    throw Error(
      "Invalid saved login. Run npx @upstash/mcp-box logout and sign in again.",
    );
  }
}
export async function hasOAuthSession() {
  return (await readSession()) !== undefined;
}

async function saveSession(data: Session) {
  const path = authPath(),
    temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
// Refresh tokens rotate. Serialize login, refresh and logout across CLI processes.
async function locked<T>(fn: () => Promise<T>) {
  const dir = credentialDirectory();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(dir, {
    lockfilePath: authPath() + ".lock",
    stale: 30000,
    retries: { retries: 50, minTimeout: 100, maxTimeout: 800 },
  });
  try {
    return await fn();
  } finally {
    await release();
  }
}

async function post(path: string, body: URLSearchParams | string) {
  const response = await fetch(issuer + path, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers:
      typeof body === "string"
        ? { "Content-Type": "application/json" }
        : undefined,
    body,
  });
  if (!response.ok) {
    const error = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    if (error.error === "invalid_client")
      throw new InvalidClient(signIn().message);
    if (error.error === "invalid_grant") throw signIn();
    throw Error(`Upstash sign-in failed (HTTP ${response.status}). Try again.`);
  }
  return response;
}
async function exchange(client: string, params: Record<string, string>) {
  const response = await post(
    "/oauth/token",
    new URLSearchParams({ client_id: client, ...params }),
  );
  const t = (await response.json()) as Record<string, unknown>;
  const parsed = session.safeParse({
    client,
    access: t.access_token,
    refresh: t.refresh_token ?? params.refresh_token,
    expires:
      Date.now() +
      1000 * (typeof t.expires_in === "number" ? t.expires_in : 3600),
  });
  if (!parsed.success)
    throw Error(
      "Incomplete OAuth response. Run npx @upstash/mcp-box login again.",
    );
  protect(parsed.data.access, parsed.data.refresh);
  return parsed.data;
}
export async function accessToken(rejected?: string) {
  const current = await readSession();
  if (!current) throw signIn();
  const fresh = (s: Session) =>
    s.expires > Date.now() + 5 * 60 * 1000 && s.access !== rejected;
  if (fresh(current)) return current.access;
  return locked(async () => {
    const saved = await readSession();
    if (!saved || saved.client !== current.client) throw signIn();
    if (fresh(saved)) return saved.access;
    const next = await exchange(saved.client, {
      grant_type: "refresh_token",
      refresh_token: saved.refresh,
    }).catch(async (error) => {
      if (error instanceof InvalidClient) await rm(authPath(), { force: true });
      throw error;
    });
    await saveSession(next);
    return next.access;
  });
}

export async function upstashRequest(
  path: string,
  token: string,
  body?: object,
  method: "POST" | "GET" | "DELETE" = body ? "POST" : "GET",
  signal = AbortSignal.timeout(20000),
) {
  const response = await fetch("https://api.upstash.com/v2/" + path, {
    method,
    redirect: "error",
    signal,
    headers: {
      Authorization: "Bearer " + token,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 401) throw signIn();
  if (response.status === 403)
    throw Error(
      "Upstash access denied. Run npx @upstash/mcp-box login and check the account and permissions.",
    );
  return response;
}

export async function upstash(path: string, token: string, body?: object) {
  const response = await upstashRequest(path, token, body);
  if (!response.ok)
    throw Error(`Upstash request failed (HTTP ${response.status}).`);
  return response.json() as Promise<Record<string, unknown>>;
}
// Display only. The selected team and role always come from token-info.
// Keep other memberships local and bound the wait for this optional label.
export async function teamDisplayName(id: string) {
  try {
    const response = await upstashRequest(
      "teams",
      await accessToken(),
      undefined,
      "GET",
      AbortSignal.timeout(3000),
    );
    if (!response.ok) return "";
    const teams: unknown = await response.json();
    if (!Array.isArray(teams)) return "";
    const name = teams.find(
      (item) => item?.team_id === id && !item.pending_member,
    )?.team_name;
    return typeof name === "string" && name.length <= 160 ? name.trim() : "";
  } catch {
    return "";
  }
}

async function account(token: string) {
  const info = await upstash("account/oauth/token-info", token);
  const team = info.team_id;
  const role = info.team_role;
  if (
    typeof info.email !== "string" ||
    !info.email ||
    info.blocked ||
    (team !== undefined &&
      (typeof team !== "string" || !team || team === "personal")) ||
    (role !== undefined && (typeof role !== "string" || !team))
  )
    throw Error("Upstash did not authorize this account.");
  return {
    auth: "oauth",
    email: info.email,
    team: team ?? "personal",
    role,
    readOnly: !!info.read_only,
  };
}
// Pin the choice for the whole deployment, including failed-create recovery.
export type UpstashAuth = "oauth" | "box-api-key";
export const upstashAuth = (interactive = false): UpstashAuth =>
  !interactive && process.env.UPSTASH_BOX_API_KEY ? "box-api-key" : "oauth";

export async function oauthAccount() {
  const token = await accessToken();
  try {
    return await account(token);
  } catch (error) {
    if (!(error instanceof LoginRequired)) throw error;
    return account(await accessToken(token));
  }
}
export async function whoami() {
  if (upstashAuth() === "box-api-key") return { auth: "box-api-key" };
  return oauthAccount();
}

export function openBrowser(url: string, failed: () => void = () => {}) {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["/usr/bin/open", url]
      : process.platform === "win32"
        ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    env: desktopEnvironment(),
  });
  child.once("error", failed);
  child.once("exit", (code) => {
    if (code) failed();
  });
  child.unref();
}

async function authorize(client: string, visit: (url: string) => void) {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const { code, uri } = await browserCode(
    "Upstash",
    issuer,
    visit,
    async (uri, state) => {
      const url = new URL(issuer + "/oauth/authorize");
      url.search = new URLSearchParams({
        client_id: client,
        scope,
        redirect_uri: uri,
        response_type: "code",
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();
      return url;
    },
  );
  return {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: uri,
  };
}

export async function browserCode(
  service: string,
  expectedIssuer: string,
  visit: (url: string) => void,
  prepare: (uri: string, state: string) => Promise<URL>,
  signal?: AbortSignal,
) {
  const state = randomBytes(32).toString("base64url");
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const bound = server.address();
    if (!bound || typeof bound === "string")
      throw Error("Could not start the local sign-in callback.");
    const uri = `http://127.0.0.1:${bound.port}/callback`;
    signal?.throwIfAborted();
    const url = await prepare(uri, state);
    signal?.throwIfAborted();
    let timer: NodeJS.Timeout | undefined;
    let abort: () => void;
    const code = await new Promise<string>((resolve, reject) => {
      abort = () => reject(Error(service + " sign-in canceled."));
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(
        () => reject(Error(service + " sign-in timed out.")),
        300000,
      );
      server.on("request", (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        const callback = URL.parse(req.url ?? "", uri);
        if (
          req.method !== "GET" ||
          req.headers.host !== new URL(uri).host ||
          callback?.origin !== new URL(uri).origin ||
          callback.pathname !== "/callback"
        ) {
          res.writeHead(404).end();
          return;
        }
        const q = callback.searchParams;
        if (
          q.getAll("state").length !== 1 ||
          q.get("state") !== state ||
          q.getAll("iss").length > 1 ||
          (q.has("iss") && q.get("iss") !== expectedIssuer)
        ) {
          res.writeHead(400).end("Invalid callback.");
          return;
        }
        if (q.has("error") || q.getAll("code").length !== 1 || !q.get("code")) {
          res.writeHead(400).end("Sign-in canceled. Return to the terminal.");
          reject(Error(service + " sign-in was not approved."));
          return;
        }
        res
          .writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            Connection: "close",
          })
          .end("Return to the terminal to finish signing in to MCP Box.");
        resolve(q.get("code")!);
      });
      visit(url.href);
    }).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    });
    return { code, uri };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
export async function login(
  visit: (url: string) => void = (url) => {
    console.error(`Open ${url} to sign in.`);
    openBrowser(url);
  },
) {
  return locked(async () => {
    const saved = await readSession();
    let client = saved?.client;
    if (!client) {
      const response = await post(
        "/oauth/register",
        JSON.stringify({
          client_name: "MCP Box CLI",
          redirect_uris: [redirect],
          scope,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      );
      const data = (await response.json()) as { client_id?: string };
      if (typeof data.client_id !== "string" || !data.client_id)
        throw Error("Upstash did not register the OAuth client.");
      client = data.client_id;
    }
    const tokens = await exchange(client, await authorize(client, visit));
    const info = await account(tokens.access);
    await saveSession(tokens);
    return info;
  });
}
export async function logout() {
  return locked(async () => {
    let revoked = false;
    try {
      const saved = await readSession();
      if (saved) {
        await post(
          "/oauth/token/revoke",
          new URLSearchParams({
            client_id: saved.client,
            token: saved.refresh,
            token_type_hint: "refresh_token",
          }),
        );
        revoked = true;
      }
    } catch {
      return {
        loggedOut: true,
        warning:
          "Removed local login. Check OAuth Clients in the Upstash Console to revoke access.",
      };
    } finally {
      await rm(authPath(), { force: true });
    }
    return { loggedOut: true, revoked };
  });
}
