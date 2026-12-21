import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { plan } from "../dist/plan.js";
import { withTemp } from "../dist/source.js";
import { detect, serverHints } from "../dist/wizard.js";

const project = '[project]\nname = "demo"\ndependencies = ["mcp"]\n';
const source =
  'from mcp.server.fastmcp import FastMCP\napp = FastMCP("demo")\n';
const stdio = source + "app.run()\n";
const http = source + 'app.run(transport="streamable-http", port=39780)\n';

function fixture(files, callback) {
  return withTemp(async (dir) => {
    for (const [name, content] of Object.entries(files))
      await writeFile(join(dir, name), content);
    return callback(dir, (options = {}) => plan(dir, [], options));
  });
}

test("requirements.txt uses a private interpreter and excludes the local virtualenv", () =>
  fixture(
    { "requirements.txt": "mcp[cli]<2\n", "server.py": stdio },
    async (dir, preview) => {
      await mkdir(join(dir, ".venv"));
      await writeFile(join(dir, ".venv", "local"), "never upload");
      const p = await preview();
      assert.equal(p.summary.runtime, "python");
      assert.equal(p.summary.entrypoint, "server.py");
      assert.equal(p.summary.transport, "stdio");
      assert.deepEqual(p.files.sort(), ["requirements.txt", "server.py"]);
      assert.equal(
        p.build,
        "uv venv .venv && uv pip install --python .venv/bin/python -r requirements.txt",
      );
      assert.deepEqual(p.launch, [".venv/bin/python", "server.py"]);
      assert.equal(p.customBuild, false);
      assert.equal(p.customStart, false);
      assert.equal((await detect(dir))[0].dir, dir);
      assert.equal((await serverHints(dir)).transport, "stdio");
    },
  ));

test("deploy from a locked Python project without a console script infers HTTP", () =>
  fixture(
    { "pyproject.toml": project, "uv.lock": "", "main.py": http },
    async (dir, preview) => {
      const p = await preview();
      assert.equal(p.build, "uv sync --no-dev");
      assert.deepEqual(p.launch, [
        "uv",
        "run",
        "--no-sync",
        "python",
        "main.py",
      ]);
      const result = JSON.parse(
        execFileSync(
          process.execPath,
          [
            join(import.meta.dirname, "../dist/cli.js"),
            "deploy",
            "--json",
            "--dry-run",
          ],
          {
            cwd: dir,
            env: { PATH: process.env.PATH, HOME: dir },
            encoding: "utf8",
          },
        ),
      );
      assert.equal(result.runtime, "python");
      assert.equal(result.entrypoint, "main.py");
      assert.equal(result.transport, "http");
      assert.equal(result.port, 39780);
      assert.notEqual(result.dashboard.gatewayPort, result.port);
      assert.equal((await serverHints(dir)).transport, "http");
      assert.equal((await preview({ port: "9000" })).summary.port, 9000);
      assert.equal(
        (await preview({ transport: "stdio" })).summary.transport,
        "stdio",
      );
    },
  ));

test("project scripts retain priority, tool-only pyprojects use requirements.txt", () =>
  fixture(
    {
      "pyproject.toml": "[tool.ruff]\n",
      "requirements.txt": "fastmcp",
      "main.py": stdio,
    },
    async (dir, preview) => {
      assert.match((await preview()).build, /uv pip install/);
      await writeFile(join(dir, "server.py"), http);
      await writeFile(
        join(dir, "pyproject.toml"),
        project + '[project.scripts]\nserve = "pkg:run"\n',
      );
      const p = await preview();
      assert.deepEqual(p.launch, ["uv", "run", "--no-sync", "serve"]);
      assert.equal(p.summary.entrypoint, undefined);
      assert.equal(p.summary.transport, "stdio");
    },
  ));

test("ambiguous files require a choice and overrides use the right interpreter", () =>
  fixture(
    { "requirements.txt": "fastmcp", "main.py": stdio, "server.py": http },
    async (dir, preview) => {
      await assert.rejects(preview(), /server\.py and main\.py.*--start/);
      const start = "python main.py";
      const p = await preview({ start });
      assert.equal(p.summary.runtime, "python");
      assert.equal(p.summary.entrypoint, undefined);
      const bin = join(dir, ".venv", "bin");
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, "python"), '#!/bin/sh\necho "venv $1"\n', {
        mode: 0o755,
      });
      assert.equal(
        execFileSync(p.launch[0], p.launch.slice(1), {
          cwd: dir,
          encoding: "utf8",
        }).trim(),
        "venv main.py",
      );
      const custom = await preview({ build: "make", start });
      assert.equal(custom.build, "make");
      assert.deepEqual(custom.launch, ["sh", "-c", start]);
    },
  ));

test("entry selection considers only uploaded files in the selected directory", () =>
  fixture(
    { "server.py": stdio, ".mcpboxignore": "pkg/main.py\n" },
    async (dir, preview) => {
      const pkg = join(dir, "pkg");
      await mkdir(pkg);
      await writeFile(join(pkg, "requirements.txt"), "mcp");
      await writeFile(join(pkg, "main.py"), http);
      await symlink(join(dir, "server.py"), join(pkg, "server.py"));
      const sub = () => preview({ subdir: "pkg" });
      await assert.rejects(sub(), /Cannot infer/);
      await writeFile(join(dir, ".mcpboxignore"), "");
      const p = await sub();
      assert.equal(p.summary.entrypoint, "main.py");
      assert.equal(p.summary.transport, "http");
      await writeFile(join(dir, ".mcpboxignore"), "pkg/requirements.txt\n");
      await assert.rejects(sub(), /Cannot infer/);
    },
  ));

test("the wizard ignores unrelated Python apps and recognizes imports with split requirements", () =>
  fixture(
    {
      "requirements.txt": "# mcp\n-r deps.txt\n",
      "server.py": "print('hello')\n",
    },
    async (dir, preview) => {
      assert.deepEqual(await detect(dir), []);
      await writeFile(join(dir, "server.py"), stdio);
      assert.equal((await detect(dir)).length, 1);
      await writeFile(
        join(dir, "package.json"),
        '{"scripts":{"start":"node index.js"}}',
      );
      assert.deepEqual((await preview()).launch, ["npm", "start"]);
      assert.equal((await serverHints(dir)).transport, undefined);
      assert.deepEqual((await preview({ runtime: "python" })).launch, [
        ".venv/bin/python",
        "server.py",
      ]);
    },
  ));

test("explicit Python starts select Python even without a manifest", () =>
  fixture({ "custom.py": "print('hello')" }, async (_, preview) => {
    const p = await preview({ start: "python3 custom.py" });
    assert.equal(p.summary.runtime, "python");
    assert.equal(p.build, undefined);
    assert.deepEqual(p.launch, ["sh", "-c", "python3 custom.py"]);
  }));

test("transport hints avoid ambiguous runs and respect dynamic ports", () =>
  fixture({ "requirements.txt": "fastmcp" }, async (dir, preview) => {
    const file = join(dir, "main.py");
    for (const expr of [
      "app.run(transport=mode)",
      'app.run()\napp.run(transport="http")',
      "# app.run()",
    ]) {
      await writeFile(file, source + expr);
      assert.equal((await serverHints(dir)).transport, undefined);
    }
    await writeFile(file, source + 'app.run(transport="http")');
    assert.equal((await preview()).summary.port, 8000);
    await writeFile(
      file,
      source + 'app.run(transport="http", port=int(os.environ["PORT"]))',
    );
    const p = await preview();
    assert.equal(p.summary.transport, "http");
    assert.equal(p.summary.port, 3000);
  }));
