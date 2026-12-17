// A small native MCP server for end-to-end tests without a provider account.
import { createServer } from "node:http";
import { existsSync } from "node:fs";
if (existsSync(".env") || process.env.TEST_MARKER !== "fixture-only")
  process.exit(1);
const { TEST_ACCESS_TOKEN, MCP_BOX_ORIGIN } = process.env;
const metadata = "/.well-known/oauth-protected-resource/rpc";
createServer(async (req, res) => {
  if (TEST_ACCESS_TOKEN) {
    if (req.method === "GET" && req.url === metadata)
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          resource: MCP_BOX_ORIGIN + "/rpc",
          authorization_servers: ["https://login.example.invalid"],
        }),
      );
    if (req.headers.authorization !== "Bearer " + TEST_ACCESS_TOKEN)
      return res
        .writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${MCP_BOX_ORIGIN}${metadata}"`,
        })
        .end();
  }
  if (req.url !== "/rpc" || req.method !== "POST")
    return res.writeHead(405).end();
  let raw = "";
  for await (const part of req) raw += part;
  const { id, method, params } = JSON.parse(raw);
  if (id === undefined) return res.writeHead(202).end();
  const result =
    method === "initialize"
      ? {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "http-fixture", version: "1.0.0" },
        }
      : method === "tools/call"
        ? {
            content: [
              { type: "text", text: params.arguments.message ?? "echo" },
            ],
          }
        : { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
  res
    .writeHead(200, { "Content-Type": "application/json" })
    .end(JSON.stringify({ id, jsonrpc: "2.0", result }));
}).listen(Number(process.env.PORT), process.env.HOST, () =>
  console.log("Fixture ready"),
);
