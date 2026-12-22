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
        env: {
          ...process.env,
          MCP_BOX_HOME: join(dir, "credentials"),
          MCP_BOX_TOKEN: "",
        },
      },
    );
    return JSON.parse(stdout);
  };
  let active;
  const deploy = async (...args) => {
    const result = await cli(
      "deploy",
      "--name",
      name,
      "--dashboard-redis",
      ...args,
    );
    active = result.id;
    t.after(async () => {
      const current = await cli("list");
      const named = current.filter((row) => row.name === name);
      if (named.length === 1 && named[0].id === active) {
        assert.equal((await cli("remove", name, "--yes")).removed, true);
        await cleanTestNamespace(result.deploymentId);
      } else if (!active && named.length === 0) {
        // The original was removed and the replacement failed before activation.
        await cleanTestNamespace(result.deploymentId);
      }
      await rm(dir, { recursive: true, force: true });
    });
    assert.equal(
      result.status,
      args.includes("--server-auth") ? "needs-authentication" : "connected",
    );
    if (!args.includes("--public"))
      assert.equal((await fetch(result.url)).status, 401);
    return result;
  };
  const restore = async (...args) => {
    const previous = active;
    assert.ok(previous);
    assert.equal((await cli("inspect", name)).id, previous);
    assert.equal((await cli("remove", name, "--yes")).removed, true);
    active = undefined;
    const replacement = await cli("restore", name, ...args);
    active = replacement.id;
    return replacement;
  };
  return { name, dir, cwd, deploy, restore, cli };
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
  const docs = async () =>
    await (await fetch(result.dashboardUrl + "/api/docs")).json();
  const catalog = await docs();
  assert.ok(catalog.tools.some((t) => t.description && t.inputs.length));
  await cli("pause", name);
  const restored = await docs();
  assert.equal(restored.snapshot, true);
  assert.equal(restored.catalogWarning, null);
  assert.deepEqual(restored.tools, catalog.tools);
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

test("restore → private docs, saved policy and rotated sessions survive wake", async (t) => {
  const { cwd, cli, name, deploy, restore } = await trial(t);
  await copyFile(
    new URL("./fixtures/http/server.mjs", import.meta.url),
    join(cwd, "server.mjs"),
  );
  await writeFile(join(cwd, "runtime.env"), "TEST_MARKER=fixture-only");
  const source = ["--start", "node server.mjs", "--env-file", "runtime.env"];
  const first = await deploy(
    ...source,
    "--transport",
    "http",
    "--path",
    "/rpc",
    "--disable-tool",
    "echo",
  );
  async function checkPrivateDocs({ dashboardUrl }, headers) {
    const page = await fetch(dashboardUrl + "/docs", { redirect: "error" });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /id="signin"/);
    const api = dashboardUrl + "/api/docs";
    assert.equal((await fetch(api, { redirect: "error" })).status, 401);
    assert.equal(
      (await fetch(api, { headers, redirect: "error" })).status,
      200,
    );
  }
  const stale = await dashboardSession(first, cli);
  const changed = await cli("config", name, "--feature", "publicDocs=off");
  assert.equal(changed.features.publicDocs, false);
  await checkPrivateDocs(first, stale);
  const next = await restore(...source);
  assert.equal(next.deploymentId, first.deploymentId);
  assert.equal(next.previousBoxId, first.id);
  assert.notEqual(next.id, first.id);
  assert.notEqual(next.url, first.url);
  assert.notEqual(next.dashboardUrl, first.dashboardUrl);
  assert.equal((await fetch(next.url)).status, 401);
  const url = next.dashboardUrl + "/api/overview";
  assert.equal(
    (await fetch(url, { headers: stale, redirect: "error" })).status,
    401,
  );
  const headers = await dashboardSession(next, cli);
  const overview = await (
    await fetch(url, { headers, redirect: "error" })
  ).json();
  assert.equal(overview.tools.find((t) => t.name === "echo").enabled, 0);
  assert.equal(overview.features.publicDocs, false);
  await checkPrivateDocs(next, headers);
  assert.equal((await cli("test", name, "--sleep")).tools, 0);
  await checkPrivateDocs(next, headers);
});

