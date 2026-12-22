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
  assert.equal(options.redirect, "error");
  const headers = new Headers(options.headers);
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
