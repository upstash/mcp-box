import { dashboardLogin } from "./fixtures/dashboard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  readFile,
  writeFile,
  symlink,
  readdir,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withTemp, archive } from "../dist/source.js";
import { plan } from "../dist/plan.js";
import { launchScript, setupDir } from "../dist/launcher.js";
import {
  deploymentLogCommand,
  followLogs,
  withDeploymentProgress,
} from "../dist/logs.js";
import {
  clean,
  cleanLog,
  deploymentLog,
  logFilter,
} from "../dist/diagnostics.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixture = new URL("./fixtures/box.mjs", import.meta.url).href;

test("follow preserves duplicate lines, large bursts and split UTF-8 without exposing split bearer tokens", async () => {
  const seen = [];
  let closed = 0;
  const box = {
    exec: {
      async session({ argv, onStdout }) {
        assert.deepEqual(argv, [
          "tail",
          "-n",
          "2",
          "-F",
          "/workspace/home/.mcp-box/server.log",
        ]);
        return {
          async wait() {
            onStdout(Buffer.from("same\nsame\n"));
            onStdout(Buffer.from("same\nsame\na\nb\nc\nBearer split-"));
            const bytes = Buffer.from("token\r\nİstanbul\nend");
            onStdout(bytes.subarray(0, 8));
            onStdout(bytes.subarray(8));
            onStdout(Buffer.from("\nCookie: sid=first-"));
            onStdout(Buffer.from("part; csrf=second\n"));
            onStdout(Buffer.from("-----BEGIN PRIVATE KEY-----\n"));
            onStdout(
              Buffer.from("body-content\n-----END PRIVATE KEY-----\nready\n"),
            );
            return 0;
          },
          close() {
            closed++;
          },
        };
      },
    },
  };
  const filter = logFilter();
  await followLogs(box, 2, (lines) => seen.push(...lines.map(filter)));
  assert.deepEqual(seen, [
    "same",
    "same",
    "same",
    "same",
    "a",
    "b",
    "c",
    "Bearer [redacted]",
    "İstanbul",
    "end",
    "Cookie: [redacted]",
    "[redacted]",
    "[redacted]",
    "[redacted]",
    "ready",
  ]);
  assert.equal(closed, 1);
});
test("follow closes its command session if the stream fails", async () => {
  let closed = false;
  const box = {
    exec: {
      async session() {
        return {
          async wait() {
            return -1;
          },
          close() {
            closed = true;
          },
        };
      },
    },
  };
  await assert.rejects(
    followLogs(box, 10, () => {}),
    /exit code -1/,
  );
  assert.equal(closed, true);
});

test("map the public origin without evaluating shell expressions", async () =>
  withTemp(async (dir) => {
    const envFile = join(dir, "runtime.env");
    await writeFile(
      envFile,
      "PUBLIC_URL=${MCP_BOX_ORIGIN}\nEXAMPLE=$(echo literal)\n",
    );
    const p = await plan(undefined, ["node", "sample.js"], {
      serverAuth: true,
      envFile,
    });
    assert.equal(p.env.PUBLIC_URL, "${MCP_BOX_ORIGIN}");
    assert.equal(p.env.EXAMPLE, "$(echo literal)");
  }));

async function setupLogging(state, env = {}) {
  await copyFile(
    new URL("../dashboard/log_filter.py", import.meta.url),
    join(state, "log_filter.py"),
  );
  await writeFile(join(state, "environment.json"), JSON.stringify(env), {
    mode: 0o600,
  });
}

test("native HTTP pins the listener and does not source secrets into the supervisor", async () =>
  withTemp(async (dir) => {
    await mkdir(join(dir, "app"));
    await mkdir(join(dir, ".mcp-box"));
    await setupLogging(join(dir, ".mcp-box"));
    const envFile = join(dir, ".mcp-box/env.sh");
    await writeFile(
      envFile,
      "export PORT=8080\nHOST=127.0.0.1\nEXAMPLE=kept\n",
    );
    const p = await plan(
      undefined,
      ["sh", "-c", 'echo "$HOST:$PORT $EXAMPLE"'],
      { transport: "http", port: "4040", envFile },
      dir,
    );
    const script = launchScript(p, "example.invalid")
      .replaceAll("/workspace/home", dir)
      .replace(
        `${dir}/.mcp-box/admin/bin/python -I ${dir}/.mcp-box/gateway.py `,
        "",
      );
    execFileSync("sh", ["-s"], { input: script });
    assert.equal(
      await readFile(join(dir, ".mcp-box/server.log"), "utf8"),
      "127.0.0.1:4040 \n",
    );
    assert.equal(p.env.EXAMPLE, "kept");
    assert.match(p.summary.warnings.join(" "), /PORT=4040/);
  }));

