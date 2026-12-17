import test from "node:test";
import assert from "node:assert/strict";
import { plan } from "../dist/plan.js";
import { setup, launchScript } from "../dist/launcher.js";
import {
  redisConfig,
  provisionDashboard,
  installDashboard,
} from "../dist/dashboard.js";
import { withTemp } from "../dist/source.js";
import { dashboardAccess, resolveEndpoint } from "../dist/boxes.js";
import { save } from "../dist/access.js";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const resolve = (opts) => plan(undefined, ["node", "example.js"], opts, ".");

test("dashboard is opt-in, preserves launch commands and uses distinct ports", async () => {
  const defaults = await resolve({});
  assert(!defaults.summary.dashboard);
  assert.doesNotMatch(setup(defaults), /aiohttp/);
  assert.doesNotMatch(launchScript(defaults, "host"), /gateway.py/);
  for (const port of ["3000", "39780", "39781", "39782"]) {
    const p = await resolve({ dashboard: true, rateLimit: "60", port });
    const d = p.summary.dashboard;
    assert.equal(new Set([d.adminPort, d.gatewayPort, p.summary.port]).size, 3);
    assert.equal(d.rateLimit, 60);
    assert.deepEqual(p.launch, defaults.launch);
    assert.match(
      launchScript(p, "host"),
      /gateway\.py .*mcp-proxy .*--host 127\.0\.0\.1/,
    );
  }
  const native = await resolve({ dashboard: true, path: "/rpc", port: "4040" });
  assert.match(launchScript(native, "host"), /gateway\.py 'node' 'example.js'/);
  assert.match(launchScript(native, "host"), /PORT=4040 HOST=0.0.0.0/);
});

test("server authentication selects native HTTP explicitly and leaves Box authentication as the default", async () => {
  const { summary } = await resolve({ dashboard: true, serverAuth: true });
  assert.equal(summary.transport, "http");
  assert.equal(summary.auth, "server");
  assert.equal(
    (await resolve({ dashboard: true, transport: "http" })).summary.auth,
    "bearer",
  );
  for (const opts of [{ public: true }, { transport: "stdio" }])
    await assert.rejects(
      resolve({ ...opts, serverAuth: true }),
      /--server-auth/,
    );
  await assert.rejects(
    resolve({
      dashboard: true,
      serverAuth: true,
      path: "/.well-known/oauth-protected-resource",
    }),
    /reserved/,
  );
});

test("invalid rate limits and missing flags fail before provisioning", async () => {
  for (const rateLimit of ["0", "-1", "1.5", "1000000", "12x"])
    await assert.rejects(
      resolve({ dashboard: true, rateLimit }),
      /--rate-limit/,
    );
  await assert.rejects(resolve({ rateLimit: "5" }), /require --dashboard/);
  await assert.rejects(
    resolve({ dashboardRedis: true }),
    /require --dashboard/,
  );
  assert.equal(redisConfig(await resolve({ dashboard: true })), undefined);
});

test("dashboard dry-run previews options and never prints Redis credentials", () => {
  const stdout = execFileSync(
    process.execPath,
    [
      cli,
      "deploy",
      "--json",
      "--dashboard",
      "--rate-limit",
      "42",
      "--dashboard-redis",
      "--dry-run",
      "--",
      "uvx",
      "time",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        UPSTASH_BOX_API_KEY: "",
        UPSTASH_REDIS_REST_URL: "https://secret-host.upstash.io",
        UPSTASH_REDIS_REST_TOKEN: "test-secret",
      },
    },
  );
  assert.doesNotMatch(stdout, /test-secret|secret-host/);
  const p = JSON.parse(stdout);
  assert.equal(p.dashboard.rateLimit, 42);
  assert(p.dashboard.redis);
  assert.equal(p.auth, "bearer");
});

test("dashboard assets are installed independently of the MCP command", async () => {
  const files = new Map();
  await installDashboard(async (k, v) => files.set(k, v), {
    url: "https://example.invalid",
  });
  for (const file of [
    "dashboard.json",
    "gateway.py",
    "discovery.py",
    "oauth_routes.py",
    "dashboard.css",
    "dashboard.js",
    "index.html",
  ])
    assert(files.get(file)?.length > 0);
  assert.equal(files.size, 7);
});

