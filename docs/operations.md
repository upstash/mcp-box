# Operating a deployment

## Sleep and wake

Each deployment owns one labeled Box. On first deployment, the app lives in `/workspace/home/app`. Scripts and metadata live in `/workspace/home/.mcp-box`. The initial startup command is `exec sh /workspace/home/.mcp-box/start.sh`. Box runs it on resume. The script starts the Python gateway. The gateway launches the MCP process, waits for its port and serves both the protected dashboard and the MCP endpoint. For stdio the script starts [mcp-proxy](https://github.com/sparfenyuk/mcp-proxy) in stateless mode and launches the server as a subprocess. The gateway, build output and package caches stay on disk. Pin package versions for repeatable deployments.

A [Box public URL](https://upstash.com/docs/box/overall/preview) wakes a paused Box on request. A request to the MCP endpoint, dashboard or docs can wake the Box. To verify both paths on a disposable dashboard deployment, run `mcp-box test memory --sleep`. Then run `mcp-box pause memory` and open the dashboard with its login before contacting the MCP URL. Pausing interrupts active work.

Files survive a restart. In-memory sessions, browser tabs and in-flight work may be lost. The sleep test checks a fresh MCP connection and tool discovery. For [gateway OAuth](deployment.md#gateway-oauth) it verifies the public challenge, resource and configured issuer. For [server-managed authentication](deployment.md#server-managed-oauth) it checks the Bearer challenge and OAuth resource metadata and any same-origin issuer metadata. Verify tools in the signed-in client. A successful listing does not guarantee that every tool has working provider credentials.

## Update server code

Run `mcp-box redeploy memory` from the original project root or `mcp-box redeploy memory ./my-server` from its parent. Use the original CLI credential directory and deployment account. For automation with `--dashboard-redis`, supply the same Redis REST credentials. This command applies to local directory deployments with CLI dashboard sign-in and a Box that can pause. A command-only or config-only deployment, a custom init command or a keep-alive Box requires a new deployment.

The CLI checks the Box ID, URLs, authentication, Redis and dashboard owner. It takes a temporary lock, uploads a fresh copy of the project and runs the original build command while the old server is still available. It reuses the original working subdirectory, start command, runtime environment, gateway and dashboard features. Changes to your local `.env` do not change the remote environment. Use project-relative build and start commands. Use **Settings → Environment** to update runtime values. Create a separate deployment for a new gateway version or different build and startup commands.

The init command switches to a generated `/workspace/home/.mcp-box/releases/<id>/start.sh`. The CLI pauses and resumes the Box, interrupting active work. It checks the dashboard and MCP endpoint. If verification fails, it tries to capture a filtered log excerpt before restarting the previous version. Treat the excerpt as potentially sensitive. A failed build leaves the old startup command intact. If the CLI loses contact or is forcibly terminated, check the init command and `mcp-box test memory` before retrying. A stranded lock expires after 30 minutes.

Store persistent data outside the application directory, for example in `/workspace/home/data`. Each update starts with fresh source files. A successful update removes the previous generated release directory. Rollback covers startup and code only. It cannot undo migrations or other effects of running your code. Use a backup for those changes.

## Restore a deleted Box

Use `restore` if the Box was deleted through the CLI or Console. For a paused Box use `resume`. To update a live project and keep its URLs use `redeploy`.

Each new deployment gets a permanent deployment ID and a private recovery record in `~/.mcp-box/recovery/<deployment-id>.json` or the corresponding directory under `MCP_BOX_HOME`. Keep this record and your original source. The record contains the original Redis location, deployment name, account and configuration fingerprints, and paths to exclude from source uploads. It survives `mcp-box remove`.

Sign in with the original Upstash account and team with write access. For automation use the original Box key and endpoint. Deployments created with `--dashboard-redis` require the original Redis REST URL and write access. Restore needs the existing dedicated database with its policy and recovery records intact. It will never initialize an empty policy or create another database.

Run one of these commands from your trusted project. A replacement Box can incur charges and uses the original size, browser and keep-alive settings.

```sh
mcp-box restore weather
mcp-box restore weather ./my-server --env-file ./runtime.env
mcp-box restore memory --config ./mcp.json --server memory
mcp-box restore time -- uvx mcp-server-time
```

- For a local project the CLI builds the current files in the saved subdirectory. Repeat any original `--build` and `--start` overrides. For config and command deployments, supply the entry or command again. Check the project and the commands carefully because they will have access to the existing Redis database.
- The CLI verifies the owner, checks that the previous Box is gone, and locks the deployment before it provisions a replacement. If multiple recovery records have the same name, select one with `--deployment-id <id>`.
- Redis retains dashboard features, tool permissions, rate limits, the latest catalog, team records and unexpired hourly totals. Restore uses the original transport, endpoint path and access mode, including dashboard changes to the OAuth provider. The new server can refresh the catalog after discovery.
- **Supply server settings again.** Redis stores variable names only. Restore does not automatically read `.env`. Pass a dedicated `--env-file` or use **Settings → Environment** for missing values. For a private server the dashboard can start while MCP requests stay blocked. Remove optional settings you no longer need. Public deployments and variables that cannot be edited in the dashboard require a file before provisioning.
- **Reconnect clients.** The new Box has fresh MCP, dashboard and docs URLs and new credentials. Run `mcp-box dashboard <name>` to sign in. Old sessions, one-time links and invites no longer work. Remove and reinvite team members to renew their access. Update any external OAuth registrations and remove the retired URL. For Clerk or WorkOS run `mcp-box register <name>` after startup.
- **Back up application data separately.** The CLI cannot recover files, local application databases, logs or server secret values from a deleted disk. Deleting the dedicated Redis database or losing the local recovery record also prevents restoration.

## CLI commands

The wizard and `deploy` show the current step and total elapsed time on stderr. In a terminal the timer updates in place each second and completed phases stay visible. In CI, narrow terminals and redirected logs, the CLI prints each step on its own line and repeats long steps every 10 seconds. These updates use a local timer and make no extra calls to the Box. Use `deploy --json` to suppress progress for scripts.

```sh
mcp-box list --json
mcp-box inspect memory
mcp-box url memory
mcp-box dashboard memory
mcp-box docs memory
mcp-box tools memory --describe read_graph
mcp-box logs memory --lines 50
mcp-box logs memory --follow
mcp-box pause memory
mcp-box resume memory
mcp-box test memory
```

In a terminal, `dashboard` and `docs` open the browser with a private single-use link. Use `--no-open` for permanent URLs, or `--link` to open a [private link](deployment.md#dashboard-sign-in) manually. Keep private links out of script logs.

Paste the prompt printed after deployment into Claude Code, Codex or another coding agent. If you need the endpoint later, run `mcp-box url memory`. To automate Claude Code registration, `mcp-box connect memory --client claude` uses local scope by default and leaves existing entries intact. It requires `claude mcp add-json` with stdin support. Use `--scope user` for all projects or `--as remote-memory` for a different name.

`list` uses Box labels. Logs, tool queries and tests can wake the server. Inspecting a custom endpoint on a second machine may need to read its metadata from disk.

The gateway keeps server output under `/dev/shm`, rotate at 5 MiB and retain one previous file. Logs can disappear on restart. The CLI reads the current log. With `--follow`, `--lines` controls the initial history and a live session streams subsequent lines. Close it when finished because the session may keep the Box awake.

The gateway filters stdout and stderr before writing either log file. The filter masks known runtime values, common credential fields, authorization headers, cookies and private key blocks. It omits lines over 256 KiB and hides output while settings are unreadable. The CLI also filters build errors, startup diagnostics and log output, including JSON and live streams. An in-place redeploy keeps the installed log writer. Existing log files are unchanged.

Treat logs as sensitive. Short, transformed or partial secrets can escape filtering. Avoid printing credentials in your server and build scripts.

If startup or MCP discovery fails, the CLI tries to collect a likely earlier error and up to 20 recent log lines before deleting the failed Box. See [troubleshooting](troubleshooting.md) for dependency, listener and browser errors. Check diagnostics for private information before sharing them. Redaction is best effort.

Ctrl-C and SIGTERM during deployment trigger cleanup. If creation fails before the SDK returns a Box, the CLI looks for a unique match on both the name and a random attempt label. If cleanup cannot be confirmed, check the Box console using the reported identifier. A forced kill, network outage or late provisioning can leave a Box behind, especially important for `--keep-alive` deployments.

Removing a Box leaves its dedicated Redis database, keys and local recovery record intact. Manage that database separately in the Upstash Console. For gateway OAuth deployments, remove the retired MCP URL from Clerk or WorkOS separately.

Use `mcp-box register <name>` to add or recheck a [gateway OAuth URL](deployment.md#gateway-oauth) with the provider. It reuses the existing Box and skips an already registered URL.

If you registered `memory` in Claude Code with local scope, remove that entry from the same project. The second command deletes the Box. Deletion permanently removes the deployment's files and URL.

```sh
claude mcp remove memory --scope local
mcp-box remove memory --yes
```

Use `deploy` and the management commands for noninteractive operation. `run` opens the wizard and `login` needs browser consent. Use `--json` for one JSON result on stdout or a JSON error on stderr. Follow mode emits a record per update. Exit codes are 0 for success, 1 for an operational or validation error, and 2 for CLI syntax errors. Interrupted deployments exit with 130 for SIGINT or 143 for SIGTERM.

## Diagnose a Box with the Upstash MCP server

Start with `mcp-box inspect memory --json`, `mcp-box logs memory --lines 50` and `mcp-box test memory`. For Box metrics or startup configuration, use the optional [Upstash MCP server](https://upstash.com/docs/agent-resources/mcp) from your agent. This is a separate management connection. The `features=box` filter shows Box tools. Check the account and requested permissions before signing in.

```sh
claude mcp add --scope user --transport http upstash 'https://mcp.upstash.com/mcp?features=box'
mcp-box inspect memory --json
```

Use the returned `id` in a prompt like “Check the status, memory usage and init command for Box <id>. Explain why it may be failing on wake. Keep the investigation read-only and omit secrets.”

1. Match the returned `id` with the Box in the connected Upstash account. A display name alone can be ambiguous.
2. Ask for status, resource usage and the configured init command. The initial command is `exec sh /workspace/home/.mcp-box/start.sh`. After an in-place update, expect a script under `/workspace/home/.mcp-box/releases/<id>/`. Check recent Box logs if needed and summarize the failure without sharing secrets.
3. Customize tool availability and limits in the [dashboard](dashboard.md). For a different build, listener or startup command, edit the source or supply `--build` and `--start`, preview the plan and deploy under a new name. Verify the new endpoint before switching clients. A new Box has a separate disk, credentials and URLs.

Keep the upstream port private and preserve the generated init command. Exposing that port directly bypasses dashboard controls. Avoid reading `environment.json`, `dashboard.json` or local credential files into a chat.