test("launch keeps the application PID, environment and arguments while rotating both output streams", async () =>
  withTemp(async (dir) => {
    const state = join(dir, ".mcp-box");
    const memory = join(dir, "ram");
    await mkdir(memory);
    execFileSync("sh", [
      "-c",
      setupDir
        .replaceAll("/workspace/home", dir)
        .replaceAll("/dev/shm", memory),
    ]);
    await setupLogging(state, { APP_SECRET: "quiet-value" });
    const arg = "literal ' $PATH && echo";
    const command = [
      process.execPath,
      "-e",
      'process.stdout.write(("x".repeat(8179)+" quiet-value\\n").repeat(1536),()=>process.stderr.write("Cookie: sid=stderr-cookie\\n"+JSON.stringify([process.pid,process.env.APP_SECRET,process.argv[1]])+"\\n"))',
      arg,
    ];
    const p = await plan(
      undefined,
      command,
      { name: "rotate", transport: "http" },
      dir,
    );
    const script = launchScript(p, "example.invalid")
      .replaceAll("/workspace/home", dir)
      .replace(
        `${dir}/.mcp-box/admin/bin/python -I ${dir}/.mcp-box/gateway.py `,
        "",
      );
    const run = spawnSync("sh", ["-s"], {
      input: script,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(run.status, 0, run.stderr);
    const log = join(state, "server.log");
    for (const path of [log, join(memory, "mcp-box-server.log.1")]) {
      const { size, mode } = await stat(path);
      assert(size > 0 && size <= 5 * 1024 * 1024);
      assert.equal(mode & 0o077, 0);
      const output = await readFile(path, "utf8");
      assert(!output.includes("quiet-value"));
      assert(output.includes(" [redacted]\n"));
    }
    assert.deepEqual((await readdir(state)).sort(), [
      "environment.json",
      "log_filter.py",
      "server.log",
    ]);
    const text = await readFile(log, "utf8");
    assert(!text.includes("stderr-cookie"));
    assert(text.includes("Cookie: [redacted]"));
    assert(text.endsWith(JSON.stringify([run.pid, null, arg]) + "\n"));
  }));

test("logs filters unlabelled saved tokens and credentials in both output modes", async () =>
  withTemp(async (dir) => {
    await writeFile(
      join(dir, "box_123.json"),
      JSON.stringify({
        origin: "https://abc123.example.invalid",
        path: "/mcp",
        createdAt: 123,
        token: "fixture-preview-token",
        dashboard: dashboardLogin,
      }),
    );
    for (const args of [[], ["--json"]]) {
      const out = execFileSync(
        process.execPath,
        ["--import", fixture, cli, ...args, "logs", "demo"],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            MCP_BOX_HOME: dir,
            FIXTURE_MODE: "log-secrets",
            UPSTASH_BOX_API_KEY: "offline",
          },
        },
      );
      const lines = args.length
        ? JSON.parse(out).lines
        : out.trim().split("\n");
      assert.deepEqual(lines, [
        "starting [redacted]",
        "Cookie: [redacted]",
        "Authorization: Basic [redacted]",
        "redis://[redacted]@localhost",
        "listening on 3001",
      ]);
    }
  }));

test("redact full log values before matching assignments or shortening errors", () => {
  const secret = 'snow "and" rain';
  const input = [
    "password=" + secret,
    JSON.stringify({ message: secret }),
    "next=" + encodeURIComponent(secret),
    "\x1b[31mX-API-Key:\x1b[0m hidden",
    "POST /?X-Amz-Signature=hidden&ok=1",
    '{"client_secret":"part \\"quoted\\" hidden"}',
    "ready on 127.0.0.1:3001",
  ].join("\n");
  const filtered = cleanLog(input, { EXAMPLE: secret, AUTH_ENABLED: "1" });
  assert.doesNotMatch(filtered, /snow|rain|hidden|quoted|part|\x1b/);
  assert.match(filtered, /ready on 127\.0\.0\.1:3001/);
});

test("an upload rooted at a Git subdirectory respects parent rules and local exceptions", async () =>
  withTemp(async (dir) => {
    const pkg = join(dir, "pkg");
    await mkdir(pkg);
    const git = (...args) => execFileSync("git", ["-C", dir, ...args]);
    git("init", "--quiet");
    await writeFile(join(pkg, "tracked.json"), "local edits");
    git("add", "pkg/tracked.json");
    await writeFile(join(dir, ".gitignore"), "pkg/*.json\npkg/secrets/\n");
    await writeFile(join(pkg, ".gitignore"), "!public.json\n");
    await writeFile(join(pkg, ".mcpboxignore"), "private.txt\n");
    await mkdir(join(pkg, "secrets"));
    for (const file of [
      "secrets/keys",
      "credentials.json",
      "public.json",
      "private.txt",
      "new file.js",
      "main.js",
    ])
      await writeFile(join(pkg, file), "fixture");
    const p = await plan(pkg, [], { start: "node main.js" }, dir);
    const tar = join(dir, "source.tar.gz");
    await archive(pkg, p.files, tar);
    const contents = execFileSync("tar", ["-tzf", tar], { encoding: "utf8" })
      .trim()
      .split("\n");
    assert.deepEqual(contents.sort(), [
      ".gitignore",
      ".mcpboxignore",
      "main.js",
      "new file.js",
      "public.json",
    ]);
  }));

