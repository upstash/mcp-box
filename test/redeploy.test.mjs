import { dashboardLogin } from "./fixtures/dashboard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { Box } from "@upstash/box";
import { save } from "../dist/access.js";
import { ownerId } from "../dist/dashboard-login.js";
import { redisConfig } from "../dist/dashboard.js";
import { initCommand } from "../dist/launcher.js";
import { redeploy } from "../dist/redeploy.js";
import { withTemp } from "../dist/source.js";

test("redeploy refuses missing credentials, other Boxes, changed URLs and unsupported deployments before uploading", async (t) =>
  withTemp(async (dir) => {
    const prev = process.env;
    t.after(() => {
      process.env = prev;
    });
    const root = join(dir, "app");
    await mkdir(root);
    await writeFile(join(root, "index.js"), "console.log('fixture')");
    const redis = redisConfig("https://fixture.upstash.io", "reserved-token");
    process.env = {
      ...prev,
      MCP_BOX_HOME: join(dir, "creds"),
      UPSTASH_BOX_API_KEY: "fixture",
      UPSTASH_REDIS_REST_URL: redis.url,
      UPSTASH_REDIS_REST_TOKEN: "reserved-token",
    };
    const id = "box_abc",
      name = "sample";
    const dashboard = {
      ...dashboardLogin,
      name,
      redisUrl: redis.url,
      createdAt: 2,
    };
    const config = {
      origin: "https://mcp.example.invalid",
      token: "private-token",
      path: "/mcp",
      createdAt: 1,
      dashboard,
      source: "local",
    };
    const data = {
      id,
      name: "mcp-box-" + name,
      status: "running",
      labels: ["mcp-box", "mcp-v1", "port-3000"],
    };
    const previews = [
      { port: 3000, url: config.origin, bearer_token: true, created_at: 1 },
      { port: 8080, url: dashboard.url, basic_auth: false, created_at: 2 },
    ];
    let owner,
      lease,
      command = "custom-start";
    let controller = new AbortController();
    const removals = [];
    const box = {
      listPublicURLs: async () => ({ publicURLs: previews }),
      getInitCommand: async () => command,
      exec: { command: async () => ({ exitCode: 0 }) },
      files: {
        upload: async () => controller.abort(Error("test interrupt")),
        remove: async (dir) => {
          removals.push(dir);
        },
      },
    };
    const get = t.mock.method(Box, "get", async () => box);
    const list = t.mock.method(Box, "list", async () => [data]);
    const upload = t.mock.method(box.files, "upload");
    t.mock.method(globalThis, "fetch", async (url, init) => {
      assert.equal(url, redis.url);
      const args = JSON.parse(init.body);
      if (args[0] === "GET") return Response.json({ result: lease });
      if (args[0] === "HGET") return Response.json({ result: owner });
      if (args[0] === "SET") {
        assert.equal(lease, undefined);
        lease = args[2];
        return Response.json({ result: "OK" });
      }
      assert.equal(args[0], "EVAL");
      assert.equal(args[4], lease);
      lease = undefined;
      return Response.json({ result: 1 });
    });
    const update = (source = root) =>
      redeploy(name, source, () => {}, controller.signal);
    await assert.rejects(update(), /original computer/);
    await save(id, { ...config, source: "config" });
    await assert.rejects(update(), /local project/);
    await save(id, config);
    await assert.rejects(update("https://github.com/test"), /local directory/);
    assert.equal(list.mock.calls.length, 0);
    data.id = "other";
    await assert.rejects(update(), /saved Box/);
    data.id = id;
    data.keep_alive = true;
    await assert.rejects(update(), /can pause/);
    assert.equal(get.mock.calls.length, 0);
    data.keep_alive = false;
    previews[0].created_at++;
    await assert.rejects(update(), /URL has changed/);
    previews[0].created_at--;
    previews[1].created_at++;
    await assert.rejects(update(), /authentication changed/);
    previews[1].created_at--;
    owner = ownerId(id, dashboard, "automation");
    await assert.rejects(update(), /custom startup command/);
    assert.equal(upload.mock.calls.length, 0);
    assert.equal(lease, undefined);
    command = initCommand;
    let current = "running";
    let paused = 0;
    let captured = 0;
    box.getStatus = async () => ({ status: current });
    box.pause = async () => {
      current = "paused";
      paused++;
    };
    box.resume = async () => {
      current = "running";
    };
    box.setInitCommand = async (cmd) => {
      command = cmd;
    };
    box.exec.command = async (cmd) => {
      if (cmd.startsWith("log=")) {
        captured = paused;
        return {
          exitCode: 0,
          stdout: "Missing variable DEMO\nBearer private-value\n",
        };
      }
      if (cmd.includes("gateway did not start"))
        return { exitCode: 1, stderr: "startup failed" };
      return { exitCode: 0 };
    };
    upload.mock.mockImplementation(async () => {});
    await assert.rejects(update(), (error) => {
      assert.match(error.message, /Missing variable DEMO/);
      assert.doesNotMatch(error.message, /private-value/);
      return true;
    });
    assert.equal(captured, 1);
    assert.equal(paused, 2);
    assert.equal(command, initCommand);
    removals.length = 0;
    upload.mock.mockImplementation(async () =>
      controller.abort(Error("test interrupt")),
    );
    await assert.rejects(update(), /test interrupt/);
    assert.equal(removals.length, 1);
    assert.match(
      removals[0],
      /^\/workspace\/home\/\.mcp-box\/releases\/[a-f0-9]{32}$/,
    );
    assert.equal(lease, undefined);

    // Run the actual generated staging and cancellation scripts in a local
    // workspace. Never call Box or execute the user's project in this test.
    controller = new AbortController();
    const workspace = join(dir, "box");
    const state = join(workspace, ".mcp-box");
    await mkdir(state, { recursive: true });
    const marker = join(workspace, "building");
    const local = (command) => command.replaceAll("/workspace/home", workspace);
    const start = "set -e\ncd '/workspace/home/app/.'\n";
    await writeFile(join(state, "start.sh"), local(start));
    await writeFile(
      join(state, "build.sh"),
      local(start) + "touch " + marker + "\nsleep 12\n",
    );
    upload.mock.mockImplementation(async ([{ path, destination }]) =>
      copyFile(path, local(destination)),
    );
    let cancelled = false;
    box.exec.command = async (cmd) => {
      const running = promisify(execFile)("sh", ["-c", local(cmd)], {
        timeout: 5000,
      }).then(
        () => ({ exitCode: 0 }),
        (e) => ({ exitCode: e.code, stderr: e.stderr }),
      );
      if (cmd.includes("with subprocess.Popen")) {
        for (let i = 0; i < 100 && !existsSync(marker); i++) await delay(20);
        assert.ok(existsSync(marker));
        controller.abort(Error("stopped during build"));
        const result = await running;
        cancelled = result.exitCode === 130;
        return result;
      }
      return running;
    };
    const messages = [];
    await assert.rejects(
      redeploy(name, root, (s) => messages.push(s), controller.signal),
      /stopped during build/,
    );
    assert.ok(cancelled);
    assert.match(messages.join(" "), /Canceling the build/);
    assert.equal(command, initCommand);
    assert.equal(paused, 2);
    assert.equal(lease, undefined);
  }));
