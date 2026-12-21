import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { mkdir, readFile, writeFile, stat, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { plan, configEntry, quote, safeEnv } from "../dist/plan.js";
import { withTemp, archive } from "../dist/source.js";
import { launchScript, buildScript } from "../dist/launcher.js";
import { load, save, forget, discover } from "../dist/access.js";
import {
  managed,
  resolveEndpoint,
  checkDeploymentName,
} from "../dist/boxes.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
function run(...args) {
  const env = {
    ...process.env,
    MCP_BOX_HOME: join(import.meta.dirname, "fixtures", ".mcp-box"),
    MCP_BOX_REDIS_DB: "",
    UPSTASH_BOX_API_KEY: "",
    MCP_BOX_TOKEN: "",
    UPSTASH_REDIS_REST_URL: "",
    UPSTASH_REDIS_REST_TOKEN: "",
  };
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
}

test("non-interactive usage and operational errors are machine-readable", () => {
  const missing = run("remove", "sample", "--json");
  assert.equal(missing.status, 2);
  assert.match(JSON.parse(missing.stderr).error, /--yes/);
  assert.equal(missing.stdout, "");
  const noKey = run("--json", "list");
  assert.equal(noKey.status, 1);
  assert.match(JSON.parse(noKey.stderr).error, /UPSTASH_BOX_API_KEY/);
  assert.equal(run("--help").status, 0);
});

test("dashboard is built in and obsolete sign-in flags are rejected", () => {
  for (const args of [
    ["deploy", "--dashboard", "--dry-run"],
    ["dashboard", "demo", "--credentials"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /unknown option/i);
    assert.equal(result.stdout, "");
  }
});

test("deploy help and missing credentials link to the relevant setup guide", () => {
  const box =
    "https://upstash.com/docs/box/overall/quickstart#1-get-your-api-key";
  const redis = "https://upstash.com/docs/redis/features/restapi#get-started";
  const help = run("deploy", "--help");
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes(box) && help.stdout.includes(redis));

  const server = ["--", "node", "example.js"];
  const plain = run("deploy", ...server);
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /UPSTASH_BOX_API_KEY/);
  assert.ok(plain.stderr.includes(box));
  assert.ok(!plain.stderr.includes(redis));

  const result = run("--json", "deploy", "--dashboard-redis", ...server);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const { error } = JSON.parse(result.stderr);
  assert.match(error, /UPSTASH_REDIS_REST_URL/);
  assert.match(error, /UPSTASH_REDIS_REST_TOKEN/);
  assert.ok(error.includes(redis));
  assert.ok(!error.includes(box));
});

test("deploy defaults to . only when no other input is selected", async () =>
  withTemp(async (cwd) => {
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ name: "demo", bin: "index.js" }),
    );
    await writeFile(join(cwd, "index.js"), "");
    await writeFile(
      join(cwd, "mcp.json"),
      JSON.stringify({
        mcpServers: { demo: { command: "uvx", args: ["demo"] } },
      }),
    );
    const preview = (...args) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [cli, "deploy", "--dry-run", "--json", ...args],
          { cwd, encoding: "utf8", env: { PATH: process.env.PATH } },
        ),
      );
    for (const flags of [[], ["--start", "node index.js"]]) {
      const implicit = preview(...flags);
      assert.equal(implicit.source, "local");
      assert.equal(implicit.fileCount, 2);
      assert.deepEqual(implicit, preview(".", ...flags));
    }
    for (const [source, ...flags] of [
      ["config", "--config", "mcp.json", "--server", "demo"],
      ["command", "--", "uvx", "demo"],
    ]) {
      const result = preview(...flags);
      assert.equal(result.source, source);
      assert.equal(result.fileCount, 0);
    }
    const empty = run("deploy", "--dry-run", "--json", "--");
    assert.equal(empty.status, 1);
    assert.match(JSON.parse(empty.stderr).error, /Missing executable/);
  }));
