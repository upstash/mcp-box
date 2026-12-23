import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { accessToken, login, logout, whoami } from "../dist/login.js";
import { createBox, getBox, listBoxes } from "../dist/control.js";
import { resolveRedis } from "../dist/dashboard.js";
import { plan } from "../dist/plan.js";
import { detect } from "../dist/wizard.js";
import { withTemp } from "../dist/source.js";
import { clean } from "../dist/diagnostics.js";

const localFetch = globalThis.fetch;
const issuer = "https://clerk.upstash.com";
function isolated(t, fn) {
  return withTemp(async (dir) => {
    const previous = process.env;
    process.env = {
      ...previous,
      MCP_BOX_HOME: join(dir, "secrets"),
      UPSTASH_BOX_API_KEY: "",
      MCP_BOX_REDIS_DB: "",
    };
    t.after(() => {
      process.env = previous;
    });
    return fn(dir, join(process.env.MCP_BOX_HOME, ".upstash-login.json"));
  });
}

test(
  "browser login verifies callback and PKCE, rotates once across concurrent consumers and revokes locally",
  { timeout: 10000 },
  async (t) =>
    isolated(t, async (_, file) => {
      let visit,
        challenge,
        redirect,
        rotations = 0,
        revoked = false;
      const identity = {
        email: "user@example.invalid",
        team_id: "team",
        team_role: "admin",
        read_only: false,
      };
      t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(init.redirect, "error");
        if (url === issuer + "/oauth/register") {
          const config = JSON.parse(init.body);
          assert.equal(config.token_endpoint_auth_method, "none");
          assert.deepEqual(config.redirect_uris, ["http://127.0.0.1/callback"]);
          return Response.json({ client_id: "client" });
        }
        if (url === issuer + "/oauth/token") {
          const body = Object.fromEntries(init.body);
          assert.equal(body.client_id, "client");
          if (body.grant_type === "refresh_token") {
            rotations++;
            assert.equal(body.refresh_token, "first-refresh");
            return Response.json({
              access_token: "second-access",
              refresh_token: "second-refresh",
              expires_in: 3600,
            });
          }
          assert.equal(body.redirect_uri, redirect);
          assert.equal(body.code, "correct");
          assert.equal(
            createHash("sha256").update(body.code_verifier).digest("base64url"),
            challenge,
          );
          return Response.json({
            access_token: "first-access",
            refresh_token: "first-refresh",
            expires_in: 3600,
          });
        }
        if (url === issuer + "/oauth/token/revoke") {
          assert.equal(init.body.get("token"), "second-refresh");
          revoked = true;
          return new Response(null, { status: 200 });
        }
        assert.equal(
          url,
          "https://api.upstash.com/v2/account/oauth/token-info",
        );
        assert.equal(init.headers.Authorization, "Bearer first-access");
        return Response.json(identity);
      });
      const info = await login((url) => {
        const page = new URL(url),
          q = page.searchParams;
        assert.equal(page.origin, issuer);
        assert.equal(q.get("code_challenge_method"), "S256");
        challenge = q.get("code_challenge");
        redirect = q.get("redirect_uri");
        const callback = new URL(redirect);
        assert.equal(callback.hostname, "127.0.0.1");
        visit = (async () => {
          callback.search = new URLSearchParams({
            code: "correct",
            state: "wrong",
          }).toString();
          assert.equal((await localFetch(callback)).status, 400);
          callback.searchParams.set("state", q.get("state"));
          callback.searchParams.set("iss", "https://wrong.invalid");
          assert.equal((await localFetch(callback)).status, 400);
          callback.searchParams.set("iss", issuer);
          return (await localFetch(callback)).status;
        })();
      });
      assert.equal(await visit, 200);
      assert.equal(info.team, "team");
      assert.deepEqual(await whoami(), info);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      const saved = await readFile(file, "utf8");
      assert.ok(!saved.includes(identity.email));
      await writeFile(
        file,
        JSON.stringify({ ...JSON.parse(saved), expires: 0 }),
      );
      assert.deepEqual(await Promise.all([accessToken(), accessToken()]), [
        "second-access",
        "second-access",
      ]);
      assert.equal(rotations, 1);
      assert.equal(
        clean("first-access second-refresh"),
        "[redacted] [redacted]",
      );
      await logout();
      assert.equal(revoked, true);
      await assert.rejects(stat(file), { code: "ENOENT" });
      await assert.rejects(accessToken(), /login/);
    }),
);

