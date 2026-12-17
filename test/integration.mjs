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
  const cwd = join(dir, "project");
  await mkdir(cwd);
  const name = "smoke-" + randomUUID().slice(0, 10);
  const cli = async (...args) => {
    const { stdout } = await run(
      process.execPath,
      [executable, "--json", ...args],
      {
        cwd,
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
    assert.equal(
      result.status,
      args.includes("--server-auth") ? "needs-authentication" : "connected",
    );
    assert.equal((await fetch(result.url)).status, 401);
    return result;
  };
  return { name, dir, cwd, deploy, cli };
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
test("current directory → native HTTP with custom port, env file and endpoint", async (t) => {
  const { name, dir, cwd: src, cli, deploy } = await trial(t);
  await copyFile(
    new URL("./fixtures/http/server.mjs", import.meta.url),
    join(src, "server.mjs"),
  );
  await writeFile(join(src, ".env"), "TEST_MARKER=fixture-only");
  await chmod(join(src, ".env"), 0o600);
  const result = await deploy(
    "--start",
    "node server.mjs",
    "--env-file",
    ".env",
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

test("GitHub workspace → inferred package binary and tool call after sleep", async (t) => {
  const { name, dir, cli, deploy } = await trial(t);
  const commit = "172e0d52ae4add9ce7bbade3bfa842fce34157ce";
  const result = await deploy(
    "https://github.com/modelcontextprotocol/servers",
    "--ref",
    commit,
    "--subdir",
    "src/everything",
  );
  const info = await cli("inspect", name);
  assert.ok(!info.browser);
  assert.equal(info.auth, "bearer");
  assert.equal(info.commit, commit);
  assert.equal(info.subdir, "src/everything");
  const call = await clientFor(dir, result);
  await cli("test", name, "--sleep");
  const message = randomUUID();
  assert.ok((await call("echo", { message })).includes(message));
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

test("dashboard → protected UI, per-tool policy, call blocking and durable history", async (t) => {
  const { name, dir, cli, deploy } = await trial(t);
  const result = await deploy(
    "--dashboard",
    "--",
    "uvx",
    "mcp-server-time@2026.12.5",
  );
  assert.equal((await fetch(result.dashboardUrl)).status, 401);
  assert.deepEqual(await cli("dashboard", name), { url: result.dashboardUrl });
  const login = await cli("dashboard", name, "--credentials");
  const headers = {
    Authorization:
      "Basic " +
      Buffer.from(login.username + ":" + login.password).toString("base64"),
  };
  for (const path of ["/", "/dashboard.js", "/dashboard.css"]) {
    const asset = await fetch(login.url + path, { headers, redirect: "error" });
    assert.equal(asset.status, 200);
    const file = path === "/" ? "/index.html" : path;
    assert.equal(
      await asset.text(),
      await readFile(new URL("../dashboard" + file, import.meta.url), "utf8"),
    );
  }
  const tool = "get_current_time";
  const change = async (fields) => {
    const res = await fetch(login.url + "/api/policy", {
      method: "POST",
      headers: {
        ...headers,
        Origin: login.url,
        "X-MCP-Box": "dashboard",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tool, ...fields }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const call = await clientFor(dir, result);
  const args = { timezone: "Europe/Istanbul" };
  await change({ enabled: false });
  assert(!(await cli("tools", name)).some((x) => x.name === tool));
  await assert.rejects(call(tool, args), /disabled|403/i);
  assert.equal((await cli("test", name, "--sleep")).tools, result.tools - 1);
  // Make the authenticated dashboard the very first request after a second pause.
  assert.equal((await cli("pause", name)).status, "paused");
  const woke = await fetch(login.url + "/api/overview", {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  });
  assert.equal(woke.status, 200);
  const restored = await woke.json();
  assert.equal(restored.tools.length, result.tools);
  assert.equal(restored.tools.find((row) => row.name === tool)?.enabled, 0);
  const snapshot = await change({ enabled: true, limit: 1 });
  assert(snapshot.events.some((e) => e.outcome === "disabled"));
  assert.match(await call(tool, args), /Istanbul/);
  // Use the latest minute's actual admissions if a call straddles a UTC boundary.
  try {
    await call(tool, args);
  } catch (error) {
    assert.match(error.message, /429|rate limit/i);
  }
  const overview = await (
    await fetch(login.url + "/api/overview", { headers })
  ).json();
  if (!overview.events.some((e) => e.outcome === "limited"))
    await assert.rejects(call(tool, args), /429|rate limit/i);
});

// No provider account is needed. The fixture accepts one temporary access token.
test("server auth → discovery, bearer delivery through the Box, policy and wake", async (t) => {
  const { name, cli, deploy, cwd, dir } = await trial(t);
  const token = randomUUID();
  await copyFile(
    new URL("./fixtures/http/server.mjs", import.meta.url),
    join(cwd, "server.mjs"),
  );
  await writeFile(
    join(cwd, ".env"),
    `TEST_MARKER=fixture-only\nTEST_ACCESS_TOKEN=${token}\n`,
    { mode: 0o600 },
  );
  const result = await deploy(
    "--dashboard",
    "--server-auth",
    "--path",
    "/rpc",
    "--env-file",
    ".env",
    "--start",
    "node server.mjs",
  );
  assert.equal(result.auth, "server");
  assert.equal((await cli("inspect", name)).auth, "server");
  const login = await cli("dashboard", name, "--credentials");
  const basic =
    "Basic " +
    Buffer.from(login.username + ":" + login.password).toString("base64");
  const read = async () => {
    const res = await fetch(login.url + "/api/overview", {
      redirect: "error",
      headers: { Authorization: basic },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert(data.serverAuth);
    assert(!JSON.stringify(data).includes(token));
    return data.tools;
  };
  assert.equal((await read()).length, 0);
  const saved = JSON.parse(
    await readFile(join(dir, result.id + ".json"), "utf8"),
  );
  assert(!saved.token && saved.serverAuth);
  const connect = async () => {
    const client = new Client({ name: "integration", version: "1" });
    t.after(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(result.url), {
        requestInit: {
          headers: { Authorization: "Bearer " + token },
          redirect: "error",
        },
      }),
    );
    return client;
  };
  const client = await connect();
  assert.equal((await client.listTools()).tools[0].name, "echo");
  assert.equal((await read())[0].name, "echo");
  const call = { name: "echo", arguments: { message: "ready" } };
  assert.match(JSON.stringify(await client.callTool(call)), /ready/);
  const update = await fetch(login.url + "/api/policy", {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: basic,
      Origin: login.url,
      "Content-Type": "application/json",
      "X-MCP-Box": "dashboard",
    },
    body: JSON.stringify({ tool: "echo", enabled: false }),
  });
  assert.equal(update.status, 200);
  assert.equal(
    (await cli("test", name, "--sleep")).status,
    "needs-authentication",
  );
  const after = await connect();
  assert.equal((await after.listTools()).tools.length, 0);
  await assert.rejects(after.callTool(call), /disabled|403/i);
});

test("same-origin OAuth → client registration, PKCE, consent, refresh and wake", async (t) => {
  const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
  const { name, cli, deploy, cwd } = await trial(t);
  const login = randomUUID();
  await copyFile(
    new URL("./fixtures/http/issuer.mjs", import.meta.url),
    join(cwd, "issuer.mjs"),
  );
  await writeFile(join(cwd, ".env"), `TEST_LOGIN=${login}\n`, { mode: 0o600 });
  const result = await deploy(
    "--dashboard",
    "--server-auth",
    "--path",
    "/rpc",
    "--env-file",
    ".env",
    "--allow-route",
    "/consent",
    "--start",
    "node issuer.mjs",
  );
  const serverUrl = new URL(result.url);
  const { origin } = serverUrl;
  const options = {
    serverUrl,
    resourceMetadataUrl: new URL(
      "/.well-known/oauth-protected-resource/rpc",
      origin,
    ),
  };
  let clientInfo, verifier, tokens, authorize;
  const redirectUrl = "http://127.0.0.1:8365/callback";
  const client = {
    redirectUrl,
    clientMetadata: {
      redirect_uris: [redirectUrl],
      token_endpoint_auth_method: "none",
      client_name: "mcp-box-test",
    },
    clientInformation: () => clientInfo,
    saveClientInformation: (x) => {
      clientInfo = x;
    },
    saveCodeVerifier: (x) => {
      verifier = x;
    },
    codeVerifier: () => verifier,
    tokens: () => tokens,
    saveTokens: (x) => {
      tokens = x;
    },
    redirectToAuthorization: (x) => {
      authorize = x;
    },
  };
  assert.equal(await auth(client, options), "REDIRECT");
  assert.equal(authorize.origin, origin);
  const page = await fetch(authorize, { redirect: "manual" });
  assert.equal(page.status, 302);
  const next = new URL(page.headers.get("location"), origin);
  assert.equal(next.href, origin + "/consent");
  const cookie = page.headers
    .getSetCookie()
    .find((c) => c.startsWith("login="));
  assert.ok(cookie);
  const consent = await fetch(next, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie.split(";")[0] },
    body: new URLSearchParams({ login }),
  });
  assert.equal(consent.status, 303);
  const authorizationCode = new URL(
    consent.headers.get("location"),
  ).searchParams.get("code");
  assert.ok(authorizationCode);
  assert.equal(
    await auth(client, { ...options, authorizationCode }),
    "AUTHORIZED",
  );
  const previous = tokens.access_token;
  assert.equal(await auth(client, options), "AUTHORIZED");
  assert(previous !== tokens.access_token);
  const mcp = new Client({ name: "test", version: "1" });
  t.after(() => mcp.close());
  await mcp.connect(
    new StreamableHTTPClientTransport(serverUrl, { authProvider: client }),
  );
  assert.equal((await mcp.listTools()).tools[0].name, "echo");
  for (const route of ["/private", "/api/overview", "/consent/more"])
    assert.equal((await fetch(origin + route)).status, 404);
  assert.equal(
    (await cli("test", name, "--sleep")).status,
    "needs-authentication",
  );
  assert.equal((await fetch(origin + "/private")).status, 404);
  assert.equal((await fetch(authorize, { redirect: "manual" })).status, 302);
});