test("dry run reports excluded npm settings and unsupported lockfiles without showing contents", async () =>
  withTemp(async (dir) => {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ bin: "cli.js" }),
    );
    await writeFile(join(dir, ".npmrc"), "_authToken=should-stay-local");
    await writeFile(join(dir, "yarn.lock"), "");
    await writeFile(join(dir, "bun.lockb"), "");
    const output = execFileSync(
      process.execPath,
      [cli, "--json", "deploy", "--dry-run", dir],
      { encoding: "utf8", env: { PATH: process.env.PATH } },
    );
    const { warnings, packageManager } = JSON.parse(output);
    assert.match(warnings.join(" "), /Skipped .npmrc/);
    assert.match(warnings.join(" "), /Detected yarn/);
    assert.equal(packageManager, "bun");
    assert.doesNotMatch(warnings.join(" "), /Detected bun/);
    assert.doesNotMatch(output, /should-stay-local/);
    const custom = await plan(dir, [], { build: "make" }, dir);
    assert.equal(custom.summary.warnings.length, 1);
    assert(!custom.files.includes(".npmrc"));
  }));

test("symlinked ignore files and manifests explain the upload restriction", async () =>
  withTemp(async (dir) => {
    await writeFile(join(dir, "data"), "{}");
    for (const path of ["package.json", ".gitignore"]) {
      await symlink("data", join(dir, path));
      await assert.rejects(
        plan(dir, [], {}, dir),
        /Symlinked file .*Use a regular file/,
      );
    }
  }));

async function simulate(mode, json = true) {
  const provider = mode.startsWith("oauth-provider");
  const stdio = mode === "oauth-provider-clerk";
  const automatic = [
    "oauth-provider-auto",
    "oauth-provider-denied",
    "oauth-provider-no-clients",
  ].includes(mode);
  return withTemp(async (dir) => {
    const envFile = join(dir, "vars");
    await writeFile(
      envFile,
      "DEBUG=1\nPASSWORD=p4ss\nPROVIDER=provider-value\n" +
        (mode === "oauth-issuer" ? "SERVICE_ORIGIN=${MCP_BOX_ORIGIN}\n" : ""),
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        fixture,
        cli,
        ...(json ? ["--json"] : []),
        "deploy",
        "--name",
        "demo1",
        "--env-file",
        envFile,
        "--keep-alive",
        "--dashboard-redis",
        ...(mode === "public" ? ["--public"] : []),
        ...(automatic ? ["--register"] : []),
        ...(provider
          ? [
              "--oauth",
              stdio ? "clerk" : "workos",
              "--issuer",
              "https://login.example.invalid",
              "--oauth-org",
              "org_test",
            ]
          : mode.startsWith("oauth")
            ? [mode === "oauth-public" ? "--public" : "--server-auth"]
            : []),
        ...(stdio ? [] : ["--path", "/rpc"]),
        "--",
        "node",
        "sample.js",
      ],
      {
        timeout: 10000,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          MCP_BOX_HOME: dir,
          UPSTASH_BOX_API_KEY: "offline-fixture-key",
          UPSTASH_REDIS_REST_URL: "https://fixture.upstash.io",
          UPSTASH_REDIS_REST_TOKEN: "never-upload-this",
          FIXTURE_MODE: mode,
          ...(automatic && { WORKOS_API_KEY: "sk_localonly" }),
        },
      },
    );
    assert.ifError(result.error);
    const trace = (await readFile(join(dir, "trace"), "utf8"))
      .trim()
      .split("\n");
    const labels = JSON.parse(trace.shift().slice("create ".length));
    const attempt = labels.find((l) => l.startsWith("try-"));
    assert(attempt && labels.includes(stdio ? "stdio" : "custom-path"));
    assert(labels.length <= 5 && labels.every((label) => label.length <= 20));
    if (result.status !== 0 && mode !== "oauth-provider-denied")
      await assert.rejects(readFile(join(dir, "box_123.json")), /ENOENT/);
    else if (mode.startsWith("oauth")) {
      const record = JSON.parse(
        await readFile(join(dir, "box_123.json"), "utf8"),
      );
      if (provider) {
        assert.equal(record.oauth.provider, stdio ? "clerk" : "workos");
        assert.equal(record.serverAuth, undefined);
      } else assert.equal(record.serverAuth, true);
      assert.equal(record.token, undefined);
      assert.doesNotMatch(JSON.stringify(record), /sk_localonly/);
    }
    if (mode === "oauth-provider-denied") {
      const retry = spawnSync(
        process.execPath,
        ["--import", fixture, cli, "--json", "register", "demo1"],
        {
          encoding: "utf8",
          timeout: 10000,
          env: {
            PATH: process.env.PATH,
            MCP_BOX_HOME: dir,
            UPSTASH_BOX_API_KEY: "offline-fixture-key",
            WORKOS_API_KEY: "sk_localonly",
            FIXTURE_MODE: "oauth-provider-retry",
          },
        },
      );
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(JSON.parse(retry.stdout).registration, "registered");
      const finalTrace = await readFile(join(dir, "trace"), "utf8");
      assert.equal(finalTrace.match(/^create /gm).length, 1);
      assert.equal(finalTrace.match(/^register /gm).length, 2);
      assert.doesNotMatch(finalTrace, /delete box_/);
    }
    return { ...result, trace, attempt };
  });
}

