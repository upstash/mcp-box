# MCP Box

Deploy a local MCP server to [Upstash Box](https://upstash.com/docs/box/overall/quickstart) and connect to it from Claude Code, Codex or another MCP client. MCP Box turns a stdio command or a Streamable HTTP server into a remote HTTPS endpoint with a dashboard and searchable tool docs.

Your server runs in your Upstash account. When the Box sleeps, a request to the MCP endpoint, dashboard or docs wakes it.

[Quickstart](#quickstart) · [Deployment guide](docs/deployment.md) · [Dashboard](docs/dashboard.md) · [Operations](docs/operations.md) · [Troubleshooting](docs/troubleshooting.md)

## Quickstart

The CLI requires Node.js 22.13 or later and npm, even for Python servers. Open a terminal in your MCP project and start the wizard.

```sh
npx @upstash/mcp-box@latest
```

The same command works for Node.js and [Python projects](docs/deployment.md#python-projects). For Python, keep `requirements.txt` or `pyproject.toml` next to your runnable `server.py` or `main.py`. MCP Box installs the dependencies inside the Box.

1. **Sign in to Upstash.** Choose a personal account or team with write access to Box and Redis. The CLI saves the login locally.
2. **Review the server.** The wizard detects a local project or stdio config entry. It asks you to choose if it finds several. Review the variable names it will send from your project’s `.env`. The wizard reads this file even if Git ignores it. Use `run --no-env` to skip the file.
3. **Confirm the deployment.** Accept the suggested name or enter your own. The CLI creates a Box and a dedicated Redis database, prints the **MCP server**, **Dashboard** and **Docs** URLs, and opens the dashboard.
4. **Connect a client.** Choose **Copy agent prompt** and paste it into your coding agent on the deployment machine. The prompt explains how to connect and list tools. Keep credentials out of chat.

**Missing a server key?** If a private server declares required settings in `server.json` and some are missing, the wizard can open **Settings → Environment** while the endpoint stays offline. Enter your server’s credentials and choose **Save & restart**. Your Upstash login provisions the infrastructure. The server still needs its own credentials for services it calls.

To preview the deployment without signing in or creating resources, run `npx @upstash/mcp-box@latest run --dry-run`. Live deployments can incur [Box](https://upstash.com/pricing/box) and [Redis](https://upstash.com/pricing/redis) charges. Only deploy code you trust. It can access runtime secrets and the entire dedicated database.

![MCP Box dashboard with tool traffic, latency, rate limits and enabled tools](./docs/assets/dashboard.png)

## Manage access and tools

- **Tools and Activity** let you disable individual tools, set per-minute limits and inspect recent calls. By default all tools are enabled, activity tracking is on and calls are unlimited.
- **Docs** lists enabled tools, inputs and limits. Copy the catalog as Markdown or JSON. Most servers populate it during deployment, before you connect a client.
- **Team** lets the owner invite teammates with single-use links. Members can manage tool controls and limits. Invitations grant dashboard access only.
- **MCP access** uses a private bearer token by default. Keep a server’s [built-in OAuth](docs/deployment.md#server-managed-oauth) or add [Clerk or WorkOS](docs/deployment.md#gateway-oauth) to a server without sign-in. If the server requires OAuth, sign in when prompted or run `mcp-box tools <name> --login` to load its catalog.

## CLI reference

Install the executable with `npm install -g @upstash/mcp-box` or replace `mcp-box` below with `npx @upstash/mcp-box@latest`. Replace `memory` with your deployment name.

| Task                                                   | Command                                             |
| ------------------------------------------------------ | --------------------------------------------------- |
| Deploy a local project                                 | `mcp-box run ./my-server`                           |
| Use an existing empty Redis database with eviction off | `mcp-box run --redis-db <id>`                       |
| Reopen the dashboard or docs                           | `mcp-box dashboard memory` or `mcp-box docs memory` |
| Check connectivity and tool discovery                  | `mcp-box test memory`                               |
| Read recent server output                              | `mcp-box logs memory --lines 50`                    |
| Update code and keep the same URLs                     | `mcp-box redeploy memory`                           |
| Rebuild a deleted Box with new URLs                    | `mcp-box restore memory`                            |

[In-place updates](docs/operations.md#update-server-code) keep the existing gateway, Redis database and environment. Use **Settings** to change runtime variables. [Restore](docs/operations.md#restore-a-deleted-box) requires the original local recovery record, Redis database and server source. Back up application data and server credentials separately.

## Scripts and agents

`mcp-box deploy` is noninteractive and defaults to the current directory. Clone Git repositories locally first. Pass runtime settings explicitly with `--env-file`. Preview a local server or a standalone stdio command without credentials.

```sh
mcp-box deploy --dry-run --json
mcp-box deploy --dry-run --json --name memory -- npx -y @modelcontextprotocol/server-memory@2.2.3
```

To deploy the memory example, sign in once and request a new database. If you have `UPSTASH_BOX_API_KEY` set, unset it first so the CLI can use your browser login for both services. For unattended deployments, see [CI credentials and Redis options](docs/deployment.md#upstash-login-and-redis).

```sh
mcp-box login
mcp-box deploy --name memory --create-redis -- npx -y @modelcontextprotocol/server-memory@2.2.3
mcp-box tools memory
```

With the CLI installed, add the [agent skill](skills/mcp-box/SKILL.md) with `npx skills add upstash/mcp-box --skill mcp-box --agent claude-code`. For Codex use `--agent codex`. Try asking “Preview this MCP deployment and tell me which settings are missing. Stop before creating resources.”

## Clean up

Remove the endpoint from your MCP client, then run `mcp-box remove memory --yes` to permanently delete the Box, its files and its URLs. The dedicated Redis database remains for recovery. Delete it separately in the Upstash Console when you no longer need it.

## Run from source

In this checkout, run `npm ci` and `npm run build`. From your MCP project, use `node /path/to/mcp-box/dist/cli.js` to test the local build. To explore the dashboard with sample data, run `npm run preview:dashboard` in this checkout and open the printed URL.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
