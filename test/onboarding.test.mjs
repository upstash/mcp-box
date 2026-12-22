import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  readFile,
  writeFile,
  stat,
  symlink,
  readdir,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Box } from "@upstash/box";
import { ui } from "../dist/prompts.js";
import { wizard, serverHints } from "../dist/wizard.js";
import { plan } from "../dist/plan.js";
import { scriptedDeployment } from "../dist/scripted.js";
import { save } from "../dist/access.js";
import { oauthOwner } from "../dist/dashboard-login.js";
import {
  dashboardChoices,
  newDeploymentId,
  rememberProject,
} from "../dist/recovery.js";
import { redeploy } from "../dist/redeploy.js";
import { withTemp } from "../dist/source.js";
import {
  prepareRegistration,
  createClerkApp,
  clerkApps,
} from "../dist/registration.js";
import {
  createWorkOS,
  savedWorkOS,
  workosKey,
  claimWorkOS,
} from "../dist/workos.js";
import { resolveRedis } from "../dist/dashboard.js";
import { clean } from "../dist/diagnostics.js";

const sandbox = {
  clientId: "client_example",
  authkitDomain: "example.authkit.app",
  claimToken: "clm_private",
  apiKey: "sk_test_new",
};
const base = "https://api.workos.com/x/one-shot-environments";
const domain = "https://example.authkit.app";
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const manifest = (type) =>
  JSON.stringify({ packages: [{ transport: { type } }] });
const loopback = globalThis.fetch;

function isolated(t, fn) {
  return withTemp(async (dir) => {
    const original = process.env;
    const exitCode = process.exitCode;
    const project = join(dir, "sample");
    const home = join(dir, "credentials");
    await mkdir(project);
    await mkdir(home);
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ name: "sample", bin: "index.js" }),
    );
    await writeFile(join(project, "server.json"), manifest("stdio"));
    await writeFile(
      join(dir, "clerk"),
      "#!" +
        process.execPath +
        "\n" +
        (await readFile(
          new URL("./fixtures/registration.cjs", import.meta.url),
          "utf8",
        )),
      { mode: 0o700 },
    );
    await writeFile(join(dir, "mode"), "new-app");
    process.env = {
      PATH: dir,
      HOME: dir,
      MCP_BOX_HOME: home,
      UPSTASH_BOX_API_KEY: "test-box",
      UPSTASH_REDIS_REST_URL: "https://fixture.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "test-redis",
    };
    t.mock.method(Box, "list", async () =>
      assert.fail("unexpected Box API key"),
    );
    const upstashRequests = [];
    const deployments = [];
    await writeFile(
      join(home, ".upstash-login.json"),
      JSON.stringify({
        client: "client",
        access: "session-access",
        refresh: "session-refresh",
        expires: Date.now() + 3600000,
      }),
    );
    const requests = [];
    t.mock.method(globalThis, "fetch", async (url, config) => {
      if (
        url.startsWith("https://api.upstash.com/") ||
        url.startsWith("https://us-east-1.box.upstash.com/")
      ) {
        assert.equal(config.headers.Authorization, "Bearer session-access");
        assert.equal(config.method, "GET");
        upstashRequests.push(url);
        if (url.endsWith("/account/oauth/token-info"))
          return Response.json({ email: "signed-in@example.com" });
        if (url.includes("/v2/box?label=")) return Response.json(deployments);
        throw Error("Unexpected Upstash request");
      }
      requests.push({ url, config });
      if (url === base) return Response.json(sandbox);
      throw Error("Unexpected request");
    });
    const text = [];
    const readCalls = async () =>
      (await readFile(join(dir, "trace"), "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse);
    for (const key of ["note", "intro", "outro", "cancel"])
      t.mock.method(ui, key, (value) => text.push(value));
    for (const key of ["info", "warn", "success"])
      t.mock.method(ui.log, key, (value) => text.push(value));
    const choices = { provider: "clerk", confirm: true, existing: false };
    t.mock.method(ui, "select", async ({ options, message }) => {
      assert.doesNotMatch(message, /How does this server communicate/);
      assert.doesNotMatch(message, /Who can call/);
      if (message.includes("How should MCP clients")) {
        assert.ok(options.some((o) => o.value === choices.provider));
        return choices.provider;
      }
      if (choices.existing && message.includes("Which Clerk"))
        return options.find((o) => o.hint?.includes("ins_dev")).value;
      return options[0].value;
    });
    t.mock.method(ui, "confirm", async () => choices.confirm);
    t.mock.method(ui, "isCancel", (value) => typeof value === "symbol");
    t.mock.method(ui, "multiselect", async () =>
      assert.fail("Unexpected feature selection"),
    );
    t.mock.method(ui, "text", async ({ message, defaultValue }) => {
      assert.doesNotMatch(message, /issuer URL|Frontend API URL|AuthKit URL/i);
      if (message.includes("Enter to deploy") && !choices.confirm)
        return Symbol("cancel");
      return defaultValue ?? "";
    });
    try {
      return await fn({
        dir,
        home,
        project,
        requests,
        upstashRequests,
        deployments,
        text,
        choices,
        readCalls,
      });
    } finally {
      process.exitCode = exitCode;
      process.env = original;
    }
  });
}

async function localDeployment(
  { project, home, deployments },
  name,
  options = {},
) {
  const deploymentId = newDeploymentId();
  const id = "box_" + deployments.length;
  const dashboard = {
    name,
    deploymentId,
    sessionId: "1".repeat(32),
    auth: "cli",
    upstashAuth: "oauth",
    url: "https://" + name + ".example.invalid",
    redisUrl: "https://example.upstash.io",
    createdAt: 42,
  };
  deployments.push({
    id,
    name: "mcp-box-" + name,
    labels: ["mcp-box", "mcp-v1"],
    status: "paused",
  });
  await save(id, {
    dashboard,
    path: "/mcp",
    origin: "https://mcp.example.invalid",
    source: "local",
    createdAt: 42,
  });
  const receipts = join(home, "recovery");
  await mkdir(receipts, { recursive: true });
  const principal = oauthOwner({
    email: "signed-in@example.com",
    team: options.team ?? "personal",
  });
  await writeFile(
    join(receipts, deploymentId + ".json"),
    JSON.stringify({
      name,
      deploymentId,
      principal,
      hash: "hash",
      excludedFiles: [],
      upstashAuth: "oauth",
      redisUrl: dashboard.redisUrl,
    }),
  );
  if (!options.unlinked)
    await rememberProject(options.root ?? project, id, dashboard);
  return { id, deploymentId, dashboard };
}

test("agent updates pin the OAuth owner, skip previews' network access and never guess between links", (t) =>
  isolated(t, async (state) => {
    const { project, upstashRequests } = state;
    const { id } = await localDeployment(state, "production");
    const deploy = (opts = {}) => scriptedDeployment(project, [], opts);
    assert.equal((await deploy({ dryRun: true })).target.id, id);
    assert.equal(upstashRequests.length, 0);
    const { target } = await deploy();
    assert.equal(target.upstashAuth, "oauth");
    assert.equal(target.id, id);
    assert.equal(upstashRequests.length, 1);
    await localDeployment(state, "staging");
    await assert.rejects(deploy(), (e) => {
      assert.equal(e.details.status, "needs-selection");
      assert.deepEqual(e.details.deployments, ["production", "staging"]);
      return true;
    });
    assert.equal(upstashRequests.length, 1);
  }));