test("human help and previews are structured without dumping flags, arguments or nested JSON", () => {
  const help = run("--help").stdout;
  assert.match(help, /Deployment\n +run .*[\s\S]*Account\n/);
  assert.match(help, /Manage deployments/);
  assert.match(run("run", "--help").stdout, /--no-open/);
  const r = run(
    "deploy",
    "--dry-run",
    "--name",
    "demo",
    "--rate-limit",
    "25",
    "--disable-tool",
    "refund",
    "--",
    "node",
    "server.js",
    "--key",
    "runtime-only-key",
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Deployment preview[\s\S]*Name +demo/);
  assert.match(r.stdout, /Rate limit +25 calls\/min/);
  assert.match(r.stdout, /Disabled tools +refund/);
  assert.match(r.stdout, /No resources created/);
  assert.doesNotMatch(
    r.stdout + r.stderr,
    /\x1b|runtime-only-key|gatewayPort|\{"auth"/,
  );
});
test("name collisions suggest an available name within the deployment limit", () => {
  const existing = (name) => ({ name: "mcp-box-" + name });
  const rows = ["team", "team-2", "team-3"].map(existing);
  assert.throws(() => checkDeploymentName("team", rows), /--name team-4/);
  checkDeploymentName("team-4", rows);
  const long = "a".repeat(48);
  assert.throws(
    () => checkDeploymentName(long, [existing(long)]),
    /--name a{46}-2 /,
  );
});
test("dry-run separates server flags and requires no API key", () => {
  const x = run(
    "deploy",
    "--json",
    "--dry-run",
    "--",
    "npx",
    "-y",
    "@playwright/mcp@latest",
    "--name",
    "not-a-box-name",
    "--browser",
    "firefox",
  );
  assert.equal(x.status, 0, x.stderr);
  const v = JSON.parse(x.stdout);
  assert.equal(v.name, "playwright");
  assert.equal(v.browser, false);
  assert.equal(v.auth, "bearer");
  assert.equal(x.stderr, "");
});
test("only the Box option before -- enables browser provisioning", () => {
  const x = run(
    "deploy",
    "--json",
    "--dry-run",
    "--browser",
    "--",
    "npx",
    "-y",
    "@example/mcp@1.0.0",
  );
  assert.equal(x.status, 0, x.stderr);
  const v = JSON.parse(x.stdout);
  assert.equal(v.name, "example");
  assert.equal(v.browser, true);
});
test("package identity never changes the launch command or provisions a browser", async () => {
  for (const pkg of [
    "@playwright/mcp@latest",
    "chrome-devtools-mcp@1.16.0",
    "@example/mcp",
  ]) {
    const command = ["npx", "-y", pkg, "--port", "9001"];
    const standard = await plan(undefined, [...command], {}, "");
    const enabled = await plan(undefined, [...command], { browser: true }, "");
    assert.equal(standard.summary.browser, false);
    assert.equal(enabled.summary.browser, true);
    assert.deepEqual(standard.launch, command);
    assert.deepEqual(enabled.launch, command);
    const script = launchScript(standard, "site.example");
    assert.equal(launchScript(enabled, "site.example"), script);
    assert.doesNotMatch(
      script,
      /browser-control|9222|--browserUrl|--cdp-endpoint|--no-usage-statistics/,
    );
  }
});
test("source manifests and imported configs use the same browser defaults as direct commands", async () =>
  withTemp(async (dir) => {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "@playwright/mcp", bin: "cli.js" }),
    );
    const source = await plan(dir, [], {}, dir);
    assert.equal(source.summary.browser, false);
    assert.deepEqual(source.launch, ["node", "cli.js"]);
    const config = join(dir, "config.json");
    const args = [
      "-y",
      "chrome-devtools-mcp",
      "--browserUrl",
      "http://127.0.0.1:1234",
    ];
    await writeFile(
      config,
      JSON.stringify({ mcpServers: { demo: { command: "npx", args } } }),
    );
    const imported = await plan(undefined, [], { config, server: "demo" }, dir);
    assert.equal(imported.summary.browser, false);
    assert.deepEqual(imported.launch, ["npx", ...args]);
  }));
