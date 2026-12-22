// Stateful offline control plane for subprocess CLI tests. No network fallback.
import { Box, BoxError } from "@upstash/box";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const file = join(process.env.MCP_BOX_HOME, "fixture");
const state = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(state));
const { redis } = state;
const prefix = () => "mcp-box:{" + state.config.deploymentId + "}:";
const box = {
  get id() {
    return state.current?.id ?? state.deleted.at(-1);
  },
  async getStatus() {
    return { status: state.current.status };
  },
  async getInitCommand() {
    return state.init;
  },
  async pause() {
    state.current.status = "paused";
    state.pauses = (state.pauses ?? 0) + 1;
    save();
  },
  async resume() {
    state.current.status = "running";
    save();
  },
  async listPublicURLs() {
    return { publicURLs: state.previews };
  },
  async setInitCommand(cmd) {
    state.init = cmd;
    save();
  },
  async delete() {
    state.deleted.push(this.id);
    state.current = null;
    save();
  },
  files: {
    async remove(dir, options) {
      assert.match(
        dir,
        /^\/workspace\/home\/\.mcp-box\/releases\/[a-f0-9]{32}$/,
      );
      assert.equal(options.recursive, true);
      assert.ok(!state.init.includes(dir));
      state.removedRelease = dir;
      save();
    },
    async upload([{ path }]) {
      state.archive = execFileSync("tar", ["-tzf", path], { encoding: "utf8" });
      save();
    },
    async write({ path, content }) {
      if (path.endsWith("/dashboard.json")) state.config = JSON.parse(content);
      if (path.endsWith("/deployment.json")) state.plan = JSON.parse(content);
      if (path.endsWith("/environment.json"))
        state.keys = Object.keys(JSON.parse(content));
      save();
    },
    async read() {
      return JSON.stringify(state.plan);
    },
  },
  exec: {
    async command(cmd) {
      if (cmd.includes('plan.get("required"')) {
        const required = [
          ...(state.plan.required ?? []),
          ...(state.plan.pending ?? []),
        ];
        return {
          exitCode: 0,
          stdout: JSON.stringify(
            required.filter((k) => !state.keys.includes(k)),
          ),
        };
      }
      if (cmd.endsWith("/discovery-failed"))
        state.discoveryFailed = cmd.startsWith("touch ");
      if (cmd.endsWith("gateway.py --check-mcp")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ tools: 3, clientRegistration: true }),
        };
      }
      if (cmd.endsWith("gateway.py --check-redis")) {
        assert.equal(redis.policy, undefined);
        redis.policy = {
          server: state.plan.dashboard.rateLimit,
          disabled: state.plan.dashboard.disabled,
        };
      }
      if (cmd.endsWith("gateway.py --check-restore")) {
        state.restoreChecks = (state.restoreChecks || 0) + 1;
        assert.ok(redis.policy);
      }
      if (
        (cmd.endsWith("/build.sh") ||
          cmd.includes("with subprocess.Popen(cmd")) &&
        state.failBuild
      )
        return { exitCode: 1, stderr: "fixture build failed" };
      save();
      return { exitCode: 0, stdout: "" };
    },
  },
};
Box.list = async () => (state.current ? [state.current] : []);
Box.get = async (id) => {
  if (state.failCheck) throw new BoxError("Unavailable", 503);
  if (state.current?.id !== id) throw new BoxError("Deleted", 404);
  return box;
};
Box.create = async ({
  name,
  labels,
  size,
  keepAlive,
  browser,
  runtime,
  attachHeaders,
}) => {
  assert.ok(!state.current);
  assert.equal(
    attachHeaders["fixture.upstash.io"].Authorization,
    "Bearer fixture-redis-secret",
  );
  const id = "box_" + ++state.created;
  state.current = {
    id,
    name,
    labels,
    size,
    keepAlive,
    browser,
    runtime,
    status: "running",
  };
  state.previews = [];
  save();
  return box;
};
box.getPublicURL = async (port, opts) => {
  const url = "https://p" + port + "-" + box.id + ".example.invalid";
  state.previews.push({
    port,
    url,
    created_at: 100 + state.created,
    bearer_token: !!opts?.bearerToken,
    basic_auth: false,
  });
  save();
  return {
    url,
    token: opts?.bearerToken ? "preview-secret-" + box.id : undefined,
  };
};