test("automatic registration happens after the protected MCP checks and retry reuses the same Box", async () => {
  for (const mode of ["auto", "no-clients", "denied"]) {
    const r = await simulate("oauth-provider-" + mode);
    const data = JSON.parse(r.stdout);
    assert.equal(r.status, mode === "denied" ? 1 : 0, r.stderr);
    assert.equal(data.url, "https://abc123.example.invalid/rpc");
    assert.equal(data.docsUrl, "https://admin.example.invalid/docs");
    assert.deepEqual(r.trace, ["check private MCP", "register " + data.url]);
    assert.equal(r.stderr, "");
    assert.doesNotMatch(r.stdout, /sk_localonly|do-not-report/);
    if (mode !== "denied") {
      assert.equal(data.status, "needs-authentication");
      assert.equal(data.registration, "registered");
      assert.equal(data.clientRegistration, mode === "auto");
      if (mode === "auto") assert.equal(data.setup, undefined);
      else assert.match(data.setup.join(" "), /WorkOS Connect/);
    } else {
      assert.equal(data.status, "needs-registration");
      assert.equal(data.retry, "npx @upstash/mcp-box register demo1");
      assert.match(data.error, /403/);
    }
  }
});

test("provider deployments protect both transports and print registration steps with the exact generated URL", async () => {
  for (const provider of ["clerk", "workos"]) {
    const r = await simulate("oauth-provider-" + provider);
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.auth, "oauth");
    assert.equal(result.status, "needs-authentication");
    assert.equal(result.oauth.provider, provider);
    assert.equal(result.tools, 2);
    assert.equal(
      result.url,
      "https://abc123.example.invalid/" +
        (provider === "clerk" ? "mcp" : "rpc"),
    );
    assert.ok(result.setup.join(" ").includes(result.url));
    assert.match(
      result.setup.join(" "),
      provider === "clerk"
        ? /clerk agents mcp configure/
        : /Resource Indicator/,
    );
    assert.ok(r.trace.includes("check private MCP"));
    assert.equal(r.stderr, "");
  }
  const human = await simulate("oauth-provider-clerk", false);
  assert.match(
    human.stderr,
    /clerk agents mcp check 'https:\/\/abc123.example.invalid\/mcp'/,
  );
  assert.match(human.stdout, /MCP server.*\nDashboard.*\nDocs/);
  assert.match(human.stdout, /\/mcp in this client\. Guide me through OAuth/);
  assert.doesNotMatch(human.stdout, /mcp-box --json/);
});

test("failed gateway or issuer checks remove only the new deployment", async () => {
  for (const [mode, message] of [
    ["open", /Missing OAuth challenge/],
    ["mismatch", /unexpected OAuth issuer/],
    ["fail", /Cannot verify provider/],
  ]) {
    const result = await simulate("oauth-provider-" + mode);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.ok(result.trace.includes("delete box_123"));
  }
});

test("deployment progress repeats only the active step and stops on completion or failure", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const lines = [];
  const write = (line) => lines.push(line);
  const result = await withDeploymentProgress(write, async (step) => {
    step("Creating Box");
    t.mock.timers.tick(9_000);
    step("Running the server build");
    t.mock.timers.tick(9_999);
    assert.equal(lines.length, 2);
    t.mock.timers.tick(1);
    t.mock.timers.tick(10_000);
    return "ready";
  });
  assert.equal(result, "ready");
  t.mock.timers.tick(31_000);
  assert.deepEqual(lines, [
    "[00:00] Creating Box",
    "[00:09] Running the server build",
    "[00:19] Running the server build (10s in this step)",
    "[00:29] Running the server build (20s in this step)",
    "[00:29] Deployment complete",
  ]);
  lines.length = 0;
  await assert.rejects(
    withDeploymentProgress(write, async (step) => {
      step("Starting server");
      throw Error("Interrupted");
    }),
    /Interrupted/,
  );
  t.mock.timers.tick(20_000);
  assert.deepEqual(lines, ["[00:00] Starting server"]);
});

test("live progress updates one line, protects credentials and stops on partial success or failure", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const lines = [];
  const capture = (message) => lines.push(message);
  const terminal = { isTTY: true, columns: 52, write: capture };
  await withDeploymentProgress(
    capture,
    async (step) => {
      step("Checking deployment name");
      step("Creating a Box", "Provision");
      step("Created Redis db123", "notice");
      step("Building Bearer private-test-key", "Build");
      t.mock.timers.tick(2000);
      step("Registering the URL", "Register");
      return "pending";
    },
    { terminal, incomplete: (result) => result === "pending" },
  );
  const transcript = lines.join("");
  assert.match(transcript, /Project checked/);
  assert.match(transcript, /Created Redis db123/);
  assert.match(transcript, /00:02 +Build/);
  assert.match(transcript, /Register +Registering the URL/);
  assert.doesNotMatch(
    transcript,
    /MCP URL registered|Deployment complete|private-test-key/,
  );
  const count = lines.length;
  t.mock.timers.tick(5000);
  assert.equal(lines.length, count);
  lines.length = 0;
  await assert.rejects(
    withDeploymentProgress(
      capture,
      async (step) => {
        step("Starting server", "Start");
        step("Cleaning up", "Cleanup");
        step("Removed Box box_123", "notice");
        throw Error("failed to start");
      },
      { terminal },
    ),
    /failed to start/,
  );
  assert.match(
    lines.join(""),
    /Start +Starting server[\s\S]*Removed Box box_123/,
  );
  assert.doesNotMatch(lines.join(""), /Server started|Deployment complete/);
  lines.length = 0;
  t.mock.timers.tick(10000);
  assert.deepEqual(lines, []);
  await withDeploymentProgress(capture, async (step) => step("Preparing"), {
    terminal: { ...terminal, columns: 35 },
  });
  assert.deepEqual(lines, ["[00:00] Preparing", "[00:00] Deployment complete"]);
});

