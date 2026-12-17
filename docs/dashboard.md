# Dashboard

Each new deployment can have its own tool dashboard. The command stays noninteractive.

```sh
mcp-box deploy --name memory --dashboard --rate-limit 60 -- npx -y @modelcontextprotocol/server-memory@2.2.3
mcp-box dashboard memory
mcp-box dashboard memory --credentials
```

Open the dashboard URL in a browser. Box prompts for the generated username and password. Run the last command in a private terminal to reveal them. The CLI saves the login with the endpoint credentials in the mode-0600 file under `MCP_BOX_HOME` (default `~/.mcp-box`). Keep that file safe. Box only issues credentials once. The normal deploy result and `inspect` include `dashboardUrl` without the login. The dashboard URL uses [Box Basic authentication](https://upstash.com/docs/box/overall/preview), including when the MCP endpoint uses `--public`.

## Tools

The Tools view opens on the latest complete list. Search by tool name. Additional filters appear when the gateway has tools from other clients or older lists.

- **Latest list** shows the most recent complete tool list, including disabled tools, with the discovery time. The gateway waits for the last page before updating the dashboard. A successful empty list clears this view. A failed scan shows a warning and keeps the previous list.
- **Other clients** shows additional tools from other saved client profiles. A client with a different login or capabilities may see different tools.
- **Inactive** shows tools absent from all saved lists, with their last known discovery time. Settings apply across clients by tool name. Removing and restoring a tool preserves its settings. Turn a tool off to hide it from subsequent lists and reject direct calls with HTTP 403. Clients that cache tool lists may need to reconnect.
- **Limits** apply to tool calls across all clients. Set an optional server limit with `--rate-limit` or in the dashboard. Click a tool’s limit to edit it independently. Both limits apply. A rejected request returns HTTP 429 and a `Retry-After` header. Counters reset at each UTC minute boundary. Discovery and initialization use no quota.

## Activity

Open **Activity** to see hourly call counts for the current hour and 23 previous hours, blocked calls, errors, average elapsed time and the latest 100 calls within 24 hours. The database stores tool metadata and timings without request arguments or response bodies. The page does not poll in the background.

For [server-managed OAuth](deployment.md#server-managed-oauth), sign in with your MCP client and list tools there first. **Refresh** reloads saved lists and activity. It does not use the client's identity or start a login.

For other deployments, **Refresh** opens a new basic MCP session inside the Box and lists tools without invoking any. It never forwards the dashboard login or reuses a client’s credentials. For servers that require login or expose client-specific tools, list tools from the relevant authenticated client and reload the web page to view that result. Opening or reloading the page only reads the saved data.

The gateway keeps up to 64 profiles. It uses fingerprints of authentication context and available client capabilities, without saving raw credentials or session IDs in the inventory. A token change may create another profile. Stateless clients with the same authentication context and no visible capability information share a profile. These lists describe past discoveries and do not grant access.

The CLI and gateway accept up to 1,000 pages per list. The gateway uses short-lived, single-use cursors to keep overlapping scans separate. Restart discovery after an expired cursor, a failed page or a Box restart. Dashboard refresh has a 30-second timeout.

## Gateway and storage

The dashboard runs inside the MCP Box. It adds a small Python HTTP gateway in front of the server. Only the gateway and the dashboard get public URLs. `--port` still selects the upstream listener. Keep that listener private. The gateway supports one JSON-RPC message per Streamable HTTP POST, with JSON or SSE responses at the configured MCP path. Requests, tool JSON responses and individual tool SSE events are limited to 16 MiB. For native HTTP deployments without a Box bearer token, the gateway also proxies standard OAuth protected resource metadata and browser preflight requests. With `--server-auth` it can also proxy [same-origin OAuth endpoints and selected login pages](deployment.md#hosting-the-login-on-the-box). The server validates tokens.

The gateway reserves capacity before forwarding a tool call. With server-managed authentication, an upstream HTTP 401 or 403 refunds both server and tool counters for the original minute in SQLite or Redis. Simultaneous unauthenticated requests can still fill the limit while checks are in flight. A disconnect before the response, a Redis outage during the refund or an error returned inside HTTP 200 can leave a call counted until the minute resets.

The tool controls govern calls through this endpoint. They cannot isolate untrusted code running inside the Box or prevent an allowed tool from performing other operations.

Settings, counters and activity use SQLite on the Box disk by default. They survive sleep and are deleted with the Box. The [init command](operations.md) starts the dashboard and MCP server together on wake. Adding a dashboard to an existing server or upgrading its gateway requires a new deployment.

### Optional Redis counters

To use Upstash Redis for the two rate counters, add `--dashboard-redis` alongside `--dashboard`. Use a dedicated database. If you need one, [create a Redis database](https://upstash.com/docs/redis/overall/getstarted#1-create-an-upstash-redis-database) first.

[Find the Redis REST credentials](https://upstash.com/docs/redis/features/restapi#get-started) and set both variables in your local CLI environment.

- Set `UPSTASH_REDIS_REST_URL` to the HTTPS endpoint.
- Set `UPSTASH_REDIS_REST_TOKEN` to the database token with write access. The read-only token cannot update counters.

The Redis token is stored in a private file in the Box, so only use this option with server code you trust. The gateway runs one atomic Redis script per tool call and another if a refund is needed. Counter keys include the Box ID and minute and expire after 120 seconds.

Deployment checks Redis connectivity once. Wake-up skips the check. If Redis is unavailable, the dashboard and discovery stay up while tool calls that require a counter check return HTTP 503. Calls can resume when Redis recovers. Policies and activity stay on disk.
