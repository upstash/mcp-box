import { isDeleted } from "./control.js";
import { version } from "./version.js";
import { providerSchema, type Provider } from "./provider.js";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  buildDiscoveryUrls,
  extractWWWAuthenticateParams,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthProtectedResourceMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { credentialDirectory as directory, optionalFile } from "./source.js";

const stored = z.object({
  origin: z.string(),
  alternate: z
    .object({ port: z.number(), origin: z.string(), createdAt: z.number() })
    .optional(),
  serverAuth: z.boolean().optional(),
  oauth: providerSchema.optional(),
  path: z.string(),
  token: z.string().optional(),
  createdAt: z.number(),
  source: z.string().optional(),
  subdir: z.string().optional(),
  excludedEnv: z.string().optional(),
  excludedFiles: z.array(z.string()).optional(),
  dashboard: z
    .object({
      url: z.string().url(),
      createdAt: z.number(),
      auth: z.literal("cli"),
      name: z.string(),
      upstashAuth: z.enum(["oauth", "box-api-key"]),
      redisUrl: z.string().url(),
      deploymentId: z
        .string()
        .regex(/^dep_[0-9a-f]{32}$/)
        .optional(),
      sessionId: z
        .string()
        .regex(/^[0-9a-f]{32}$/)
        .optional(),
      redisId: z
        .string()
        .regex(/^[a-zA-Z0-9_-]{1,100}$/)
        .optional(),
    })
    .optional(),
});
export type Credentials = z.infer<typeof stored>;
export type Endpoint = {
  url: string;
  token?: string;
  auth?: string;
  oauth?: Provider;
  dashboardUrl?: string;
  hasDashboard?: boolean;
};

function filename(id: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Unexpected Box ID");
  return join(directory(), id + ".json");
}
export async function save(id: string, data: Credentials) {
  await writeRecord(directory(), filename(id), data);
}
export async function writeRecord(dir: string, out: string, data: unknown) {
  await mkdir(dir, { mode: 0o700, recursive: true });
  const tmp = out + "." + randomUUID();
  await writeFile(tmp, JSON.stringify(data) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  try {
    await rename(tmp, out);
  } finally {
    await rm(tmp, { force: true });
  }
}
export async function load(id: string) {
  const data = await optionalFile(filename(id));
  return data ? stored.parse(JSON.parse(data)) : undefined;
}
// The wizard can use a browser login even if the shell has a CI key.
// Select the original account mode before any Box lookup.
export async function dashboardByName(name: string) {
  const files = await readdir(directory()).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const matches = [];
  for (const file of files) {
    if (!/^[a-zA-Z0-9_-]+\.json$/.test(file)) continue;
    const id = file.slice(0, -5);
    const login = (await load(id).catch(() => undefined))?.dashboard;
    if (!login || login.name !== name) continue;
    matches.push({ id, login });
  }
  if (matches.length < 2) return matches[0];
  // Keep local recovery data. A missing list entry or an auth error is
  // insufficient evidence to discard a candidate and target another account.
  const live = [];
  for (const match of matches) {
    if (!(await isDeleted(match.id, match.login.upstashAuth))) live.push(match);
  }
  if (live.length === 0)
    throw Error(
      "All saved Boxes for this deployment were deleted. Use mcp-box restore.",
    );
  if (live.length > 1)
    throw Error(
      "Multiple local deployments have that name. Check MCP_BOX_HOME.",
    );
  return live[0];
}
export async function forget(id: string) {
  await rm(filename(id), { force: true });
}

export function headers(endpoint: Endpoint): Record<string, string> {
  return endpoint.token ? { Authorization: "Bearer " + endpoint.token } : {};
}
export async function anonymousStatus(url: string, gate = false) {
  const r = await fetch(
    url,
    gate
      ? {
          method: "GET",
          redirect: "error",
          headers: { accept: "text/event-stream" },
          signal: AbortSignal.timeout(15000),
        }
      : {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "mcp-box-probe", version },
            },
          }),
          signal: AbortSignal.timeout(90000),
        },
  );
  await r.body?.cancel();
  return {
    status: r.status,
    challenge: r.headers.get("www-authenticate") ?? "",
    metadata: extractWWWAuthenticateParams(r).resourceMetadataUrl,
    oauth:
      r.status === 401 &&
      /^Bearer\b/i.test(r.headers.get("www-authenticate") ?? ""),
  };
}
// The CLI can verify discovery without logging in. Never dereference arbitrary
// URLs supplied by a deployed server (including redirects or issuer URLs).
export async function verifyDashboardOAuth(
  url: string,
  probe: Awaited<ReturnType<typeof anonymousStatus>>,
  expected?: Provider,
) {
  const { origin, pathname } = new URL(url);
  const root = origin + "/.well-known/oauth-protected-resource";
  const candidates = [...new Set([root + pathname.replace(/\/$/, ""), root])];
  const advertised = probe.metadata?.href;
  if (
    (advertised && !candidates.includes(advertised)) ||
    (!advertised && /resource_metadata\s*=/i.test(probe.challenge))
  )
    throw Error(
      "OAuth resource_metadata must use a standard protected-resource URL on the Box. In --env-file set the server's public origin variable to the literal ${MCP_BOX_ORIGIN}.",
    );

  for (const target of advertised ? [advertised] : candidates) {
    const response = await fetch(target, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
      headers: { Accept: "application/json" },
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 404) continue;
      break;
    }
    const result = OAuthProtectedResourceMetadataSchema.safeParse(
      await response.json().catch(() => null),
    );
    if (!result.success) break;
    const { resource, authorization_servers: issuers } = result.data;
    if (
      expected &&
      (resource !== url ||
        issuers?.length !== 1 ||
        issuers[0] !== expected.issuer)
    )
      throw Error(
        "The gateway advertised an unexpected OAuth issuer or MCP resource.",
      );
    if (
      !URL.canParse(resource) ||
      new URL(resource).username ||
      new URL(resource).password ||
      new URL(resource).hash ||
      !checkResourceAllowed({
        requestedResource: url,
        configuredResource: resource,
      })
    )
      throw Error(
        "OAuth resource does not match the public MCP URL. In --env-file set the server's public origin variable to the literal ${MCP_BOX_ORIGIN}.",
      );
    if (!issuers?.length) break;
    for (const raw of new Set(issuers)) {
      if (!URL.canParse(raw)) throw Error("Invalid OAuth issuer");
      const issuer = new URL(raw);
      if (
        issuer.protocol !== "https:" ||
        issuer.username ||
        issuer.password ||
        issuer.search ||
        issuer.hash
      )
        throw Error(
          "Expected an HTTPS OAuth issuer without credentials, query or fragment.",
        );
      if (issuer.origin === origin) await verifyLocalIssuer(raw, origin);
    }
    return result.data;
  }
  throw Error(
    "The dashboard cannot complete OAuth discovery. Static tokens alone are unsupported. Provide standard protected resource metadata.",
  );
}

