import { dashboardLogin } from "./fixtures/dashboard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { save, dashboardByName } from "../dist/access.js";
import { withTemp } from "../dist/source.js";
import { clean } from "../dist/diagnostics.js";
import { redisConfig } from "../dist/dashboard.js";
import {
  dashboardLink,
  withDashboardSession,
  deploymentOwner,
  ownerId,
  lockDeployment,
  reserveDatabase,
  releaseDatabase,
} from "../dist/dashboard-login.js";

const redis = redisConfig("https://fixture.upstash.io", "fake-redis-write");
const id = "box_fixture";
const login = {
  ...dashboardLogin,
  upstashAuth: "oauth",
  redisId: "redis-id",
  redisUrl: redis.url,
};

const prefix = "mcp-box:{" + login.deploymentId + "}:";
const authPrefix = prefix + "auth:" + login.sessionId + ":";

test("owner links bind the original account, team, preview and Redis without recording the secret", async (t) =>
  withTemp(async (dir) => {
    const prev = process.env;
    process.env = { MCP_BOX_HOME: dir, UPSTASH_BOX_API_KEY: "ignored-ci-key" };
    t.after(() => {
      process.env = prev;
    });
    await writeFile(
      join(dir, ".upstash-login.json"),
      JSON.stringify({
        client: "demo",
        access: "fake-access",
        refresh: "fake-refresh",
        expires: Date.now() + 3600000,
      }),
    );
    await save(id, {
      origin: "https://server.invalid",
      path: "/mcp",
      createdAt: 444,
      dashboard: login,
    });
    assert.deepEqual(await dashboardByName("demo"), { id, login });
    const account = {
      email: "owner@example.com",
      read_only: false,
    };
    const db = {
      database_id: "redis-id",
      endpoint: "fixture.upstash.io",
      rest_token: "fake-redis-write",
      state: "active",
      eviction: false,
    };
    const preview = {
      url: login.url,
      port: 39781,
      created_at: 123,
      basic_auth: false,
    };
    const writes = [];
    let owner;
    t.mock.method(globalThis, "fetch", async (input, init) => {
      const url = new URL(input);
      const headers = new Headers(init.headers);
      if (url.origin === redis.url) {
        assert.equal(init.redirect, "error");
        assert.equal(headers.get("authorization"), "Bearer fake-redis-write");
        const args = JSON.parse(init.body);
        writes.push(args);
        const key = prefix + "owner";
        assert.equal(args[0], "EVAL");
        if (args[2] === 1) {
          assert.equal(args[4], owner + "|owner");
          return Response.json({ result: 1 });
        }
        assert.equal(args[3], key);
        assert.match(args[1], /'EX',60,'NX'/);
        return Response.json({ result: Number(args[5] === owner) });
      }
      assert.equal(headers.get("authorization"), "Bearer fake-access");
      assert.equal(headers.get("x-box-api-key"), null);
      switch (url.pathname) {
        case "/v2/account/oauth/token-info":
          return Response.json(account);
        case "/v2/box/box_fixture":
          return Response.json({ id, status: "running" });
        case "/v2/box/box_fixture/preview":
          return Response.json({ previews: [preview] });
        case "/v2/redis/database/redis-id":
          return Response.json(db);
        default:
          assert.fail("unexpected request " + url.pathname);
      }
    });
    owner = ownerId(id, login, await deploymentOwner("oauth"));
    const issue = () => dashboardLink(id, login);
    const link = new URL(await issue());
    assert.equal(link.origin, login.url);
    assert.equal(link.pathname, "/login");
    assert.equal(link.search, "");
    const secret = new URLSearchParams(link.hash.slice(1)).get("dashboard");
    assert.match(secret, /^[\w-]{43}$/);
    assert.equal(
      writes.at(-1)[4],
      authPrefix + "link:" + createHash("sha256").update(secret).digest("hex"),
    );
    assert.ok(!JSON.stringify(writes).includes(secret));
    assert.ok(!clean(link.href).includes(secret));
    assert.doesNotMatch(
      JSON.stringify(writes),
      /@example\.com|fake-access|fake-redis-write/,
    );
    await withDashboardSession(id, login, async (cookie) => {
      const token = cookie.slice("__Host-mcpbox=".length);
      assert.equal(
        writes.at(-1)[4],
        authPrefix +
          "session:" +
          createHash("sha256").update(token).digest("hex"),
      );
      assert.ok(!clean(cookie).includes(token));
    });
    assert.equal(writes.at(-1)[3], writes.at(-2)[4]);
    account.team_id = "wrong";
    account.team_role = "admin";
    await assert.rejects(
      withDashboardSession(id, login, async () => assert.fail("wrong team")),
      /access denied/,
    );
    await assert.rejects(issue(), /access denied/);
    delete account.team_id;
    delete account.team_role;
    account.email = "other@example.com";
    await assert.rejects(issue(), /access denied/);
    account.email = "owner@example.com";
    const count = writes.length;
    account.read_only = true;
    await assert.rejects(issue(), /write access/);
    account.read_only = false;
    preview.created_at++;
    await assert.rejects(issue(), /URL or protection changed/);
    preview.created_at--;
    preview.basic_auth = true;
    await assert.rejects(issue(), /URL or protection changed/);
    preview.basic_auth = false;
    db.eviction = true;
    await assert.rejects(issue(), /disable eviction/);
    db.eviction = false;
    db.rest_token = "";
    await assert.rejects(issue(), /Redis write credentials/);
    db.rest_token = "fake-redis-write";
    db.endpoint = "other.upstash.io";
    await assert.rejects(issue(), /original Redis/);
    assert.equal(writes.length, count);
  }));

