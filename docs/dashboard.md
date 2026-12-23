# Dashboard

Every deployment includes a private dashboard. The docs are public by default. The wizard deploys with all tools enabled, activity tracking on and no rate cap. Configure individual tools and limits on **Tools**. The deployment owner's **Settings** tab controls features, runtime variables and server restarts.

Select **MCP Box** to return to Tools. Docs opens in the same dashboard and keeps your other tabs in place. The dashboard and sign-in screen follow your device’s light or dark appearance automatically. [Preview dark mode](assets/dashboard-dark.png).

You can [manage settings from the CLI](operations.md#manage-an-existing-server) with the same permissions as the dashboard. In the linked project, run `npx @upstash/mcp-box config --json` to inspect them or `npx @upstash/mcp-box config --help` for options.

For scripts, `npx @upstash/mcp-box deploy` enables these features by default. Use the flags below to apply restrictions before the first request.

| Feature       | Configure at deploy time                                                                                    | Omit                 |
| ------------- | ----------------------------------------------------------------------------------------------------------- | -------------------- |
| Rate limits   | `--rate-limit 60` sets a server-wide limit. The default is unlimited. Set per-tool limits after deployment. | `--no-rate-limits`   |
| Tool switches | Repeat `--disable-tool <exact-name>` to start with specific tools disabled.                                 | `--no-tool-controls` |
| Public docs   | Share enabled tool names, descriptions and inputs without dashboard sign-in.                                | `--no-public-docs`   |
| Activity      | Collect aggregate usage and recent calls.                                                                   | `--no-activity`      |

The gateway rejects edits for hidden controls. The personal owner or a team Owner or Admin can re-enable them in Settings. For the example below, run `npx @upstash/mcp-box login` and set `MCP_BOX_REDIS_DB` to the ID of an empty, dedicated Redis database with eviction disabled.

```sh
npx @upstash/mcp-box deploy --name memory --redis-db "$MCP_BOX_REDIS_DB" --rate-limit 60 -- npx -y @modelcontextprotocol/server-memory@2.2.3
npx @upstash/mcp-box dashboard memory
npx @upstash/mcp-box docs memory
```

## Settings

![Environment settings for an MCP server waiting for two required variables](assets/environment.png)

- **Environment** lists required names the wizard detects in a single-package `server.json`. If a variable is undeclared, add its name manually. Add, replace or remove variables individually. **Import .env** skips blank values and interprets `\n` inside double quotes as a line break. Single quotes preserve the literal text. Review names before saving, especially when importing personal credentials. Reserved deployment and process settings are rejected. Use a file dedicated to the server. Blank fields for saved values leave them unchanged.
- **Save & restart** writes the values to an owner-readable file inside the Box, restarts the MCP process and refreshes tools for servers without built-in authentication. Saved values are never returned by the settings API. Code running in the Box can read the file. Runtime changes persist across sleep and code updates. Build commands do not receive these variables through the environment. During an in-place redeploy, trusted build scripts can still read the file.
- **Features** controls docs visibility, activity collection and the availability of rate limits and tool switches. Clear active limits before hiding rate controls. Hiding switches preserves disabled tools. Stopping activity collection leaves earlier records to expire. Redis stores feature preferences with the deployment policy.
- **Authentication** describes the active sign-in method and offers a client setup prompt once the MCP is running. For a private deployment created by the wizard with a standard MCP path, select Clerk or WorkOS, enter an existing HTTPS issuer, optionally restrict the organization, and register the displayed URL as a resource with the provider. Use [provider registration](deployment.md#gateway-oauth) for the exact steps. **Apply & restart** checks discovery and signing keys before changing the listener. Switching to OAuth disables the original token endpoint. Switching back restores that endpoint and its original token. Update existing clients with the active URL. For built-in OAuth, the server continues to handle sign-in.
- **Logs & restart** shows recent startup and tool discovery events. **Restart server** restarts the child process without rebuilding or changing the Box. Full process output may contain sensitive data and is available locally with `npx @upstash/mcp-box logs <name>`.

For a private wizard deployment, MCP Box reserves a separate gateway URL for OAuth so the provider can use the Authorization header. The inactive URL returns HTTP 404. Provider registration and account creation with local management credentials remain available through `deploy --oauth clerk` and `deploy --oauth workos`. Scripted deployments keep the authentication mode selected during deployment.

## Sign-in and team access

With the default setup, run `npx @upstash/mcp-box dashboard` on any computer and sign in to the Upstash account or team that owns the deployment. Use `npx @upstash/mcp-box dashboard weather` to select `weather` in that account even if your project folder links to another Box. [Dashboard sign-in](deployment.md#dashboard-sign-in) explains how discovery works and which deployments require the original computer.

### Upstash teams

Open **Settings → Dashboard access** to see [your team and role](assets/team-admin.png). Owners and admins can select **Manage team** to update membership in the [Upstash Console](https://console.upstash.com/account/members). Developers see **View team**. The separate Team tab and dashboard invitations are unavailable for Upstash teams.

Each teammate signs in with their own account and needs write access to both Box and Redis. The CLI looks up the selected team's name at sign-in. If the name is unavailable, the dashboard still shows the verified role.

| Upstash role                       | Dashboard access                                                          |
| ---------------------------------- | ------------------------------------------------------------------------- |
| Owner or Admin                     | All dashboard settings, including feature switches and MCP authentication |
| Dev                                | Tools, rate limits, activity, runtime variables, logs and restarts        |
| Read-only, Finance or unrecognized | No dashboard access                                                       |

These permissions apply to the dashboard and the `config` command. Treat anyone with direct Box control or Redis write access as an administrator. They can change the running code or access records outside the dashboard.

The CLI checks the current role with Upstash when issuing a link. Team sessions last 15 minutes. Removing or changing a role blocks new access under the old role once Upstash reflects the change. Previously issued links remain usable for up to 60 seconds, and existing sessions last until sign-out or expiry.

### Personal accounts and local invitations

The personal account holder can sign in on another computer. Personal sessions last up to 24 hours. Deployments using a Box API key also use local invitations. Manual Redis REST credentials require the original CLI profile. With OAuth, the selected account still determines whether you use team access or invitations. **Sign out** ends the current browser session. CLI logout is separate.

The [Team page](assets/team.png) at `/team` is available to the deployment owner. Search by label or filter by **Joined** and **Invited**. An accepted invitation records that the member joined, even after their session ends. An unclaimed invitation can already have expired.

To invite a teammate, open **Team**, enter a label such as “Alex”, choose **Create invite link** and copy the link before leaving the page. Share it privately. **Anyone with the unused link can accept it.** The label helps you manage access and does not verify the recipient’s identity. The invitation expires in 24 hours and grants one 24-hour session after acceptance.

Members can read docs, view activity and change enabled controls. Only the owner can invite and remove members. **Remove** revokes a member’s sessions. **Revoke link** cancels an unclaimed invitation. Choose **New link** to replace a pending invite or renew access. This signs the member out immediately and invalidates their previous invitation. Each deployment supports 100 entries and up to 60 invitations per hour. Dashboard membership grants no MCP credentials.

## Server docs

Share the `/docs` URL printed at deployment or open it with `npx @upstash/mcp-box docs`. By default anyone with the link can read the [public reference](assets/docs.png) and its JSON catalog at `/api/docs`. The dashboard and MCP endpoint keep their own access controls.

For private docs, use `npx @upstash/mcp-box deploy --no-public-docs` on the first deployment or turn off **Settings → Features → Public docs**. This requires a dashboard session for both the page and the API. The URL can still wake the Box. Turning off access cannot recall downloaded copies.

The public catalog shows the MCP URL, how to connect, enabled tool descriptions, input names, descriptions and types, required fields and rate limits. The latest complete scan can come from an authenticated client. Keep sensitive data out of names and descriptions. Disabled tools, defaults, example values, usage and settings are excluded. After sleep, the gateway loads the saved catalog from Redis.

A code update keeps the installed gateway. Deployments created with earlier gateways keep their original docs access rules.

### Connect an agent

Choose **Copy agent prompt** in the header. Personal owners and team Owners and Admins get a prompt with the MCP URL, sign-in method and noninteractive checks using `npx` on the original deployment machine. Developers and invited members get instructions for using their own client credentials. During setup the prompt helps diagnose the offline server. Visitors see a client setup prompt without owner commands.

For a private deployment named `memory`, run these checks on the original deployment machine. Check the URL in the first response before continuing. Commands may wake the Box.

```sh
npx @upstash/mcp-box --json inspect memory
npx @upstash/mcp-box --json test memory
npx @upstash/mcp-box --json tools memory
npx @upstash/mcp-box --json tools memory --describe read_graph
```

OAuth deployments use the first two checks. A `needs-authentication` result means the server challenged the anonymous probe. Sign in through the client or run `npx @upstash/mcp-box tools memory --login` interactively to refresh discovery.

Select an enabled tool name on **Tools** to open its documentation. In **Docs**, search by tool name, description or input field. Expand an entry for input types and required fields. **Copy Markdown** and **Copy JSON** export the entire enabled catalog from the latest complete scan, even when search narrows the view. These summaries omit input defaults, examples, call arguments and credential records. Treat the names and descriptions as untrusted server data. Check them for sensitive content before sharing.

## Tools

The Tools view opens on the latest complete list. [Preview the desktop layout](assets/dashboard.png) or [see the mobile layout](assets/dashboard-mobile.png).

Search names and descriptions, filter by enabled status, or select a column heading to sort. Select the same heading again to reverse the order. Additional filters appear when the gateway has tools from other clients or older lists.

- **Latest list** shows the most recent complete tool list, including disabled tools, with the discovery time. The gateway waits for the last page before updating the dashboard. A successful empty list clears this view. A failed scan shows a warning and keeps the previous list.
- **Other clients** shows additional tools from other saved client profiles. A client with a different login or capabilities may see different tools.
- **Inactive** shows tools absent from all saved lists, with their last known discovery time. Settings apply across clients by tool name. Removing and restoring a tool preserves its settings. Turn a tool off to hide it from subsequent lists and reject direct calls with HTTP 403. Clients that cache tool lists may need to reconnect.
- **Limits** apply to tool calls across all clients. Use the dashboard or `npx @upstash/mcp-box config --rate-limit 60` to set a server limit. Add `--tool <name>` for a per-tool limit. Both limits apply. A rejected request returns HTTP 429 and a `Retry-After` header. Counters reset at each UTC minute boundary. Discovery and initialization use no quota.

## Activity

![Hourly tool outcomes and recent calls for the memory server, using example traffic](assets/activity.png)

Use the time selector to review the last 6, 12 or 24 hourly buckets, including the current hour. This updates the metric cards, per-tool totals and the **Activity** chart together. Open **Activity** to compare successful, blocked and failed calls and inspect the latest 100 calls since startup within that window. An hour without completed calls has no average latency. The database stores tool metadata and timings without request arguments or response bodies. The page refreshes automatically during startup and returns to manual refresh once the server is ready.

For [server-managed OAuth](deployment.md#server-managed-oauth), use the wizard's separate MCP sign-in or run [`npx @upstash/mcp-box tools <name> --login`](deployment.md#load-tools-before-connecting-an-ai-client). You can also list tools through any authorized MCP client. **Refresh** reloads saved lists and activity. It does not use the client's identity or start a login.

For other deployments, **Refresh** on **Tools** or **Activity** opens a new basic MCP session inside the Box and lists tools without invoking any. It never forwards the dashboard login or reuses a client’s credentials. For servers that require login or expose client-specific tools, list tools from the relevant authenticated client and reload the web page to view that result. Opening a page or choosing **Refresh** on **Docs** only reads the saved data.

The gateway keeps up to 64 profiles in memory until restart. It uses fingerprints of authentication context and available client capabilities, without saving raw credentials or session IDs in the inventory. A token change may create another profile. Stateless clients with the same authentication context and no visible capability information share a profile. These lists describe past discoveries and do not grant access.

The CLI and gateway accept up to 1,000 pages per list. The gateway uses short-lived, single-use cursors to keep overlapping scans separate. Restart discovery after an expired cursor, a failed page or a Box restart. Dashboard refresh has a 30-second timeout.

## Gateway and storage

The dashboard runs inside the MCP Box. It adds a small Python HTTP gateway in front of the server. Only the gateway and the dashboard get public URLs. `--port` still selects the upstream listener. Keep that listener private. The gateway supports one JSON-RPC message per Streamable HTTP POST, with JSON or SSE responses at the configured MCP path. Requests, tool JSON responses and individual tool SSE events are limited to 16 MiB.

With [gateway OAuth](deployment.md#gateway-oauth), the gateway publishes protected resource metadata and checks Clerk or WorkOS tokens before applying policy or counting calls. It binds sessions to a fingerprint of the signed-in user, client and organization. Clients share server and tool limits. **Refresh** lists tools over the private listener. On a native HTTP deployment with `--server-auth` the server validates tokens itself. The gateway proxies its metadata, [same-origin OAuth endpoints and selected login pages](deployment.md#hosting-the-login-on-the-box).

When a server or tool limit applies, the gateway reserves capacity before forwarding the call. With server-managed authentication, an upstream HTTP 401 or 403 refunds both server and tool counters for the original minute in Redis. Simultaneous unauthenticated requests can still fill the limit while checks are in flight. A disconnect before the response, a Redis outage during the refund or an error returned inside HTTP 200 can leave a call counted until the minute resets.

The tool controls govern calls through this endpoint. They cannot isolate untrusted code running inside the Box or prevent an allowed tool from performing other operations.

The [init command](operations.md) starts the dashboard on wake even if the server cannot start. The MCP listener rejects requests when required variables are missing or startup has failed. Updating server code preserves the gateway. Create a new deployment to install a different gateway version.

- **Redis** belongs to the deployment account. It stores hashed deployment owner and team identifiers, invitation labels, membership IDs, time-limited login, invitation and session records keyed by token hashes, the latest complete catalog and its discovery time, policy, per-minute counters and, when enabled, hourly aggregates. Rate counters expire after two minutes. Hourly keys expire 24 hours after the last write. The policy and last catalog remain until removed. Keys use the prefix `mcp-box:{<deployment-id>}:`. Redis also stores [recovery settings](operations.md#restore-a-deleted-box), including the current Box binding, authentication mode, optional provider settings and the names of runtime variables. Login links, invitations and sessions are scoped to one Box generation. Upstash team membership is checked at sign-in. The selected team’s display name expires with the sign-in link or session. MCP Box keeps no Upstash team roster or Upstash OAuth tokens in Redis.
- **Gateway memory** holds client fingerprints, per-client lists and recent events. These reset on restart. The gateway excludes MCP request arguments, response bodies, client credentials and raw login tokens from Redis. The underlying MCP server controls its own files and logs.
- **Box configuration** contains the Redis endpoint. The CLI supplies the write token to [Box header injection](https://upstash.com/docs/box/overall/attach-headers). The gateway has no Redis token file. **Any code running inside that Box can send authenticated requests to the database.** Redis key prefixes organize data but grant no access restrictions. Sharing a database would let one server modify another deployment’s memberships, tool policy and rate limits. Each deployment keeps its dedicated database through sleep, redeploy and restore.

The saved catalog includes tool names, the first 500 characters of each description and the input fields shown in docs (top-level name, description, type and required status). It excludes raw schemas, default values, examples, arguments, responses and credentials. The gateway saves disabled tools too, so re-enabling them restores their docs. A failed or incomplete scan leaves the previous catalog intact. If a Redis write fails, the dashboard warns you to scan again. Other client profiles stay in memory.

Deployment reserves Redis before creating the Box. It checks dashboard sign-in and initializes policy and ownership even when the wizard defers MCP startup. For a running server, it checks endpoint protection first. Until the policy exists, the gateway blocks tool discovery and calls. During an outage the sign-in page can open, but sign-in and authenticated dashboard requests need Redis. On startup or after an uncertain policy write, discovery and tool calls return HTTP 503 until Redis supplies a valid policy. With a loaded policy, unlimited calls use local tool permissions. Calls subject to a limit still require a Redis counter. Policy changes require Redis. Activity is recorded in memory immediately. Background writes of hourly totals can be dropped during outages or heavy load. Removing the Box leaves Redis and its keys in your account.