test("an agent cannot update a folder linked to another team", (t) =>
  isolated(t, async (state) => {
    await localDeployment(state, "production", { team: "another-team" });
    await assert.rejects(
      scriptedDeployment(state.project, [], {}),
      /account and credentials/,
    );
    assert.equal(state.upstashRequests.length, 1);
  }));

test("running the wizard again updates the linked Box without prompts or reading local settings", (t) =>
  isolated(t, async (state) => {
    const { project, requests, upstashRequests, text } = state;
    const { id, deploymentId } = await localDeployment(state, "custom-name");
    t.mock.method(process, "cwd", () => project);
    await writeFile(join(project, ".env"), "NOT VALID");
    await writeFile(
      join(project, ".mcp.json"),
      JSON.stringify({
        mcpServers: { other: { command: "other" } },
      }),
    );
    const preview = await wizard(project, true);
    assert.equal(preview.target.id, id);
    assert.equal(upstashRequests.length, 0);
    const { target, root } = await wizard();
    assert.equal(target.action, "redeploy");
    assert.equal(target.id, id);
    assert.equal(target.deploymentId, deploymentId);
    assert.equal(root, project);
    assert.equal(ui.text.mock.calls.length, 0);
    assert.equal(ui.confirm.mock.calls.length, 0);
    assert.equal(ui.select.mock.calls.length, 0);
    assert.match(text.join("\n"), /Local .env changes are skipped/);
    assert.equal(upstashRequests.length, 2);
    assert.deepEqual(requests, []);
    await assert.rejects(
      redeploy(target.name, root, () => {}, new AbortController().signal, {
        ...target,
        deploymentId: newDeploymentId(),
      }),
      /selected deployment changed/,
    );
  }));

test("multiple links ask once for the deployment with no extra options or confirmation", (t) =>
  isolated(t, async (state) => {
    const { project } = state;
    const prod = await localDeployment(state, "sample");
    const staging = await localDeployment(state, "staging");
    ui.select.mock.mockImplementationOnce(async ({ options }) => {
      assert.deepEqual(
        options.map((o) => o.value),
        [prod.deploymentId, staging.deploymentId],
      );
      return staging.deploymentId;
    });
    assert.equal((await wizard(project)).target.id, staging.id);
    assert.equal(ui.select.mock.calls.length, 1);
    assert.equal(ui.confirm.mock.calls.length, 0);
    assert.equal(ui.text.mock.calls.length, 0);
    ui.select.mock.mockImplementationOnce(async () => Symbol("cancel"));
    assert.equal(await wizard(project), undefined);
  }));

test("never offer updates across folders, teams, unsupported Boxes or reused names", (t) =>
  isolated(t, async (state) => {
    const { project, dir, deployments } = state;
    const other = join(dir, "different", "sample");
    await mkdir(other, { recursive: true });
    await localDeployment(state, "sample", { root: other });
    await localDeployment(state, "sample-2", { team: "other" });
    assert.equal((await wizard(project)).p.summary.name, "sample-3");
    await localDeployment(state, "sample-3");
    deployments.at(-1).keep_alive = true;
    await localDeployment(state, "sample-4");
    deployments.at(-1).id = "replacement";
    await assert.rejects(
      wizard(project),
      /Keep-alive servers cannot be updated in place/,
    );
    assert.equal(ui.select.mock.calls.length, 0);
  }));

test("a stale second link cannot cause a silent update of the remaining deployment", (t) =>
  isolated(t, async (state) => {
    await localDeployment(state, "production");
    await localDeployment(state, "staging");
    state.deployments.at(-1).id = "different-box";
    ui.select.mock.mockImplementationOnce(async ({ options }) => {
      assert.deepEqual(
        options.map((o) => o.label),
        ["Redeploy production"],
      );
      return Symbol("cancel");
    });
    assert.equal(await wizard(state.project), undefined);
    assert.equal(ui.select.mock.calls.length, 1);
  }));

test("a matching name without a folder link never selects an update", (t) =>
  isolated(t, async (state) => {
    await localDeployment(state, "sample", { unlinked: true });
    const { p, target } = await wizard(state.project);
    assert.equal(target, undefined);
    assert.equal(p.summary.name, "sample-2");
    assert.equal(ui.select.mock.calls.length, 0);
  }));

test("dashboard without a name prefers the current folder and lists matching deployments only", (t) =>
  isolated(t, async (state) => {
    const { project, dir, requests, upstashRequests } = state;
    await localDeployment(state, "other", { root: dir });
    const prod = await localDeployment(state, "prod");
    assert.deepEqual(
      (await dashboardChoices(project)).map((d) => d.id),
      [prod.id],
    );
    const staging = await localDeployment(state, "staging");
    assert.deepEqual(
      (await dashboardChoices(project)).map((d) => d.id),
      [prod.id, staging.id],
    );
    assert.deepEqual([...requests, ...upstashRequests], []);
  }));

test("a new name explicitly creates a separate server in a linked folder", (t) =>
  isolated(t, async (state) => {
    await localDeployment(state, "production");
    const { p } = await wizard(state.project, false, { name: "staging" });
    assert.equal(p.summary.name, "staging");
    assert.equal(p.summary.dashboard.redisSource, "create");
    assert.equal(ui.select.mock.calls.length, 0);
    assert.equal(ui.confirm.mock.calls.length, 1);
  }));

test("dry runs and new setup flags bypass the existing project prompt", (t) =>
  isolated(t, async (state) => {
    const { project, upstashRequests } = state;
    await localDeployment(state, "sample");
    await wizard(project, true);
    assert.deepEqual(upstashRequests, []);
    for (const opts of [
      { name: "another" },
      { env: false },
      { public: true },
      { redisDb: "empty" },
    ])
      assert.ok((await wizard(project, false, opts)).p);
    assert.equal(ui.select.mock.calls.length, 0);
  }));

test("a missing Box needs confirmed deletion and explicit restore approval", (t) =>
  isolated(t, async (state) => {
    const { project, deployments, choices } = state;
    const old = await localDeployment(state, "sample");
    deployments.length = 0;
    let status = 503;
    globalThis.fetch.mock.mockImplementation(async (url) => {
      if (url.endsWith("/token-info"))
        return Response.json({ email: "signed-in@example.com" });
      if (url.includes("?label=")) return Response.json([]);
      assert.ok(url.endsWith("/box/" + old.id));
      return new Response("", { status });
    });
    await assert.rejects(wizard(project), /503/);
    assert.equal(ui.select.mock.calls.length, 0);
    status = 404;
    choices.confirm = false;
    assert.equal(await wizard(project), undefined);
    assert.equal(ui.select.mock.calls.length, 1);
    assert.equal(ui.confirm.mock.calls.length, 1);
    assert.equal(ui.confirm.mock.calls[0].arguments[0].initialValue, false);
    choices.confirm = true;
    const { target } = await wizard(project);
    assert.equal(target.action, "restore");
    assert.equal(target.deploymentId, old.deploymentId);
    ui.select.mock.mockImplementationOnce(async ({ options }) => {
      assert.deepEqual(
        options.map((o) => o.value),
        ["restore", "fresh"],
      );
      return "fresh";
    });
    const fresh = await wizard(project);
    assert.equal(fresh.p.summary.name, "sample");
  }));