test(
  "declining consent never exchanges a code or saves a login",
  { timeout: 5000 },
  async (t) =>
    isolated(t, async (_, file) => {
      let visit;
      t.mock.method(globalThis, "fetch", async (url) => {
        assert.equal(url, issuer + "/oauth/register");
        return Response.json({ client_id: "client" });
      });
      await assert.rejects(
        login((url) => {
          const q = new URL(url).searchParams;
          const cb = new URL(q.get("redirect_uri"));
          cb.searchParams.set("state", q.get("state"));
          cb.searchParams.set("error", "access_denied");
          visit = localFetch(cb);
        }),
        /not approved/,
      );
      assert.equal((await visit).status, 400);
      await assert.rejects(stat(file), { code: "ENOENT" });
    }),
);

test("OAuth manages Redis and Boxes with separate credentials, including SDK preview requests", async (t) =>
  isolated(t, async (_, file) => {
    await mkdir(process.env.MCP_BOX_HOME);
    await writeFile(
      file,
      JSON.stringify({
        client: "client",
        access: "admin-access",
        refresh: "refresh-private",
        expires: Date.now() + 3600000,
      }),
    );
    const box = { id: "box_42", status: "running" };
    const redis = {
      database_id: "db-1",
      endpoint: "db-1.upstash.io",
      rest_token: "data-access",
      state: "active",
    };
    const headers = {
      "db-1.upstash.io": { Authorization: "Bearer data-access" },
    };
    let created = 0;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const h = new Headers(init.headers);
      assert.equal(h.get("authorization"), "Bearer admin-access");
      assert.equal(h.get("x-box-api-key"), null);
      assert.ok(!init.body?.includes("admin-access"));
      const u = new URL(url);
      if (u.origin === "https://api.upstash.com") {
        if (init.method === "POST") {
          assert.equal(u.pathname, "/v2/redis/database");
          assert.equal(JSON.parse(init.body).primary_region, "us-east-1");
          created++;
        } else assert.equal(u.pathname, "/v2/redis/database/db-1");
        return Response.json(redis);
      }
      assert.equal(u.origin, "https://us-east-1.box.upstash.com");
      if (init.method === "POST") {
        assert.equal(u.pathname, "/v2/box");
        assert.deepEqual(JSON.parse(init.body).attach_headers, headers);
        return Response.json(box);
      }
      if (u.pathname.endsWith("/preview"))
        return Response.json({ previews: [] });
      if (u.searchParams.has("label")) return Response.json([box]);
      assert.equal(u.pathname, "/v2/box/box_42");
      return Response.json(box);
    });
    const resolve = async (opts) =>
      resolveRedis(await plan(undefined, ["uvx", "demo"], opts), () => {});
    assert.deepEqual(await resolve({ redisDb: "db-1" }), {
      url: "https://db-1.upstash.io",
      id: "db-1",
      attachHeaders: headers,
    });
    assert.equal(created, 0);
    // An exported key must never switch accounts mid-wizard.
    process.env.UPSTASH_BOX_API_KEY = "unrelated-box-key";
    const interactive = await plan(undefined, ["uvx", "demo"], {
      interactive: true,
      createRedis: true,
    });
    const auth = interactive.upstashAuth;
    assert.equal(auth, "oauth");
    const { attachHeaders } = await resolveRedis(interactive, () => {});
    assert.equal(created, 1);
    assert.deepEqual(await listBoxes("mcp-box", auth), [box]);
    assert.equal(
      (await createBox({ name: "example", attachHeaders }, undefined, auth)).id,
      box.id,
    );
    assert.deepEqual(await (await getBox(box.id, auth)).listPublicURLs(), {
      publicURLs: [],
    });
    assert.equal(
      (await plan(undefined, ["uvx", "demo"], { dashboardRedis: true }))
        .upstashAuth,
      "box-api-key",
    );
    await assert.rejects(resolve({}), /database is required/);
    await assert.rejects(resolve({ redisDb: "../bad" }), /database ID/);
    await assert.rejects(
      resolve({ redisDb: "db-1", createRedis: true }),
      /Choose one/,
    );
  }));