// Verify the public discovery path as a real client would. The gateway only
// exposes issuer metadata that it validated at startup.
async function verifyLocalIssuer(issuer: string, origin: string) {
  for (const { url } of buildDiscoveryUrls(issuer)) {
    if (url.origin !== origin) throw Error("Unexpected OAuth discovery origin");
    const response = await fetch(url.href, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
      headers: { Accept: "application/json" },
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 404) continue;
      break;
    }
    const meta = await response.json().catch(() => null);
    if (
      meta?.issuer !== issuer ||
      !meta?.authorization_endpoint ||
      !meta?.token_endpoint
    )
      throw Error(
        "The OAuth issuer or endpoints do not match the advertised authorization server.",
      );
    return;
  }
  throw Error(
    "Cannot discover the OAuth issuer on the Box. Use --server-auth with standard OAuth or OpenID metadata.",
  );
}

const MAX_TOOL_PAGES = 1000;
export async function discover(endpoint: Endpoint) {
  const client = new Client({ name: "mcp-box", version });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: headers(endpoint), redirect: "error" },
  });
  const signal = AbortSignal.timeout(120000);
  const started = Date.now();
  try {
    await client.connect(transport, { timeout: 120000, signal });
    const seen = new Set<string>();
    const tools = new Map<string, Tool>();
    let cursor: string | undefined;
    if (client.getServerCapabilities()?.tools) {
      do {
        const result = await client.listTools(cursor ? { cursor } : undefined, {
          signal,
          timeout: 90000,
        });
        for (const tool of result.tools) tools.set(tool.name, tool);
        cursor = result.nextCursor;
        if (
          cursor !== undefined &&
          (!cursor || seen.has(cursor) || seen.size >= MAX_TOOL_PAGES - 1)
        )
          throw Error("Invalid tool pagination");
        if (cursor) seen.add(cursor);
      } while (cursor);
    }
    return {
      server: client.getServerVersion(),
      tools: [...tools.values()],
      elapsedMs: Date.now() - started,
    };
  } catch (error) {
    if (
      endpoint.token &&
      error instanceof StreamableHTTPError &&
      error.code === 401
    ) {
      if (endpoint.auth === "server")
        throw Error(
          "The MCP server rejected the sign-in. Check your access and retry.",
        );
      throw Error(
        "MCP returned 401. Check the Box URL token. If this native HTTP server enforces its own authentication, deploy with --server-auth.",
      );
    }
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}
export function connectClaude(
  name: string,
  endpoint: Endpoint,
  scope: "local" | "user",
) {
  const input = {
    type: "http",
    url: endpoint.url,
    ...(endpoint.token ? { headers: headers(endpoint) } : {}),
  };
  // Keep credentials out of argv and never pass the Upstash account key to Claude.
  const env = { ...process.env };
  for (const key of [
    "UPSTASH_BOX_API_KEY",
    "UPSTASH_API_KEY",
    "MCP_BOX_TOKEN",
    "WORKOS_API_KEY",
    "CLERK_SECRET_KEY",
    "RESEND_API_KEY",
    "UPSTASH_REDIS_REST_TOKEN",
  ])
    delete env[key];
  const r = spawnSync(
    "claude",
    ["mcp", "add-json", "--scope", scope, name, "-"],
    {
      env,
      input: JSON.stringify(input),
      timeout: 30000,
      encoding: "utf8",
    },
  );
  if (r.error || r.status !== 0)
    throw Error(
      "Claude Code registration failed. Check that claude supports add-json via stdin and that the server name is unused.",
    );
  return { name, client: "claude", scope, url: endpoint.url };
}