for (const scenario of [
  "logged out",
  "expired",
  "invalid client",
  "read only",
  "denied",
  "still read only",
  "blocked",
  "network failure",
]) {
  test("wizard sign-in / " + scenario, { timeout: 10000 }, async (t) =>
    isolated(t, async ({ project, home, choices, text, upstashRequests }) => {
      const file = join(home, ".upstash-login.json");
      choices.provider = "bearer";
      choices.confirm = false;
      if (["logged out", "denied", "still read only"].includes(scenario))
        await unlink(file);
      if (["expired", "invalid client", "network failure"].includes(scenario)) {
        const old = JSON.parse(await readFile(file, "utf8"));
        await writeFile(file, JSON.stringify({ ...old, expires: 1 }));
      }
      let callback,
        registrations = 0,
        authVisits = 0,
        refreshed = false;
      t.mock.method(ui, "openBrowser", (href) => {
        const url = new URL(href);
        assert.equal(url.origin, "https://clerk.upstash.com");
        const target = new URL(url.searchParams.get("redirect_uri"));
        assert.equal(target.hostname, "127.0.0.1");
        target.searchParams.set("state", url.searchParams.get("state"));
        if (scenario === "denied")
          target.searchParams.set("error", "access_denied");
        else target.searchParams.set("code", "temporary-code");
        authVisits++;
        callback = loopback(target);
      });
      const request = globalThis.fetch.mock.calls;
      const origFetch = globalThis.fetch;
      t.mock.method(globalThis, "fetch", async (url, init) => {
        if (url === "https://clerk.upstash.com/oauth/register") {
          registrations++;
          return Response.json({ client_id: "new-client" });
        }
        if (url === "https://clerk.upstash.com/oauth/token") {
          if (init.body.get("grant_type") === "refresh_token") {
            refreshed = true;
            if (scenario === "network failure")
              throw Error("Network unavailable");
            return Response.json(
              {
                error:
                  scenario === "invalid client"
                    ? "invalid_client"
                    : "invalid_grant",
              },
              { status: 400 },
            );
          }
          assert.equal(init.body.get("code"), "temporary-code");
          return Response.json({
            access_token: "session-access",
            refresh_token: "new-refresh",
            expires_in: 3600,
          });
        }
        if (
          url.endsWith("/account/oauth/token-info") &&
          (scenario === "blocked" ||
            scenario === "still read only" ||
            (scenario === "read only" && !authVisits))
        )
          return Response.json({
            email: "limited@example.com",
            blocked: scenario === "blocked",
            read_only: true,
          });
        return origFetch(url, init);
      });
      await wizard(project, true);
      assert.equal(authVisits, 0);
      assert.equal(request.length, 0);
      const errors = {
        denied: /not approved/,
        "still read only": /write access/,
        blocked: /did not authorize/,
        "network failure": /Network unavailable/,
      };
      if (scenario in errors) {
        await assert.rejects(wizard(project), errors[scenario]);
        assert.equal(upstashRequests.length, 0);
        assert.equal(ui.confirm.mock.calls.length, 0);
        if (scenario === "network failure")
          assert.match(await readFile(file, "utf8"), /session-refresh/);
      } else {
        assert.equal(await wizard(project), undefined);
        assert.equal(await wizard(project), undefined);
        assert.equal(ui.confirm.mock.calls.length, 0);
        assert.ok(upstashRequests.some((url) => url.includes("box?label=")));
        assert.equal(
          registrations,
          ["logged out", "invalid client"].includes(scenario) ? 1 : 0,
        );
      }
      assert.equal(
        authVisits,
        ["blocked", "network failure"].includes(scenario) ? 0 : 1,
      );
      assert.equal(
        refreshed,
        ["expired", "invalid client", "network failure"].includes(scenario),
      );
      if (callback)
        assert.equal(
          (await callback).status,
          scenario === "denied" ? 400 : 200,
        );
      assert.doesNotMatch(
        text.join(" "),
        /session-access|new-refresh|temporary-code/,
      );
    }),
  );
}

test("the current directory automatically selects a single project or config entry", async (t) =>
  isolated(t, async ({ choices, dir, project }) => {
    choices.provider = "bearer";
    const cwd = t.mock.method(process, "cwd", () => project);
    await wizard(undefined, true);
    assert.match(ui.note.mock.calls[0].arguments[0], /Name +sample/);
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { memory: { command: "memory" } } }),
    );
    cwd.mock.mockImplementation(() => dir);
    await wizard(undefined, true);
    assert.match(ui.note.mock.calls[1].arguments[0], /Name +memory/);
    assert.equal(ui.select.mock.calls.length, 0);
  }));

test("the wizard catches a taken name before features and validates alternate names inline", async (t) =>
  isolated(
    t,
    async ({ project, choices, deployments, upstashRequests, text }) => {
      choices.provider = "bearer";
      const box = (name, status = "running") => ({
        name: "mcp-box-" + name,
        labels: ["mcp-box", "mcp-v1"],
        status,
      });
      deployments.push(
        box("sample"),
        box("sample-2", "paused"),
        box("sample-3", "deleted"),
        box("staging"),
      );
      ui.text.mock.mockImplementationOnce(
        async ({ defaultValue, validate }) => {
          assert.ok(
            upstashRequests.some((url) => url.includes("/v2/box?label=")),
          );
          assert.equal(ui.multiselect.mock.calls.length, 0);
          assert.equal(defaultValue, "sample-3");
          assert.equal(validate(""), undefined);
          assert.match(validate("sample"), /Already in use. Try sample-3/);
          assert.match(validate("  staging "), /staging-2/);
          assert.match(validate("invalid name"), /lowercase/);
          return "  ";
        },
      );
      const first = await wizard(project);
      assert.equal(first.opts.name, "sample-3");
      assert.equal(first.p.summary.name, "sample-3");
      assert.doesNotMatch(
        text.join("\n"),
        /already deployed|separate deployment/,
      );
      assert.match(ui.note.mock.calls[0].arguments[0], /Name +sample-3/);
      ui.text.mock.mockImplementationOnce(async ({ defaultValue }) => {
        assert.equal(defaultValue, "staging-2");
        return "new-name";
      });
      const second = await wizard(project, false, { name: "staging" });
      assert.equal(second.p.summary.name, "new-name");
      const third = await wizard(project, false, { name: "unused" });
      assert.equal(third.p.summary.name, "unused");
      assert.equal(ui.text.mock.calls.length, 2);
      assert.equal(ui.confirm.mock.calls.length, 1);
    },
  ));

