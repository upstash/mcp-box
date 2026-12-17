import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { optionalFile } from "./source.js";

const stored = z.object({
  origin: z.string(),
  path: z.string(),
  token: z.string().optional(),
  createdAt: z.number(),
  source: z.string().optional(),
  commit: z.string().optional(),
  subdir: z.string().optional(),
});
export type Credentials = z.infer<typeof stored>;
export type Endpoint = { url: string; token?: string };
const directory = () => process.env.MCP_BOX_HOME || join(homedir(), ".mcp-box");
function filename(id: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Unexpected Box ID");
  return join(directory(), id + ".json");
}
export async function save(id: string, data: Credentials) {
  await mkdir(directory(), { mode: 0o700, recursive: true });
  const out = filename(id);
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
              clientInfo: { name: "mcp-box-probe", version: "1" },
            },
          }),
          signal: AbortSignal.timeout(90000),
        },
  );
  await r.body?.cancel();
  return {
    status: r.status,
    oauth:
      r.status === 401 &&
      /^Bearer\b/i.test(r.headers.get("www-authenticate") ?? ""),
  };
}
export async function discover(endpoint: Endpoint) {
  const client = new Client({ name: "mcp-box", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: headers(endpoint), redirect: "error" },
  });
  const signal = AbortSignal.timeout(120000);
  const started = Date.now();
  try {
    await client.connect(transport, { timeout: 120000, signal });
    const seen = new Set<string>();
    const tools = [];
    let cursor: string | undefined;
    if (client.getServerCapabilities()?.tools) {
      do {
        const result = await client.listTools(cursor ? { cursor } : undefined, {
          signal,
          timeout: 90000,
        });
        tools.push(...result.tools);
        cursor = result.nextCursor;
        if (cursor && (seen.has(cursor) || seen.size >= 100))
          throw Error("Invalid tool pagination");
        if (cursor) seen.add(cursor);
      } while (cursor);
    }
    return {
      server: client.getServerVersion(),
      tools,
      elapsedMs: Date.now() - started,
    };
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
  const { UPSTASH_BOX_API_KEY: _, MCP_BOX_TOKEN: __, ...env } = process.env;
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
