# Changelog

## Unreleased

- Detect Python MCP servers with `requirements.txt` or `pyproject.toml` and a runnable `server.py` or `main.py`. Preview the entry file and recognize common stdio and HTTP launch settings.

## 0.2.0 (Git tag)

- Run `mcp-box` in a local project to sign in to Upstash, review the detected server and deploy it. The wizard reads the project’s `.env` unless you opt out. For scripts, `deploy` accepts a local directory, stdio command or config entry.
- Every deployment includes a dashboard, searchable tool docs and a dedicated Redis database. Open the dashboard from the CLI with a single-use link and invite teammates from **Team**.
- Add missing server credentials, change runtime settings and restart the MCP server from **Settings**. Manage enabled tools, rate limits and activity tracking from the dashboard.
- Use existing server OAuth or add Clerk or WorkOS at the gateway. Sign in to discover tools from the CLI and export the saved catalog as Markdown or JSON.
- Update local server code with `redeploy` while keeping its URLs. Use `restore` to rebuild a deleted Box with fresh URLs and the original Redis data.
- Filter credentials from server logs, refresh Upstash sessions during long operations and recover from failed deployments and code updates.

## 0.1.0 — 2026-12-18

Initial npm release with remote MCP endpoints, tool discovery, Claude Code registration and sleep and wake checks.
