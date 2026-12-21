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
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

// Check the installed copy so relative links also work outside the checkout.
// Our guides use inline Markdown links and plain heading anchors.
async function checkGuides(root, files) {
  const guides = new Map();
  for (const file of files.filter((name) => name.endsWith(".md"))) {
    const markdown = await readFile(join(root, file), "utf8");
    guides.set(file, markdown.replace(/^ *```[^]*?^ *``` *$/gm, ""));
  }
  for (const [file, text] of guides) {
    for (const [, href] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https:|mailto:)/.test(href)) continue;
      const [path, fragment] = href.split("#");
      const target = path ? posix.join(posix.dirname(file), path) : file;
      const message = file + " links to missing " + href;
      assert(files.includes(target), message);
      if (!fragment) continue;
      const headings = guides.get(target)?.matchAll(/^#{1,6}\s+(.+)$/gm);
      const anchors = Array.from(headings ?? [], ([, heading]) =>
        heading
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N}_ -]/gu, "")
          .replaceAll(" ", "-"),
      );
      assert(anchors.includes(fragment), message);
    }
  }
}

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
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "docs/dashboard.md",
    "docs/deployment.md",
    "docs/operations.md",
    "docs/releasing.md",
    "docs/troubleshooting.md",
    "docs/assets/activity.png",
    "docs/assets/dashboard.png",
    "docs/assets/dashboard-dark.png",
    "docs/assets/dashboard-mobile.png",
    "docs/assets/docs.png",
    "docs/assets/environment.png",
    "docs/assets/team.png",
    "dashboard/discovery.py",
    "dashboard/oauth_routes.py",
    "dashboard/provider_auth.py",
    "dashboard/gateway.py",
    "dashboard/log_filter.py",
    "dashboard/runtime.py",
    "dashboard/dashboard_auth.py",
    "dashboard/signin.html",
    "dashboard/signin.js",
    "dashboard/docs.js",
    "dashboard/redis_state.py",
    "redis/commit.lua",
    "redis/rollback.lua",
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
  await checkGuides(root, expected);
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
  assert.match(run("restore", "--help"), /deleted Box/);
  for (const file of ["redis/commit.lua", "redis/rollback.lua"])
    assert.equal(
      await readFile(join(root, file), "utf8"),
      await readFile(file, "utf8"),
    );
  const preview = JSON.parse(
    run(
      "--json",
      "deploy",
      "--dry-run",
      "--",
      "npx",
      "-y",
      "@modelcontextprotocol/server-memory@2.2.3",
    ),
  );
  assert.equal(preview.auth, "bearer");
  assert.equal(preview.transport, "stdio");
  assert.ok(preview.dashboard);
  const memory = JSON.parse(
    run(
      "deploy",
      "--dry-run",
      "--json",
      "--name",
      "memory",
      "--create-redis",
      "--",
      "npx",
      "-y",
      "@modelcontextprotocol/server-memory@2.2.3",
    ),
  );
  assert.equal(memory.name, "memory");
  assert.equal(memory.dashboard.redisSource, "create");
  for (const provider of ["clerk", "workos"]) {
    const result = JSON.parse(
      run(
        "--json",
        "deploy",
        "--dry-run",
        "--oauth",
        provider,
        "--issuer",
        "https://auth.example.com",
        "--",
        "node",
        "server.js",
      ),
    );
    assert.equal(result.auth, "oauth");
    assert.equal(result.oauth.provider, provider);
    assert.equal(result.transport, "stdio");
  }
  const { installDashboard } = await import(
    pathToFileURL(join(root, "dist/dashboard.js"))
  );
  const assets = new Map();
  await installDashboard(async (name, data) => assets.set(name, data), {
    id: "fixture",
    redis: { url: "https://fixture.upstash.io" },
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
