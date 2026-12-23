// Offline. Serve the packaged dashboard assets under the gateway's CSP and
// stub only the JSON responses. No account, browser login, or real deployment.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  now,
  origin,
  sample,
  dashboardFixture,
} from "./fixtures/dashboard.mjs";
const shots = process.env.DASHBOARD_SHOTS;
async function fixture(t) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    timezoneId: "UTC",
    locale: "en-GB",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (ex) => errors.push(ex.message));
  page.on("console", (msg) => {
    if (/Content Security Policy/i.test(msg.text())) errors.push(msg.text());
  });
  t.after(() => assert.deepEqual(errors, []));
  const { state, api, shell } = dashboardFixture();
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, origin);
    const path = url.pathname;
    if (path.startsWith("/api/")) {
      state.requests.push(path);
      if (state.fail) return route.fulfill({ status: 503 });
      const request = route.request();
      if (request.method() === "POST")
        assert.equal(request.headers()["x-mcp-box"], "dashboard");
      return route.fulfill({
        json: api(path.slice(5), request.postDataJSON()),
      });
    }
    const file =
      {
        "/": "index.html",
        "/docs": state.publicDocs ? "docs.html" : "index.html",
        "/team": "index.html",
        "/activity": "index.html",
        "/settings": "index.html",
        "/login": "signin.html",
      }[path] || path.slice(1);
    if (!/^[a-z]+\.(?:js|css|html)$/.test(file))
      return route.fulfill({ status: 404 });
    const body = await readFile(
      new URL("../dashboard/" + file, import.meta.url),
    );
    await route.fulfill({
      body: file === "index.html" ? shell(body.toString(), path) : body,
      contentType:
        { html: "text/html", css: "text/css", js: "text/javascript" }[
          file.split(".").pop()
        ] + "; charset=utf-8",
      headers: {
        "Content-Security-Policy":
          "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      },
    });
  });
  const shot = async (name) => {
    if (shots)
      await page.screenshot({
        path: join(shots, name + ".png"),
        fullPage: true,
        animations: "disabled",
      });
  };
  return { state, page, shot, api };
}
async function fits(page) {
  const width = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    innerWidth,
  ]);
  assert.ok(width[0] <= width[1], "Page overflow " + width);
}
test("Upstash teams use Settings for dashboard access and skip local invitations", async (t) => {
  const { state, page, shot } = await fixture(t);
  for (const [teamRole, label] of [
    ["dev", "Developer"],
    ["admin", "Admin"],
    ["owner", "Owner"],
  ]) {
    const admin = teamRole !== "dev";
    Object.assign(state.data, {
      isOwner: admin,
      teamRole,
      teamName: "Acme Engineering",
    });
    await page.goto(origin + "/docs");
    assert.equal(await page.isVisible("#team-open"), false);
    await page.click("#settings-tab");
    await page.waitForSelector("#settings #upstash-team");
    assert.equal(await page.innerText("#team-name"), state.data.teamName);
    assert.equal(await page.innerText("#team-role"), label);
    assert.equal(
      await page.innerText("#team-action"),
      admin ? "Manage team" : "View team",
    );
    assert.equal(
      await page.getAttribute("#upstash-team a", "href"),
      "https://console.upstash.com/account/members",
    );
    for (const view of ["features", "access", "logs"]) {
      assert.equal(
        await page.isVisible('[data-view="' + view + '"]'),
        admin || view === "logs",
      );
    }
    await fits(page);
    await shot("team-" + teamRole);
    await page.focus("#environment .dark");
    await page.keyboard.press("Tab");
    assert.equal(await page.locator("#upstash-team a:focus").count(), 1);
    await page.reload();
    await page.waitForSelector("#upstash-team");
    assert.equal(await page.isVisible("#team-open"), false);
    assert.equal(await page.isVisible('[data-view="access"]'), admin);
    await page.goto(origin + "/team");
    await page.waitForURL(origin + "/settings");
    await page.waitForSelector("#upstash-team");
    assert.equal(await page.isVisible("#invite"), false);
    assert.equal(state.requests.includes("/api/team"), false);
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await shot("team-mobile");
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("team-access-dark-mobile");
  state.data.teamName = "<b>team</b>" + "x".repeat(120);
  await page.reload();
  await page.waitForSelector("#upstash-team");
  assert.equal(await page.innerText("#team-name"), state.data.teamName);
  await fits(page);
  state.data.teamName = "";
  await page.reload();
  await page.waitForSelector("#upstash-team");
  assert.equal(await page.isVisible("#team-name-field"), false);
  assert.equal(await page.innerText("#team-role"), "Owner");
});

test("initial failure, retry, filters, sorting, permissions and navigation", async (t) => {
  const { state, page, shot } = await fixture(t);
  state.fail = true;
  await page.goto(origin);
  await page.waitForSelector("#problem");
  state.fail = false;
  await page.click("#reload");
  await page.waitForSelector("#table tbody tr");
  assert.deepEqual(state.requests, ["/api/overview", "/api/overview"]);
  await page.mouse.move(2, 2);
  await shot("dashboard");
  const total = await page.textContent("#calls");
  await page.selectOption("#hours", "6");
  assert.notEqual(await page.textContent("#calls"), total);
  await page.click("#activity-tab");
  assert.equal(await page.locator("#chart g").count(), 6);
  await page.selectOption("#hours", "12");
  assert.equal(await page.locator("#chart g").count(), 12);
  await page.selectOption("#hours", "24");
  assert.equal(await page.textContent("#calls"), total);
  await page.click("#activity-tab");
  await page.waitForSelector("#chart svg");
  await shot("activity");
  await page.click("#settings-tab");
  await page.waitForSelector(".variable");
  assert.ok(await page.isVisible("#team-open"));
  assert.equal(await page.isVisible("#upstash-team"), false);
  await shot("environment");
  for (const view of ["features", "access", "logs"]) {
    await page.click('[data-view="' + view + '"]');
    assert.ok(await page.isVisible("#" + view));
    await shot(view);
  }
  await page.click('[data-view="features"]');
  assert.ok(await page.isChecked("#publicDocs"));
  await page.click("#publicDocs");
  await page.click("#activity");
  await page.click("#features .dark");
  await page.waitForSelector("#activity-tab", { state: "hidden" });
  assert.ok(!(await page.isVisible("#hours")));
  assert.equal(state.data.features.publicDocs, false);
  await page.click("#activity");
  await page.click("#features .dark");
  await page.waitForSelector("#activity-tab");
  await page.click('[data-view="access"]');
  await page.selectOption("#provider", "clerk");
  assert.ok(await page.isVisible("#issuer"));
  await page.selectOption("#provider", "workos");
  assert.ok(await page.isVisible("#organization"));
  await page.selectOption("#provider", "");
  assert.ok(!(await page.isVisible("#issuer")));
  await page.click("#tools-tab");
  await page.fill("#filter", "observations to existing");
  assert.equal(await page.locator("tbody tr").count(), 1);
  await page.fill("#filter", "");
  await page.selectOption("#scope", "disabled");
  assert.equal(await page.locator("tbody tr").count(), 1);
  await page.selectOption("#scope", "");
  await page.click("th:nth-child(2) button");
  await page.click("th:nth-child(2) button");
  assert.match(
    await page.locator("tbody tr").first().innerText(),
    /delete_entities/,
  );
  await page.locator(".switch").first().click();
  await page.waitForSelector(
    '.switch[aria-label="delete_entities"][aria-checked=true]',
  );
  await page.click('button[aria-label="Rate limit for create_entities"]');
  await page.fill("#rate", "12");
  await page.click("#form .dark");
  await page.waitForSelector("#limits", { state: "hidden" });
  assert.equal(state.data.tools[1].rpm, 12);
  await page.click("#server-limit");
  await page.fill("#rate", "250");
  await page.click("#form .dark");
  await page.waitForSelector("#limits", { state: "hidden" });
  assert.equal(state.data.limit, 250);
  await page.click("#team-open");
  await page.waitForSelector("#members li");
  await shot("team");
  await page.click(".brand");
  await page.waitForSelector("#table tbody tr");
  await page.click("#copy-url");
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    state.data.url,
  );
  await page.click('a[href="/docs"]');
  await page.waitForSelector("#tools article");
  await page.locator("#tools summary").first().click();
  await shot("docs");
  await page.goto(origin + "/login");
  await shot("signin");
});
test("feature edits preserve docs made private in another session", async (t) => {
  const { state, page } = await fixture(t);
  await page.goto(origin);
  await page.click("#settings-tab");
  await page.click('[data-view="features"]');
  assert.ok(await page.isChecked("#publicDocs"));
  state.data.features.publicDocs = false;
  await page.click("#activity");
  await page.click("#features .dark");
  await page.waitForSelector("#activity-tab", { state: "hidden" });
  assert.equal(state.data.features.activity, false);
  assert.equal(state.data.features.publicDocs, false);
  assert.equal(await page.isChecked("#publicDocs"), false);
});

