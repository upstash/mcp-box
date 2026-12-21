// Preloaded only in the CLI regression tests. No SDK or MCP request leaves
// the process. A trace lets tests check rollback order even after SIGINT.
import { Box } from "@upstash/box";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const mode = process.env.FIXTURE_MODE;
const oauth = mode.startsWith("oauth");
const bearer = !oauth && mode !== "public";
const trace = (entry) =>
  appendFileSync(join(process.env.MCP_BOX_HOME, "trace"), entry + "\n");
const url = "https://abc123.example.invalid";
const alternate = "https://provider.example.invalid";
const admin = "https://admin.example.invalid";
const token = "fixture-preview-token";
const id = "box_123";
let created;
let lookups = 0;
let workosReady = false;

async function interrupt(signal) {
  process.kill(process.pid, signal);
  await delay(5000);
  throw Error("The CLI never interrupted its pending operation");
}

const box = {
  id,
  exec: {
    async command(cmd) {
      if (mode === "log-secrets" && cmd.startsWith("tail -n "))
        return {
          exitCode: 0,
          stdout: [
            "starting " + token,
            "Cookie: session=private-value; csrf=private-csrf",
            "Authorization: Basic private-auth",
            "redis://user:private-pass@localhost",
            "listening on 3001\n",
          ].join("\n"),
        };
      if (mode === "oauth-cross" && cmd.endsWith("gateway.py --check-redis"))
        trace("unexpected policy initialization");
      if (cmd.endsWith("gateway.py --check-mcp")) {
        trace("check private MCP");
        return mode === "oauth-provider-fail"
          ? { exitCode: 1, stderr: "Cannot verify provider discovery" }
          : {
              exitCode: 0,
              stdout: JSON.stringify({
                tools: 2,
                clientRegistration: mode !== "oauth-provider-no-clients",
              }),
            };
      }
      if (mode === "during-build" && cmd.endsWith("/build.sh"))
        return interrupt("SIGTERM");
      if (mode === "build-secrets" && cmd.endsWith("/build.sh"))
        return {
          exitCode: 3,
          stderr:
            "Cookie: " +
            "a".repeat(800) +
            "private-tail\n" +
            "-----BEGIN RSA PRIVATE KEY-----\nprivate-block\n-----END RSA PRIVATE KEY-----\n" +
            "build failed for provider-value",
        };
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
  files: {
    async write({ path, content }) {
      if (
        mode === "oauth-issuer" &&
        path.endsWith("/environment.json") &&
        JSON.parse(content).SERVICE_ORIGIN !== "${MCP_BOX_ORIGIN}"
      )
        throw Error("The public origin was not mapped to the server setting");
      if (
        mode.startsWith("oauth-provider") &&
        path.endsWith("/deployment.json")
      ) {
        const plan = JSON.parse(content);
        if (
          plan.auth !== "oauth" ||
          plan.oauth.issuer !== "https://login.example.invalid" ||
          plan.oauth.organization !== "org_test"
        )
          throw Error("Invalid provider plan");
      }
      if (
        content.includes("never-upload-this") ||
        content.includes("offline-fixture-key") ||
        /re_fixtureonly|owner@example.com|mail@example.com|sk_localonly/.test(
          content,
        )
      )
        throw Error("Management secret was uploaded");
      if (
        path.endsWith("/dashboard.json") &&
        JSON.stringify(JSON.parse(content).redis) !==
          JSON.stringify({ url: "https://fixture.upstash.io" })
      )
        throw Error("Dashboard config must only contain the Redis URL");
    },
  },
  async getPublicURL(port) {
    if (port === 39783) return { url: alternate };
    if (port === 39781) return { url: admin };
    if (!bearer) return { url };
    return { url, token };
  },
  async listPublicURLs() {
    if (mode !== "schema")
      return {
        publicURLs: [
          { port: 39780, url, bearer_token: bearer, created_at: 123 },
          ...(mode.startsWith("setup-")
            ? [
                {
                  port: 39783,
                  url: alternate,
                  basic_auth: false,
                  created_at: 125,
                },
              ]
            : []),
          { port: 39781, url: admin, basic_auth: false, created_at: 123 },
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
  if (mode === "oauth-provider-retry" || mode === "dashboard-link")
    return [
      {
        name: "mcp-box-demo1",
        id,
        status: "running",
        labels: ["mcp-box", "mcp-v1", "port-39780", "custom-path"],
      },
    ];
  if (mode === "schema" || mode === "log-secrets")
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
Box.create = async ({ name, labels, attachHeaders }) => {
  if (JSON.stringify(attachHeaders).includes("sk_localonly"))
    throw Error("Provider key in Box header rules");
  if (
    attachHeaders?.["fixture.upstash.io"]?.Authorization !==
    "Bearer never-upload-this"
  )
    throw Error("Missing Redis injection");
  if (Object.keys(attachHeaders).length !== 1)
    throw Error("Unexpected injected credentials");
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
  if (mode === "account-choice") {
    if (
      new URL(endpoint).origin !== "https://us-east-1.box.upstash.com" ||
      new Headers(options.headers).get("authorization") !== "Bearer browser"
    )
      throw Error("wrong account");
    trace("browser lookup");
    return Response.json([
      {
        id: "another",
        name: "mcp-box-demo1",
        labels: ["mcp-box", "mcp-v1"],
        status: "running",
      },
    ]);
  }
  if (new URL(endpoint).origin === "https://api.workos.com") {
    if (
      options.headers.Authorization !== "Bearer sk_localonly" ||
      options.redirect !== "error" ||
      new URL(endpoint).pathname !== "/user_management/authkit_oauth_resources"
    )
      throw Error("Invalid provider access");
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      trace("register " + body.uri);
      if (options.body !== JSON.stringify({ uri: url + "/rpc" }))
        throw Error("Wrong registration");
      if (mode === "oauth-provider-denied")
        return new Response("do-not-report sk_localonly", { status: 403 });
      workosReady = true;
      return Response.json({ uri: body.uri });
    }
    return Response.json({
      data: workosReady ? [{ uri: url + "/rpc" }] : [],
      list_metadata: { after: null },
    });
  }
  if (new URL(endpoint).origin === "https://fixture.upstash.io") {
    const payload = JSON.parse(options.body);
    if (options.headers.Authorization !== "Bearer never-upload-this")
      throw Error("Missing Redis access");
    if (payload[0] === "DBSIZE") return Response.json({ result: 0 });
    if (payload[0] === "SET") return Response.json({ result: "OK" });
    if (payload[0] === "EVAL") return Response.json({ result: 1 });
    if (mode === "oauth-cross" && payload[0] === "HSETNX")
      trace("unexpected owner initialization");
    if (
      payload[0] !== "HSETNX" ||
      payload[1] !== "mcp-box:{box_123}:owner" ||
      payload[2] !== "owner" ||
      !/^[0-9a-f]{64}$/.test(payload[3])
    )
      throw Error("Invalid owner record");
    return Response.json({ result: 1 });
  }
  if (new URL(endpoint).origin === alternate) {
    if (options.headers.Authorization)
      throw Error("Credential sent to dormant URL");
    return new Response(null, { status: mode === "setup-open" ? 200 : 404 });
  }
  if (new URL(endpoint).origin === admin) {
    if (new URL(endpoint).pathname === "/api/overview")
      return new Response(null, { status: 401 });
    return new Response('<main id="signin"></main>');
  }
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
        mode === "oauth-provider-clerk"
          ? url + "/mcp"
          : mode === "oauth-origin"
            ? url
            : mode === "oauth-other-host"
              ? "https://other.invalid/rpc"
              : mode === "oauth-wrong-resource"
                ? url + "/wrong"
                : url + "/rpc",
      authorization_servers: [
        mode === "oauth-provider-mismatch"
          ? "https://other.invalid"
          : ["oauth-self", "oauth-wrong-issuer"].includes(mode)
            ? url
            : "https://login.example.invalid",
      ],
    });
  }
  if (options.method === "GET") return new Response(null, { status: 401 });
  if (mode.startsWith("setup-")) trace("attempted discovery");
  if (mode === "nested-auth") return new Response(null, { status: 401 });
  if (mode === "oauth-open" || mode === "oauth-provider-open")
    return new Response(null, { status: 200 });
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
  if (!["success", "schema", "public"].includes(mode))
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