test("the wizard reviews project .env names, excludes the file and keeps deployment keys local", async (t) =>
  isolated(t, async ({ choices, project, text, upstashRequests }) => {
    choices.provider = "bearer";
    t.mock.method(process, "cwd", () => project);
    await writeFile(
      join(project, ".env"),
      [
        "SERVICE_KEY=secret-for-runtime",
        "PUBLIC_ORIGIN=${MCP_BOX_ORIGIN}",
        "UPSTASH_API_KEY=local-account-value",
        "UPSTASH_BOX_API_KEY=local-box-value",
        "UPSTASH_REDIS_REST_TOKEN=local-redis-value",
        "MCP_BOX_TOKEN=local-mcp-value",
        "WORKOS_API_KEY=local-workos-value",
        "RESEND_API_KEY=local-resend-value",
        "CLERK_SECRET_KEY=local-clerk-value",
      ].join("\n"),
    );
    await wizard(undefined, true);
    assert.equal(upstashRequests.length, 0);
    assert.ok(
      text.some(
        (line) =>
          line.includes("Send from .env") && line.includes("SERVICE_KEY"),
      ),
    );
    assert.ok(
      text.some(
        (line) =>
          line.includes("Kept local") && line.includes("UPSTASH_BOX_API_KEY"),
      ),
    );
    const { p } = await wizard();
    assert.equal(ui.confirm.mock.calls.length, 0);
    assert.match(text.join("\n"), /listed \.env values/);
    assert.equal(ui.select.mock.calls.length, 0);
    assert.deepEqual(p.summary.envKeys.sort(), [
      "PUBLIC_ORIGIN",
      "SERVICE_KEY",
    ]);
    assert.equal(p.env.SERVICE_KEY, "secret-for-runtime");
    assert.equal(p.env.PUBLIC_ORIGIN, "${MCP_BOX_ORIGIN}");
    assert.ok(!p.files.includes(".env"));
    assert.doesNotMatch(
      JSON.stringify([text, p.summary]),
      /secret-for-runtime|local-\w+-value/,
    );
    assert.deepEqual((await plan(project, [], {})).summary.envKeys, []);
  }));

test("project env selection is scoped, optional and never merged with --env-file or a config entry", async (t) =>
  isolated(t, async ({ choices, dir, project }) => {
    choices.provider = "bearer";
    await writeFile(join(dir, ".env"), "PARENT=ignored");
    await writeFile(join(project, ".env.example"), "EXAMPLE=ignored");
    await writeFile(join(project, ".env.local"), "DEVELOPMENT=ignored");
    assert.deepEqual((await wizard(project)).p.summary.envKeys, []);
    const file = join(project, ".env");
    await writeFile(file, "IMPLICIT=first");
    const envFile = join(project, "server.env");
    await writeFile(envFile, "EXPLICIT=second\nRESEND_API_KEY=server-key");
    assert.deepEqual((await wizard(project, false, { envFile })).p.env, {
      EXPLICIT: "second",
      RESEND_API_KEY: "server-key",
    });
    assert.deepEqual(
      (await wizard(project, false, { env: false })).p.summary.envKeys,
      [],
    );
    await assert.rejects(
      wizard(project, true, { env: false, envFile }),
      /either --no-env or --env-file/,
    );
    const config = join(dir, "entries.json");
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: { sample: { command: "sample", env: { OWN: "value" } } },
      }),
    );
    assert.deepEqual((await wizard(config)).p.env, { OWN: "value" });
    await unlink(file);
    await symlink(join(dir, ".env"), file);
    await assert.rejects(wizard(project, true), /Symlinked file/);
    assert.deepEqual(
      (await wizard(project, false, { env: false })).p.summary.envKeys,
      [],
    );
  }));

test("an empty folder offers weather before login and creates an editable private stdio project", (t) =>
  isolated(t, async ({ dir, upstashRequests, text }) => {
    const cwd = join(dir, "my-project");
    await mkdir(cwd);
    t.mock.method(process, "cwd", () => cwd);
    ui.select.mock.mockImplementationOnce(async ({ options }) => {
      assert.equal(upstashRequests.length, 0);
      assert.deepEqual(
        options.map((o) => o.value),
        ["weather", "other"],
      );
      return "weather";
    });
    const result = await wizard();
    assert.equal(result.weather, true);
    assert.equal(result.p.source.root, cwd);
    assert.equal(result.p.summary.name, "weather");
    assert.equal(result.p.summary.auth, "bearer");
    assert.equal(result.p.summary.transport, "stdio");
    assert.deepEqual(result.p.summary.envKeys, []);
    assert.equal(result.p.summary.packageManager, "npm");
    assert.deepEqual(
      result.p.files.sort(),
      [".gitignore", "README.md", "package.json", "server.js"].sort(),
    );
    assert.equal(ui.select.mock.calls.length, 1);
    assert.ok(text.some((line) => line.includes("Edit server.js")));
    assert.ok(text.some((line) => line.includes("Open-Meteo")));
    // It is a normal, detectable project on a fresh invocation.
    await wizard(undefined, true);
    assert.equal(ui.select.mock.calls.length, 1);
  }));

test("weather preview, cancellation and choosing another path leave an empty folder untouched", (t) =>
  isolated(t, async ({ dir, project, upstashRequests, requests, text }) => {
    const cwd = join(dir, "empty");
    await mkdir(cwd);
    await writeFile(join(cwd, ".DS_Store"), "");
    await wizard(cwd, true);
    assert.ok(text.some((line) => line.includes("Open-Meteo")));
    assert.deepEqual(await readdir(cwd), [".DS_Store"]);
    ui.select.mock.mockImplementationOnce(async () => Symbol("cancel"));
    assert.equal(await wizard(cwd), undefined);
    assert.deepEqual([...upstashRequests, ...requests], []);
    ui.select.mock.mockImplementationOnce(async () => "other");
    ui.text.mock.mockImplementationOnce(async () => project);
    assert.equal((await wizard(cwd)).p.source.root, project);
    assert.deepEqual(await readdir(cwd), [".DS_Store"]);
  }));

test("weather creation rechecks the directory after selection, before sign-in", (t) =>
  isolated(t, async ({ dir, upstashRequests }) => {
    const cwd = join(dir, "empty");
    await mkdir(cwd);
    ui.select.mock.mockImplementationOnce(async () => {
      await writeFile(join(cwd, "server.js"), "existing");
      return "weather";
    });
    await assert.rejects(wizard(cwd), /no longer empty/);
    assert.equal(await readFile(join(cwd, "server.js"), "utf8"), "existing");
    assert.deepEqual(await readdir(cwd), ["server.js"]);
    assert.deepEqual(upstashRequests, []);
  }));

test("an unrecognized project asks for a path and multiple matches offer a choice", async (t) =>
  isolated(t, async ({ choices, dir, project }) => {
    choices.provider = "bearer";
    t.mock.method(process, "cwd", () => dir);
    ui.text.mock.mockImplementationOnce(async ({ message }) => {
      assert.match(message, /Where is your MCP project or config file/);
      return project;
    });
    await wizard(undefined, true);
    assert.equal(ui.select.mock.calls.length, 0);
    await writeFile(
      join(project, "mcp.json"),
      JSON.stringify({ mcpServers: { memory: { command: "memory" } } }),
    );
    await wizard(project, true);
    assert.equal(ui.select.mock.calls.length, 1);
    const { options } = ui.select.mock.calls[0].arguments[0];
    assert.match(options[0].label, /sample/);
    assert.match(options[1].label, /memory/);
  }));