test("responsive layouts, long names, empty data, failed setup and member access", async (t) => {
  const { state, page, shot } = await fixture(t);
  await page.goto(origin);
  await page.waitForSelector("tbody tr");
  for (const width of [1280, 1024, 960, 840, 768, 640, 430, 390, 360, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await fits(page);
    if ([1024, 768, 390, 320].includes(width)) await shot("width-" + width);
  }
  await page.selectOption("#order", "name-desc");
  assert.match(
    await page.locator("tbody tr").first().innerText(),
    /search_nodes/,
  );
  await page.selectOption("#order", "name-asc");
  state.data.name = "long-name-".repeat(4) + "sample";
  state.data.tools[0].name = "x".repeat(150);
  state.data.limit = 999999;
  state.data.features.rateLimits = false;
  await page.reload();
  await page.waitForSelector("tbody tr");
  await fits(page);
  assert.ok(!(await page.isVisible("#server-limit")));
  state.data.status = "needs-configuration";
  await page.reload();
  await page.waitForSelector("#variables .variable");
  await fits(page);
  await shot("setup");
  await page.setViewportSize({ width: 1360, height: 820 });
  state.data.name = "support-server";
  state.data.tools = [];
  state.settings.keys = [];
  state.settings.required = ["SERVICE_URL", "SERVICE_API_KEY"];
  state.settings.missing = state.settings.required;
  await page.reload();
  await page.waitForSelector("#variables .variable");
  await shot("required");
  await page.setViewportSize({ width: 320, height: 844 });
  state.data.name = "long-name-".repeat(4) + "sample";
  Object.assign(state.data, {
    tools: [],
    otherTools: [],
    usage: [],
    events: [],
    status: "running",
    serverAuth: true,
    isOwner: false,
    lastDiscovery: null,
  });
  await page.reload();
  await page.waitForSelector("#empty");
  assert.ok(!(await page.isVisible("#settings-tab")));
  assert.ok(!(await page.isVisible("#team-open")));
  await fits(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await shot("empty");
  Object.assign(state.data, {
    usage: sample().usage,
    tools: sample().tools,
    lastDiscovery: now,
  });
  await page.click("#reload");
  await page.waitForSelector("#spark-calls svg");
  await page.click("#reload");
  await page.waitForFunction(() => !document.getElementById("reload").disabled);
  assert.ok(!state.requests.includes("/api/refresh"));
});

test("large catalogs, feature flags, filters and untrusted descriptions", async (t) => {
  const { state, page } = await fixture(t);
  state.data.tools = Array.from({ length: 300 }, (_, i) => ({
    name: "tool_" + i,
    description: i === 15 ? "<untrusted> special entry" : "A sample tool",
    rpm: 0,
    enabled: i % 2 === 0,
  }));
  state.data.otherTools = [
    { name: "from_client", description: "Another list", enabled: true, rpm: 0 },
  ];
  state.data.inactiveTools = [{ name: "removed", enabled: false, rpm: 0 }];
  state.data.features = {
    publicDocs: true,
    activity: false,
    rateLimits: false,
    toolControls: false,
  };
  await page.goto(origin);
  await page.waitForSelector("#table tr");
  assert.equal(await page.locator("#table tbody tr").count(), 300);
  for (const id of [
    "#activity-tab",
    "#server-limit",
    "#hours",
    ".switch",
    ".edit",
  ]) {
    assert.equal(await page.locator(id).first().isVisible(), false);
  }
  await page.fill("#filter", "special entry");
  assert.equal(await page.locator("#table tbody tr").count(), 1);
  assert.equal(await page.textContent("td small"), "<untrusted> special entry");
  assert.equal(await page.locator("untrusted").count(), 0);
  await page.fill("#filter", "");
  await page.click('[data-list="otherTools"]');
  assert.equal(await page.textContent("td b"), "from_client");
  await page.click('[data-list="inactiveTools"]');
  assert.equal(await page.textContent("td b"), "removed");
  state.data.features = {
    publicDocs: true,
    activity: true,
    rateLimits: true,
    toolControls: true,
  };
  state.data.usage = [
    {
      name: "tool_0",
      calls: 100000000,
      hour: Math.floor(now / 3600),
      elapsed: 1000000,
      outcome: "ok",
    },
  ];
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("#reload");
  await page.waitForSelector(".traffic");
  assert.equal(await page.isVisible("#spark-calls"), false);
  await fits(page);
  await page.click("#server-limit");
  await page.keyboard.press("Escape");
  assert.equal(await page.isVisible("#limits"), false);
  state.data.usage = sample().usage;
  await page.click("#reload");
  await page.waitForSelector("#spark-calls svg");
  await fits(page);
});

const clipboard = (page) => page.evaluate(() => navigator.clipboard.readText());
test("team page, invitation lifecycle, history, and home", async (t) => {
  const { page, state, shot } = await fixture(t);
  await page.goto(origin + "/team");
  await page.waitForSelector("#members li");
  assert.equal(await page.locator("dialog#team").count(), 0);
  assert.equal(await page.locator("#members li").count(), 4);
  assert.equal(await page.innerText("#member-count"), "3 joined · 1 invited");
  assert.equal(await page.isVisible("#inventory"), false);
  await page.mouse.move(0, 0);
  await shot("team");
  await page.selectOption("#member-scope", "invited");
  assert.equal(await page.locator("#members li").count(), 1);
  await page.selectOption("#member-scope", "joined");
  assert.equal(await page.locator("#members li").count(), 3);
  await page.fill("#member-label", "Chris Parker");
  await page.click("#invite .dark");
  await page.waitForSelector("#invite-url");
  await page.click("#copy-invite");
  assert.equal(await clipboard(page), origin + "/login#invite=test-only");
  await page.fill("#member-filter", "parker");
  assert.equal(await page.locator("#members li").count(), 1);
  assert.match(await page.innerText("#members"), /Unclaimed/);
  state.members.at(-1).active = true;
  await page.click("#reload");
  await page.waitForSelector("#invite-url", { state: "hidden" });
  assert.equal(await page.inputValue("#invite-url"), "");
  assert.match(await page.innerText("#members"), /Accepted/);
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "New link for Chris Parker" }).click();
  await page.waitForSelector("#invite-url");
  assert.equal(state.members.length, 4);
  assert.equal(state.members.at(-1).active, false);
  await page.fill("#member-filter", "parker");
  page.once("dialog", (d) => d.accept());
  await page
    .getByRole("button", { name: "Revoke link for Chris Parker" })
    .click();
  await page.waitForSelector("#members li", { state: "detached" });
  assert.equal(state.members.length, 3);
  await page.fill("#member-filter", "");
  await page.fill("#member-label", "New member");
  await page.click("#invite .dark");
  await page.waitForSelector("#invite-url");
  await page.click(".brand");
  assert.equal(page.url(), origin + "/");
  assert.ok(await page.isVisible("#table"));
  assert.equal(await page.inputValue("#invite-url"), "");
  await page.goBack();
  await page.waitForSelector("#members li");
  assert.equal(page.url(), origin + "/team");
  await page.reload();
  await page.waitForSelector("#members li");
  assert.equal(await page.inputValue("#invite-url"), "");
  page.once("dialog", (d) => d.accept());
  await page
    .getByRole("button", { name: "Revoke link for New member" })
    .click();
  await page
    .getByText("New member", { exact: true })
    .waitFor({ state: "detached" });
  assert.ok(!state.requests.includes("/api/refresh"));
});

