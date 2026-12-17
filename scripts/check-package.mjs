// Install the exact archive that will be published, outside the source tree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const pkg = await json("package.json");
const lock = await json("package-lock.json");
assert.equal(pkg.name, "@upstash/mcp-box");
assert.equal(pkg.version, lock.version);
assert.equal(pkg.version, lock.packages[""].version);

const dir = await mkdtemp(join(tmpdir(), "mcp-box-package-"));
try {
  const filename = `upstash-mcp-box-${pkg.version}.tgz`;
  const archive = join(dir, filename);
  execFileSync("npm", ["pack", "--silent", "--pack-destination", dir], {
    stdio: "inherit",
  });
  const expected = [
    "package.json",
    "LICENSE",
    "README.md",
    "skills/mcp-box/SKILL.md",
    "docs/assets/dashboard.png",
    "docs/troubleshooting.md",
    "dashboard/discovery.py",
    "dashboard/oauth_routes.py",
    "dashboard/gateway.py",
    "dashboard/dashboard.js",
    "dashboard/dashboard.css",
    "dashboard/index.html",
    ...(await readdir("src"))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => "dist/" + name.slice(0, -3) + ".js"),
  ];
  const files = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
    .trim()
    .split("\n");
  assert.deepEqual(
    files.sort(),
    expected.map((name) => "package/" + name).sort(),
    "Unexpected or missing npm package files",
  );
  await writeFile(join(dir, "package.json"), '{"private":true}');
  execFileSync(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-save",
      archive,
    ],
    { cwd: dir, stdio: "inherit" },
  );
  const root = join(dir, "node_modules", pkg.name);
  const cli = join(dir, "node_modules", ".bin", "mcp-box");
  const run = (...args) =>
    execFileSync(cli, args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        MCP_BOX_HOME: join(dir, "state"),
      },
    }).trim();
  assert.equal(run("--version"), pkg.version);
  assert.match(run("--help"), /deploy/);
  const preview = JSON.parse(
    run(
      "--json",
      "deploy",
      "--dry-run",
      "--dashboard",
      "--",
      "npx",
      "-y",
      "@modelcontextprotocol/server-memory@2.2.3",
    ),
  );
  assert.equal(preview.auth, "bearer");
  assert.equal(preview.transport, "stdio");
  assert.ok(preview.dashboard);
  const { installDashboard } = await import(
    pathToFileURL(join(root, "dist/dashboard.js"))
  );
  const assets = new Map();
  await installDashboard(async (name, data) => assets.set(name, data), {
    id: "fixture",
    url: "https://mcp.invalid/mcp",
    admin: "https://admin.invalid",
  });
  for (const name of expected.filter((file) => file.startsWith("dashboard/"))) {
    assert.equal(
      assets.get(name.slice("dashboard/".length)),
      await readFile(name, "utf8"),
    );
  }
  assert.equal(JSON.parse(assets.get("dashboard.json")).version, pkg.version);
  assert.match(
    await readFile(join(root, "skills/mcp-box/SKILL.md"), "utf8"),
    /^---\nname: mcp-box\n/,
  );
  await copyFile(archive, filename);
  console.log(`Verified ${filename} (${files.length} files)`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
