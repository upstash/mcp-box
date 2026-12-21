import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { discoverWithLogin } from "../dist/tool-login.js";

const server = "https://mcp.example.com/mcp";
const resource =
  "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";
const issuer = "https://clerk.upstash.com";
const browser = globalThis.fetch;
const json = (obj) => Response.json(obj);

test(
  "interrupting the browser wait cancels the MCP login promptly",
  { timeout: 3000 },
  async (t) => {
    const mock = issuerMock(t);
    const control = new AbortController();
    await assert.rejects(
      discoverWithLogin(
        server,
        () => control.abort(),
        undefined,
        control.signal,
      ),
      /sign-in canceled/,
    );
    assert.ok(!mock.requests.includes(issuer + "/token"));
  },
);

function issuerMock(t, scenario) {
  const requests = [];
  let challenge, callback;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const bearer = headers.get("authorization");
    requests.push(url.href);
    if (url.href === server) {
      if (!bearer)
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${resource}"`,
          },
        });
      assert.equal(bearer, "Bearer fixture-mcp-access");
      if (init.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params = {} } = JSON.parse(init.body);
      if (method === "notifications/initialized")
        return new Response(null, { status: 202 });
      assert.ok(["initialize", "tools/list"].includes(method));
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "catalog", version: "1" },
            }
          : {
              tools: [
                {
                  name: params.cursor ? "second" : "first",
                  inputSchema: { type: "object" },
                },
              ],
              ...(!params.cursor ? { nextCursor: "next" } : {}),
            };
      return json({ jsonrpc: "2.0", id, result });
    }
    assert.equal(bearer, null);
    if (url.href === resource)
      return json({
        resource: server,
        authorization_servers: [
          scenario === "other" ? "https://untrusted.invalid" : issuer,
        ],
        scopes_supported: ["openid", "email", "profile", "offline_access"],
      });
    assert.equal(url.origin, issuer);
    assert.equal(init.redirect, "error");
    if (url.pathname.startsWith("/.well-known/")) {
      return json({
        issuer: scenario === "mismatch" ? "https://different.invalid" : issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint:
          scenario === "foreign"
            ? "https://untrusted.invalid/token"
            : issuer + "/token",
        registration_endpoint:
          scenario === "pre-registered" ? undefined : issuer + "/register",
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/register") {
      const registration = JSON.parse(init.body);
      assert.deepEqual(registration.grant_types, ["authorization_code"]);
      assert.equal(registration.token_endpoint_auth_method, "none");
      assert.doesNotMatch(init.body, /offline_access/);
      return json({ ...registration, client_id: "fixture-client" });
    }
    assert.equal(url.pathname, "/token");
    const body = new URLSearchParams(init.body);
    assert.equal(body.get("code"), "test-code");
    assert.equal(body.get("resource"), server);
    assert.equal(
      createHash("sha256")
        .update(body.get("code_verifier"))
        .digest("base64url"),
      challenge,
    );
    return json({
      token_type: "Bearer",
      access_token: "fixture-mcp-access",
      expires_in: 60,
    });
  });
  function visit(href) {
    const url = new URL(href);
    assert.equal(url.origin, issuer);
    assert.equal(url.searchParams.get("scope"), "openid email profile");
    challenge = url.searchParams.get("code_challenge");
    const dest = new URL(url.searchParams.get("redirect_uri"));
    assert.equal(dest.hostname, "127.0.0.1");
    dest.searchParams.set("state", url.searchParams.get("state"));
    if (scenario === "denied") dest.searchParams.set("error", "access_denied");
    else dest.searchParams.set("code", "test-code");
    callback = browser(dest);
  }
  return { visit, requests, status: async () => (await callback).status };
}

test(
  "tool login isolates the MCP grant, uses PKCE and lists all pages without calling tools",
  { timeout: 10000 },
  async (t) => {
    const mock = issuerMock(t);
    const catalog = await discoverWithLogin(server, mock.visit);
    assert.deepEqual(
      catalog.tools.map((t) => t.name),
      ["first", "second"],
    );
    assert.equal(await mock.status(), 200);
  },
);
test(
  "tool login handles consent denial without sending a token request",
  { timeout: 10000 },
  async (t) => {
    const mock = issuerMock(t, "denied");
    await assert.rejects(discoverWithLogin(server, mock.visit), /not approved/);
    assert.equal(await mock.status(), 400);
    assert.ok(!mock.requests.includes(issuer + "/token"));
  },
);
for (const scenario of [
  "other",
  "mismatch",
  "pre-registered",
  "foreign",
  "wrong pin",
]) {
  test("tool login stops before registration / " + scenario, async (t) => {
    const mock = issuerMock(t, scenario);
    await assert.rejects(
      discoverWithLogin(
        server,
        () => assert.fail("Unexpected browser"),
        scenario === "wrong pin" ? "https://other.invalid" : undefined,
      ),
      /issuer|registration/,
    );
    assert.ok(
      !mock.requests.some(
        (u) =>
          u.endsWith("/register") ||
          u.includes("untrusted.invalid") ||
          u.endsWith("/token"),
      ),
    );
  });
}