test("Docs, tool links and history stay in one dashboard and retain local edits", async (t) => {
  const { state, page } = await fixture(t);
  await page.goto(origin);
  await page.waitForSelector("#table tbody tr");
  const documents = [];
  page.on("request", (r) => {
    if (r.isNavigationRequest()) documents.push(r.url());
  });
  await page.fill("#filter", "add_observations");
  await page.click("#docs-tab");
  await page.waitForSelector("#tools article");
  assert.equal(await page.locator(".views a:visible").count(), 5);
  assert.equal(await page.getAttribute("#docs-tab", "aria-current"), "page");
  await page.fill("#doc-filter", "read_graph");
  await page.goBack();
  assert.equal(await page.inputValue("#filter"), "add_observations");
  await page.goForward();
  await page.waitForSelector("#tools article:visible");
  assert.equal(await page.inputValue("#doc-filter"), "read_graph");
  await page.click("#tools-tab");
  await page.click("#table .tool a");
  await page.waitForSelector("#tools details[open]");
  assert.equal(page.url(), origin + "/docs#tool=add_observations");
  assert.equal(
    await page.textContent("#tools details[open] b"),
    "add_observations",
  );
  assert.equal(await page.inputValue("#doc-filter"), "");
  await page.click("#settings-tab");
  const value = page.locator('.variable input[type="password"]').first();
  await value.fill("unsaved");
  await page.click("#docs-tab");
  await page.waitForSelector("#documentation");
  await page.click("#settings-tab");
  assert.equal(await value.inputValue(), "unsaved");
  assert.equal(state.requests.filter((p) => p === "/api/overview").length, 1);
  assert.deepEqual(documents, []);
});

