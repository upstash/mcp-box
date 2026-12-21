// Disposable integration fixture. The login requires a random test-only value.
// This is a protocol test, not an OAuth server implementation for production.
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
const { MCP_BOX_ORIGIN: origin, TEST_LOGIN, PORT, HOST } = process.env;
if (!origin || !TEST_LOGIN) throw Error("Missing fixture environment");
const resource = origin + "/rpc";
const issuer = origin + "/tenant";
// The fixed SDK client's redirect is still registered after a fixture restart.
let redirect = "http://127.0.0.1:8365/callback",
  state;
let challenge, code, token, refresh, session;
createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  const json = (data, status = 200) =>
    res
      .writeHead(status, { "Content-Type": "application/json" })
      .end(JSON.stringify(data));
  const deny = () =>
    res
      .writeHead(401, {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/rpc"`,
      })
      .end();
  let body = "";
  for await (const part of req) body += part;
  const form = new URLSearchParams(body);
  try {
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/rpc":
        return json({ resource, authorization_servers: [issuer] });
      case "/.well-known/oauth-authorization-server/tenant":
        return json({
          issuer,
          authorization_endpoint: origin + "/authorize",
          token_endpoint: origin + "/token",
          registration_endpoint: origin + "/register",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      case "/register": {
        const registration = JSON.parse(body);
        const uri = new URL(registration.redirect_uris[0]);
        if (
          uri.hostname !== "127.0.0.1" ||
          uri.protocol !== "http:" ||
          !uri.port ||
          uri.pathname !== "/callback" ||
          uri.search ||
          uri.hash ||
          uri.username ||
          uri.password
        )
          return deny();
        redirect = uri.href;
        return json({ ...registration, client_id: "test" }, 201);
      }
      case "/authorize":
        if (
          url.searchParams.get("redirect_uri") !== redirect ||
          url.searchParams.get("resource") !== resource ||
          url.searchParams.get("code_challenge_method") !== "S256"
        )
          return deny();
        challenge = url.searchParams.get("code_challenge");
        state = url.searchParams.get("state");
        session = randomUUID();
        return res
          .writeHead(302, {
            Location: "/consent",
            "Set-Cookie": "login=" + session + "; Secure; HttpOnly; Path=/",
          })
          .end();
      case "/consent":
        if (
          !session ||
          form.get("login") !== TEST_LOGIN ||
          !req.headers.cookie?.includes("login=" + session)
        )
          return deny();
        code = randomUUID();
        session = undefined;
        return res
          .writeHead(303, {
            Location:
              redirect +
              "?code=" +
              code +
              (state ? "&state=" + encodeURIComponent(state) : ""),
          })
          .end();
      case "/token":
        if (form.get("resource") !== resource) return deny();
        if (form.get("grant_type") === "refresh_token") {
          if (!refresh || refresh !== form.get("refresh_token")) return deny();
        } else {
          if (
            !code ||
            form.get("code") !== code ||
            createHash("sha256")
              .update(form.get("code_verifier") ?? "")
              .digest("base64url") !== challenge
          )
            return deny();
          code = undefined;
        }
        token = randomUUID();
        refresh = randomUUID();
        return json({
          access_token: token,
          refresh_token: refresh,
          expires_in: 600,
          token_type: "Bearer",
        });
      case "/rpc": {
        if (!token || req.headers.authorization !== "Bearer " + token)
          return deny();
        const { id, method, params } = JSON.parse(body);
        if (id === undefined) return res.writeHead(202).end();
        const result =
          method === "initialize"
            ? {
                protocolVersion: params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "issuer-fixture", version: "1" },
              }
            : method === "tools/list"
              ? {
                  tools: [
                    {
                      name: "echo",
                      description: "Echo a message",
                      inputSchema: {
                        type: "object",
                        properties: {
                          message: {
                            type: "string",
                            default: "fixture-default",
                          },
                        },
                        required: ["message"],
                      },
                    },
                  ],
                }
              : { content: [{ type: "text", text: "ok" }] };
        return json({ jsonrpc: "2.0", id, result });
      }
      default:
        return res.writeHead(200).end("private upstream route");
    }
  } catch {
    return res.writeHead(400).end();
  }
}).listen(Number(PORT), HOST);
