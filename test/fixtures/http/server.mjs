// A small native MCP server for end-to-end tests without a provider account.
import { createServer } from "node:http";
import { existsSync } from "node:fs";
if (existsSync(".env") || process.env.TEST_MARKER !== "fixture-only")
  process.exit(1);
createServer(async (req, res) => {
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
      : { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
  res
    .writeHead(200, { "Content-Type": "application/json" })
    .end(JSON.stringify({ id, jsonrpc: "2.0", result }));
}).listen(Number(process.env.PORT), process.env.HOST, () =>
  console.log("Fixture ready"),
);
