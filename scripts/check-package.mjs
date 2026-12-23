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

// Check the published examples against the installed CLI. Never execute a
// snippet or treat arguments after the server's "--" as MCP Box flags.
async function checkExamples(root, files, run) {
  const help = run("--help-all");
  const commands = new Set(
    Array.from(help.matchAll(/^  ([a-z]+) /gm), (m) => m[1]),
  );
  const options = new Map();
  for (const file of files.filter(
    (name) => name.endsWith(".md") && name !== "CHANGELOG.md",
  )) {
    const text = (await readFile(join(root, file), "utf8")).replace(
      /\\\r?\n\s*/g,
      " ",
    );
    for (const [, example] of text.matchAll(
      /npx @upstash\/mcp-box\b([^\x60\r\n]*)/g,
    )) {
      // Keep quoted --build and --start scripts together as single arguments.
      const args = example.match(/'[^']*'|"(?:\\.|[^"\\])*"|\S+/g) ?? [];
      if (args[0] === "--json") args.shift();
      const name = args.shift();
      if (
        !name ||
        ["--help", "--help-all", "--version", "<command>"].includes(name)
      )
        continue;
      assert(commands.has(name), file + " names an unknown command: " + name);
      if (!options.has(name)) {
        const detail = run("help", name);
        options.set(
          name,
          new Set(
            Array.from(
              detail.matchAll(/^ +(?:-\w, )?(--[\w-]+)/gm),
              (m) => m[1],
            ),
          ),
        );
      }
      for (const arg of args) {
        if (arg === "--") break;
        const flag = arg.split("=")[0];
        if (flag.startsWith("--") && flag !== "--json")
          assert(
            options.get(name).has(flag),
            file + " uses an unknown option: " + name + " " + flag,
          );
      }
    }
  }
}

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
    "examples/weather/package.json",
    "examples/weather/server.js",
    "examples/weather/README.md",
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
    "docs/assets/team-admin.png",
    "dashboard/discovery.py",
    "dashboard/oauth_routes.py",
    "dashboard/provider_auth.py",
    "dashboard/gateway.py",
    "dashboard/log_filter.py",
    "dashboard/runtime.py",
    "dashboard/dashboard_auth.py",
    "dashboard/signin.html",
    "dashboard/signin.js",
    "dashboard/docs.html",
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
  await checkExamples(root, expected, run);
  assert.match(run("--help"), /deploy/);
  assert.match(run("--help-all"), /redeploy <name>/);
  assert.match(run("config", "--help"), /--rate-limit[\s\S]*--disable-tool/);
  assert.match(run("restore", "--help"), /new URLs/);
  assert.match(run("dashboard", "--help"), /dashboard \[options\] \[name\]/);
  const { createWeather } = await import(
    pathToFileURL(join(root, "dist/weather.js"))
  );
  const sample = await mkdtemp(join(dir, "weather-"));
  await createWeather(sample);
  const weather = JSON.parse(run("deploy", sample, "--dry-run", "--json"));
  assert.equal(weather.transport, "stdio");
  assert.equal(weather.auth, "bearer");
  assert.equal(weather.fileCount, 4);
  assert.deepEqual(weather.envKeys, []);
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
  assert.equal(preview.operation, "deploy");
  assert.equal(preview.status, "preview");
  assert.equal(preview.dashboard.redisSource, "create");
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
    deploymentId: "dep_" + "1".repeat(32),
    sessionId: "2".repeat(32),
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