test("Python projects go directly to review with the inferred file and transport", async (t) =>
  isolated(t, async ({ project, text, upstashRequests }) => {
    await unlink(join(project, "package.json"));
    await unlink(join(project, "server.json"));
    await writeFile(join(project, ".env"), "APP_KEY=private-example-value");
    const source = 'from fastmcp import FastMCP\napp = FastMCP("example")\n';
    await writeFile(join(project, "requirements.txt"), "fastmcp\n");
    await writeFile(join(project, "server.py"), source + "app.run()\n");
    await wizard(project, true);
    const first = ui.note.mock.calls[0].arguments[0];
    assert.match(first, /Entry point +server\.py/);
    assert.match(first, /Box +python/);
    assert.match(first, /Server +stdio → Streamable HTTP/);
    assert.match(first, /Send from \.env +APP_KEY/);
    await unlink(join(project, "requirements.txt"));
    await unlink(join(project, "server.py"));
    await writeFile(
      join(project, "pyproject.toml"),
      '[project]\ndependencies = ["fastmcp"]\n',
    );
    await writeFile(join(project, "uv.lock"), "");
    await writeFile(
      join(project, "main.py"),
      source + 'app.run(transport="http", port=8080)\n',
    );
    await wizard(project, true);
    const second = ui.note.mock.calls[1].arguments[0];
    assert.match(second, /Entry point +main\.py/);
    assert.match(second, /Server +HTTP · port 8080 · \/mcp/);
    assert.equal(ui.text.mock.calls.length, 0);
    assert.equal(ui.select.mock.calls.length, 0);
    assert.doesNotMatch(text.join("\n"), /private-example-value/);
    assert.deepEqual(upstashRequests, []);
  }));

test("ordinary runs have a single name and deployment prompt after review", async (t) =>
  isolated(t, async ({ project, text }) => {
    await wizard(project, true);
    assert.equal(ui.text.mock.calls.length, 0);
    const { p } = await wizard(project);
    assert.equal(ui.text.mock.calls.length, 1);
    assert.match(ui.text.mock.calls[0].arguments[0].message, /Enter to deploy/);
    assert.equal(ui.confirm.mock.calls.length, 0);
    assert.equal(ui.select.mock.calls.length, 0);
    assert.equal(ui.multiselect.mock.calls.length, 0);
    assert.equal(p.summary.auth, "bearer");
    assert.ok(p.switchable);
    assert.deepEqual(p.summary.dashboard.features, {
      rateLimits: true,
      toolControls: true,
      activity: true,
      publicDocs: true,
    });
    assert.equal(p.summary.dashboard.rateLimit, 0);
    assert.deepEqual(p.summary.dashboard.disabled, []);
    assert.equal(p.upstashAuth, "oauth");
    assert.match(text.join("\n"), /Box and Redis usage may incur charges/);
  }));

test("declared transport applies only to a single recognized server manifest", async (t) =>
  isolated(t, async ({ project }) => {
    assert.equal((await serverHints(project)).transport, "stdio");
    await writeFile(join(project, "server.json"), manifest("streamable-http"));
    assert.equal((await serverHints(project)).transport, "http");
    for (const body of ["{", manifest("sse"), '{"packages":[{},{}]}']) {
      await writeFile(join(project, "server.json"), body);
      assert.equal((await serverHints(project)).transport, undefined);
    }
  }));

test("the wizard skips known answers and confirms a named project without exposing values", async (t) =>
  isolated(t, async ({ project, choices, text, upstashRequests }) => {
    choices.provider = "bearer";
    await unlink(join(project, "server.json"));
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ name: "sample-mcp", bin: "index.js" }),
    );
    await writeFile(join(project, "index.js"), "new StdioServerTransport();");
    await writeFile(join(project, ".env"), "SERVICE_KEY=do-not-show");
    await wizard(project, true, { name: "staging" });
    assert.equal(ui.text.mock.calls.length, 0);
    assert.equal(ui.select.mock.calls.length, 0);
    assert.equal(ui.confirm.mock.calls.length, 0);
    assert.equal(ui.multiselect.mock.calls.length, 0);
    const summary = ui.note.mock.calls[0].arguments[0];
    assert.match(summary, /Name +staging/);
    assert.match(summary, /Source +2 files · \d+ B/);
    assert.match(summary, /Server +stdio → Streamable HTTP/);
    assert.match(summary, /Send from \.env +SERVICE_KEY/);
    assert.doesNotMatch(text.join("\n"), /do-not-show/);
    await assert.rejects(
      wizard(project, false, { name: "Bad name" }),
      /lowercase/,
    );
    assert.deepEqual(upstashRequests, []);
  }));

test("transport hints respect the manifest, explicit command and ambiguous entry points", async (t) =>
  isolated(t, async ({ project, choices }) => {
    choices.provider = "bearer";
    const entry = join(project, "index.js");
    await writeFile(entry, "new StreamableHTTPServerTransport({});");
    assert.equal((await serverHints(project)).transport, "stdio");
    await unlink(join(project, "server.json"));
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ name: "sample-mcp", bin: "index.js" }),
    );
    assert.equal((await serverHints(project)).transport, "http");
    await writeFile(
      entry,
      "// serveStdio(server)\nnew StreamableHTTPServerTransport({});",
    );
    assert.equal((await serverHints(project)).transport, "http");
    await writeFile(
      entry,
      "serveStdio(server); new StreamableHTTPServerTransport({});",
    );
    assert.equal((await serverHints(project)).transport, undefined);
    await wizard(project, true, { start: "node index.js --transport=http" });
    assert.equal(ui.select.mock.calls.length, 0);
    assert.match(ui.note.mock.calls[0].arguments[0], /HTTP · port 3000/);
    await wizard(project, true);
    assert.equal(ui.select.mock.calls.length, 1);
    const question = ui.select.mock.calls[0].arguments[0];
    assert.match(question.message, /connect to this server locally/);
    assert.deepEqual(
      question.options.map((o) => o.value),
      ["stdio", "http"],
    );
  }));

test("provider previews do not log in, download CLIs, create apps or access the network", async (t) =>
  isolated(
    t,
    async ({
      choices,
      project,
      dir,
      requests,
      upstashRequests,
      home,
      text,
    }) => {
      for (const provider of ["clerk", "workos"]) {
        choices.provider = provider;
        assert.equal(
          await wizard(project, true, { oauth: provider }),
          undefined,
        );
      }
      assert.ok(text.some((line) => line.includes("Clerk · sign in")));
      assert.ok(text.some((line) => line.includes("WorkOS · create")));
      assert.equal(requests.length, 0);
      assert.equal((await readdir(dir)).includes("trace"), false);
      assert.deepEqual(upstashRequests, []);
      assert.deepEqual(await readdir(home), [".upstash-login.json"]);
    },
  ));