test("dashboard credential disclosure requires a matching password-protected preview", async () => {
  const row = { id: "sample", labels: ["port-39780"] };
  const admin = {
    url: "https://dashboard.invalid",
    port: 39781,
    basic_auth: true,
    created_at: 123,
  };
  const server = {
    url: "https://mcp.invalid",
    port: 39780,
    bearer_token: true,
    created_at: 120,
  };
  const box = {
    async getPublicURL(port, options) {
      assert.equal(port, admin.port);
      assert.deepEqual(options, { basicAuth: true });
      return {
        url: admin.url,
        username: "fixture",
        password: "only-when-requested",
      };
    },
    async listPublicURLs() {
      return { publicURLs: [server, admin] };
    },
  };
  await withTemp(async (dir) => {
    const prior = process.env.MCP_BOX_HOME;
    process.env.MCP_BOX_HOME = dir;
    try {
      const login = await provisionDashboard(box, admin.port);
      await save(row.id, {
        origin: server.url,
        token: "mcp-token",
        createdAt: 120,
        path: "/mcp",
        dashboard: login,
      });
      assert.deepEqual(await dashboardAccess(row, box, false), {
        url: admin.url,
      });
      const endpoint = await resolveEndpoint(row, box, false);
      assert.equal(endpoint.dashboardUrl, admin.url);
      assert(!JSON.stringify(endpoint).includes(login.password));
      assert.equal(
        (await dashboardAccess(row, box, true)).password,
        login.password,
      );
      admin.created_at++;
      await assert.rejects(dashboardAccess(row, box, true), /changed/);
      admin.basic_auth = false;
      await assert.rejects(provisionDashboard(box, admin.port), /protection/);
    } finally {
      if (prior === undefined) delete process.env.MCP_BOX_HOME;
      else process.env.MCP_BOX_HOME = prior;
    }
  });
});

test("extra login routes must be exact, opt-in and separate from MCP and admin paths", async () => {
  const base = { serverAuth: true, dashboard: true, path: "/rpc" };
  for (const route of [
    "/",
    "/rpc",
    "/RPC/",
    "/mcp",
    "/api/policy",
    "/dashboard.js",
    "/admin",
    "/.well-known/foo",
    "//host/path",
    "/login/*",
    "/foo/../mcp",
    "/foo/%2e",
    "/login?x=1",
    "https://example.org/login",
  ]) {
    await assert.rejects(
      resolve({ ...base, allowRoute: [route] }),
      /--allow-route/,
    );
  }
  for (const opts of [{ dashboard: true }, { serverAuth: true }]) {
    await assert.rejects(
      resolve({ ...opts, allowRoute: ["/login"] }),
      /--allow-route/,
    );
  }
  const dry = JSON.parse(
    execFileSync(
      process.execPath,
      [
        cli,
        "deploy",
        "--json",
        "--dry-run",
        "--dashboard",
        "--server-auth",
        "--allow-route",
        "/login",
        "--allow-route",
        "/consent",
        "--",
        "node",
        "server.mjs",
      ],
      { encoding: "utf8" },
    ),
  );
  assert.deepEqual(dry.dashboard.allowRoutes, ["/login", "/consent"]);
});
test("server authentication on another machine uses only non-secret deployment metadata", async () =>
  withTemp(async (dir) => {
    const previous = process.env.MCP_BOX_HOME;
    process.env.MCP_BOX_HOME = dir;
    try {
      for (const path of ["/mcp", "/rpc"]) {
        const row = {
          id: "fixture",
          labels: ["port-39780", path === "/rpc" ? "custom-path" : "http"],
        };
        const box = {
          listPublicURLs: async () => ({
            publicURLs: [
              {
                port: 39780,
                url: "https://mcp.invalid",
                created_at: 123,
                bearer_token: false,
              },
            ],
          }),
          files: {
            read: async (name) => {
              assert.equal(name, "/workspace/home/.mcp-box/deployment.json");
              return JSON.stringify({
                auth: "server",
                path,
                dashboard: { gatewayPort: 39780 },
              });
            },
          },
        };
        const endpoint = await resolveEndpoint(row, box);
        assert.equal(endpoint.auth, "server");
        assert.equal(endpoint.url, "https://mcp.invalid" + path);
        assert.equal(endpoint.hasDashboard, true);
        assert.equal(endpoint.token, undefined);
      }
    } finally {
      if (previous === undefined) delete process.env.MCP_BOX_HOME;
      else process.env.MCP_BOX_HOME = previous;
    }
  }));
