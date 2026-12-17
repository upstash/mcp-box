import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
  copyFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readFile } from "node:fs/promises";

const executable =
  process.env.MCP_BOX_TEST_CLI ||
  fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const run = promisify(execFile);
async function trial(t) {
  const dir = await mkdtemp(join(tmpdir(), "mcp-box-live-"));
  const name = "smoke-" + randomUUID().slice(0, 10);
  const cli = async (...args) => {
    const { stdout } = await run(
      process.execPath,
      [executable, "--json", ...args],
      {
        timeout: 400000,
        env: { ...process.env, MCP_BOX_HOME: dir, MCP_BOX_TOKEN: "" },
      },
    );
    return JSON.parse(stdout);
  };
  const deploy = async (...args) => {
    const result = await cli("deploy", "--name", name, ...args);
    t.after(async () => {
      const current = await cli("list");
      if (current.some((row) => row.name === name && row.id === result.id))
        await cli("remove", name, "--yes");
      await rm(dir, { recursive: true, force: true });
    });
    assert.equal(result.status, "connected");
    assert.equal((await fetch(result.url)).status, 401);
    return result;
  };
  return { name, dir, deploy, cli };
}
test("config → authenticated stdio gateway → pause, wake and read persisted memory", async (t) => {
  const { name, dir, cli, deploy } = await trial(t);
  const config = join(dir, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      mcpServers: {
        memory: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-memory@2.2.3"],
          env: { MEMORY_FILE_PATH: "/workspace/home/data.jsonl" },
        },
      },
    }),
  );
  const result = await deploy("--config", config, "--server", "memory");
  const call = await clientFor(dir, result);
  await call("create_entities", {
    entities: [
      { name: "SleepTest", entityType: "tag", observations: ["preserved"] },
    ],
  });
  assert.equal((await cli("test", name, "--sleep")).tools, result.tools);
  assert.match(await call("read_graph", {}), /SleepTest/);
  assert.equal(
    (await cli("tools", name, "--describe", "read_graph")).name,
    "read_graph",
  );
});
test("local directory → native HTTP with custom port, env file and endpoint", async (t) => {
  const { name, dir, cli, deploy } = await trial(t);
  const src = join(dir, "site");
  await mkdir(src);
  await copyFile(
    new URL("./fixtures/http/server.mjs", import.meta.url),
    join(src, "server.mjs"),
  );
  await writeFile(join(src, ".env"), "TEST_MARKER=fixture-only");
  await chmod(join(src, ".env"), 0o600);
  const result = await deploy(
    src,
    "--start",
    "node server.mjs",
    "--env-file",
    join(src, ".env"),
    "--transport",
    "http",
    "--port",
    "4040",
    "--path",
    "/rpc",
  );
  assert.equal(result.tools, 1);
  assert.ok(result.url.endsWith("/rpc"));
  assert.equal((await cli("url", name)).url, result.url);
  assert.equal((await cli("pause", name)).status, "paused");
  assert.equal((await cli("inspect", name)).status, "paused");
  assert.equal(
    (await cli("list")).find((r) => r.id === result.id).status,
    "paused",
  );
  await cli("resume", name);
  assert.equal((await cli("test", name)).tools, 1);
  assert.ok((await cli("logs", name)).lines.includes("Fixture ready"));
});

async function clientFor(dir, result) {
  const { token } = JSON.parse(
    await readFile(join(dir, result.id + ".json"), "utf8"),
  );
  const call = async (tool, args) => {
    const client = new Client({ name: "integration", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(result.url), {
          requestInit: { headers: { Authorization: "Bearer " + token } },
        }),
      );
      const response = await client.callTool({ name: tool, arguments: args });
      assert.ok(!response.isError);
      return JSON.stringify(response.content);
    } finally {
      await client.close();
    }
  };
  return call;
}

test("GitHub Playwright → managed Chromium navigation after sleep", async (t) => {
  const { name, dir, cli, deploy } = await trial(t);
  const result = await deploy(
    "https://github.com/microsoft/playwright-mcp",
    "--ref",
    "5b6f4fc2ab044b3029b0910bb187e1b2f34241d7",
  );
  const info = await cli("inspect", name);
  assert.equal(info.browser, true);
  assert.equal(info.auth, "bearer");
  assert.equal(info.commit, "5b6f4fc2ab044b3029b0910bb187e1b2f34241d7");
  const call = await clientFor(dir, result);
  await cli("test", name, "--sleep");
  assert.match(
    await call("browser_navigate", { url: "https://example.com/" }),
    /Example Domain/,
  );
});
test("uvx command → time tool after sleep", async (t) => {
  const { name, dir, cli, deploy } = await trial(t);
  const result = await deploy("--", "uvx", "mcp-server-time@2026.12.5");
  const call = await clientFor(dir, result);
  await cli("test", name, "--sleep");
  assert.match(
    await call("get_current_time", { timezone: "Europe/Istanbul" }),
    /Istanbul/,
  );
});
