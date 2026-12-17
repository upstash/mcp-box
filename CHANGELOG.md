# Changelog

## 0.1.0

### Added

- Deploy a local project, GitHub repository, stdio command or Claude-style config to Upstash Box. Running `mcp-box deploy` uses the current directory.
- Preview a plan, check discovery, register a server in Claude Code and test connections after sleep.
- Enable an optional password-protected dashboard with tool controls, per-minute limits, recent activity and optional Redis counters.
- Connect dashboard deployments to native HTTP MCP servers with external or same-origin OAuth providers using `--server-auth`. Allow additional login routes individually with `--allow-route`.
- Retry transient OAuth failures on wake, recognize compatible resource scopes, refund rate counters on upstream HTTP 401 and 403, and recover server authentication mode on a second machine.
- Show earlier startup errors alongside the most recent log lines and document dependency pins, browser compatibility and custom commands.
- Use the included agent skill to plan deployments and diagnose startup failures.