test("public HTTP → private dashboard, optional controls disabled, docs populated", async (t) => {
  const { cwd, cli, deploy, name } = await trial(t);
  await copyFile(
    new URL("./fixtures/http/server.mjs", import.meta.url),
    join(cwd, "server.mjs"),
  );
  await writeFile(join(cwd, ".env"), "TEST_MARKER=fixture-only");
  const result = await deploy(
    "--public",
    "--transport",
    "http",
    "--start",
    "node server.mjs",
    "--env-file",
    ".env",
    "--path",
    "/rpc",
    "--no-rate-limits",
    "--no-activity",
    "--no-tool-controls",
  );
  assert.equal(result.auth, "public");
  assert.equal((await cli("tools", name))[0].name, "echo");
  const api = result.dashboardUrl + "/api/";
  assert.equal((await fetch(api + "docs")).status, 200);
  const headers = await dashboardSession(result, cli);
  const overview = await (await fetch(api + "overview", { headers })).json();
  assert.deepEqual(overview.features, {
    rateLimits: false,
    activity: false,
    toolControls: false,
    publicDocs: true,
  });
  assert.equal(
    (await (await fetch(api + "docs", { headers })).json()).tools[0].name,
    "echo",
  );
  for (const change of [{ enabled: false }, { limit: 1 }]) {
    const edit = await fetch(api + "policy", {
      method: "POST",
      headers: {
        ...headers,
        Origin: result.dashboardUrl,
        "Content-Type": "application/json",
        "X-MCP-Box": "dashboard",
      },
      body: JSON.stringify({ tool: "echo", ...change }),
    });
    assert.equal(edit.status, 403);
  }
});

test("redeploy HTTP → keep URLs, token, dashboard session and limits, then roll back a broken version", async (t) => {
  const { name, dir, cwd, cli, deploy } = await trial(t);
  const entry = join(cwd, "server.mjs");
  const code = await readFile(
    new URL("./fixtures/http/server.mjs", import.meta.url),
    "utf8",
  );
  await writeFile(entry, code);
  await writeFile(join(cwd, "vars"), "TEST_MARKER=fixture-only");
  const first = await deploy(
    "--start",
    "node server.mjs",
    "--path",
    "/rpc",
    "--env-file",
    "vars",
    "--build",
    "node --check server.mjs && test ! -f vars",
  );
  const headers = await dashboardSession(first, cli);
  const action = await clientFor(dir, first);
  assert.match(await action("echo", {}), /echo/);
  const policy = await fetch(first.dashboardUrl + "/api/policy", {
    method: "POST",
    headers: {
      ...headers,
      Origin: first.dashboardUrl,
      "Content-Type": "application/json",
      "X-MCP-Box": "dashboard",
    },
    body: JSON.stringify({ tool: "echo", limit: 42, enabled: true }),
  });
  assert.equal(policy.status, 200);
  await policy.json();
  await writeFile(entry, "not valid javascript");
  await assert.rejects(cli("redeploy", name), /Server build failed/);
  assert.match(await action("echo", {}), /echo/);
  await writeFile(entry, code.replace('?? "echo"', '?? "release-two"'));
  const next = await cli("redeploy", name);
  for (const key of ["id", "url", "dashboardUrl", "docsUrl", "auth"])
    assert.equal(next[key], first[key]);
  assert.equal(next.redeployed, true);
  assert.match(await action("echo", {}), /release-two/);
  assert.equal((await cli("test", name, "--sleep")).tools, 1);
  const overview = await fetch(first.dashboardUrl + "/api/overview", {
    headers,
  });
  assert.equal(overview.status, 200);
  assert.equal(
    (await overview.json()).tools.find((r) => r.name === "echo").rpm,
    42,
  );
  await writeFile(entry, "process.exit(1)");
  await assert.rejects(
    cli("redeploy", name),
    /previous version is running again/,
  );
  assert.match(await action("echo", {}), /release-two/);
  await writeFile(entry, code.replace('?? "echo"', '?? "release-three"'));
  assert.equal((await cli("redeploy", name, ".")).id, first.id);
  assert.match(await action("echo", {}), /release-three/);
});

