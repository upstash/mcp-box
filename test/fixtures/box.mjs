// Preloaded only in the CLI regression tests. No SDK or MCP request leaves
// the process. A trace lets tests check rollback order even after SIGINT.
import { Box } from "@upstash/box";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const mode = process.env.FIXTURE_MODE;
const oauth = mode.startsWith("oauth");
const trace = (entry) =>
  appendFileSync(join(process.env.MCP_BOX_HOME, "trace"), entry + "\n");
const url = "https://abc123.example.invalid";
const admin = "https://admin.example.invalid";
const token = "fixture-preview-token";
const id = "box_123";
let created;
let lookups = 0;

async function interrupt(signal) {
  process.kill(process.pid, signal);
  await delay(5000);
  throw Error("The CLI never interrupted its pending operation");
}

const box = {
  id,
  exec: {
    async command(cmd) {
      if (mode === "during-build" && cmd.endsWith("/build.sh"))
        return interrupt("SIGTERM");
      if (cmd.startsWith("log=")) {
        trace("tail");
        if (mode === "log-error") throw Error("tail failed");
        if (mode === "startup-error")
          return {
            exitCode: 0,
            stdout: [
              "Starting subprocess",
              "AttributeError: missing list_resources",
              "p4ss provider-value Bearer generated-auth",
              token,
              "Traceback (most recent call last):",
              ...Array.from({ length: 70 }, (_, i) => "stack frame " + i),
              "RuntimeError: MCP server exited during startup",
            ].join("\n"),
          };
        return {
          exitCode: 0,
          stdout:
            "wrong endpoint 401\nBearer generated-auth\n" +
            "Credentials p4ss provider-value " +
            token +
            "\n",
        };
      }
      return { exitCode: 0, stdout: "" };
    },
  },
  files: { async write() {} },
  async getPublicURL(port) {
    if (port === 39781)
      return { url: admin, username: "user", password: "fixture" };
    if (oauth) return { url };
    return { url, token };
  },
  async listPublicURLs() {
    if (oauth)
      return {
        publicURLs: [
          { port: 39780, url, bearer_token: false, created_at: 123 },
          { port: 39781, url: admin, basic_auth: true, created_at: 123 },
        ],
      };
    return {
      publicURLs: [{ port: 3000, url, bearer_token: true, created_at: 123 }],
    };
  },
  async setInitCommand() {},
  async delete() {
    trace("delete " + id);
  },
};

Box.list = async ({ label }) => {
  if (mode === "schema")
    return [
      {
        name: "mcp-box-demo",
        id,
        status: "running",
        labels: ["port-3000", "mcp-box", "mcp-v1"],
      },
    ];
  if (!created) return [];
  trace("lookup " + label);
  if (mode === "late" && lookups++ === 0) return [];
  const other = { ...created, id: "other", labels: ["mcp-box", "mcp-v1"] };
  if (mode === "ambiguous") return [created, { ...created, id: "duplicate" }];
  return [
    other,
    { ...created, id: "wrong-name", name: "mcp-box-other" },
    created,
  ];
};
Box.create = async ({ name, labels }) => {
  created = { id, name, labels, status: "creating" };
  trace("create " + JSON.stringify(labels));
  if (mode === "during-create") return interrupt("SIGINT");
  if (mode === "create-error" || mode === "ambiguous" || mode === "late")
    throw Error("Box creation timed out");
  return box;
};
Box.get = async (target) => {
  trace("get " + target);
  if (target !== id) throw Error("Unexpected Box ID");
  return box;
};

globalThis.fetch = async (endpoint, options) => {
  if (oauth && new URL(endpoint).origin === admin)
    return options.headers.Authorization
      ? Response.json({ tools: [] })
      : new Response(null, { status: 401 });
  if (new URL(endpoint).origin !== url)
    throw Error("Unexpected network request");
  if (options.method === "GET" && oauth) {
    const path = new URL(endpoint).pathname;
    if (options.headers.Authorization || options.redirect !== "manual")
      throw Error("Expected isolated metadata lookup");
    if (mode === "oauth-root" && path.endsWith("/rpc"))
      return new Response(null, { status: 404 });
    if (path === "/.well-known/oauth-authorization-server")
      return Response.json({
        issuer:
          mode === "oauth-wrong-issuer" ? "https://mismatch.invalid" : url,
        authorization_endpoint: url + "/authorize",
        token_endpoint: url + "/token",
      });
    if (path !== "/.well-known/oauth-protected-resource")
      throw Error("Unexpected metadata path");
    if (mode === "oauth-redirect")
      return Response.redirect("https://unexpected.invalid/");
    if (mode === "oauth") return new Response(null, { status: 404 });
    return Response.json({
      resource:
        mode === "oauth-origin"
          ? url
          : mode === "oauth-other-host"
            ? "https://other.invalid/rpc"
            : mode === "oauth-wrong-resource"
              ? url + "/wrong"
              : url + "/rpc",
      authorization_servers: [
        ["oauth-self", "oauth-wrong-issuer"].includes(mode)
          ? url
          : "https://login.example.invalid",
      ],
    });
  }
  if (options.method === "GET") return new Response(null, { status: 401 });
  if (mode === "nested-auth") return new Response(null, { status: 401 });
  if (mode === "oauth-open") return new Response(null, { status: 200 });
  if (oauth)
    return new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate":
          mode === "oauth-root"
            ? "Bearer"
            : mode === "oauth-cross"
              ? 'Bearer resource_metadata="https://other.invalid/.well-known/oauth-protected-resource"'
              : 'Bearer resource_metadata="https://abc123.example.invalid/.well-known/oauth-protected-resource"',
      },
    });
  if (mode !== "success" && mode !== "schema")
    return new Response("No such route", { status: 404 });
  const request = JSON.parse(options.body);
  if (request.id === undefined) return new Response(null, { status: 202 });
  if (request.method === "tools/list")
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        tools: [
          {
            name: "lookup",
            inputSchema: {
              type: "object",
              properties: {
                token: { type: "string" },
                password: { type: "string" },
                api_key: { type: "string" },
              },
            },
          },
        ],
      },
    });
  return Response.json({
    jsonrpc: "2.0",
    id: request.id,
    result: {
      protocolVersion: request.params.protocolVersion,
      capabilities: mode === "schema" ? { tools: {} } : {},
      serverInfo: {
        name: "fixture",
        version: "1.2.3",
        title: "sample provider-value",
      },
    },
  });
};
