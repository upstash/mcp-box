import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  statSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withTemp } from "../dist/source.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixture = new URL("./fixtures/recovery.mjs", import.meta.url).href;
const trial = (run) =>
  withTemp(async (root) => {
    const dir = join(root, "home");
    mkdirSync(dir);
    const cwd = join(root, "server"),
      file = join(dir, "fixture");
    mkdirSync(cwd);
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ scripts: { start: "node index.mjs" } }),
    );
    writeFileSync(join(cwd, "index.mjs"), "// local MCP");

    writeFileSync(join(cwd, ".env"), "EXTRA=unrelated-local-secret");
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    const save = (state) => writeFileSync(file, JSON.stringify(state));
    save({ created: 0, deleted: [], redis: {} });
    const env = {
      PATH: process.env.PATH,
      MCP_BOX_HOME: dir,
      UPSTASH_BOX_API_KEY: "fixture-box-secret",
      UPSTASH_REDIS_REST_URL: "https://fixture.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "fixture-redis-secret",
    };
    function invoke(ok, ...args) {
      const r = spawnSync(
        process.execPath,
        ["--import", fixture, cli, "--json", ...args],
        { cwd, env, timeout: 12000, encoding: "utf8" },
      );
      assert.ifError(r.error);
      assert.doesNotMatch(
        r.stdout + r.stderr,
        /fixture-redis-secret|preview-secret-|fixture-box-secret|env-secret-value/,
      );
      assert.equal(r.status, ok ? 0 : 1, r.stdout + r.stderr);
      return JSON.parse(ok ? r.stdout : r.stderr);
    }
    const call = (...args) => invoke(true, ...args);
    const fail = (...args) => invoke(false, ...args).error;
    const deploy = (...args) =>
      call("deploy", "--dashboard-redis", "--name", "demo", ...args);
    const remove = () => call("remove", "demo", "--yes");
    await run({ dir, read, save, env, call, fail, deploy, remove });
  });
test("restore after CLI removal keeps stable identity, policies and hourly data with fresh URLs and credentials", () =>
  trial(({ dir, read, save, call, deploy, remove }) => {
    writeFileSync(
      join(dir, "..", "server", "secrets"),
      "PRIVATE_KEY=env-secret-value",
    );
    const first = deploy(
      "--transport",
      "http",
      "--path",
      "/api/mcp",
      "--port",
      "8080",
      "--browser",
      "--size",
      "medium",
      "--env-file",
      "secrets",
      "--rate-limit",
      "7",
      "--disable-tool",
      "write",
    );
    const { deploymentId } = first;
    assert.match(deploymentId, /^dep_[a-f0-9]{32}$/);
    const rec = join(dir, "recovery", deploymentId + ".json");
    assert.equal(statSync(rec).mode & 0o777, 0o600);
    const db = read();
    const settings = db.redis["mcp-box:{" + deploymentId + "}:deployment"];
    assert.equal(JSON.parse(settings.plan).port, 8080);
    assert.deepEqual(JSON.parse(settings.runtime).envKeys, ["PRIVATE_KEY"]);
    assert.doesNotMatch(
      JSON.stringify(db.redis) + readFileSync(rec, "utf8"),
      /fixture-redis-secret|preview-secret-|env-secret-value|fixture-box-secret|unrelated-local-secret/,
    );
    db.redis.policy.server = 23;
    db.redis.members = ["Alex"];
    db.redis.usage = 87;
    settings.runtime = JSON.stringify({
      envKeys: ["PRIVATE_KEY", "NEW_SETTING"],
      oauth: null,
    });
    save(db);
    assert.equal(remove().deploymentId, deploymentId);
    assert.equal(existsSync(join(dir, first.id + ".json")), false);
    const restored = call("restore", "demo");
    assert.equal(restored.status, "needs-configuration");
    assert.deepEqual(restored.missing, ["PRIVATE_KEY", "NEW_SETTING"]);
    assert.equal(restored.deploymentId, deploymentId);
    assert.equal(restored.previousBoxId, first.id);
    assert.equal(restored.restored, true);
    assert.notEqual(first.id, restored.id);
    for (const key of ["url", "dashboardUrl", "docsUrl"])
      assert.notEqual(first[key], restored[key]);
    const next = read();
    assert.equal(next.config.deploymentId, deploymentId);
    assert.notEqual(next.config.sessionId, db.config.sessionId);
    assert.equal(next.plan.path, "/api/mcp");
    assert.equal(next.current.size, "medium");
    assert.equal(next.current.browser, true);
    assert.equal(next.restoreChecks, 1);
    assert.doesNotMatch(next.archive, /secrets|\.env/);
    assert.deepEqual(next.keys, []);
    assert.deepEqual(next.redis.policy, { server: 23, disabled: ["write"] });
    assert.deepEqual(next.redis.members, ["Alex"]);
    assert.equal(next.redis.usage, 87);
    assert.equal(call("inspect", "demo").deploymentId, deploymentId);
    assert.ok(
      call("dashboard", "demo", "--link").url.startsWith(
        restored.dashboardUrl + "/login#",
      ),
    );
    // External deletion leaves the stale CLI entry behind.
    next.current = null;
    save(next);
    writeFileSync(
      join(dir, "new.env"),
      "PRIVATE_KEY=env-secret-value\nNEW_SETTING=new",
    );
    const again = call(
      "restore",
      "demo",
      "--deployment-id",
      deploymentId,
      "--env-file",
      join(dir, "new.env"),
    );
    assert.equal(again.status, "connected");
    assert.equal(again.deploymentId, deploymentId);
    assert.equal(existsSync(join(dir, restored.id + ".json")), false);
    assert.doesNotMatch(read().archive, /secrets/);
    assert.ok(
      call("docs", "demo", "--link").url.startsWith(again.dashboardUrl),
    );
  }));
