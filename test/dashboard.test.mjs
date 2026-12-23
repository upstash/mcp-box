import { dashboardLogin } from "./fixtures/dashboard.mjs";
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

test("dashboard is always included, preserves launch commands and uses distinct ports", async () => {
  const defaults = await resolve({});
  assert(defaults.summary.dashboard.redis);
  assert.match(setup(defaults), /aiohttp/);
  assert.match(launchScript(defaults, "host"), /gateway.py/);
  for (const port of ["3000", "39780", "39781", "39782"]) {
    const p = await resolve({ rateLimit: "60", port });
    const d = p.summary.dashboard;
    assert.equal(new Set([d.adminPort, d.gatewayPort, p.summary.port]).size, 3);
    assert.equal(d.rateLimit, 60);
    assert.deepEqual(p.launch, defaults.launch);
    assert.match(
      launchScript(p, "host"),
      /gateway\.py .*mcp-proxy .*--host 127\.0\.0\.1/,
    );
  }
  const native = await resolve({ path: "/rpc", port: "4040" });
  assert.match(launchScript(native, "host"), /gateway\.py 'node' 'example.js'/);
  assert.match(launchScript(native, "host"), /PORT=4040 HOST=127.0.0.1/);
});

test("gateway OAuth validates configuration without forcing a transport or exposing an issuer secret", async () => {
  const opts = {
    oauth: "clerk",
    issuer: "https://Sample.Clerk.accounts.dev/",
    oauthOrg: "org_123",
  };
  const stdio = await resolve(opts);
  assert.equal(stdio.summary.transport, "stdio");
  assert.deepEqual(stdio.summary.oauth, {
    provider: "clerk",
    issuer: "https://sample.clerk.accounts.dev",
    organization: "org_123",
  });
  assert.equal(stdio.summary.auth, "oauth");
  assert.deepEqual(stdio.launch, ["node", "example.js"]);
  assert.match(setup(stdio), /PyJWT\[crypto\]/);
  assert.doesNotMatch(setup(await resolve({})), /PyJWT/);
  assert.equal(
    (await resolve({ ...opts, oauth: "workos", path: "/rpc" })).summary
      .transport,
    "http",
  );
  for (const invalid of [
    { oauth: undefined },
    { oauth: "unknown" },
    { issuer: undefined },
    { oauthOrg: "invalid" },
    { public: true },
    { serverAuth: true },
    { allowRoute: ["/login"] },
    { path: "/.well-known/oauth-protected-resource" },
    ...[
      "http://a.dev",
      "https://user:password@a.dev",
      "https://a.dev?q",
      "https://a.dev/endpoint",
      "https://127.0.0.1",
      "https://localhost",
      "https://a.dev:80",
      "https://a.dev#frag",
      "https://a.dev\\b",
    ].map((issuer) => ({ issuer })),
  ])
    await assert.rejects(
      resolve({ ...opts, ...invalid }),
      /--oauth|--issuer|--allow-route|reserved/,
    );
});

test("server authentication selects native HTTP explicitly and leaves Box authentication as the default", async () => {
  const { summary } = await resolve({ serverAuth: true });
  assert.equal(summary.transport, "http");
  assert.equal(summary.auth, "server");
  assert.equal((await resolve({ transport: "http" })).summary.auth, "bearer");
  for (const opts of [{ public: true }, { transport: "stdio" }])
    await assert.rejects(
      resolve({ ...opts, serverAuth: true }),
      /--server-auth/,
    );
  await assert.rejects(
    resolve({
      serverAuth: true,
      path: "/.well-known/oauth-protected-resource",
    }),
    /reserved/,
  );
});

test("invalid rate limits and missing flags fail before provisioning", async () => {
  for (const rateLimit of ["0", "-1", "1.5", "1000000", "12x"])
    await assert.rejects(resolve({ rateLimit }), /--rate-limit/);
  assert.equal(
    (await resolve({ rateLimit: "5" })).summary.dashboard.rateLimit,
    5,
  );
  await assert.rejects(
    resolve({ rateLimits: false, rateLimit: "5" }),
    /conflicts/,
  );
  await assert.rejects(
    resolve({ toolControls: false, disableTool: ["read"] }),
    /conflicts/,
  );
  await assert.rejects(
    resolve({ redisDb: "db", createRedis: true }),
    /Choose one/,
  );
  assert.throws(
    () => redisConfig("https://fixture.upstash.io.evil.example", "key"),
    /REST_URL/,
  );
});

test("dashboard dry-run previews options and never prints Redis credentials", () => {
  const stdout = execFileSync(
    process.execPath,
    [
      cli,
      "deploy",
      "--json",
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
    redisId: "db-test",
    deploymentId: "dep_" + "1".repeat(32),
    sessionId: "2".repeat(32),
    admin: "https://admin.example.invalid",
    url: "https://example.invalid",
    redis: redisConfig("https://fixture.upstash.io", "never-upload-this"),
  });
  for (const file of [
    "dashboard.json",
    "gateway.py",
    "log_filter.py",
    "runtime.py",
    "dashboard_auth.py",
    "signin.html",
    "signin.js",
    "docs.html",
    "docs.js",
    "redis_state.py",
    "discovery.py",
    "oauth_routes.py",
    "provider_auth.py",
    "dashboard.css",
    "dashboard.js",
    "index.html",
  ])
    assert(files.get(file)?.length > 0);
  assert.equal(files.size, 16);
  assert.equal(JSON.parse(files.get("dashboard.json")).redisId, "db-test");
  assert.doesNotMatch(
    files.get("dashboard.json"),
    /never-upload-this|attachHeaders/,
  );
});