test("environment import preserves quoted newlines and ignores empty fields", async (t) => {
  const { page } = await fixture(t);
  await page.goto(origin + "/settings");
  await page.waitForSelector(".variable");
  await page.setInputFiles("#env-file", {
    name: ".env",
    mimeType: "text/plain",
    buffer: Buffer.from("MULTI=\"first\\nsecond\"\nBLANK=\nSINGLE='keep\\nme'"),
  });
  await page.waitForSelector("#value-MULTI");
  assert.equal(await page.locator("#value-BLANK").count(), 0);
  const posted = page.waitForRequest(
    (r) => r.method() === "POST" && r.url().endsWith("/api/settings"),
  );
  await page.click("#environment .dark");
  assert.deepEqual((await posted).postDataJSON().changes, {
    MULTI: "first\nsecond",
    SINGLE: "keep\\nme",
  });
});

test("Docs stays navigable during slow loads, errors, retries and direct visits", async (t) => {
  const { state, page } = await fixture(t);
  await page.goto(origin + "/docs#tool=read_graph");
  await page.waitForSelector("#tools details[open]");
  assert.deepEqual(state.requests, ["/api/docs"]);
  assert.ok(await page.isVisible("#store-panel"));
  await page.click("#activity-tab");
  await page.waitForSelector("#chart svg");
  assert.deepEqual(state.requests, ["/api/docs", "/api/overview"]);

  const delayed = Promise.withResolvers();
  await page.route("**/api/docs", (route) => delayed.resolve(route), {
    times: 1,
  });
  await page.click("#docs-tab");
  const request = await delayed.promise;
  assert.ok(await page.isVisible("#loading"));
  assert.equal(await page.locator(".views a:visible").count(), 5);
  await page.click("#tools-tab");
  await request.fulfill({ status: 503 });
  await page.waitForSelector("#table tbody tr");
  assert.ok(!(await page.isVisible("#documentation")));
  assert.ok(!(await page.isVisible("#problem")));
  assert.ok(await page.isEnabled("#reload"));

  state.fail = true;
  await page.click("#docs-tab");
  await page.waitForSelector("#problem");
  assert.match(await page.textContent("#problem"), /documentation/);
  assert.equal(await page.locator(".views a:visible").count(), 5);
  state.fail = false;
  await page.click("#reload");
  await page.waitForSelector("#tools article");
  assert.ok(!(await page.isVisible("#problem")));
  assert.deepEqual(state.requests.slice(-2), ["/api/docs", "/api/docs"]);
  assert.ok(!state.requests.includes("/api/refresh"));
});

