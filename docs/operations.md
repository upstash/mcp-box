# Operating a deployment

## Sleep and wake

Each deployment owns one labeled Box. The app lives in `/workspace/home/app`. Scripts and metadata live in `/workspace/home/.mcp-box`. The init command is `exec sh /workspace/home/.mcp-box/start.sh`. Box runs it on resume. With `--dashboard`, the script starts the Python gateway. The gateway launches the MCP process, waits for its port and serves both the protected dashboard and the MCP endpoint. For stdio the script starts [mcp-proxy](https://github.com/sparfenyuk/mcp-proxy) in stateless mode and launches the server as a subprocess. The gateway, build output and package caches stay on disk. Pin package versions for repeatable deployments.

A [Box public URL](https://upstash.com/docs/box/overall/preview) wakes a paused Box on request. Either URL can be the first request. To verify both paths on a disposable dashboard deployment, run `mcp-box test memory --sleep`. Then run `mcp-box pause memory` and open the dashboard with its login before contacting the MCP URL. Pausing interrupts active work.

Files survive a restart. In-memory sessions, browser tabs and in-flight work may be lost. The sleep test checks a fresh MCP connection and tool discovery. For [server-managed authentication](deployment.md#server-managed-oauth) it checks the Bearer challenge and, when using the dashboard, OAuth resource metadata and any same-origin issuer metadata. Verify tools in the signed-in client. A successful listing does not guarantee that every tool has working provider credentials.

## CLI commands

```sh
mcp-box list --json
mcp-box inspect memory
mcp-box url memory
mcp-box tools memory --describe read_graph
mcp-box logs memory --lines 50
mcp-box logs memory --follow
mcp-box pause memory
mcp-box resume memory
mcp-box test memory
mcp-box connect memory --client claude --scope user --as remote-memory
```

`list` uses Box labels. Logs, tool queries and tests can wake the server. Inspecting a custom endpoint on a second machine may need to read its metadata from disk. Claude Code must support `claude mcp add-json` via stdin. Registration uses local scope by default and leaves existing entries intact.

New deployments rotate `server.log` at 5 MiB and keep one previous file, `server.log.1`. The CLI reads the current log. With `--follow`, `--lines` controls the initial history and a live session streams subsequent lines. Close it when finished because the session may keep the Box awake.

If startup or MCP discovery fails, the CLI tries to collect a likely earlier error and up to 20 recent log lines before deleting the failed Box. See [troubleshooting](troubleshooting.md) for dependency, listener and browser errors. Check diagnostics for private information before sharing them. Redaction is best effort.

Ctrl-C and SIGTERM during deployment trigger cleanup. If creation fails before the SDK returns a Box, the CLI looks for a unique match on both the name and a random attempt label. If cleanup cannot be confirmed, check the Box console using the reported identifier. A forced kill, network outage or late provisioning can leave a Box behind, especially important for `--keep-alive` deployments.

To clean up the quickstart, remove the client entry from the same project, then delete the Box. Deletion permanently removes the deployment's files and URL.

```sh
claude mcp remove memory --scope local
mcp-box remove memory --yes
```

All operations are non-interactive. Use `--json` for one JSON result on stdout or a JSON error on stderr. Follow mode emits a record per update. Exit codes are 0 for success, 1 for an operational or validation error, and 2 for CLI syntax errors. Interrupted deployments exit with 130 for SIGINT or 143 for SIGTERM.

## Diagnose a Box with the Upstash MCP server

Start with `mcp-box inspect memory --json`, `mcp-box logs memory --lines 50` and `mcp-box test memory`. For Box metrics or startup configuration, use the optional [Upstash MCP server](https://github.com/upstash/upstash-mcp-server) from your agent. This is a separate management connection. The `features=box` filter shows Box tools. Choose the account and permissions carefully when [signing in](https://upstash.com/docs/agent-resources/mcp).

```sh
claude mcp add --scope user --transport http upstash 'https://mcp.upstash.com/mcp?features=box'
mcp-box inspect memory --json
```

Use the returned `id` in a prompt like “Check the status, memory usage and init command for Box <id>. Explain why it may be failing on wake. Keep the investigation read-only and omit secrets.”

1. Match the returned `id` with the Box in the connected Upstash account. A display name alone can be ambiguous.
2. Ask for status, resource usage and the configured init command. A healthy setup uses `exec sh /workspace/home/.mcp-box/start.sh`. Check recent Box logs if needed and summarize the failure without sharing secrets.
3. Customize tool availability and limits in the [dashboard](dashboard.md). For a different build, listener or startup command, edit the source or supply `--build` and `--start`, preview the plan and deploy under a new name. Verify the new endpoint before switching clients. A new Box has a separate disk, credentials and URLs.

Keep the upstream port private and preserve the generated init command. Exposing that port directly bypasses dashboard controls. Avoid reading `env.sh`, `dashboard.json` or local credential files into a chat.