test("DEBUG=1 leaves deployment URLs, IDs, versions and connection instructions usable", async () => {
  const result = await simulate("success", false);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /https:\/\/abc123\.example\.invalid\/rpc/);
  assert.match(result.stdout, /box_123/);
  assert.match(result.stdout, /1\.2\.3/);
  assert.doesNotMatch(result.stdout, /provider-value/);
  assert.match(
    result.stderr,
    /Creating Box for demo1.*Installing the MCP gateway.*Setting up dashboard sign-in and tool docs.*Starting the MCP server.*Verifying dashboard sign-in and tool docs.*Checking Redis access.*discovering tools.*Deployment complete/s,
  );
  assert.doesNotMatch(
    result.stderr,
    /p4ss|provider-value|offline-fixture-key|never-upload-this|fixture-preview-token/,
  );
  assert.match(result.stdout, /Paste into Claude Code, Codex/);
  assert.match(
    result.stdout,
    /Use the saved Box URL token from \$MCP_BOX_HOME\/box_123\.json/,
  );
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /mcp-box connect|fixture-preview-token/,
  );
  assert.deepEqual(result.trace, []);
  const machine = await simulate("success");
  assert.equal(machine.stderr, "");
  assert.equal(
    JSON.parse(machine.stdout).docsUrl,
    "https://admin.example.invalid/docs",
  );
  assert.match(
    result.stdout,
    /MCP server +https:.*\nDashboard +https:.*\nDocs +https:.*\/docs/,
  );
  assert.doesNotMatch(
    machine.stdout + result.stdout + result.stderr,
    /owner@example.com|mail@example.com|re_fixtureonly/i,
  );
  assert.doesNotMatch(
    machine.stdout,
    /provider-value|Paste into|fixture-preview-token/,
  );
  assert.equal(
    JSON.parse(machine.stdout).url,
    "https://abc123.example.invalid/rpc",
  );
});