test("a Redis name conflict provisions a fresh database without modifying the existing one", async (t) =>
  isolated(t, async (_, file) => {
    await mkdir(process.env.MCP_BOX_HOME);
    await writeFile(
      file,
      JSON.stringify({
        client: "client",
        access: "test-access",
        refresh: "test-refresh",
        expires: Date.now() + 3600000,
      }),
    );
    const p = await plan(undefined, ["node", "demo.js"], {
      interactive: true,
      createRedis: true,
      name: "upstash-mcp-server",
    });
    const requests = [];
    const messages = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      assert.equal(url, "https://api.upstash.com/v2/redis/database");
      assert.equal(init.method, "POST");
      assert.equal(init.headers.Authorization, "Bearer test-access");
      requests.push(JSON.parse(init.body));
      if (requests.length === 1)
        return Response.json("database with same name already exists", {
          status: 400,
        });
      return Response.json({
        database_id: "new-id",
        endpoint: "new-db.upstash.io",
        rest_token: "new-write-secret",
        state: "active",
      });
    });
    const db = await resolveRedis(p, (s) => messages.push(s));
    assert.equal(requests.length, 2);
    assert.equal(requests[0].database_name, "mcp-box-upstash-mcp-server");
    assert.match(
      requests[1].database_name,
      /^mcp-box-upstash-mcp-server-[a-f0-9]{8}$/,
    );
    assert.deepEqual(requests[1], {
      ...requests[0],
      database_name: requests[1].database_name,
    });
    assert.equal(db.id, "new-id");
    assert.equal(db.url, "https://new-db.upstash.io");
    assert.equal(p.summary.name, "upstash-mcp-server");
    assert.ok(messages.some((m) => m.includes(requests[1].database_name)));
    assert.doesNotMatch(messages.join(" "), /test-access|new-write-secret/);
  }));

test("Redis create retries only a confirmed duplicate once and respects cancellation", async (t) =>
  isolated(t, async (_, file) => {
    await mkdir(process.env.MCP_BOX_HOME);
    await writeFile(
      file,
      JSON.stringify({
        client: "client",
        access: "test-access",
        refresh: "test-refresh",
        expires: Date.now() + 3600000,
      }),
    );
    const p = await plan(undefined, ["node", "demo.js"], {
      createRedis: true,
      name: "demo",
    });
    const controller = new AbortController();
    const run = () => resolveRedis(p, () => {}, controller.signal);
    const duplicate = "database with same name already exists";
    let calls = 0;
    let reply;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      return reply();
    });
    for (const [respond, pattern, total] of [
      [
        () => Response.json({ error: duplicate }, { status: 409 }),
        /name is already in use/,
        2,
      ],
      [
        () =>
          new Response("A database with the same name already exists.", {
            status: 400,
          }),
        /name is already in use/,
        2,
      ],
      [
        () =>
          Response.json("You cannot have more than 1 database(s). Extra info", {
            status: 400,
          }),
        /limit reached.*--redis-db/,
        1,
      ],
      [
        () =>
          Response.json({ message: "private-error-value" }, { status: 400 }),
        /Could not create Redis.*HTTP 400/,
        1,
      ],
      [() => Response.json(duplicate, { status: 503 }), /HTTP 503/, 1],
      [
        () => {
          throw Error("network timeout");
        },
        /network timeout/,
        1,
      ],
      [
        () => {
          controller.abort();
          return Response.json(duplicate, { status: 400 });
        },
        /aborted/i,
        1,
      ],
    ]) {
      calls = 0;
      reply = respond;
      await assert.rejects(run(), (err) => {
        assert.match(err.message, pattern);
        assert.doesNotMatch(
          err.message,
          /private-error-value|test-access|Extra info/,
        );
        return true;
      });
      assert.equal(calls, total);
    }
  }));

test("wizard detects local manifests and stdio entries and excludes login storage from uploads", async (t) =>
  isolated(t, async (dir) => {
    assert.deepEqual(await detect(dir), []);
    await mkdir(process.env.MCP_BOX_HOME);
    await writeFile(join(process.env.MCP_BOX_HOME, "secret.json"), "private");
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "demo-mcp", bin: "demo.js" }),
    );
    await writeFile(join(dir, "demo.js"), "");
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          local: { command: "uvx", args: ["demo"] },
          remote: { url: "https://example.invalid" },
        },
      }),
    );
    assert.deepEqual(
      (await detect(dir)).map((input) => input.server),
      [undefined, "local"],
    );
    const p = await plan(dir, [], {
      disableTool: ["write", "write"],
      rateLimit: "30",
      activity: false,
    });
    assert.deepEqual(p.files.sort(), ["demo.js", "package.json"]);
    assert.equal(p.summary.dashboard.redis, true);
    assert.deepEqual(p.summary.dashboard.disabled, ["write"]);
    assert.equal(p.summary.dashboard.rateLimit, 30);
    assert.deepEqual(p.summary.dashboard.features, {
      rateLimits: true,
      toolControls: true,
      activity: false,
      publicDocs: true,
    });
    await assert.rejects(
      plan(dir, [], { toolControls: false, disableTool: ["write"] }),
      /conflicts/,
    );
    await assert.rejects(
      plan(dir, [], { rateLimits: false, rateLimit: "2" }),
      /conflicts/,
    );
  }));