test("redeployment enforces owner, database and single-writer leases and cannot release a newer lock", async (t) => {
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = {
    UPSTASH_REDIS_REST_URL: redis.url,
    UPSTASH_REDIS_REST_TOKEN: "fake-redis-write",
  };
  const record = { ...login, upstashAuth: "box-api-key", redisId: undefined };

  let owner, held;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, redis.url);
    const args = JSON.parse(init.body);
    const respond = (result) => Response.json({ result });
    const key = prefix + "redeploy";
    if (args[0] === "HGET") {
      assert.deepEqual(args.slice(1), [prefix + "owner", "owner"]);
      return respond(owner ?? null);
    }
    if (args[0] === "EVAL") {
      assert.match(args[1], /== ARGV\[1\]/);
      assert.equal(args[3], key);
      if (held === args[4]) held = undefined;
      return respond(1);
    }
    assert.equal(args[1], key);
    if (args[0] === "GET") return respond(held ?? null);
    assert.equal(args[0], "SET");
    assert.deepEqual(args.slice(3), ["NX", "EX", 1800]);
    if (held) return respond(null);
    held = args[2];
    return respond("OK");
  });
  await assert.rejects(lockDeployment(id, record), /owner/);
  owner = ownerId(id, record, "automation");
  await assert.rejects(
    lockDeployment(id, { ...record, url: "https://other.invalid" }),
    /owner/,
  );
  await assert.rejects(
    lockDeployment(id, { ...record, redisUrl: "https://other.upstash.io" }),
    /original Redis/,
  );
  const lock = await lockDeployment(id, record);
  await lock.check();
  await assert.rejects(lockDeployment(id, record), /in progress/);
  held = "other-writer";
  await assert.rejects(lock.check(), /expired/);
  await lock.release();
  assert.equal(held, "other-writer");
  held = undefined;
  await (await lockDeployment(id, record)).release();
  assert.equal(held, undefined);
});