test("restore refuses live Boxes, uncertain status, different accounts, absent policy, changed settings and concurrent writers", () =>
  trial(({ read, save, deploy, fail, env, remove }) => {
    assert.match(fail("restore", "demo"), /No recovery/);
    const { deploymentId } = deploy();
    const prefix = "mcp-box:{" + deploymentId + "}:";
    const check = () => fail("restore", "demo");
    assert.match(check(), /still exists/);
    remove();
    const db = read();
    const original = env.UPSTASH_BOX_API_KEY;
    env.UPSTASH_BOX_API_KEY = "different";
    assert.match(check(), /original deployment owner/);
    env.UPSTASH_BOX_API_KEY = original;
    save({ ...db, failCheck: true });
    assert.match(check(), /Unavailable/);
    for (const [change, reason] of [
      [(r) => delete r.policy, /Missing dashboard policy/],
      [(r) => (r[prefix + "owner"].owner = "bad"), /owner or last Box/],
      [(r) => (r[prefix + "deployment"].plan = "{}"), /changed recovery/],
      [(r) => (r[prefix + "deployment"].runtime = "{}"), /Invalid deployment/],
      [(r) => (r[prefix + "redeploy"] = "foreign"), /in progress/],
    ]) {
      const next = structuredClone(db);
      change(next.redis);
      save(next);
      assert.match(check(), reason);
      assert.equal(read().created, 1);
    }
    assert.equal(read().redis[prefix + "redeploy"], "foreign");
  }));
test("a failed replacement leaves the previous binding recoverable and a lost commit reply is verified", () =>
  trial(({ read, save, call, deploy, fail, remove }) => {
    const first = deploy(
      "--start",
      "node index.mjs --private=custom-secret",
      "--build",
      "echo build-secret",
    );
    remove();
    const db = read();
    assert.doesNotMatch(JSON.stringify(db.redis), /custom-secret|build-secret/);
    const args = [
      "restore",
      "demo",
      "--build",
      "echo new",
      "--start",
      "node index.mjs",
    ];
    assert.match(fail("restore", "demo"), /--build/);
    assert.match(fail("restore", "demo", "--build", "echo new"), /--start/);
    save({ ...db, failBuild: true });
    assert.match(fail(...args), /fixture build failed/);
    assert.deepEqual(read().redis, db.redis);
    save({ ...read(), failBuild: false, rejectCommit: true });
    assert.match(fail(...args), /restore lock expired/);
    assert.deepEqual(read().redis, db.redis);
    assert.deepEqual(read().deleted, ["box_1", "box_2", "box_3"]);
    save({ ...read(), rejectCommit: false, lostReply: true });
    assert.equal(call(...args).deploymentId, first.deploymentId);
    assert.equal(read().current.id, "box_4");
  }));
test("command and config restores require local input again and keep arguments out of Redis", async () => {
  for (const kind of ["command", "config"])
    await trial(({ dir, deploy, call, fail, remove, read }) => {
      const config = join(dir, "mcp.json");
      writeFileSync(
        config,
        JSON.stringify({
          mcpServers: {
            demo: {
              command: "node",
              args: ["private-arg"],
              env: { KEY: "private-value" },
            },
          },
        }),
      );
      const args =
        kind === "command"
          ? ["--", "node", "private-arg"]
          : ["--config", config, "--server", "demo"];
      const first = deploy(...args);
      remove();
      assert.match(fail("restore", "demo"), /original/);
      const next = call("restore", "demo", ...args);
      assert.equal(next.status, "connected");
      assert.equal(first.deploymentId, next.deploymentId);
      assert.doesNotMatch(
        JSON.stringify(read().redis),
        /private-arg|private-value/,
      );
    });
});