test("dashboard and docs use the verified dashboard origin", async () => {
  const row = { id: "sample", labels: ["port-39780"] };
  const admin = {
    url: "https://dashboard.invalid",
    port: 39781,
    basic_auth: false,
    bearer_token: false,
    created_at: 123,
  };
  const server = {
    url: "https://mcp.invalid",
    port: 39780,
    bearer_token: true,
    created_at: 120,
  };
  const box = {
    async getPublicURL(port) {
      assert.equal(port, admin.port);
      return { url: admin.url };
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
      assert.equal(login.auth, "cli");
      await save(row.id, {
        origin: server.url,
        token: "mcp-token",
        createdAt: 120,
        path: "/mcp",
        dashboard: { ...dashboardLogin, ...login, upstashAuth: "oauth" },
      });
      assert.deepEqual(await dashboardAccess(login, box), { url: admin.url });
      const endpoint = await resolveEndpoint(row, box, false);
      assert.equal(endpoint.dashboardUrl, admin.url);
      assert.equal(endpoint.docsUrl, admin.url + "/docs");
      for (const key of ["basic_auth", "bearer_token"]) {
        admin[key] = true;
        await assert.rejects(
          provisionDashboard(box, admin.port),
          /sign-in URL/,
        );
        await assert.rejects(dashboardAccess(login, box), /changed/);
        assert.equal((await resolveEndpoint(row, box)).docsUrl, undefined);
        admin[key] = false;
      }
      admin.created_at++;
      await assert.rejects(dashboardAccess(login, box), /changed/);
    } finally {
      if (prior === undefined) delete process.env.MCP_BOX_HOME;
      else process.env.MCP_BOX_HOME = prior;
    }
  });
});

test("extra login routes must be exact, opt-in and separate from MCP and admin paths", async () => {
  const base = { serverAuth: true, path: "/rpc" };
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
  for (const opts of [{}]) {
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
        assert.equal(endpoint.token, undefined);
        const oauth = {
          provider: "workos",
          issuer: "https://team.authkit.app",
        };
        box.files.read = async () =>
          JSON.stringify({ path, auth: "oauth", oauth, dashboard: {} });
        const other = await resolveEndpoint(row, box);
        assert.equal(other.auth, "oauth");
        assert.deepEqual(other.oauth, oauth);
        assert.equal(other.token, undefined);
        box.files.read = async () => JSON.stringify({ path, auth: "oauth" });
        await assert.rejects(resolveEndpoint(row, box));
      }
    } finally {
      if (previous === undefined) delete process.env.MCP_BOX_HOME;
      else process.env.MCP_BOX_HOME = previous;
    }
  }));

test("dashboard OAuth resolution follows the verified preview and never forwards the Box token", async (t) =>
  withTemp(async (dir) => {
    const previous = process.env;
    process.env = {
      ...previous,
      MCP_BOX_HOME: dir,
      MCP_BOX_TOKEN: "original-token",
    };
    t.after(() => {
      process.env = previous;
    });
    const original = {
      port: 39780,
      url: "https://private.invalid",
      created_at: 123,
      bearer_token: true,
    };
    const provider = {
      port: 39783,
      url: "https://auth.invalid",
      created_at: 456,
      bearer_token: false,
    };
    const oauth = {
      provider: "clerk",
      issuer: "https://sample.clerk.accounts.dev",
    };
    const row = { id: "fixture", labels: ["port-39780", "stdio"] };
    const meta = {
      path: "/mcp",
      auth: "oauth",
      oauth,
      dashboard: { oauthPort: provider.port },
    };
    const box = {
      listPublicURLs: async () => ({ publicURLs: [original, provider] }),
      files: {
        read: async (file) => {
          assert.equal(file, "/workspace/home/.mcp-box/deployment.json");
          return JSON.stringify(meta);
        },
      },
    };
    for (const local of [false, true]) {
      if (local)
        await save(row.id, {
          origin: original.url,
          path: meta.path,
          createdAt: original.created_at,
          token: "local-credential",
          dashboard: dashboardLogin,
          alternate: {
            port: provider.port,
            origin: provider.url,
            createdAt: provider.created_at,
          },
        });
      const endpoint = await resolveEndpoint(row, box);
      assert.equal(endpoint.url, provider.url + "/mcp");
      assert.equal(endpoint.auth, "oauth");
      assert.equal(endpoint.token, undefined);
      assert.deepEqual(endpoint.oauth, oauth);
    }
    provider.created_at++;
    await assert.rejects(resolveEndpoint(row, box), /OAuth URL changed/);
    meta.auth = "bearer";
    const restored = await resolveEndpoint(row, box);
    assert.equal(restored.token, "original-token");
    assert.equal(restored.url, original.url + "/mcp");
  }));