test("stdio configuration and env-file are selected explicitly and kept out of previews", async () =>
  withTemp(async (temp) => {
    const cfg = join(temp, "config.json"),
      file = join(temp, "vars");
    await writeFile(
      cfg,
      JSON.stringify({
        mcpServers: {
          app: {
            command: "uvx",
            args: ["service", "secret-arg"],
            env: { KEY: "secret-a" },
          },
        },
      }),
    );
    await writeFile(file, 'KEY=secret-b\nOTHER="secret-c"');
    const x = run(
      "deploy",
      "--server",
      "app",
      "--config",
      cfg,
      "--env-file",
      file,
      "--json",
      "--dry-run",
    );
    assert.equal(x.status, 0, x.stderr);
    assert.doesNotMatch(x.stdout + x.stderr, /secret-/);
    const p = JSON.parse(x.stdout);
    assert.deepEqual(p.envKeys, ["KEY", "OTHER"]);
    assert.equal(p.runtime, "python");
    assert.deepEqual(
      (
        await plan(
          undefined,
          [],
          { config: cfg, server: "app", envFile: file },
          temp,
        )
      ).env,
      { KEY: "secret-b", OTHER: "secret-c" },
    );
  }));
test("refuse remote config, reserved credentials and unsafe shell environment names", () => {
  assert.throws(() => safeEnv({ MCP_BOX_PRIVATE: "value" }), /reserved/);
  assert.throws(
    () =>
      configEntry(
        '{"mcpServers":{"test":{"url":"https://example.com"}}}',
        "test",
      ),
    /stdio/,
  );
  for (const k of [
    "UPSTASH_BOX_API_KEY",
    "UPSTASH_API_KEY",
    "MCP_BOX_TOKEN",
    "bad name",
    "X; touch",
  ])
    assert.throws(() => safeEnv({ [k]: "value" }));
});
test("CLI rejects incompatible inputs before provisioning", async () => {
  for (const args of [
    ["deploy", "--port", "70000", "--", "node"],
    ["deploy", "--name", "foo/bar", "--", "node"],
    ["deploy", "abc", "--", "node"],
    ["deploy", "--config", "foo"],
    ["deploy", "https://notgithub.com/a/b"],
  ]) {
    const x = run("--json", ...args);
    assert.equal(x.status, 1);
    assert.doesNotMatch(JSON.parse(x.stderr).error, /UPSTASH_BOX_API_KEY/);
  }
});
test("safe archive contains executable files and skips symlinks, credentials and ignored paths", async () =>
  withTemp(async (tmp) => {
    const dir = join(tmp, "test app");
    await mkdir(join(dir, "sub"), { recursive: true });
    await mkdir(join(dir, ".clerk"));
    await mkdir(join(dir, "sub", ".workos"));
    for (const [f, body] of Object.entries({
      ".clerk/config.json": "local provider data",
      "sub/.workos/config.json": "local provider data",
      ".gitignore": "private/\nignored\n",
      "private.txt": "keep",
      "sub/.gitignore": "nested",
      "sub/nested": "skip",
      ".mcpboxignore": "secret.txt",
      ".env": "TOP_SECRET",
      "runtime.env": "TOP_SECRET",
      "claude_desktop_config.json": "TOP_SECRET",
      vars: "TOKEN=secret",
      ".npmrc": "no",
      id_rsa: "no",
      "secret.txt": "no",
      ignored: "no",
      "sub/key.pem": "no",
      "package.json": '{"bin":{"hello":"./cli.mjs"}}',
    }))
      await writeFile(join(dir, f), body);
    await writeFile(join(dir, "cli.mjs"), "#!/usr/bin/env node\n", {
      mode: 0o755,
    });
    await symlink("private.txt", join(dir, "sym"));
    await symlink("sub", join(dir, "symlinked-dir"));
    const p = await plan(dir, [], { envFile: join(dir, "vars") }, tmp);
    assert.deepEqual(p.launch, ["node", "./cli.mjs"]);
    assert.match(p.build, /npm install/);
    assert.deepEqual(
      p.files.sort(),
      [
        ".gitignore",
        ".mcpboxignore",
        "cli.mjs",
        "package.json",
        "private.txt",
        "sub/.gitignore",
      ].sort(),
    );
    const tar = join(tmp, "src.tgz");
    await archive(dir, p.files, tar);
    assert.match(
      execFileSync("tar", ["-tzf", tar], { encoding: "utf8" }),
      /cli.mjs/,
    );
    await assert.rejects(plan(dir, [], { subdir: "../out" }, tmp), /subdir/);
    await assert.rejects(
      plan(dir, [], { subdir: "symlinked-dir" }, tmp),
      /symlink/,
    );
  }));