test("system appearance, mobile alignment and navigation across private routes", async (t) => {
  const { page, shot, state } = await fixture(t);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(origin);
  await page.waitForSelector("#table tbody tr");
  const theme = () =>
    page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  assert.equal(await theme(), "dark");
  assert.equal(await page.locator(".metric > span svg").count(), 0);
  assert.equal(await page.getByRole("group", { name: "Theme" }).count(), 0);
  await page.emulateMedia({ colorScheme: "light" });
  assert.equal(await theme(), "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.mouse.move(1, 1);
  await shot("dashboard-dark");
  await page.click("#server-limit");
  await shot("limits-dark");
  await page.keyboard.press("Escape");
  for (const [path, selector] of [
    ["activity", "#chart svg"],
    ["team", "#members li"],
    ["settings", ".variable"],
    ["docs", "#tools article"],
    ["login", "#signin"],
  ]) {
    await page.goto(origin + "/" + path);
    await page.waitForSelector(selector);
    assert.equal(await theme(), "dark");
    await shot(path + "-dark");
    for (const width of [1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await fits(page);
      if (width === 390) await shot(path + "-mobile");
    }
    await page.setViewportSize({ width: 1440, height: 960 });
  }
  assert.equal(await page.getByRole("group", { name: "Theme" }).count(), 0);
  await page.emulateMedia({ colorScheme: "light" });
  assert.equal(await theme(), "light");
  await page.click("a.brand");
  await page.waitForSelector("#table tbody tr");
  assert.equal(page.url(), origin + "/");
  for (const width of [1600, 1100, 925, 761, 630, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const aligned = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const main = box(".workspace");
      return (
        [".brand", ".intro", ".metrics", "#table"].every(
          (s) => Math.abs(box(s).left - main.left) <= 1,
        ) &&
        [".intro", ".metrics", "#table"].every(
          (s) => Math.abs(box(s).right - main.right) <= 1,
        ) &&
        box(".actions").right <= main.right + 1 &&
        Array.from(document.querySelectorAll(".metric")).every((m) => {
          const spark = m.querySelector(".spark");
          return (
            spark.hidden ||
            spark.getBoundingClientRect().left >=
              m.querySelector("strong").getBoundingClientRect().right
          );
        })
      );
    });
    assert.ok(aligned, "unaligned at " + width);
  }
  state.data.isOwner = false;
  await page.goto(origin + "/docs");
  await page.waitForSelector("#documentation");
  assert.equal(await page.isVisible("#team-open"), false);
  assert.equal(await page.isVisible("#settings-tab"), false);
});

test("signed-out visitors get client docs and never fetch admin data", async (t) => {
  const { state, page, shot } = await fixture(t);
  state.publicDocs = true;
  await page.goto(origin + "/login");
  assert.equal(
    await page.innerText("#command"),
    "npx @upstash/mcp-box dashboard",
  );
  await page.click('a[href="/docs"]');
  await page.waitForSelector("#tools article");
  assert.deepEqual(state.requests, ["/api/docs"]);
  assert.equal(
    await page
      .locator("#team-open, #logout, #settings-tab, #cli-commands, #signin")
      .count(),
    0,
  );
  assert.match(await page.innerText("#access-info"), /bearer token/);
  await fits(page);
  await shot("public-docs");
  for (const id of ["copy-agent", "copy-json", "copy-markdown"]) {
    await page.click("#" + id);
    const text = await clipboard(page);
    assert.ok(text.includes(state.data.url));
    assert.doesNotMatch(
      text,
      /mcp-box --json|delete_entities|deployment machine|PRIVATE_TOKEN/,
    );
  }
  await page.fill("#doc-filter", "observations");
  assert.equal(await page.locator("#tools article:visible").count(), 1);
  await page.setViewportSize({ width: 375, height: 800 });
  await fits(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("public-docs-mobile");
  state.fail = true;
  await page.click("#reload");
  await page.waitForSelector("#problem");
  state.fail = false;
  Object.assign(state.data, {
    auth: "oauth",
    oauth: { provider: "clerk", issuer: "https://private.example.invalid" },
  });
  await page.click("#reload");
  await page
    .getByText(/with Clerk/)
    .first()
    .waitFor();
  await page.click("#copy-agent");
  assert.match(await clipboard(page), /OAuth sign-in/);
  assert.ok(state.requests.every((url) => url === "/api/docs"));
});

test("agent instructions, dashboard docs, tool links, and data-only exports", async (t) => {
  const { state, page } = await fixture(t);
  const tool = state.data.tools[0];
  tool.description =
    "UNTRUSTED <b>instructions</b> " + String.fromCharCode(96).repeat(3);
  tool.inputs[0].default = "SENSITIVE_DEFAULT";
  state.data.tools[1].name = "untrusted; touch example";
  state.data.token = "PRIVATE_TOKEN";
  await page.goto(origin);
  await page.waitForSelector("#table tbody tr");
  await page.click("#copy-agent");
  const prompt = await clipboard(page);
  assert.match(prompt, /npx @upstash\/mcp-box --json inspect memory-server/);
  assert.match(prompt, /npx @upstash\/mcp-box token memory-server/);
  assert.match(prompt, /npx @upstash\/mcp-box --json test memory-server/);
  assert.match(prompt, /npx @upstash\/mcp-box --json tools memory-server/);
  assert.doesNotMatch(
    prompt,
    /UNTRUSTED|PRIVATE_TOKEN|SENSITIVE_DEFAULT|--login|touch example/,
  );
  assert.equal(await page.locator("tr.off a").count(), 0);
  await page
    .getByRole("link", { name: "add_observations", exact: true })
    .click();
  await page.waitForSelector("#tools details[open]");
  assert.equal(await page.innerText("#agent-preview"), prompt);
  assert.match(await page.innerText("#access-info"), /token memory-server/);
  assert.match(
    await page.innerText("#tools details[open]"),
    /query.*\nstring.*\nRequired/,
  );
  assert.equal(await page.locator("#tools small b").count(), 0);
  assert.equal(
    await page
      .locator("#tools code")
      .filter({ hasText: "touch example" })
      .count(),
    0,
  );
  await page.locator("#tools details[open] button").first().click();
  assert.equal(
    await clipboard(page),
    "npx @upstash/mcp-box --json tools memory-server --describe add_observations",
  );
  await page.fill("#doc-filter", "observations");
  assert.equal(await page.locator("#tools article:visible").count(), 1);
  await page.click("#copy-json");
  const json = await clipboard(page);
  assert.doesNotMatch(json, /SENSITIVE_DEFAULT|PRIVATE_TOKEN|delete_entities/);
  const exported = JSON.parse(json);
  assert.equal(exported.tools.length, 6);
  assert.equal(exported.tools[0].limitPerMinute, 60);
  await page.click("#copy-markdown");
  const md = await clipboard(page);
  assert.doesNotMatch(md, /SENSITIVE_DEFAULT|PRIVATE_TOKEN|delete_entities/);
  assert.equal(md.split(String.fromCharCode(96).repeat(3)).length, 5);
  await page.click(".brand");
  await page.waitForSelector("#table");
  assert.equal(page.url(), origin + "/");
  for (const [auth, provider] of [
    ["server"],
    ["oauth", "clerk"],
    ["oauth", "workos"],
    ["public"],
  ]) {
    Object.assign(state.data, {
      auth,
      serverAuth: auth === "server",
      oauth: provider
        ? { provider, issuer: "https://example.invalid" }
        : undefined,
    });
    await page.goto(origin + "/docs");
    await page.waitForSelector("#documentation");
    await page.click("#copy-agent");
    const text = await clipboard(page);
    assert.doesNotMatch(
      text,
      /UNTRUSTED|PRIVATE_TOKEN|SENSITIVE_DEFAULT|--login/,
    );
    if (auth === "public") assert.match(text, /No authentication is required/);
    else {
      assert.match(text, /OAuth sign-in/);
      assert.doesNotMatch(text, /--json tools/);
      assert.match(
        await page.innerText("#cli-commands"),
        /Interactive sign-in/,
      );
    }
  }
  state.data.status = "needs-configuration";
  await page.reload();
  await page.click("#copy-agent");
  assert.match(await clipboard(page), /Wait to connect/);
  state.data.status = "running";
  state.data.isOwner = false;
  state.data.auth = "bearer";
  await page.reload();
  await page.click("#copy-agent");
  assert.doesNotMatch(await clipboard(page), /--json|saved private/);
});

async function hold(page, endpoint) {
  const received = Promise.withResolvers();
  await page.route("**/api/" + endpoint, (route) => received.resolve(route), {
    times: 1,
  });
  return received;
}

test("page reload keeps authorized tabs and renders the current skeleton until data arrives", async (t) => {
  const { page, shot, state, api } = await fixture(t);
  const tabs = () => page.locator(".views a:visible").allTextContents();
  const positions = () =>
    page.evaluate(() =>
      Array.from(
        document.querySelectorAll(".views a"),
        (a) => a.getBoundingClientRect().left,
      ),
    );
  for (const [path, endpoint, ready] of [
    ["/", "overview", "#table tbody tr"],
    ["/activity", "overview", "#chart svg"],
    ["/settings", "settings", ".variable"],
    ["/team", "team", "#members li"],
    ["/docs", "docs", "#tools article"],
  ]) {
    await page.goto(origin + path);
    await page.waitForSelector(ready);
    const before = await positions();
    const delayed = await hold(page, endpoint);
    await page.reload();
    const request = await delayed.promise;
    await page.waitForSelector("#loading");
    if (path === "/settings") assert.ok(await page.isVisible("#sections"));
    assert.ok(await page.isVisible(".sk-list .table-bar i"));
    assert.deepEqual(await tabs(), [
      "Tools",
      "Activity",
      "Settings",
      "Team",
      "Docs",
    ]);
    assert.deepEqual(await positions(), before);
    assert.equal(
      await page.getAttribute(".views [aria-current]", "href"),
      path,
    );
    assert.equal(await page.isEnabled("#reload"), false);
    await shot("loading-" + (path.slice(1) || "overview"));
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 844 });
    await fits(page);
    await shot("loading-mobile-" + (path.slice(1) || "overview"));
    assert.equal(
      await page.evaluate(
        () =>
          getComputedStyle(document.querySelector(".sk-row i")).animationName,
      ),
      "none",
    );
    await page.setViewportSize({ width: 320, height: 680 });
    await fits(page);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.emulateMedia({
      colorScheme: "light",
      reducedMotion: "no-preference",
    });
    await request.fulfill({ json: api(endpoint) });
    await page.waitForSelector(ready);
    assert.ok(!(await page.isVisible("#loading")));
    assert.deepEqual(await positions(), before);
  }
  state.data.isOwner = false;
  state.data.features.activity = false;
  const delayed = await hold(page, "overview");
  await page.goto(origin);
  const request = await delayed.promise;
  assert.deepEqual(await tabs(), ["Tools", "Docs"]);
  assert.ok(!(await page.isVisible(".sk-stats")));
  await request.fulfill({ status: 503 });
  await page.waitForSelector("#problem");
  assert.deepEqual(await tabs(), ["Tools", "Docs"]);
  assert.ok(!(await page.isVisible("#loading")));
  await page.click("#reload");
  await page.waitForSelector("#table tbody tr");
  assert.deepEqual(await tabs(), ["Tools", "Docs"]);
});