function query([op, key, ...args]) {
  if (op === "DBSIZE") return Object.keys(redis).length;
  if (op === "SET") {
    if (redis[key]) return null;
    redis[key] = args[0];
    return "OK";
  }
  if (op === "GET") return redis[key] ?? null;
  if (op === "HMGET") return args.map((k) => redis[key]?.[k] ?? null);
  if (op === "HGET") return redis[key]?.[args[0]] ?? null;
  if (op === "HEXISTS") return Number(!!redis.policy && args[0] === "server");
  assert.equal(op, "EVAL");
  const [count, ...params] = args;
  const [deployment, owner, policy, lock] = params;
  if (count === 1) {
    if (redis[deployment] === owner) delete redis[deployment];
    return 1;
  }
  if (count === 2) {
    assert.equal(redis[deployment].owner, policy);
    assert.ok(
      owner.startsWith(prefix() + "auth:" + state.config.sessionId + ":link:"),
    );
    return 1;
  }
  assert.equal(count, 5);
  assert.equal(params[4], prefix() + "scan:" + state.config.sessionId);
  assert.equal(deployment, prefix() + "deployment");
  assert.equal(owner, prefix() + "owner");
  assert.equal(policy, prefix() + "policy");
  const [
    lease,
    previous,
    oldPlan,
    oldBox,
    oldRuntime,
    plan,
    binding,
    runtime,
    session,
    next,
  ] = params.slice(5);
  assert.equal(session, state.config.sessionId);
  assert.equal(JSON.parse(binding).id, box.id);
  if (lease) {
    assert.equal(redis[lock], lease);
    assert.equal(redis[owner].owner, previous);
    assert.deepEqual(redis[deployment], {
      plan: oldPlan,
      box: oldBox,
      runtime: oldRuntime,
      session: JSON.parse(oldBox).sessionId,
    });
  } else assert.equal(redis[owner], undefined);
  if (state.rejectCommit) return 0;
  redis[deployment] = { plan, box: binding, runtime, session };
  redis[owner] = { owner: next };
  return 1;
}
globalThis.fetch = async (target, init) => {
  const url = new URL(target);
  if (url.hostname === "fixture.upstash.io") {
    assert.equal(init.headers.Authorization, "Bearer fixture-redis-secret");
    const args = JSON.parse(init.body);
    const result = query(args);
    save();
    if (state.lostReply && args[0] === "EVAL" && args[2] === 5)
      throw Error("Response lost");
    return Response.json({ result });
  }
  const preview = state.previews.find((p) => p.url === url.origin);
  assert.ok(preview);
  if (preview.port === 39781 && url.pathname === "/docs")
    return new Response(
      state.plan.dashboard.features.publicDocs === false
        ? '<main id="signin"></main>'
        : "<body data-public-docs></body>",
    );
  if (preview.port === 39781)
    return url.pathname === "/api/overview"
      ? new Response("", { status: 401 })
      : new Response('<main id="signin"></main>');
  if (!preview.bearer_token && ["server", "oauth"].includes(state.plan.auth)) {
    assert.ok(!new Headers(init.headers).has("authorization"));
    if (init.method === "GET" && url.pathname.startsWith("/.well-known/"))
      return Response.json({
        resource: url.origin + state.plan.path,
        authorization_servers: [
          state.plan.oauth?.issuer ?? "https://auth.example.invalid",
        ],
      });
    return new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer" },
    });
  }
  if (init.method === "GET")
    return new Response("", { status: preview.bearer_token ? 401 : 404 });
  if (preview.bearer_token)
    assert.equal(
      new Headers(init.headers).get("authorization"),
      "Bearer preview-secret-" + box.id,
    );
  if (!init.body) {
    if (state.badPendingOnce) {
      state.badPendingOnce = false;
      save();
      return new Response("", { status: 200 });
    }
    return new Response("", { status: 503 });
  }
  const req = JSON.parse(init.body);
  if (req.id === undefined) return new Response(null, { status: 202 });
  return Response.json({
    jsonrpc: "2.0",
    id: req.id,
    result: {
      protocolVersion: req.params.protocolVersion,
      capabilities: {},
      serverInfo: { name: "demo", version: "1" },
    },
  });
};