test("Redis reservation rejects occupied databases, concurrent deploys and outages", async (t) => {
  let used = true;
  let holder;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const args = JSON.parse(init.body);
    calls.push(args);
    if (args[0] === "DBSIZE") return Response.json({ result: Number(used) });
    if (args[0] === "SET") {
      assert.deepEqual(args.slice(3), ["NX", "EX", 900]);
      if (holder) return Response.json({ result: null });
      holder = args[2];
      return Response.json({ result: "OK" });
    }
    assert.equal(args[0], "EVAL");
    assert.match(args[1], /== ARGV\[1\]/);
    if (args[4] === holder) holder = null;
    return Response.json({ result: 1 });
  });
  await assert.rejects(reserveDatabase(redis, "one"), /in use/);
  assert.deepEqual(calls, [["DBSIZE"]]);
  used = false;
  await reserveDatabase(redis, "one");
  await assert.rejects(reserveDatabase(redis, "two"), /in use/);
  await releaseDatabase(redis, "two");
  assert.equal(holder, "one");
  await releaseDatabase(redis, "one");
  assert.equal(holder, null);
  globalThis.fetch.mock.mockImplementation(
    async () => new Response("", { status: 503 }),
  );
  await assert.rejects(reserveDatabase(redis, "three"), /Redis request failed/);
});

test("diagnostics strip login and invitation fragments from untrusted output", () => {
  for (const view of ["invite", "dashboard", "docs"]) {
    const url = login.url + "/login#" + view + "=";
    assert.equal(clean(url + "a".repeat(43)), url + "[redacted]");
  }
});

test("duplicate local names require one verified live ID and retain stale records", async (t) =>
  withTemp(async (dir) => {
    const prev = process.env;
    process.env = { MCP_BOX_HOME: dir, UPSTASH_BOX_API_KEY: "ignore" };
    t.after(() => {
      process.env = prev;
    });
    await writeFile(
      join(dir, ".upstash-login.json"),
      JSON.stringify({
        client: "fixture",
        access: "owner",
        refresh: "fixture",
        expires: Date.now() + 3600000,
      }),
    );
    for (const key of ["old", "live"])
      await save(key, {
        dashboard: login,
        origin: "https://test.invalid",
        path: "/mcp",
        createdAt: 1,
      });
    let status = 404;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      assert.equal(
        new Headers(init.headers).get("authorization"),
        "Bearer owner",
      );
      const old = url.includes("/old");
      return Response.json(
        { id: old ? "old" : "live", status: "running" },
        { status: old ? status : 200 },
      );
    });
    assert.equal((await dashboardByName("demo")).id, "live");
    status = 403;
    await assert.rejects(dashboardByName("demo"), /access denied/);
    status = 200;
    await assert.rejects(dashboardByName("demo"), /Multiple local/);
  }));

test("only a freshly created, exclusively reserved empty database is deleted", async (t) =>
  withTemp(async (dir) => {
    const { rollbackDatabase } = await import("../dist/dashboard-login.js");
    const prev = process.env;
    process.env = { MCP_BOX_HOME: dir };
    t.after(() => {
      process.env = prev;
    });
    await writeFile(
      join(dir, ".upstash-login.json"),
      JSON.stringify({
        client: "fixture",
        access: "owner",
        refresh: "fixture",
        expires: Date.now() + 3600000,
      }),
    );
    let deletes = 0,
      owns = true,
      size = 1,
      committed = false;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (url === redis.url) {
        const [op] = JSON.parse(init.body);
        return Response.json({
          result:
            op === "GET"
              ? owns
                ? "try"
                : "other"
              : op === "DBSIZE"
                ? size
                : Number(!committed),
        });
      }
      assert.equal(url, "https://api.upstash.com/v2/redis/database/new");
      if (init.method === "DELETE") {
        deletes++;
        return Response.json("OK");
      }
      return Response.json({
        state: "active",
        database_id: "new",
        endpoint: "fixture.upstash.io",
        rest_token: "fake-redis-write",
      });
    });
    const rollback = (id) =>
      rollbackDatabase(
        redis,
        "try",
        "dep_" + "f".repeat(32),
        "b".repeat(32),
        id,
      );
    assert.equal(await rollback(), false);
    size = 2;
    assert.equal(await rollback("new"), false);
    size = 1;
    owns = false;
    assert.equal(await rollback("new"), false);
    owns = true;
    committed = true;
    await assert.rejects(rollback("new"), /committed/);
    assert.equal(deletes, 0);
    committed = false;
    assert.equal(await rollback("new"), true);
    assert.equal(deletes, 1);
  }));