test("Node lockfiles, build scripts and native HTTP overrides", async () =>
  withTemp(async (tmp) => {
    await writeFile(
      join(tmp, "package.json"),
      '{"scripts":{"start":"server","build":"tsc"}}',
    );
    await writeFile(join(tmp, "package-lock.json"), "{}");
    const p = await plan(
      tmp,
      [],
      { transport: "http", path: "/api/mcp", port: "4567", name: "web" },
      tmp,
    );
    assert.match(p.build, /npm ci.*npm run build/);
    assert.deepEqual(p.launch, ["npm", "start"]);
    const script = launchScript(p, "site.example");
    assert.match(script, /PORT=4567/);
    assert.doesNotMatch(script, /mcp-proxy/);
  }));
test("Python scripts, manual overrides and paths with spaces", async () =>
  withTemp(async (tmp) => {
    await mkdir(join(tmp, "demo app"));
    await writeFile(
      join(tmp, "demo app", "pyproject.toml"),
      '[project.scripts]\nserver = "m:main"\n',
    );
    const p = await plan(tmp, [], { subdir: "demo app" }, tmp);
    assert.equal(p.summary.runtime, "python");
    assert.deepEqual(p.launch, ["uv", "run", "--no-sync", "server"]);
    assert.match(buildScript(p), /demo app'/);
    const custom = await plan(
      tmp,
      [],
      { build: "make", start: "serve --local" },
      tmp,
    );
    assert.deepEqual(custom.launch, ["sh", "-c", "serve --local"]);
  }));
test("init script keeps the upstream private and preserves literal arguments", async () => {
  const arg = "value' $VAR $(echo bad)\n; cat";
  const p = await plan(undefined, ["npx", "-y", "@example/mcp", arg], {}, "");
  const s = launchScript(p, "abc.box.upstash.dev");
  assert.ok(s.includes("--host 127.0.0.1"));
  assert.ok(s.includes(quote(arg)));
  assert.ok(!s.includes("npm install"));
  assert.equal(
    execFileSync("sh", ["-c", `printf %s ${quote(arg)}`], { encoding: "utf8" }),
    arg,
  );
  assert.equal(spawnSync("sh", ["-n"], { input: s }).status, 0);
});
test("credential ownership and replacement checks", async () =>
  withTemp(async (dir) => {
    const old = process.env.MCP_BOX_HOME;
    process.env.MCP_BOX_HOME = dir;
    try {
      const id = "sample-1",
        url = "https://demo.example";
      await save(id, {
        origin: url,
        path: "/rpc",
        token: "test-secret",
        createdAt: 123,
      });
      assert.equal((await stat(join(dir, id + ".json"))).mode & 0o777, 0o600);
      assert.equal((await load(id)).token, "test-secret");
      const row = {
        id,
        labels: ["mcp-box", "mcp-v1", "port-3000"],
        name: "mcp-box-demo",
        status: "idle",
      };
      assert.ok(managed(row));
      assert.ok(!managed({ ...row, labels: ["mcp-box"] }));
      const p = { url, created_at: 123, port: 3000, bearer_token: true };
      const box = { listPublicURLs: async () => ({ publicURLs: [p] }) };
      assert.equal((await resolveEndpoint(row, box)).url, url + "/rpc");
      p.created_at++;
      await assert.rejects(resolveEndpoint(row, box), /changed/);
      await forget(id);
      await assert.rejects(readFile(join(dir, id + ".json")), /ENOENT/);
    } finally {
      if (old === undefined) delete process.env.MCP_BOX_HOME;
      else process.env.MCP_BOX_HOME = old;
    }
  }));
test("MCP discovery follows long lists, deduplicates names and rejects loops with bearer auth", async (t) => {
  let loop = false;
  const calls = [];
  const s = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer access")
      return res.writeHead(401).end();
    if (req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    for await (const c of req) body += c;
    const { method, params, id } = JSON.parse(body);
    calls.push(method);
    if (id === undefined) return res.writeHead(202).end();
    const page = Number(params?.cursor ?? 0);
    const tool = { name: "item_" + page, inputSchema: { type: "object" } };
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "demo", version: "1" },
          }
        : {
            tools: [tool, tool],
            nextCursor: loop ? "1" : page < 101 ? String(page + 1) : undefined,
          };
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
  t.after(() => s.close());
  const endpoint = {
    url: `http://127.0.0.1:${s.address().port}/mcp`,
    token: "access",
  };
  const r = await discover(endpoint);
  assert.deepEqual(
    r.tools.map((t) => t.name),
    Array.from({ length: 102 }, (_, i) => "item_" + i),
  );
  assert.equal(calls.filter((m) => m === "tools/list").length, 102);
  loop = true;
  await assert.rejects(discover(endpoint), /Invalid tool pagination/);
});
test("server.json selects the checked-out workspace instead of installing a registry version", async () =>
  withTemp(async (dir) => {
    await mkdir(join(dir, "pkg"));
    await writeFile(
      join(dir, "server.json"),
      JSON.stringify({
        packages: [
          { registryType: "npm", identifier: "@org/mcp", version: "0.0.1" },
        ],
      }),
    );
    await writeFile(join(dir, "package.json"), '{"private":true}');
    await writeFile(
      join(dir, "pkg/package.json"),
      '{"name":"@org/mcp","bin":"cli.js"}',
    );
    const p = await plan(dir, [], {}, dir);
    assert.equal(p.source.subdir, "pkg");
    assert.deepEqual(p.launch, ["node", "cli.js"]);
  }));
