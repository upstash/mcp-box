import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { buildScript, launchScript } from "../dist/launcher.js";
import { plan, home } from "../dist/plan.js";
import { withTemp } from "../dist/source.js";

const scripts = { start: "serve", build: "compile" };
const manifest = (dir, fields = {}) =>
  writeFile(join(dir, "package.json"), JSON.stringify({ scripts, ...fields }));

for (const lock of ["bun.lock", "bun.lockb"]) {
  test(`${lock} selects Bun for install, build and start`, async () =>
    withTemp(async (dir) => {
      await manifest(dir);
      await writeFile(join(dir, lock), Buffer.from([0, 255]));
      const p = await plan(dir, [], {}, dir);
      assert.equal(p.summary.packageManager, "bun");
      assert.equal(p.summary.warnings, undefined);
      assert.match(p.build, /bun install --frozen-lockfile && bun run build$/);
      assert.deepEqual(p.launch, ["bun", "run", "start"]);
      const custom = await plan(
        dir,
        [],
        { build: "make", start: "./serve" },
        dir,
      );
      assert.equal(custom.build, "make");
      assert.equal(custom.summary.packageManager, undefined);
      assert.deepEqual(custom.launch, ["sh", "-c", "./serve"]);
    }));
}

test("workspace imports the root lock and pin but a package declaration takes precedence", async () =>
  withTemp(async (dir) => {
    const sub = join(dir, "pkg");
    await mkdir(sub);
    await manifest(dir, { packageManager: "bun@1.3.11" });
    await writeFile(join(dir, "bun.lock"), "");
    await manifest(sub, { bin: "dist/index.js" });
    const workspace = await plan(dir, [], { subdir: "pkg" }, dir);
    assert.equal(workspace.summary.packageManagerVersion, "1.3.11");
    assert.match(workspace.build, /bun install --frozen-lockfile/);
    assert.deepEqual(workspace.launch, ["node", "dist/index.js"]);
    await manifest(sub, { packageManager: "pnpm@10.11.0+sha512.abc123" });
    const local = await plan(dir, [], { subdir: "pkg" }, dir);
    assert.equal(local.summary.packageManager, "pnpm");
    assert.equal(local.summary.packageManagerVersion, "10.11.0");
    assert.match(local.build, /pnpm install && pnpm run build$/);
    assert.deepEqual(local.launch, ["pnpm", "start"]);
  }));

test("lockfile detection uses the uploaded files and prefers a local lock over a parent lock", async () =>
  withTemp(async (dir) => {
    await manifest(dir);
    await writeFile(join(dir, "pnpm-lock.yaml"), "");
    const sub = join(dir, "pkg");
    await mkdir(sub);
    await manifest(sub);
    await writeFile(join(sub, "bun.lock"), "");
    const read = () => plan(dir, [], { subdir: "pkg" }, dir);
    assert.equal((await read()).summary.packageManager, "bun");
    await writeFile(join(dir, ".mcpboxignore"), "pkg/bun.lock\n");
    const p = await read();
    assert.equal(p.summary.packageManager, "pnpm");
    assert.match(p.build, /pnpm install --frozen-lockfile/);
  }));

test("untrusted packageManager text cannot be interpolated into shell commands", async () =>
  withTemp(async (dir) => {
    await manifest(dir, { packageManager: "bun@1.2.3; echo injected" });
    const p = await plan(dir, [], {}, dir);
    assert.doesNotMatch(buildScript(p), /injected|bun@1.2.3/);
    assert.equal(p.summary.packageManagerVersion, undefined);
  }));

// Exercise the emitted shell offline, with only the package manager binaries stubbed.
for (const manager of ["pnpm", "bun", "npm"]) {
  test(`${manager} reuses a matching version and installs a mismatched pin privately`, async () =>
    withTemp(async (dir) => {
      const root = join(dir, "app");
      const bin = join(dir, "bin");
      await mkdir(root);
      await mkdir(bin);
      await manifest(root, { packageManager: manager + "@1.2.3" });
      const p = await plan(root, [], {}, dir);
      const script = buildScript(p).replaceAll(home, dir);
      assert.match(launchScript(p, "host"), /manager\/node_modules\/\.bin/);
      const stub = `#!/bin/sh
tool=\${0##*/}
if [ "$1" = "--version" ]; then
  if [ "$PWD" != "/" ]; then echo 1.2.3; else echo "$VERSION"; fi
  exit 0
fi
if [ "$2" = "--prefix" ]; then
  echo "installing $6"
  mkdir -p "$3/node_modules/.bin"
  cp "$0" "$3/node_modules/.bin/$TOOL"
  exit 0
fi
case "$0" in
  */node_modules/.bin/*) echo "private $tool $*" ;;
  *) echo "system $tool $*" ;;
esac
`;
      for (const name of new Set([manager, "npm"]))
        await writeFile(join(bin, name), stub, { mode: 0o755 });
      const run = (version) =>
        execFileSync("sh", ["-c", script], {
          encoding: "utf8",
          env: {
            PATH: bin + ":/usr/bin:/bin",
            VERSION: version,
            TOOL: manager,
          },
        });
      const match = run("1.2.3");
      assert.doesNotMatch(match, /installing/);
      assert.ok(match.includes("system " + manager + " run build"));
      const mismatch = run("1.0.0");
      assert.ok(
        mismatch.includes("installing " + manager + "@1.2.3"),
        mismatch,
      );
      assert.ok(mismatch.includes("private " + manager + " install"), mismatch);
      assert.ok(
        mismatch.includes("private " + manager + " run build"),
        mismatch,
      );
    }));
}
