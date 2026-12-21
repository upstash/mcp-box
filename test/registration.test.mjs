import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareRegistration } from "../dist/registration.js";
import { plan } from "../dist/plan.js";
import { withTemp } from "../dist/source.js";
const resource = "https://example.invalid/api/mcp";
const issuer = "https://auth.example.invalid";
const clerk = { provider: "clerk", issuer };
const workos = { provider: "workos", issuer };
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("registration is explicit in the plan and previews need no provider session", async () => {
  for (const provider of ["clerk", "workos"]) {
    const preview = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cli,
          "--json",
          "deploy",
          "--dry-run",
          "--oauth",
          provider,
          "--issuer",
          issuer,
          "--register",
          "--",
          "node",
          "local.js",
        ],
        { env: { PATH: "", WORKOS_API_KEY: "sk_localonly" }, encoding: "utf8" },
      ),
    );
    assert.equal(preview.registration, "automatic");
    assert.doesNotMatch(JSON.stringify(preview), /sk_localonly/);
  }
  for (const bad of [
    { register: true },
    { oauth: "clerk", issuer, allowClerkSettings: true },
    { oauth: "workos", issuer, register: true, clerkInstance: "prod" },
    { oauth: "clerk", issuer, register: true, clerkApp: "--other" },
    { oauth: "clerk", issuer, register: true, clerkInstance: "bad" },
  ])
    await assert.rejects(
      plan(undefined, ["node", "local.js"], bad),
      /register|Clerk|clerk/,
    );
  await assert.rejects(
    plan(undefined, ["node", "sk_localonly"], {
      oauth: "workos",
      issuer,
      workosKey: "sk_localonly",
      register: true,
    }),
    /management key/,
  );
});

async function withCli(provider, fn) {
  return withTemp(async (dir) => {
    const path = process.env.PATH,
      key = process.env.WORKOS_API_KEY;
    const file = join(dir, provider);
    const trace = join(dir, "trace");
    const opts = join(dir, "mode");
    const mode = async (value) => writeFile(opts, value);
    const calls = async () =>
      (await readFile(trace, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    await writeFile(
      file,
      "#!" +
        process.execPath +
        "\n" +
        (await readFile(
          new URL("./fixtures/registration.cjs", import.meta.url),
          "utf8",
        )),
      { mode: 0o700 },
    );
    try {
      process.env.PATH = dir;
      delete process.env.WORKOS_API_KEY;
      await mode("ok");
      return await fn(mode, calls);
    } finally {
      process.env.PATH = path;
      if (key !== undefined) process.env.WORKOS_API_KEY = key;
    }
  });
}

test("Clerk pins the verified app and instance, confirms the exact URL and skips a repeat write", () =>
  withCli("clerk", async (mode, calls) => {
    const register = await prepareRegistration(clerk, {
      clerkApp: "app_demo",
      clerkInstance: "prod",
    });
    assert.equal(await register(resource), "registered");
    await mode("existing");
    assert.equal(await register(resource), "already-registered");
    const history = await calls();
    const writes = history.filter((args) => args.includes("--yes"));
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], [
      "agents",
      "mcp",
      "configure",
      resource,
      "--app",
      "app_demo",
      "--instance",
      "ins_prod",
      "--yes",
      "--json",
    ]);
    assert.equal(history.filter((args) => args[2] === "check").length, 2);
    assert.ok(history[0].includes("--dry-run"));
  }));

test("Clerk fails closed on issuer, app, URL, settings and verification mismatches", () =>
  withCli("clerk", async (mode, calls) => {
    for (const value of [
      "issuer",
      "audience",
      "blockers",
      "failure",
      "settings",
    ]) {
      await mode(value);
      await assert.rejects(
        prepareRegistration(clerk, {}),
        (e) =>
          /Clerk|clerk/.test(e.message) && !e.message.includes("sensitive"),
      );
    }
    await mode("ok");
    for (const wrong of [
      { clerkApp: "app_wrong" },
      { clerkInstance: "ins_wrong" },
    ])
      await assert.rejects(prepareRegistration(clerk, wrong), /than requested/);
    const register = await prepareRegistration(clerk, {});
    await mode("different-app");
    await assert.rejects(register(resource), /target/);
    assert.equal(
      (await calls()).some((args) => args.includes("--yes")),
      false,
    );
    await mode("settings");
    const approved = await prepareRegistration(clerk, {
      allowClerkSettings: true,
    });
    assert.equal(await approved(resource), "registered");
    await mode("bad-check");
    await assert.rejects(register(resource), /verify/);
  }));

test("WorkOS local profile registers one URI, verifies it, and preserves the existing default", () =>
  withCli("workos", async (mode, calls) => {
    const register = await prepareRegistration(workos, {});
    assert.equal(await register(resource), "registered");
    assert.equal(await register(resource), "already-registered");
    const mutations = (await calls()).filter((args) => args.includes("--yes"));
    assert.equal(mutations.length, 1);
    assert.deepEqual(mutations[0], [
      "api",
      "/user_management/authkit_oauth_resources",
      "--method",
      "POST",
      "--data",
      JSON.stringify({ uri: resource }),
      "--yes",
      "--json",
    ]);
  }));

test("WorkOS checks every page, reconciles a lost acknowledgement and never replays a POST", async (t) => {
  let writes = 0,
    stage = "present";
  t.mock.method(globalThis, "fetch", async (raw, opts) => {
    const url = new URL(raw);
    assert.equal(url.origin, "https://api.workos.com");
    assert.equal(url.pathname, "/user_management/authkit_oauth_resources");
    assert.equal(opts.redirect, "error");
    assert.equal(opts.headers.Authorization, "Bearer sk_localonly");
    if (opts.method === "POST") {
      assert.deepEqual(JSON.parse(opts.body), { uri: resource });
      writes++;
      stage = "present";
      throw Error("private provider response");
    }
    const cursor = url.searchParams.get("after");
    return Response.json({
      data: cursor && stage === "present" ? [{ uri: resource }] : [],
      list_metadata: { after: !cursor || stage === "loop" ? "page+2" : null },
    });
  });
  const register = await prepareRegistration(workos, {
    workosKey: "sk_localonly",
  });
  assert.equal(await register(resource), "already-registered");
  assert.equal(writes, 0);
  stage = "missing";
  assert.equal(await register(resource), "already-registered");
  stage = "loop";
  await assert.rejects(register(resource), /pagination/);
  for (const unsafe of [
    "http://example.invalid",
    resource + "?x",
    resource + "#login",
    resource + "/*",
    "https://other@example.invalid/mcp",
  ])
    await assert.rejects(register(unsafe), /exact HTTPS/);
  assert.equal(writes, 1);
});
