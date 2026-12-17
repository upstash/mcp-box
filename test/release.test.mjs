import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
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
import { launchScript } from "../dist/launcher.js";
import { deploymentLogCommand, followLogs } from "../dist/logs.js";
import { clean, deploymentLog } from "../dist/diagnostics.js";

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
            return 0;
          },
          close() {
            closed++;
          },
        };
      },
    },
  };
  await followLogs(box, 2, (lines) =>
    seen.push(...lines.map((line) => clean(line))),
  );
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

test("native HTTP always uses the preview listener after sourcing env.sh", async () =>
  withTemp(async (dir) => {
    await mkdir(join(dir, "app"));
    await mkdir(join(dir, ".mcp-box"));
    const envFile = join(dir, ".mcp-box/env.sh");
    await writeFile(envFile, "export PORT=8080 HOST=127.0.0.1 EXAMPLE=kept\n");
    const p = await plan(
      undefined,
      ["sh", "-c", 'echo "$HOST:$PORT $EXAMPLE"'],
      { transport: "http", port: "4040", envFile },
      dir,
    );
    const script = launchScript(p, "example.invalid").replaceAll(
      "/workspace/home",
      dir,
    );
    execFileSync("sh", ["-s"], { input: script });
    assert.equal(
      await readFile(join(dir, ".mcp-box/server.log"), "utf8"),
      "0.0.0.0:4040 kept\n",
    );
    assert.match(p.summary.warnings.join(" "), /PORT=4040/);
  }));

test("launch keeps the application PID, environment and arguments while rotating both output streams", async () =>
  withTemp(async (dir) => {
    const state = join(dir, ".mcp-box");
    await mkdir(join(dir, "app"));
    await mkdir(state);
    await writeFile(join(state, "env.sh"), "export LABEL=ready\n");
    const arg = "literal ' $PATH && echo";
    const command = [
      process.execPath,
      "-e",
      'process.stdout.write("x".repeat(12*1024*1024),()=>process.stderr.write(JSON.stringify([process.pid,process.env.LABEL,process.argv[1]])+"\\n"))',
      arg,
    ];
    const p = await plan(
      undefined,
      command,
      { name: "rotate", transport: "http" },
      dir,
    );
    const script = launchScript(p, "example.invalid").replaceAll(
      "/workspace/home",
      dir,
    );
    const run = spawnSync("sh", ["-s"], {
      input: script,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(run.status, 0, run.stderr);
    const log = join(state, "server.log");
    for (const path of [log, log + ".1"]) {
      const { size, mode } = await stat(path);
      assert(size > 0 && size <= 5 * 1024 * 1024);
      assert.equal(mode & 0o077, 0);
    }
    assert.deepEqual((await readdir(state)).sort(), [
      "env.sh",
      "server.log",
      "server.log.1",
    ]);
    const text = await readFile(log, "utf8");
    assert(text.endsWith(JSON.stringify([run.pid, "ready", arg]) + "\n"));
  }));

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
  return withTemp(async (dir) => {
    const envFile = join(dir, "vars");
    await writeFile(
      envFile,
      "DEBUG=1\nPASSWORD=p4ss\nPROVIDER=provider-value\n",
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
        ...(mode.startsWith("oauth")
          ? [
              "--dashboard",
              mode === "oauth-public" ? "--public" : "--server-auth",
            ]
          : []),
        "--path",
        "/rpc",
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
          FIXTURE_MODE: mode,
        },
      },
    );
    assert.ifError(result.error);
    const trace = (await readFile(join(dir, "trace"), "utf8"))
      .trim()
      .split("\n");
    const labels = JSON.parse(trace.shift().slice("create ".length));
    const attempt = labels.find((l) => l.startsWith("try-"));
    assert(attempt && labels.includes("custom-path"));
    assert(labels.length <= 5 && labels.every((label) => label.length <= 20));
    if (result.status !== 0)
      await assert.rejects(readFile(join(dir, "box_123.json")), /ENOENT/);
    else if (mode.startsWith("oauth")) {
      const record = JSON.parse(
        await readFile(join(dir, "box_123.json"), "utf8"),
      );
      assert.equal(record.serverAuth, true);
      assert.equal(record.token, undefined);
    }
    return { ...result, trace, attempt };
  });
}

test("DEBUG=1 leaves deployment URLs, IDs, versions and connection instructions usable", async () => {
  const result = await simulate("success", false);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /https:\/\/abc123\.example\.invalid\/rpc/);
  assert.match(result.stdout, /box_123/);
  assert.match(result.stdout, /1\.2\.3/);
  assert.doesNotMatch(result.stdout, /provider-value/);
  assert.match(result.stderr, /connect demo1 /);
  assert.deepEqual(result.trace, []);
  const machine = await simulate("success");
  assert.doesNotMatch(machine.stdout, /provider-value/);
  assert.equal(
    JSON.parse(machine.stdout).url,
    "https://abc123.example.invalid/rpc",
  );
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
    assert.match(
      message,
      /No such route[\s\S]*Earlier startup output\nAttributeError: missing list_resources/,
    );
    assert.match(
      message,
      /Server log\nstack frame 51\n[\s\S]*RuntimeError: MCP server exited during startup/,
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
    ["oauth", /For static tokens, deploy without --dashboard/],
    ["oauth-redirect", /cannot complete OAuth/],
    ["oauth-cross", /must use a standard/],
    ["oauth-wrong-resource", /resource does not match/],
    ["oauth-other-host", /resource does not match/],
    ["oauth-wrong-issuer", /issuer or endpoints/],
  ]) {
    const { status, trace, stderr } = await simulate(mode);
    assert.equal(status, 1, mode);
    assert.match(JSON.parse(stderr).error, message);
    assert.deepEqual(trace, ["tail", "delete box_123"]);
  }
});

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