test("native and gateway OAuth retain their issuer, login routes and protection when restored", async () => {
  for (const native of [true, false])
    await trial(({ deploy, remove, call, read }) => {
      const options = native
        ? ["--server-auth", "--allow-route", "/login", "--path", "/rpc"]
        : [
            "--oauth",
            "clerk",
            "--issuer",
            "https://clerk.example.invalid",
            "--oauth-org",
            "org_demo",
          ];
      const first = deploy(...options);
      remove();
      const next = call("restore", "demo");
      assert.equal(next.status, "needs-authentication");
      assert.equal(next.auth, native ? "server" : "oauth");
      assert.equal(first.deploymentId, next.deploymentId);
      assert.notEqual(first.url, next.url);
      if (native) {
        assert.deepEqual(read().plan.dashboard.allowRoutes, ["/login"]);
        assert.ok(next.url.endsWith("/rpc"));
      } else {
        assert.equal(next.oauth.organization, "org_demo");
        assert.equal(next.oauth.issuer, "https://clerk.example.invalid");
        assert.ok(next.setup.join(" ").includes(next.url));
        assert.equal(next.tools, 3);
      }
    });
});

test("a public restore requires missing settings before provisioning", () =>
  trial(({ dir, deploy, remove, fail, read, call }) => {
    writeFileSync(join(dir, "runtime"), "KEY=env-secret-value");
    deploy("--public", "--env-file", join(dir, "runtime"));
    remove();
    assert.match(fail("restore", "demo"), /--env-file.*KEY/);
    assert.equal(read().created, 1);
    assert.equal(
      call("restore", "demo", "--env-file", join(dir, "runtime")).auth,
      "public",
    );
  }));

test("OAuth restore checks the Upstash owner and team, reuses the selected Redis and respects a dashboard-selected provider", async (t) =>
  withTemp(async (dir) => {
    const { prepareRestore, commitDeployment, newDeploymentId } =
      await import("../dist/recovery.js");
    const { deploymentOwner } = await import("../dist/dashboard-login.js");
    const { plan } = await import("../dist/plan.js");
    const { redisConfig } = await import("../dist/dashboard.js");
    const old = process.env;
    process.env = {
      MCP_BOX_HOME: dir,
      UPSTASH_BOX_API_KEY: "unrelated-shell-key",
    };
    t.after(() => {
      process.env = old;
    });
    writeFileSync(
      join(dir, ".upstash-login.json"),
      JSON.stringify({
        client: "demo",
        access: "fake-access",
        refresh: "fake-refresh",
        expires: Date.now() + 3600000,
      }),
    );
    const redis = redisConfig("https://fixture.upstash.io", "fixture-rest");
    const login = {
      name: "demo",
      deploymentId: newDeploymentId(),
      sessionId: "a".repeat(32),
      auth: "cli",
      upstashAuth: "oauth",
      url: "https://admin.example.invalid",
      createdAt: 123,
      redisId: "original",
      redisUrl: redis.url,
    };
    const account = {
      email: "test@example.invalid",
      team_id: "team",
      read_only: false,
    };
    const key = "mcp-box:{" + login.deploymentId + "}:";
    let metadata,
      owner,
      lookups = 0;
    t.mock.method(globalThis, "fetch", async (input, init) => {
      const url = new URL(input);
      if (url.origin === redis.url) {
        const args = JSON.parse(init.body);
        if (args[0] === "EVAL") {
          assert.equal(args[3], key + "deployment");
          metadata = args.slice(-5, -2);
          owner = args.at(-1);
          return Response.json({ result: 1 });
        }
        if (args[0] === "HMGET") return Response.json({ result: metadata });
        if (args[0] === "HGET") return Response.json({ result: owner });
        assert.equal(args[0], "HEXISTS");
        return Response.json({ result: 1 });
      }
      assert.equal(init.headers.Authorization, "Bearer fake-access");
      assert.equal(init.method, "GET");
      if (url.pathname === "/v2/account/oauth/token-info")
        return Response.json(account);
      if (url.pathname === "/v2/redis/database/original") {
        lookups++;
        return Response.json({
          database_id: "original",
          state: "active",
          endpoint: "fixture.upstash.io",
          rest_token: "fixture-rest",
          eviction: false,
        });
      }
      assert.equal(url.pathname, "/v2/box/box_old");
      return new Response("", { status: 404 });
    });
    const p = await plan(undefined, ["node", "server.mjs"], {
      name: "demo",
      interactive: true,
      redisDb: "original",
    });
    await commitDeployment(
      redis,
      p,
      "bearer",
      "box_old",
      login,
      await deploymentOwner("oauth"),
    );
    const restore = () =>
      prepareRestore("demo", undefined, ["node", "server.mjs"], {});
    account.team_id = "other";
    await assert.rejects(restore(), /original deployment owner/);
    account.team_id = "team";
    account.read_only = true;
    await assert.rejects(restore(), /write access/);
    assert.equal(lookups, 0);
    account.read_only = false;
    const oauth = {
      provider: "workos",
      issuer: "https://login.example.invalid",
      organization: "org_demo",
    };
    metadata[2] = JSON.stringify({ oauth, envKeys: ["KEY"] });
    const restored = await restore();
    assert.equal(restored.p.upstashAuth, "oauth");
    assert.equal(restored.p.redisDb, "original");
    assert.equal(restored.p.switchable, true);
    assert.equal(restored.p.summary.auth, "oauth");
    assert.deepEqual(restored.p.summary.oauth, oauth);
    assert.deepEqual(restored.recovery.pending, ["KEY"]);
    assert.equal(lookups, 1);
  }));