async function clientFor(dir, result) {
  const { token } = JSON.parse(
    await readFile(join(dir, "credentials", result.id + ".json"), "utf8"),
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

test("local workspace → inferred package binary and tool call after sleep", async (t) => {
  const { name, dir, cwd, cli, deploy } = await trial(t);
  const subdir = "packages/echo";
  await mkdir(join(cwd, subdir), { recursive: true });
  await copyFile(
    new URL("./fixtures/http/server.mjs", import.meta.url),
    join(cwd, subdir, "server.mjs"),
  );
  await writeFile(
    join(cwd, subdir, "package.json"),
    JSON.stringify({ name: "echo", bin: "server.mjs" }),
  );
  await writeFile(join(cwd, ".env"), "TEST_MARKER=fixture-only");
  const result = await deploy(
    ".",
    "--subdir",
    subdir,
    "--env-file",
    ".env",
    "--path",
    "/rpc",
  );
  const info = await cli("inspect", name);
  assert.equal(info.auth, "bearer");
  assert.equal(info.subdir, subdir);
  const call = await clientFor(dir, result);
  await cli("test", name, "--sleep");
  const message = randomUUID();
  assert.ok((await call("echo", { message })).includes(message));
});
test("local stdio → redeploy a changed server and discover new tools after wake", async (t) => {
  const { name, dir, cwd, cli, deploy } = await trial(t);
  await writeFile(
    join(cwd, "server.mjs"),
    `import { createInterface } from "node:readline";
import {readFileSync} from "node:fs";
const name=readFileSync("version","utf8");
for await(const line of createInterface({input:process.stdin})){
 const {method,id,params}=JSON.parse(line);
 if(id===undefined) continue;
 const result=method==="initialize" ? { protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name,version:"1"} } :
 method==="tools/list" ? {tools:[{name,inputSchema:{type:"object"}}]} : {content:[{type:"text",text:name}]};
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
}`,
  );
  await writeFile(join(cwd, "version"), "first");
  const result = await deploy(
    "--transport",
    "stdio",
    "--start",
    "node server.mjs",
  );
  const action = await clientFor(dir, result);
  assert.match(await action("first", {}), /first/);
  await writeFile(join(cwd, "version"), "second");
  const next = await cli("redeploy", name);
  assert.equal(next.url, result.url);
  assert.equal((await cli("test", name, "--sleep")).tools, 1);
  assert.deepEqual(
    (await cli("tools", name)).map((t) => t.name),
    ["second"],
  );
  assert.match(await action("second", {}), /second/);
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

// The live trials run sequentially against an otherwise empty disposable DB.
// Only delete keys belonging to the deployment removed by this trial.
async function cleanTestNamespace(id) {
  assert.match(id, /^[a-zA-Z0-9_-]+$/);
  const prefix = "mcp-box:{" + id + "}:";
  const { UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: key } =
    process.env;
  assert.match(url, /^https:\/\/[a-z0-9.-]+\.upstash\.io\/?$/i);
  const command = async (...args) => {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
    });
    assert.equal(response.ok, true);
    const { result } = await response.json();
    assert.notEqual(result, undefined);
    return result;
  };
  const keys = new Set();
  let cursor = "0";
  do {
    const [next, matches] = await command(
      "SCAN",
      cursor,
      "MATCH",
      prefix + "*",
      "COUNT",
      100,
    );
    for (const item of matches) {
      assert.ok(item.startsWith(prefix));
      keys.add(item);
    }
    cursor = String(next);
  } while (cursor !== "0");
  const remaining = [...keys];
  while (remaining.length) await command("DEL", ...remaining.splice(0, 100));
}

async function dashboardSession(result, cli) {
  const login = await cli("dashboard", result.name, "--link");
  const link = new URL(login.url);
  assert.equal(link.origin, result.dashboardUrl);
  assert.equal(link.pathname, "/login");
  assert.equal(login.expiresIn, 60);
  const token = new URLSearchParams(link.hash.slice(1)).get("dashboard");
  assert.ok(token && token.length === 43);
  const redeem = () =>
    fetch(result.dashboardUrl + "/api/verify", {
      method: "POST",
      redirect: "error",
      headers: {
        "X-MCP-Box": "dashboard",
        Origin: result.dashboardUrl,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token }),
    });
  const response = await redeem();
  assert.equal(response.status, 200);
  assert.equal((await redeem()).status, 401);
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Host-mcpbox="));
  assert(cookie && cookie.includes("Secure") && cookie.includes("HttpOnly"));
  return { Cookie: cookie.split(";")[0] };
}

test("dashboard → protected UI, per-tool policy, call blocking and durable history", async (t) => {
  const { name, dir, cli, deploy } = await trial(t);
  const result = await deploy("--", "uvx", "mcp-server-time@2026.12.5");
  assert.equal(result.docsUrl, result.dashboardUrl + "/docs");
  assert.match(await (await fetch(result.dashboardUrl)).text(), /id="signin"/);
  assert.match(await (await fetch(result.docsUrl)).text(), /data-public-docs/);
  assert.equal(
    (await fetch(result.dashboardUrl + "/api/overview")).status,
    401,
  );
  assert.deepEqual(await cli("dashboard", name), { url: result.dashboardUrl });
  assert.deepEqual(await cli("docs", name), { url: result.docsUrl });
  const login = await cli("dashboard", name);
  const headers = await dashboardSession(result, cli);
  assert.equal(
    (await fetch(result.docsUrl, { headers, redirect: "error" })).status,
    200,
  );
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
  assert(snapshot.usage.some((e) => e.outcome === "disabled"));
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
  const login = await cli("dashboard", name);
  const headers = await dashboardSession(result, cli);
  const read = async () => {
    const res = await fetch(login.url + "/api/overview", {
      redirect: "error",
      headers,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert(data.serverAuth);
    assert(!JSON.stringify(data).includes(token));
    return data.tools;
  };
  assert.equal((await read()).length, 0);
  const saved = JSON.parse(
    await readFile(join(dir, "credentials", result.id + ".json"), "utf8"),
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
      ...headers,
      Origin: login.url,
      "Content-Type": "application/json",
      "X-MCP-Box": "dashboard",
    },
    body: JSON.stringify({ tool: "echo", enabled: false }),
  });
  assert.equal(update.status, 200);
  const refreshed = await cli("redeploy", name);
  assert.equal(refreshed.status, "needs-authentication");
  assert.equal(refreshed.url, result.url);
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
  const { name, cli, deploy, cwd, dir } = await trial(t);
  const login = randomUUID();
  await copyFile(
    new URL("./fixtures/http/issuer.mjs", import.meta.url),
    join(cwd, "issuer.mjs"),
  );
  await writeFile(join(cwd, ".env"), `TEST_LOGIN=${login}\n`, { mode: 0o600 });
  const result = await deploy(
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
  const dashboardHeaders = await dashboardSession(result, cli);
  const docs = async () =>
    (
      await (
        await fetch(result.dashboardUrl + "/api/docs", {
          headers: dashboardHeaders,
        })
      ).json()
    ).tools;
  assert.deepEqual(await docs(), []);
  await assert.rejects(cli("tools", name), /--login/);
  const attempt = run(
    process.execPath,
    [executable, "--json", "tools", name, "--login", "--no-browser"],
    {
      cwd,
      timeout: 90000,
      env: {
        ...process.env,
        MCP_BOX_HOME: join(dir, "credentials"),
        MCP_BOX_TOKEN: "",
      },
    },
  );
  const redirect = await Promise.race([
    new Promise((resolve) => {
      let buffer = "";
      attempt.child.stderr.on("data", (chunk) => {
        buffer += chunk;
        const link = buffer.match(/https:\/\/[^\n]+\n/);
        if (link) resolve(new URL(link[0].trim()));
      });
    }),
    attempt.then(() => assert.fail("Missing sign-in request")),
  ]);
  assert.equal(redirect.origin, origin);
  const page1 = await fetch(redirect, { redirect: "manual" });
  const approve = await fetch(origin + "/consent", {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: page1.headers.get("set-cookie").split(";")[0] },
    body: new URLSearchParams({ login }),
  });
  const callback = new URL(approve.headers.get("location"));
  assert.equal(
    callback.origin,
    new URL(redirect.searchParams.get("redirect_uri")).origin,
  );
  assert.equal(callback.hostname, "127.0.0.1");
  assert.equal((await fetch(callback)).status, 200);
  assert.deepEqual(
    JSON.parse((await attempt).stdout).map((t) => t.name),
    ["echo"],
  );
  const catalog = await docs();
  assert.deepEqual(catalog, [
    {
      name: "echo",
      description: "Echo a message",
      inputs: [{ name: "message", type: "string", required: true }],
      limit: 0,
    },
  ]);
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
  // The issuer loses all access tokens on restart. Read docs before any new login.
  const restored = await (
    await fetch(result.dashboardUrl + "/api/docs", {
      headers: dashboardHeaders,
    })
  ).json();
  assert.equal(restored.snapshot, true);
  assert.equal(restored.catalogWarning, null);
  assert.deepEqual(restored.tools, catalog);
  assert.equal((await fetch(authorize, { redirect: "manual" })).status, 302);
});
