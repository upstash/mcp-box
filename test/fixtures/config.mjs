// Only Box and the URL routing are simulated. Exercise the real dashboard,
// including its Redis owner/session scripts and HTTP guards, on loopback.
import assert from "node:assert/strict";
import { Box } from "@upstash/box";

const box = {
  id: "box_demo",
  name: "mcp-box-demo",
  labels: ["mcp-box", "mcp-v1"],
  status: "running",
};
Box.list = async () => [box];
Box.get = async (id) => {
  assert.equal(id, box.id);
  return {
    listPublicURLs: async () => ({
      publicURLs: [
        {
          url: "https://admin.invalid",
          created_at: 123,
          basic_auth: false,
        },
      ],
    }),
  };
};
const request = globalThis.fetch;
globalThis.fetch = async (target, options) => {
  const url = new URL(target);
  const headers = new Headers(options.headers);
  if (
    process.env.TEST_ACCOUNT &&
    ["https://api.upstash.com", "https://us-east-1.box.upstash.com"].includes(
      url.origin,
    )
  ) {
    assert.equal(headers.get("authorization"), "Bearer account-fixture");
    assert.equal(headers.get("x-box-api-key"), null);
    assert.equal(headers.get("cookie"), null);
    const mode = process.env.TEST_MODE;
    switch (url.pathname) {
      case "/v2/account/oauth/token-info":
        if (mode === "removed") return new Response(null, { status: 403 });
        return Response.json(JSON.parse(process.env.TEST_ACCOUNT));
      case "/v2/teams":
        if (mode === "names-unavailable")
          return new Response(null, { status: 503 });
        return Response.json([
          { team_id: "other", team_name: "Other account" },
          {
            team_id: "team1",
            team_name: "Acme | Engineering",
            member_role: "owner",
            member_email: "private@example.com",
          },
        ]);
      case "/v2/box":
        if (mode === "empty") return Response.json([]);
        if (mode === "duplicate")
          return Response.json([box, { ...box, id: "box_other" }]);
        return Response.json(
          mode === "multiple"
            ? [box, { ...box, id: "box_other", name: "mcp-box-other" }]
            : [box],
        );
      case "/v2/box/box_demo":
        return Response.json(box);
      case "/v2/box/box_demo/files/read":
        assert.equal(
          url.searchParams.get("path"),
          "/workspace/home/.mcp-box/dashboard.json",
        );
        if (mode === "malformed")
          return Response.json({ content: "private-data" });
        return Response.json({
          content: JSON.stringify({
            admin:
              mode === "wrong-host"
                ? "https://elsewhere.invalid"
                : "https://admin.invalid",
            deploymentId: "dep_" + "1".repeat(32),
            sessionId: (mode === "rotated" ? "b" : "a").repeat(32),
            redisId: mode === "manual" ? undefined : "db-test",
            redis: { url: "https://fixture.upstash.io" },
          }),
        });
      case "/v2/box/box_demo/preview":
        return Response.json({
          previews: [
            {
              port: 39781,
              url: "https://admin.invalid",
              created_at: mode === "changed" ? 125 : 123,
              basic_auth: false,
              bearer_token: false,
            },
          ],
        });
      case "/v2/redis/database/db-test":
        return Response.json({
          database_id: "db-test",
          state: "active",
          endpoint:
            mode === "wrong-db" ? "other.upstash.io" : "fixture.upstash.io",
          rest_token: "redis-fixture",
        });
      default:
        assert.fail("Unexpected management request");
    }
  }
  assert.equal(options.redirect, "error");
  const redis = url.origin === "https://fixture.upstash.io";
  if (redis) {
    assert.equal(headers.get("authorization"), "Bearer redis-fixture");
    assert.equal(headers.get("cookie"), null);
  } else {
    assert.equal(url.origin, "https://admin.invalid");
    assert.ok(url.pathname.startsWith("/api/"));
    assert.match(headers.get("cookie"), /^__Host-mcpbox=[\w-]{43}$/);
    assert.equal(headers.get("authorization"), null);
  }
  const base = redis ? process.env.TEST_REDIS : process.env.TEST_DASHBOARD;
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  return request(new URL(url.pathname, base), options);
};