test("auto selects HTTP when passed a native transport flag", async () => {
  const p = await plan(
    undefined,
    ["npx", "server", "--transport", "http"],
    {},
    "",
  );
  assert.equal(p.summary.transport, "http");
  await assert.rejects(
    plan(undefined, ["echo"], { path: "//host" }, ""),
    /absolute path/,
  );
});

test("a failed build rolls back only the Box allocated by the current deployment", async (t) => {
  const { Box } = await import("@upstash/box");
  const { deploy } = await import("../dist/boxes.js");
  const old = process.env.UPSTASH_BOX_API_KEY;
  const oldRedis = [
    process.env.UPSTASH_REDIS_REST_URL,
    process.env.UPSTASH_REDIS_REST_TOKEN,
  ];
  process.env.UPSTASH_REDIS_REST_URL = "https://fixture.upstash.io";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-redis";
  process.env.UPSTASH_BOX_API_KEY = "unit-test-only";
  t.after(() => {
    ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"].forEach((key, i) => {
      if (oldRedis[i] === undefined) delete process.env[key];
      else process.env[key] = oldRedis[i];
    });
    if (old === undefined) delete process.env.UPSTASH_BOX_API_KEY;
    else process.env.UPSTASH_BOX_API_KEY = old;
  });
  const removed = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://fixture.upstash.io");
    const [command] = JSON.parse(options.body);
    return Response.json({ result: command === "SET" ? "OK" : 0 });
  });
  t.mock.method(Box, "list", async () => [
    {
      id: "other",
      name: "mcp-box-existing",
      labels: ["mcp-box", "mcp-v1"],
      status: "idle",
    },
  ]);
  const create = t.mock.method(Box, "create", async () => ({
    id: "disposable",
    exec: { command: async () => ({ exitCode: 1, stderr: "fixture failed" }) },
    delete: async () => removed.push("disposable"),
  }));
  await withTemp(async (tmp) => {
    const p = await plan(
      undefined,
      ["node", "cli.js"],
      {
        name: "existing",
        dashboardRedis: true,
      },
      tmp,
    );
    await assert.rejects(
      deploy(p, tmp, () => {}),
      /already exists/,
    );
    assert.equal(create.mock.calls.length, 0);
    p.summary.name = "new-server";
    await assert.rejects(
      deploy(p, tmp, () => {}),
      /fixture failed/,
    );
    assert.deepEqual(removed, ["disposable"]);
  });
});

test("remote sources and non-terminal wizard calls fail without prompting", () => {
  for (const source of [
    "https://github.com/example/project",
    "git@github.com:example/project.git",
  ]) {
    const result = run("--json", "deploy", source, "--dry-run");
    assert.match(JSON.parse(result.stderr).error, /local directory/);
  }
  assert.equal(run("deploy", "--ref", "main", "--dry-run").status, 2);
  const result = run("run", "--json");
  assert.match(JSON.parse(result.stderr).error, /terminal/);
});