test("the client prompt follows actual access and skips incomplete registration", async () => {
  const open = await simulate("public", false);
  assert.equal(open.status, 0, open.stderr);
  assert.match(
    open.stdout,
    /No authentication is required\. Then list its tools without calling them\./,
  );
  assert.doesNotMatch(open.stdout, /Bearer|OAuth|\.mcp-box\//);
  assert.doesNotMatch(
    open.stdout,
    /mcp-box --json|Deployment ID|Redis ID|Box ID/,
  );
  const pending = await simulate("oauth-provider-denied", false);
  assert.equal(pending.status, 1);
  assert.match(
    pending.stderr,
    /Retry with npx @upstash\/mcp-box register demo1/,
  );
  assert.match(pending.stdout, /Deployed · registration required/);
  assert.doesNotMatch(pending.stderr, /Deployment complete/);
  assert.doesNotMatch(
    pending.stdout + pending.stderr,
    /Paste into|npx @upstash\/mcp-box connect/,
  );
});

test("build diagnostics mask credentials before truncating the error", async () => {
  const { status, stderr } = await simulate("build-secrets");
  assert.equal(status, 1);
  const { error } = JSON.parse(stderr);
  assert.match(error, /build failed for \[redacted\]/);
  assert.doesNotMatch(error, /private-|provider-value|aaaaa/);
});

test("failed discovery captures redacted logs before deleting the Box", async () => {
  const { status, stderr, trace } = await simulate("discovery-error");
  assert.equal(status, 1);
  assert.deepEqual(trace, ["tail", "delete box_123"]);
  const message = JSON.parse(stderr).error;
  assert.match(message, /No such route/);
  assert.match(message, /wrong endpoint 401/);
  assert.doesNotMatch(
    message,
    /p4ss|provider-value|generated-auth|fixture-preview-token/,
  );
});
test("failed deployment shows the earlier error once, then the last 20 lines", async () => {
  for (const json of [true, false]) {
    const { status, stderr, trace } = await simulate("startup-error", json);
    assert.equal(status, 1);
    assert.deepEqual(trace, ["tail", "delete box_123"]);
    const message = json ? JSON.parse(stderr).error : stderr;
    assert.doesNotMatch(stderr, /Deployment complete/);
    if (!json)
      assert.match(stderr, /Collecting server logs.*Cleaning up box_123/s);
    assert.match(
      message,
      /No such route[\s\S]*Earlier startup output\n *AttributeError: missing list_resources/,
    );
    assert.match(
      message,
      /Server log\n *stack frame 51\n[\s\S]*RuntimeError: MCP server exited during startup/,
    );
    assert.equal(message.match(/list_resources/g).length, 1);
    assert.doesNotMatch(
      message,
      /stack frame 50|p4ss|provider-value|generated-auth|fixture-preview-token|Starting subprocess/,
    );
  }
});

test("deployment diagnostics keep dependency hints and skip unrelated lines", () => {
  const report = deploymentLog(
    "Installing packages\n\x1b[31m× No solution found when resolving dependencies\x1b[0m\n" +
      "  Because library>=2 is required\n\n  hint: pre-release required\n" +
      "Traceback (most recent call last):\n" +
      "frame\n".repeat(35) +
      "exited",
    {},
  );
  assert.match(
    report,
    /Earlier startup output\n× No solution found[\s\S]*hint: pre-release required\nServer log/,
  );
  assert.doesNotMatch(report, /Installing|Traceback|\x1b|\[31m/);
  assert.equal(deploymentLog("  \n", {}), "");
  assert.equal(
    deploymentLog("Error: short log\n", {}),
    "\nServer log\nError: short log",
  );
  assert.doesNotMatch(deploymentLog("info\n".repeat(50), {}), /Earlier/);
  const large = deploymentLog(
    "Error: " + "a".repeat(30000) + "\n" + "b".repeat(30000),
    {},
  );
  assert.match(large, /Earlier startup output\nError: a+/);
  assert(large.length < 4300);
});

test("large deployment logs retain both ends without exposing partial secrets", async () =>
  withTemp(async (dir) => {
    const input =
      "Error: early failure\n" +
      "Bearer " +
      "s".repeat(90000) +
      "\n" +
      "frame\n".repeat(40) +
      "exit";
    await writeFile(join(dir, "server.log"), input);
    const data = execFileSync(
      "sh",
      [
        "-c",
        deploymentLogCommand.replace(
          "/workspace/home/.mcp-box/server.log",
          "server.log",
        ),
      ],
      { cwd: dir, encoding: "utf8" },
    );
    assert(Buffer.byteLength(data) <= 65536);
    assert(!data.includes("sss"));
    assert.match(
      deploymentLog(data, {}),
      /Error: early failure[\s\S]*Server log[\s\S]*exit$/,
    );
  }));

test("failed log reads preserve the original discovery error and cleanup", async () => {
  const { stderr, trace } = await simulate("log-error");
  assert.match(JSON.parse(stderr).error, /No such route/);
  assert.deepEqual(trace, ["tail", "delete box_123"]);
});
test("creation polling failure only reclaims a matching attempt and name", async () => {
  const { stderr, trace, attempt } = await simulate("create-error");
  assert.match(JSON.parse(stderr).error, /creation timed out/);
  assert.deepEqual(trace, [
    "lookup " + attempt,
    "get box_123",
    "delete box_123",
  ]);
});
test("cleanup retries when a newly provisioned Box takes time to appear", async () => {
  const { trace, attempt } = await simulate("late");
  assert.deepEqual(trace, [
    "lookup " + attempt,
    "lookup " + attempt,
    "get box_123",
    "delete box_123",
  ]);
});
test("ambiguous cleanup leaves all Boxes intact and provides the attempt label", async () => {
  const { stderr, trace, attempt } = await simulate("ambiguous");
  const message = JSON.parse(stderr).error;
  assert.match(message, /Could not confirm cleanup/);
  assert(message.includes(attempt));
  assert.deepEqual(trace, ["lookup " + attempt]);
});
test("Ctrl-C during provisioning and SIGTERM during build both trigger rollback", async () => {
  const create = await simulate("during-create");
  assert.equal(create.status, 130, create.stderr);
  assert.deepEqual(create.trace, [
    "lookup " + create.attempt,
    "get box_123",
    "delete box_123",
  ]);
  const build = await simulate("during-build");
  assert.equal(build.status, 143, build.stderr);
  assert.deepEqual(build.trace, ["delete box_123"]);
});

test("a nested 401 suggests server auth without silently disabling Box protection", async () => {
  const { status, stderr, trace } = await simulate("nested-auth");
  assert.equal(status, 1);
  assert.match(JSON.parse(stderr).error, /--server-auth/);
  assert.deepEqual(trace, ["tail", "delete box_123"]);
});

test("the server auth notice is readable without weakening credential redaction", async () => {
  const result = await simulate("oauth-issuer", false);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /MCP server handles authentication/);
  assert.match(
    result.stdout,
    /Add "demo1" as a Streamable HTTP MCP server at https:\/\/abc123\.example\.invalid\/rpc in this client\. Guide me through OAuth sign-in\. Then list its tools without calling them\./,
  );
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /mcp-box connect|fixture-preview-token/,
  );
  assert.doesNotMatch(
    result.stderr,
    /\[redacted\]|offline-fixture-key|never-upload-this/,
  );
  assert.equal(
    clean("Authorization: Bearer sample-credential"),
    "Authorization: Bearer [redacted]",
  );
});

test("dashboard recognizes OAuth with an explicit metadata URL or the well-known fallback", async () => {
  for (const mode of [
    "oauth-issuer",
    "oauth-root",
    "oauth-public",
    "oauth-origin",
    "oauth-self",
  ]) {
    const r = await simulate(mode);
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.status, "needs-authentication");
    assert.equal(result.auth, "server");
    assert(result.dashboardUrl);
    assert.equal(result.tools, undefined);
    assert.deepEqual(r.trace, []);
  }
});