test("Clerk signs in once, creates only after review, pins development and verifies the endpoint", async (t) =>
  isolated(
    t,
    async ({ project, choices, readCalls, requests, upstashRequests }) => {
      choices.confirm = false;
      assert.equal(await wizard(project, false, { oauth: "clerk" }), undefined);
      // Only one read-only Box name lookup before the user declines.
      assert.equal(
        upstashRequests.filter((url) => url.includes("/v2/box?")).length,
        1,
      );
      const initial = await readCalls();
      assert.deepEqual(initial, [
        ["apps", "list", "--json"],
        ["auth", "login"],
        ["apps", "list", "--json"],
      ]);
      choices.confirm = true;
      const { p, opts } = await wizard(project, false, { oauth: "clerk" });
      assert.deepEqual(p.summary.oauth, {
        provider: "clerk",
        issuer: "https://auth.example.invalid",
        organization: undefined,
      });
      assert.equal(p.summary.registration, "automatic");
      assert.ok(upstashRequests.some((url) => url.includes("/v2/box?")));
      assert.equal(opts.clerkApp, "app_demo");
      assert.equal(opts.clerkInstance, "ins_dev");
      assert.equal(opts.allowClerkSettings, true);
      const register = await prepareRegistration(p.summary.oauth, opts);
      assert.equal(
        await register("https://server.example.invalid/mcp"),
        "registered",
      );
      choices.existing = true;
      const second = await wizard(project, false, { oauth: "clerk" });
      assert.equal(second.opts.clerkInstance, "ins_dev");
      const calls = await readCalls();
      assert.deepEqual(
        calls.filter((a) => a[1] === "create"),
        [["apps", "create", "sample", "--json"]],
      );
      assert.equal(calls.filter((a) => a[1] === "login").length, 1);
      assert.ok(
        calls.some((a) => a.includes("--yes") && a.includes("ins_dev")),
      );
      assert.ok(calls.some((a) => a.includes("check")));
      assert.equal(requests.length, 0);
    },
  ));

test("an unconfirmed Clerk app create never replays the mutation", async (t) =>
  isolated(t, async ({ dir, readCalls }) => {
    await writeFile(join(dir, "mode"), "lost-app");
    await clerkApps(() => {});
    await assert.rejects(createClerkApp("sample"), /existing app/);
    assert.equal((await clerkApps(() => assert.fail())).length, 1);
    assert.equal(
      (await readCalls()).filter((a) => a[1] === "create").length,
      1,
    );
  }));

test("WorkOS cancellation, creation, safe reuse and registration from a separate process", async (t) =>
  isolated(t, async ({ home, choices, project, requests, text }) => {
    choices.provider = "workos";
    choices.confirm = false;
    assert.equal(await wizard(project, false, { oauth: "workos" }), undefined);
    assert.equal(requests.length, 0);
    choices.confirm = true;
    const { claimId, p, opts } = await wizard(project, false, {
      oauth: "workos",
    });
    assert.equal(claimId, sandbox.clientId);
    assert.equal(p.summary.oauth.issuer, domain);
    assert.equal(opts.workosKey, sandbox.apiKey);
    assert.equal(p.summary.registration, "automatic");
    assert.equal(requests[0].config.redirect, "error");
    assert.equal(requests[0].config.body, undefined);
    const path = join(home, ".workos", claimId + ".json");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const again = await wizard(project, false, { oauth: "workos" });
    assert.equal(again.opts.issuer, domain);
    assert.equal(again.opts.workosKey, sandbox.apiKey);
    assert.equal(requests.length, 1);
    const out = execFileSync(
      process.execPath,
      [cli, "--json", "workos", "list"],
      // The child must read the fixture even when Node inherits the OS environment.
      { encoding: "utf8", env: { MCP_BOX_HOME: home } },
    );
    assert.deepEqual(JSON.parse(out), [
      { issuer: domain, clientId: claimId, claimable: true },
    ]);
    assert.doesNotMatch(
      JSON.stringify([out, p, text]),
      /sk_test_new|clm_private/,
    );
    assert.equal(clean("sk_test_new clm_private"), "[redacted] [redacted]");
    const key = await workosKey("https://other.authkit.app");
    assert.equal(key, undefined);
    globalThis.fetch.mock.mockImplementation(async (url, init) => {
      assert.equal(init.headers.Authorization, "Bearer " + sandbox.apiKey);
      assert.equal(new URL(url).origin, "https://api.workos.com");
      return Response.json({
        data: [{ uri: "https://server.example.invalid/mcp" }],
        list_metadata: { after: null },
      });
    });
    const register = await prepareRegistration(p.summary.oauth, {});
    assert.equal(
      await register("https://server.example.invalid/mcp"),
      "already-registered",
    );
  }));

test("claim uses the original nonce only, stores no nonce and drops the claim token after confirmation", async (t) =>
  isolated(t, async ({ home }) => {
    const { clientId } = await createWorkOS();
    const visits = [];
    let attempts = 0;
    globalThis.fetch.mock.mockImplementation(async (url, init) => {
      assert.equal(url, base + "/claim-nonces");
      assert.equal(init.redirect, "error");
      assert.deepEqual(JSON.parse(init.body), {
        client_id: clientId,
        claim_token: sandbox.claimToken,
      });
      attempts++;
      return attempts === 3
        ? new Response(null, { status: 409 })
        : Response.json({ nonce: "nonce" + attempts });
    });
    assert.equal(
      await claimWorkOS(
        clientId,
        (url) => visits.push(url),
        async () => {},
      ),
      true,
    );
    assert.deepEqual(visits, [
      "https://dashboard.workos.com/claim?nonce=nonce1",
    ]);
    assert.equal((await savedWorkOS())[0].claimable, false);
    assert.equal(await claimWorkOS(clientId, () => assert.fail()), true);
    assert.equal(attempts, 3);
    assert.doesNotMatch(
      await readFile(join(home, ".workos", clientId + ".json"), "utf8"),
      /claimToken|nonce/,
    );
    assert.equal(await workosKey(domain), sandbox.apiKey);
  }));

test("invalid sandbox response and initial unauthorized claim are never reported as success", async (t) =>
  isolated(t, async () => {
    globalThis.fetch.mock.mockImplementation(async () =>
      Response.json({ ...sandbox, authkitDomain: "wrong.invalid" }),
    );
    await assert.rejects(createWorkOS(), /invalid sandbox/);
    assert.deepEqual(await savedWorkOS(), []);
    globalThis.fetch.mock.mockImplementation(async () =>
      Response.json({
        client_id: sandbox.clientId,
        claim_token: sandbox.claimToken,
        api_key: sandbox.apiKey,
        authkit_domain: sandbox.authkitDomain,
      }),
    );
    await createWorkOS();
    globalThis.fetch.mock.mockImplementation(
      async () => new Response(null, { status: 401 }),
    );
    await assert.rejects(
      claimWorkOS(sandbox.clientId, () => assert.fail()),
      /401/,
    );
    assert.equal((await savedWorkOS())[0].claimable, true);
    await assert.rejects(
      claimWorkOS("../another", () => assert.fail()),
      /Invalid WorkOS client/,
    );
  }));