test("a Redis credential copied into server configuration is rejected without exposing its value", async (t) =>
  isolated(t, async (dir) => {
    const file = join(dir, "runtime.env");
    process.env.UPSTASH_REDIS_REST_URL = "https://dedicated.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "sensitive-dashboard-token";
    await writeFile(file, "OTHER=sensitive-dashboard-token\n");
    const prepared = await plan(undefined, ["uvx", "demo"], {
      envFile: file,
      dashboardRedis: true,
    });
    await assert.rejects(
      resolveRedis(prepared, () => {}),
      (error) =>
        /Remove the dashboard Redis token/.test(error.message) &&
        !error.message.includes("sensitive-dashboard-token"),
    );
    process.env.UPSTASH_BOX_API_KEY = "management-key-secret";
    await writeFile(file, "OTHER=management-key-secret\n");
    await assert.rejects(
      plan(undefined, ["uvx", "demo"], { envFile: file }),
      /management key/,
    );
  }));

test("a stale Box login is refreshed once and the original request succeeds", async (t) =>
  isolated(t, async (_, file) => {
    await mkdir(process.env.MCP_BOX_HOME);
    await writeFile(
      file,
      JSON.stringify({
        client: "client",
        access: "stale-access",
        refresh: "refresh-private",
        expires: Date.now() + 3600000,
      }),
    );
    let count = 0;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      count++;
      if (count === 1) {
        assert.equal(init.headers.Authorization, "Bearer stale-access");
        return new Response(null, { status: 401 });
      }
      if (count === 2) {
        assert.equal(url, issuer + "/oauth/token");
        assert.equal(init.body.get("grant_type"), "refresh_token");
        return Response.json({
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 3600,
        });
      }
      assert.equal(init.headers.Authorization, "Bearer new-access");
      return Response.json([]);
    });
    assert.deepEqual(await listBoxes("mcp-box"), []);
    assert.equal(count, 3);
  }));

test("Python project and standalone config detection work without package.json", async (t) =>
  isolated(t, async (dir) => {
    await writeFile(
      join(dir, "pyproject.toml"),
      '[project]\nname="time"\ndependencies=["fastmcp"]',
    );
    assert.equal((await detect(dir))[0].dir, dir);
    const file = join(dir, "claude_desktop_config.json");
    await writeFile(
      file,
      JSON.stringify({
        mcpServers: {
          time: { command: "uvx", args: ["time"] },
          url: { url: "https://example.invalid" },
        },
      }),
    );
    assert.deepEqual(
      (await detect(file)).map((c) => c.server),
      ["time"],
    );
    assert.equal((await detect(dir)).length, 2);
  }));

test("OAuth SDK handles refresh before a long deployment's next step and recover on cleanup 401", async (t) =>
  isolated(t, async (_, file) => {
    await mkdir(process.env.MCP_BOX_HOME);
    const setExpiry = (expires) =>
      writeFile(
        file,
        JSON.stringify({
          client: "cli",
          access: "initial",
          refresh: "grant",
          expires,
        }),
      );
    await setExpiry(Date.now() + 3600000);
    let rotated = 0;
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (url === issuer + "/oauth/token")
        return Response.json({
          access_token: "rotated-" + ++rotated,
          expires_in: 3600,
        });
      const token = new Headers(init.headers).get("authorization");
      calls.push([init.method, token]);
      if (init.method === "DELETE" && rotated === 1)
        return Response.json({ error: "expired" }, { status: 401 });
      return Response.json({ id: "test", status: "running" });
    });
    const box = await getBox("test", "oauth");
    await setExpiry(Date.now() - 100);
    await box.getStatus();
    await box.delete();
    assert.deepEqual(calls, [
      ["GET", "Bearer initial"],
      ["GET", "Bearer rotated-1"],
      ["DELETE", "Bearer rotated-1"],
      ["DELETE", "Bearer rotated-2"],
    ]);
  }));