test("refresh retains populated panels, selected settings and navigation through failures", async (t) => {
  const { page, api } = await fixture(t);
  await page.goto(origin);
  await page.waitForSelector("#table tbody tr");
  await page.fill("#filter", "read_graph");
  const scan = await hold(page, "refresh");
  await page.click("#reload");
  const request = await scan.promise;
  assert.equal(await page.locator("#table tbody tr:visible").count(), 1);
  assert.ok(!(await page.isVisible("#loading")));
  await page.click("#settings-tab");
  await page.waitForSelector(".variable");
  await request.fulfill({ json: {} });
  await page.waitForSelector("#reload:enabled");
  await page.click('[data-view="features"]');
  const settings = await hold(page, "settings");
  await page.click("#reload");
  const second = await settings.promise;
  assert.ok(await page.isVisible("#features"));
  assert.ok(!(await page.isVisible("#loading")));
  await second.fulfill({ json: api("settings") });
  await page.waitForSelector("#reload:enabled");
  assert.ok(await page.isVisible("#features"));
  await page.click("#docs-tab");
  await page.waitForSelector("#tools article");
  const docs = await hold(page, "docs");
  await page.click("#reload");
  const third = await docs.promise;
  await third.fulfill({ status: 503 });
  await page.waitForSelector("#problem");
  assert.ok(await page.isVisible("#tools article"));
  await page.click("#tools-tab");
  assert.equal(await page.inputValue("#filter"), "read_graph");
  await page.click("#settings-tab");
  await page.click('[data-view="logs"]');
  const delayed = await hold(page, "overview");
  await page.reload();
  const overview = await delayed.promise;
  assert.ok(
    await page.isVisible('#sections [data-view="logs"][aria-pressed="true"]'),
  );
  await overview.fulfill({ json: api("overview") });
  await page.waitForSelector("#logs");
  assert.ok(!(await page.isVisible("#loading")));
});