test("the wizard plans dedicated Redis without listing databases or writing before approval", async (t) =>
  isolated(t, async ({ project, home, choices, text }) => {
    choices.provider = "bearer";
    choices.confirm = false;
    for (const name of [
      "UPSTASH_BOX_API_KEY",
      "UPSTASH_REDIS_REST_URL",
      "UPSTASH_REDIS_REST_TOKEN",
    ])
      delete process.env[name];
    await writeFile(
      join(home, ".upstash-login.json"),
      JSON.stringify({
        client: "client",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 3600000,
      }),
    );
    globalThis.fetch.mock.mockImplementation(async (url, init) => {
      assert.equal(init.method, "GET");
      assert.equal(init.headers.Authorization, "Bearer access-token");
      if (url.includes("/v2/box?label=")) return Response.json([]);
      assert.ok(url.endsWith("/account/oauth/token-info"));
      return Response.json({ email: "new-owner@example.com" });
    });
    process.env.MCP_BOX_REDIS_DB = "unrelated-db";
    await wizard(project, true);
    assert.ok(
      text.some((s) => s.includes("New dedicated database in us-east-1")),
    );
    assert.equal(globalThis.fetch.mock.calls.length, 0);
    assert.equal(ui.confirm.mock.calls.length, 0);
    assert.equal(await wizard(project), undefined);
    assert.match(ui.text.mock.calls[0].arguments[0].message, /Enter to deploy/);
    assert.equal(ui.confirm.mock.calls.length, 0);
    choices.confirm = true;
    const { p } = await wizard(project);
    assert.equal(ui.select.mock.calls.length, 0);
    assert.equal(p.redisDb, undefined);
    assert.equal(p.summary.dashboard.auth, "cli");
    assert.doesNotMatch(JSON.stringify(p), /new-owner@example.com/);
    assert.equal(p.summary.dashboard.redisSource, "create");
    globalThis.fetch.mock.mockImplementationOnce(async (url, init) => {
      assert.equal(url, "https://api.upstash.com/v2/redis/database");
      assert.equal(init.method, "POST");
      assert.equal(init.headers.Authorization, "Bearer access-token");
      const body = JSON.parse(init.body);
      assert.equal(body.database_name, "mcp-box-" + p.summary.name);
      assert.equal(body.eviction, false);
      assert.equal(body.primary_region, "us-east-1");
      return Response.json({
        database_id: "fresh-db",
        state: "active",
        endpoint: "fresh-db.upstash.io",
        rest_token: "fresh-redis-write",
      });
    });
    assert.equal((await resolveRedis(p, () => {})).id, "fresh-db");
  }));

test("HTTP uses the default listener without prompts and accepts explicit overrides", async (t) =>
  isolated(t, async ({ project, choices, text }) => {
    choices.provider = "bearer";
    await writeFile(join(project, "server.json"), manifest("streamable-http"));
    const defaults = await wizard(project);
    assert.equal(defaults.p.summary.port, 3000);
    assert.equal(defaults.p.summary.path, "/mcp");
    assert.equal(defaults.p.summary.auth, "bearer");
    assert.ok(text.some((line) => line.includes("port 3000 · /mcp")));
    const custom = await wizard(project, false, { port: "8080", path: "/rpc" });
    assert.equal(custom.p.summary.port, 8080);
    assert.equal(custom.p.summary.path, "/rpc");
    assert.ok(text.some((line) => line.includes("port 8080 · /rpc")));
    assert.deepEqual(
      ui.text.mock.calls.map((c) => c.arguments[0].message),
      [
        "Deployment name · Enter to deploy",
        "Deployment name · Enter to deploy",
      ],
    );
    await assert.rejects(
      wizard(project, true, { transport: "stdio", port: "8080" }),
      /require an HTTP server/,
    );
  }));

test("server OAuth skips setup questions and never copies local account keys", async (t) =>
  isolated(t, async ({ project, requests, text }) => {
    process.env.UPSTASH_API_KEY = "local-only-credential";
    process.env.UPSTASH_EMAIL = "private@example.com";
    t.mock.method(ui, "password", async () =>
      assert.fail("unexpected credential prompt"),
    );
    const start = 'MCP_DEFAULT_ORIGIN="$MCP_BOX_ORIGIN" exec pnpm start';
    const { p } = await wizard(project, false, { serverAuth: true, start });
    assert.equal(p.summary.auth, "server");
    assert.equal(p.summary.transport, "http");
    assert.equal(p.summary.port, 3000);
    assert.equal(p.summary.path, "/mcp");
    assert.deepEqual(p.launch, ["sh", "-c", start]);
    assert.deepEqual(p.env, {});
    assert.equal(requests.length, 0);
    assert.equal(ui.select.mock.calls.length, 0);
    assert.deepEqual(
      ui.text.mock.calls.map((c) => c.arguments[0].message),
      ["Deployment name · Enter to deploy"],
    );
    assert.doesNotMatch(
      JSON.stringify([text, p.summary]),
      /local-only-credential|private@example.com|test-box/,
    );
    await assert.rejects(
      wizard(project, false, { serverAuth: true, transport: "stdio" }),
      /requires an HTTP server/,
    );
  }));

test("built-in HTTP OAuth skips provider setup, but a dependency or optional auth does not", async (t) =>
  isolated(t, async ({ project, requests, text }) => {
    const file = join(project, "src", "index.ts");
    await mkdir(join(project, "src"));
    await writeFile(join(project, "server.json"), manifest("streamable-http"));
    const handler = `withMcpAuth(handler, verify, {
      required: true,
      resourceMetadataPath: "/.well-known/oauth-protected-resource/mcp",
    });`;
    for (const source of [
      'import "@clerk/backend";',
      handler.replace("true", "false"),
      "/* " + handler + " */",
      "withMcpAuth(handler, verify, { required: true });",
    ]) {
      await writeFile(file, source);
      assert.equal((await serverHints(project)).serverAuth, false);
    }
    await writeFile(file, handler);
    const { p } = await wizard(project);
    assert.equal(p.summary.auth, "server");
    assert.equal(p.summary.transport, "http");
    assert.equal(p.summary.oauth, undefined);
    assert.equal(p.summary.port, 3000);
    assert.equal(p.summary.path, "/mcp");
    assert.deepEqual(
      ui.text.mock.calls.map((c) => c.arguments[0].message),
      ["Deployment name · Enter to deploy"],
    );
    assert.equal(requests.length, 0);
    assert.equal(ui.select.mock.calls.length, 0);
    assert.equal(ui.multiselect.mock.calls.length, 0);
    assert.equal(p.switchable, false);
    await assert.rejects(
      wizard(project, true, { oauth: "clerk" }),
      /built-in sign-in/,
    );
    assert.ok(
      text.some((line) => line.includes("Detected built-in MCP OAuth")),
    );
    await writeFile(join(project, "server.json"), manifest("stdio"));
    assert.equal((await serverHints(project)).serverAuth, false);
  }));