test("unprotected or incompatible server-auth deployments fail and roll back", async () => {
  for (const [mode, message] of [
    ["oauth-open", /401 Bearer/],
    ["oauth", /Static tokens alone are unsupported/],
    ["oauth-redirect", /cannot complete OAuth/],
    ["oauth-cross", /must use a standard/],
    ["oauth-wrong-resource", /resource does not match/],
    ["oauth-other-host", /resource does not match/],
    ["oauth-wrong-issuer", /issuer or endpoints/],
  ]) {
    const { status, trace, stderr } = await simulate(mode);
    assert.equal(status, 1, mode);
    assert.match(JSON.parse(stderr).error, message);
    if (mode === "oauth-cross")
      assert.match(JSON.parse(stderr).error, /--env-file.*MCP_BOX_ORIGIN/);
    assert.deepEqual(trace, ["tail", "delete box_123"]);
  }
});

test("only dashboard --link prints a private one-time URL, docs always uses a public URL", async () =>
  withTemp(async (dir) => {
    const url = "https://admin.example.invalid";
    const redisUrl = "https://fixture.upstash.io";
    await writeFile(
      join(dir, "box_123.json"),
      JSON.stringify({
        origin: "https://abc123.example.invalid",
        path: "/rpc",
        createdAt: 123,
        dashboard: { ...dashboardLogin, name: "demo1", url, redisUrl },
      }),
    );
    const run = (...args) =>
      execFileSync(process.execPath, ["--import", fixture, cli, ...args], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          MCP_BOX_HOME: dir,
          UPSTASH_BOX_API_KEY: "offline",
          UPSTASH_REDIS_REST_URL: redisUrl,
          UPSTASH_REDIS_REST_TOKEN: "never-upload-this",
          FIXTURE_MODE: "dashboard-link",
        },
      }).trim();
    for (const view of ["dashboard", "docs"]) {
      const permanent = url + (view === "docs" ? "/docs" : "");
      assert.equal(run(view), permanent);
      assert.equal(run(view, "demo1"), permanent);
      assert.deepEqual(JSON.parse(run(view, "--no-open", "--json")), {
        url: permanent,
      });
      const link = JSON.parse(run(view, "--link", "--json"));
      if (view === "docs") {
        assert.deepEqual(link, { url: permanent });
        continue;
      }
      assert.equal(link.expiresIn, 60);
      const target = new URL(link.url);
      assert.equal(target.origin + target.pathname, url + "/login");
      assert.match(
        target.hash,
        new RegExp("^#" + view + "=[a-zA-Z0-9_-]{43}$"),
      );
    }
  }));

test("tools --describe preserves credential field schemas in both output modes", async () =>
  withTemp(async (dir) => {
    const describe = (args) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            "--import",
            fixture,
            cli,
            ...args,
            "tools",
            "demo",
            "--describe",
            "lookup",
          ],
          {
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              MCP_BOX_HOME: dir,
              MCP_BOX_TOKEN: "fixture",
              UPSTASH_BOX_API_KEY: "offline",
              FIXTURE_MODE: "schema",
            },
          },
        ),
      );
    const text = describe([]);
    assert.deepEqual(text, describe(["--json"]));
    for (const key of ["password", "token", "api_key"])
      assert.equal(text.inputSchema.properties[key].type, "string");
  }));

test("short configuration switches preserve digits but log assignments still redact secrets", () => {
  assert.equal(
    clean("401 1.2.3 password=p4ss token=abc", {
      AUTH_ENABLED: "1",
      PASSWORD: "p4ss",
    }),
    "401 1.2.3 password=[redacted] token=[redacted]",
  );
});

test("a client PATH cannot hide Box executables", async () =>
  withTemp(async (dir) => {
    const config = join(dir, "config.json");
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          demo: {
            command: "uvx",
            args: ["sample"],
            env: { PATH: "/Users/example/.local/bin", OK: "value" },
          },
        },
      }),
    );
    const p = await plan(undefined, [], { config, server: "demo" }, dir);
    assert.deepEqual(p.env, { OK: "value" });
    assert.match(p.summary.warnings.join(" "), /Ignored PATH/);
    assert.doesNotMatch(JSON.stringify(p.summary), /Users/);
  }));

test("skipped Git submodules are reported in the deployment plan", async () =>
  withTemp(async (dir) => {
    const git = (...args) => execFileSync("git", args, { cwd: dir });
    git("init", "-q");
    await writeFile(join(dir, "server.js"), "");
    await mkdir(join(dir, "vendor"));
    await writeFile(join(dir, "vendor", "lib.js"), "");
    git(
      "update-index",
      "--add",
      "--cacheinfo",
      "160000",
      "a".repeat(40),
      "vendor",
    );
    const p = await plan(dir, [], { start: "node server.js" }, dir);
    assert.deepEqual(p.files, ["server.js"]);
    assert.match(p.summary.warnings.join(" "), /Skipped Git submodule vendor/);
  }));

