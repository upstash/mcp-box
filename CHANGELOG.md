# Changelog

## 0.4.0

- Open the dashboard from another computer with `npx @upstash/mcp-box dashboard`. Sign in to the Upstash account or team that owns the deployment. No project checkout or copied credentials are required.
- Cross-device access requires a fresh deployment with Upstash browser login and a Redis database created or selected by ID. A code update on a 0.3.x Box keeps the original gateway. Box API key and manual Redis setups still require the original CLI profile.
- Named `dashboard`, `docs` and `config` commands use the signed-in account even when a different project with the same name is saved locally. Unnamed commands keep the folder link.
- Upstash team deployments show the team and role in **Settings → Dashboard access**. Manage membership in the Upstash Console. Owners and admins have full dashboard access. Developers can manage tools, limits and server settings. Team browser sessions last 15 minutes. Personal deployments keep invitations and 24-hour sessions.

## 0.3.0

### Deployment changes

- In a terminal, both `npx @upstash/mcp-box` and `npx @upstash/mcp-box deploy` open the wizard. Scripts should use `deploy --json`.
- Running `deploy` in a folder linked to one server now updates it immediately. Preview with `deploy --dry-run`. Use `deploy --name staging` for a separate server. Updates replace the application directory and preserve URLs, Redis and remote settings.
- New scripted deployments using Upstash login create a dedicated Redis database by default. Box and Redis usage can incur charges. Use `--redis-db` or `MCP_BOX_REDIS_DB` to select an existing empty database.
- Start with a fresh deployment for 0.3.0. Earlier deployment records are unsupported.
- Uploads skip `secrets.json` and `service-account.json`. Resend servers can now use `RESEND_API_KEY` through an explicit environment file or the dashboard.
- Tool docs on new deployments are public by default, including for protected MCP endpoints. Use `deploy --no-public-docs` for private docs. Updating code keeps the installed gateway and its access rules.

### What’s new

- Try the weather sample in an empty folder. Automated deployments return `needs-source` without creating sample files.
- Use `config [name]` to manage tool access, rate limits, runtime settings, OAuth and team invitations. Inspect usage with `config --usage`. Use `--json` for automation.
- Reopen the dashboard with `npx @upstash/mcp-box dashboard`. Renew team invitations, retrieve a saved bearer token locally and view tool input descriptions.
- Use `--help` for everyday commands and `--help-all` for the full list.
- Detect built-in OAuth and missing runtime settings in scripted deployments. Handle incomplete setup during updates and offer restore or a fresh start after removal.
- Retry crashed MCP processes with increasing delays. Keep unlimited tool calls working with a loaded policy during Redis outages, and record usage in the background.

## 0.2.1 — 2026-12-21

- Detect Python MCP servers with `requirements.txt` or `pyproject.toml` and a runnable `server.py` or `main.py`. Preview the entry file and recognize common stdio and HTTP launch settings.
- Keep dashboard tabs visible during refresh and show loading placeholders for the active page.

## 0.2.0 — 2026-12-21

- Run `mcp-box` in a local project to sign in to Upstash, review the detected server and deploy it. The wizard reads the project’s `.env` unless you opt out. For scripts, `deploy` accepts a local directory, stdio command or config entry.
- Every deployment includes a dashboard, searchable tool docs and a dedicated Redis database. Open the dashboard from the CLI with a single-use link and invite teammates from **Team**.
- Add missing server credentials, change runtime settings and restart the MCP server from **Settings**. Manage enabled tools, rate limits and activity tracking from the dashboard.
- Use existing server OAuth or add Clerk or WorkOS at the gateway. Sign in to discover tools from the CLI and export the saved catalog as Markdown or JSON.
- Update local server code with `redeploy` while keeping its URLs. Use `restore` to rebuild a deleted Box with fresh URLs and the original Redis data.
- Filter credentials from server logs, refresh Upstash sessions during long operations and recover from failed deployments and code updates.

## 0.1.0 — 2026-12-18

Initial npm release with remote MCP endpoints, tool discovery, Claude Code registration and sleep and wake checks.