test("an explicit Redis ID skips creation and works independently of server OAuth", async (t) =>
  isolated(t, async ({ project, choices }) => {
    await writeFile(join(project, "server.json"), manifest("streamable-http"));
    process.env.MCP_BOX_REDIS_DB = "wrong-db";
    choices.provider = "server";
    const db = {
      database_id: "selected-db",
      database_name: "Dedicated",
      state: "active",
    };
    globalThis.fetch.mock.mockImplementation(async (url, config) => {
      assert.equal(config.method, "GET");
      assert.deepEqual(config.headers, {
        Authorization: "Bearer session-access",
      });
      if (url.endsWith("/account/oauth/token-info"))
        return Response.json({ email: "signed-in@example.com" });
      if (url.includes("/v2/box?label=")) return Response.json([]);
      assert.ok(url.endsWith("/redis/database/selected-db"));
      return Response.json({
        ...db,
        endpoint: "selected-db.upstash.io",
        rest_token: "dedicated-write-token",
      });
    });
    const { p } = await wizard(project, false, {
      redisDb: "selected-db",
      serverAuth: true,
    });
    assert.equal(p.summary.dashboard.redisSource, "database");
    assert.doesNotMatch(
      ui.text.mock.calls[0].arguments[0].message,
      /Redis database/,
    );
    assert.equal(p.upstashAuth, "oauth");
    assert.equal(p.summary.auth, "server");
    assert.equal(p.redisDb, "selected-db");
    assert.equal((await resolveRedis(p, () => {})).id, "selected-db");
    assert.equal(process.env.UPSTASH_BOX_API_KEY, "test-box");
    assert.doesNotMatch(
      JSON.stringify(p),
      /session-access|session-refresh|test-redis|test-box|dedicated-write-token/,
    );
    assert.ok(
      ui.select.mock.calls.every(
        ({ arguments: [{ options }] }) =>
          !options.some((o) => o.value === "env"),
      ),
    );
  }));

test("select a project before Upstash sign-in, even with automation credentials", async (t) =>
  isolated(t, async ({ project, home, choices }) => {
    choices.provider = "bearer";
    await unlink(join(home, ".upstash-login.json"));
    ui.text.mock.mockImplementationOnce(async ({ message }) => {
      assert.match(message, /Where is your MCP project/);
      assert.equal(globalThis.fetch.mock.calls.length, 0);
      return project;
    });
    globalThis.fetch.mock.mockImplementation(async (url) => {
      assert.equal(url, "https://clerk.upstash.com/oauth/register");
      return new Response(null, { status: 503 });
    });
    await assert.rejects(
      wizard(join(project, "missing")),
      /Upstash sign-in failed/,
    );
    assert.equal(globalThis.fetch.mock.calls.length, 1);
    assert.equal(ui.text.mock.calls.length, 1);
    assert.equal(ui.select.mock.calls.length, 0);
    assert.equal(ui.multiselect.mock.calls.length, 0);
    assert.equal(ui.confirm.mock.calls.length, 0);
  }));

test("missing manifest settings are deferred without copying account keys", async (t) =>
  isolated(t, async ({ project, requests, choices, text, upstashRequests }) => {
    choices.provider = "bearer";
    choices.confirm = false;
    process.env.UPSTASH_EMAIL = "private@example.com";
    process.env.UPSTASH_API_KEY = "local-account-key";
    t.mock.method(ui, "password", async () =>
      assert.fail("unexpected credential prompt"),
    );
    await writeFile(
      join(project, "server.json"),
      JSON.stringify({
        packages: [
          {
            transport: { type: "stdio" },
            environmentVariables: [
              { name: "UPSTASH_EMAIL", isRequired: true },
              { name: "UPSTASH_API_KEY", isRequired: true },
              { name: "UPSTASH_BOX_API_KEY", isRequired: false },
            ],
          },
        ],
      }),
    );
    t.mock.method(process, "cwd", () => project);
    await wizard(undefined, true);
    assert.equal(upstashRequests.length, 0);
    assert.equal(await wizard(), undefined);
    assert.ok(
      upstashRequests.some((url) => url.endsWith("/account/oauth/token-info")),
    );
    assert.equal(ui.select.mock.calls.length, 0);
    assert.equal(ui.confirm.mock.calls.length, 0);
    choices.confirm = true;
    assert.deepEqual((await wizard()).p.required, [
      "UPSTASH_EMAIL",
      "UPSTASH_API_KEY",
    ]);
    assert.ok(
      text.some((line) =>
        line.includes(
          "Finish setup in the dashboard · UPSTASH_EMAIL, UPSTASH_API_KEY",
        ),
      ),
    );
    assert.doesNotMatch(
      JSON.stringify(text),
      /local-account-key|private@example.com|test-box/,
    );
    assert.equal(requests.length, 0);

    const file = join(project, "runtime.env");
    await writeFile(
      file,
      "UPSTASH_EMAIL=robot@example.com\nUPSTASH_API_KEY=dedicated-server-key\n",
    );
    choices.confirm = true;
    text.length = 0;
    const { p } = await wizard(undefined, false, { envFile: file });
    assert.equal(p.upstashAuth, "oauth");
    assert.equal(p.summary.auth, "bearer");
    assert.equal(p.env.UPSTASH_API_KEY, "dedicated-server-key");
    assert.ok(!p.files.includes("runtime.env"));
    assert.doesNotMatch(
      JSON.stringify([text, p.summary]),
      /Startup may fail|dedicated-server-key|robot@example.com/,
    );
    await assert.rejects(
      wizard(project, false, { envFile: file, public: true }),
      /protected MCP/,
    );
    for (const [line, reason] of [
      ["UPSTASH_API_KEY=local-account-key", /dedicated Developer API key/],
      ["UPSTASH_API_KEY=test-box", /management key/],
      ["UPSTASH_BOX_API_KEY=other-key", /reserved/],
    ]) {
      await writeFile(file, line);
      await assert.rejects(wizard(project, false, { envFile: file }), reason);
    }
  }));

test("unavailable dashboard variable names are caught before provisioning", async (t) =>
  isolated(t, async ({ project }) => {
    for (const [name, diagnostic] of [
      ["UPSTASH_BOX_API_KEY", /reserved/],
      ["CLERK_SECRET_KEY", /dedicated --env-file/],
    ]) {
      await writeFile(
        join(project, "server.json"),
        JSON.stringify({
          packages: [
            {
              transport: { type: "stdio" },
              environmentVariables: [{ name, isRequired: true }],
            },
          ],
        }),
      );
      await assert.rejects(wizard(project, true), diagnostic);
    }
    assert.equal(ui.text.mock.calls.length, 0);
    assert.equal(ui.confirm.mock.calls.length, 0);
  }));

test("incompatible OAuth flags fail before login or third-party provisioning", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected network");
  });
  t.mock.method(ui, "intro", () => {});
  for (const oauth of ["clerk", "workos"]) {
    await assert.rejects(
      wizard(".", false, { public: true, oauth }),
      /--oauth cannot be combined/,
    );
  }
  assert.equal(network.mock.calls.length, 0);
});