test("incomplete setup keeps the verified dashboard, rejects an active alternate URL and skips discovery only for missing keys", async () => {
  for (const mode of ["setup-missing", "setup-open", "setup-discovery"]) {
    await withTemp(async (dir) => {
      const deploy = new URL("../dist/boxes.js", import.meta.url).href;
      const planner = new URL("../dist/plan.js", import.meta.url).href;
      const run = spawnSync(
        process.execPath,
        [
          "--import",
          fixture,
          "--input-type=module",
          "-e",
          `
        import {deploy} from '${deploy}';
        import {plan} from '${planner}';
        const p=await plan(undefined,["node","app.js"],{name:"demo1",dashboardRedis:true});
        p.switchable=true;
        if (process.env.FIXTURE_MODE!=="setup-discovery") p.required=["UPSTASH_EMAIL","UPSTASH_API_KEY"];
        console.log(JSON.stringify(await deploy(p,process.env.MCP_BOX_HOME,()=>{})));
      `,
        ],
        {
          timeout: 10000,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            MCP_BOX_HOME: dir,
            UPSTASH_BOX_API_KEY: "offline-fixture-key",
            UPSTASH_REDIS_REST_URL: "https://fixture.upstash.io",
            UPSTASH_REDIS_REST_TOKEN: "never-upload-this",
            FIXTURE_MODE: mode,
          },
        },
      );
      const trace = await readFile(join(dir, "trace"), "utf8");
      if (mode === "setup-open") {
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /inactive OAuth URL/);
        assert.match(trace, /delete box_123/);
        return;
      }
      assert.equal(run.status, 0, run.stderr);
      const result = JSON.parse(run.stdout);
      assert.equal(result.status, "needs-configuration");
      assert.equal(result.dashboardUrl, "https://admin.example.invalid");
      assert.equal(result.docsUrl, result.dashboardUrl + "/docs");
      assert.equal(result.auth, "bearer");
      assert.equal(
        trace.includes("attempted discovery"),
        mode === "setup-discovery",
      );
      assert.doesNotMatch(trace, /delete box/);
      assert.doesNotMatch(
        run.stdout,
        /fixture-preview-token|offline-fixture-key/,
      );
      const record = JSON.parse(
        await readFile(join(dir, "box_123.json"), "utf8"),
      );
      assert.equal(record.alternate.origin, "https://provider.example.invalid");
    });
  }
});

test("a diagnostic that quotes a PEM marker does not silence the log", () => {
  const prefixed = logFilter();
  prefixed("Expected -----BEGIN PRIVATE KEY-----");
  assert.equal(prefixed("connected"), "connected");
  assert.equal(
    prefixed(
      "log prefix -----BEGIN PRIVATE KEY-----\n" +
        "a".repeat(64) +
        "\nsecret\n-----END PRIVATE KEY-----\nready",
    ),
    "[redacted]\n".repeat(4) + "ready",
  );
  const filter = logFilter();
  filter("Key must start with -----BEGIN PRIVATE KEY-----");
  assert.equal(
    filter("InvalidConfigurationException on port 3000"),
    "InvalidConfigurationException on port 3000",
  );
  assert.equal(filter("listening on port 3000"), "listening on port 3000");
  assert.equal(
    filter(
      "KEY=-----BEGIN RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----\ndone",
    ),
    "[redacted]\n[redacted]\n[redacted]\ndone",
  );
});

test("sleep test rechecks status after endpoint metadata wakes a paused box", async (t) => {
  const { check } = await import("../dist/boxes.js");
  let pauses = 0;
  const box = {
    getStatus: async () => ({ status: pauses ? "paused" : "running" }),
    pause: async () => {
      pauses++;
    },
  };
  const url = "https://example.invalid/mcp";
  const requests = [];
  t.mock.method(globalThis, "fetch", async (target) => {
    requests.push(target);
    if (target === url)
      return new Response(null, {
        status: 401,
        headers: { "www-authenticate": "Bearer" },
      });
    return Response.json({
      resource: url,
      authorization_servers: ["https://issuer.invalid"],
    });
  });
  const result = await check(
    { status: "paused", name: "mcp-box-demo" },
    box,
    { auth: "server", url },
    true,
  );
  assert.equal(result.status, "needs-authentication");
  assert.equal(pauses, 1);
  assert.deepEqual(requests, [
    url,
    "https://example.invalid/.well-known/oauth-protected-resource/mcp",
  ]);
});

test("all endpoint and lifecycle commands honor the saved login and reject a replaced ID", async () =>
  withTemp(async (dir) => {
    await writeFile(
      join(dir, ".upstash-login.json"),
      JSON.stringify({
        client: "test",
        access: "browser",
        refresh: "refresh",
        expires: Date.now() + 3600000,
      }),
    );
    await writeFile(
      join(dir, "original.json"),
      JSON.stringify({
        origin: "https://test.invalid",
        path: "/mcp",
        createdAt: 1,
        dashboard: {
          ...dashboardLogin,
          name: "demo1",
          upstashAuth: "oauth",
          url: "https://admin.invalid",
          createdAt: 2,
          redisUrl: "https://redis.invalid",
        },
      }),
    );
    for (const command of ["test", "url", "connect", "pause", "resume"]) {
      const result = spawnSync(
        process.execPath,
        ["--import", fixture, cli, command, "demo1"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            MCP_BOX_HOME: dir,
            FIXTURE_MODE: "account-choice",
            UPSTASH_BOX_API_KEY: "different-account",
          },
        },
      );
      assert.notEqual(result.status, 0);
      assert.match(
        result.stderr,
        /saved deployment does not match/,
        command + " " + result.stderr,
      );
    }
    assert.equal(
      (await readFile(join(dir, "trace"), "utf8")).trim(),
      "browser lookup\n".repeat(5).trim(),
    );
  }));
