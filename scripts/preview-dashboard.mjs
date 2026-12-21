// Local UI development only. No Upstash client, external gateway or credentials.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dashboardFixture } from "../test/fixtures/dashboard.mjs";

const { api, state, shell } = dashboardFixture();
const pages = new Set(["/", "/team", "/activity", "/settings", "/docs"]);
const files = new Set([
  "/dashboard.css",
  "/dashboard.js",
  "/docs.js",
  "/signin.js",
]);
const mutations = new Set([
  "policy",
  "features",
  "team/invite",
  "team/remove",
  "refresh",
]);
const host = "127.0.0.1";
const preview = createServer(async (req, res) => {
  const authority = host + ":" + preview.address().port;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  );
  if (req.headers.host !== authority) return res.writeHead(403).end();
  try {
    const path = req.url.split("?")[0];
    if (path.startsWith("/api/")) {
      const endpoint = path.slice(5);
      res.setHeader("Content-Type", "application/json");
      if (
        req.method === "GET" &&
        ["overview", "team", "settings", "docs"].includes(endpoint)
      )
        return res.end(JSON.stringify(api(endpoint)));
      if (
        req.method !== "POST" ||
        !mutations.has(endpoint) ||
        req.headers.origin !== "http://" + authority ||
        req.headers["x-mcp-box"] !== "dashboard"
      )
        return res.writeHead(403).end("{}");
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) {
        raw += chunk;
        if (raw.length > 4096) return res.writeHead(413).end("{}");
      }
      const body = JSON.parse(raw);
      if (
        endpoint === "team/invite" &&
        state.members.some((m) => m.label === body.label)
      )
        return res.writeHead(409).end(JSON.stringify({ error: "duplicate" }));
      return res.end(JSON.stringify(api(endpoint, body)));
    }
    const file = pages.has(path)
      ? "/index.html"
      : path === "/login"
        ? "/signin.html"
        : files.has(path)
          ? path
          : null;
    if (!file || req.method !== "GET") return res.writeHead(404).end();
    let content = await readFile(
      new URL("../dashboard" + file, import.meta.url),
      "utf8",
    );
    if (file === "/index.html") {
      content = shell(content, path)
        .replace(
          '<span class="live" id="health"',
          '<span class="count">Local preview · Sample data</span><span class="live" id="health"',
        )
        .replace('<button id="logout"', '<button hidden id="logout"')
        .replace(
          '<div id="settings" hidden>',
          '<div id="settings" hidden><p class="footnote">This preview uses sample data. Credential inputs and restarts are disabled.</p>',
        )
        .replace(
          /<(form|section) id="(environment|access|logs)"/g,
          '<$1 inert id="$2"',
        );
    }
    const type = file.endsWith(".css")
      ? "text/css"
      : file.endsWith(".js")
        ? "text/javascript"
        : "text/html";
    res
      .writeHead(200, { "Content-Type": type + "; charset=utf-8" })
      .end(content);
  } catch {
    res.writeHead(400).end();
  }
});
preview.listen(0, host, () =>
  console.log(
    "Local dashboard preview with sample data · http://" +
      host +
      ":" +
      preview.address().port,
  ),
);
