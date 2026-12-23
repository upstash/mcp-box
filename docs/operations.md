# Operating a deployment

## Sleep and wake

Each deployment owns one labeled Box. On first deployment, the app lives in `/workspace/home/app`. Scripts and metadata live in `/workspace/home/.mcp-box`. The initial startup command is `exec sh /workspace/home/.mcp-box/start.sh`. Box runs it on resume. The script starts the Python gateway. The gateway launches the MCP process, waits for its port and serves both the protected dashboard and the MCP endpoint. For stdio the script starts [mcp-proxy](https://github.com/sparfenyuk/mcp-proxy) in stateless mode and launches the server as a subprocess. The gateway, build output and package caches stay on disk. Pin package versions for repeatable deployments.

A [Box public URL](https://upstash.com/docs/box/overall/preview) wakes a paused Box on request. A request to the MCP endpoint, dashboard or docs can wake the Box. To verify both paths on a disposable dashboard deployment, run `npx @upstash/mcp-box test memory --sleep`. Then run `npx @upstash/mcp-box pause memory` and open the dashboard with its login before contacting the MCP URL. Pausing interrupts active work.

Files survive a restart. In-memory sessions, browser tabs and in-flight work may be lost. The sleep test checks a fresh MCP connection and tool discovery. For [gateway OAuth](deployment.md#gateway-oauth) it verifies the public challenge, resource and configured issuer. For [server-managed authentication](deployment.md#server-managed-oauth) it checks the Bearer challenge and OAuth resource metadata and any same-origin issuer metadata. Verify tools in the signed-in client. A successful listing does not guarantee that every tool has working provider credentials.

If the running MCP process exits unexpectedly, the gateway retries after 1, 2, 4, 8 and 16 seconds. The dashboard stays available. A minute of stable operation resets the retry budget. If retries run out or the initial startup fails, check **Settings → Logs & restart** and restart the server after fixing the cause.

## Update server code

Run `npx @upstash/mcp-box` again in the project folder. With one linked deployment the wizard starts the update immediately. If several deployments share the folder, select which one to update. The wizard reuses the original Box, Redis and URLs. If it verifies that the Box was deleted and its name is available, choose **Restore saved settings** to reuse the database or **Start fresh** to create a separate database. Both options create a new Box and new URLs.

To deploy a separate copy, use `npx @upstash/mcp-box deploy --name staging`. To preview the project without updating a server, use `npx @upstash/mcp-box deploy --dry-run`.

The wizard matches the folder's absolute path, the Upstash account and team, and the saved deployment and Box IDs. It saves the folder path only in the private local recovery record. A matching name alone cannot select an update target.

For agents, `npx @upstash/mcp-box deploy --json` [updates one linked project](deployment.md#noninteractive-deployment) without prompting. For a specific server or a moved folder, run `npx @upstash/mcp-box redeploy memory` from the project root or `npx @upstash/mcp-box redeploy memory ./my-server` from its parent. Use the original CLI credential directory and deployment account. For automation with `--dashboard-redis`, supply the same Redis REST credentials. This command applies to local directory deployments with CLI dashboard sign-in and a Box that can pause. A command-only or config-only deployment, a custom init command or a keep-alive Box requires a new deployment.

The CLI checks the Box ID, URLs, authentication, Redis and original deployment owner. Dashboard access alone does not grant permission to redeploy or restore. It takes a temporary lock, uploads a fresh copy of the project and runs the original build command while the old server is still available. It reuses the original working subdirectory, start command, runtime environment, gateway and dashboard features. Changes to your local `.env` do not change the remote environment. Use project-relative build and start commands. Use **Settings → Environment** or [`config --env-file`](#manage-an-existing-server) to update runtime values. Create a separate deployment for a new gateway version or different build and startup commands.

The init command switches to a generated `/workspace/home/.mcp-box/releases/<id>/start.sh`. The CLI pauses and resumes the Box, interrupting active work. It checks the dashboard and MCP endpoint. If verification fails, it tries to capture a filtered log excerpt before restarting the previous version. Treat the excerpt as potentially sensitive. Ctrl-C during a build signals only the staged build and waits for it to stop before cleanup. A failed build leaves the old startup command intact. An update with outstanding required settings returns `needs-configuration` and keeps the MCP endpoint offline until you supply them in Settings. If the CLI loses contact or is forcibly terminated, check the init command and `npx @upstash/mcp-box test memory` before retrying. A stranded lock expires after 30 minutes.

Store persistent data outside the application directory, for example in `/workspace/home/data`. Each update starts with fresh source files. A successful update removes the previous generated release directory. Rollback covers startup and code only. It cannot undo migrations or other effects of running your code. Use a backup for those changes.

## Restore a deleted Box

Use `restore` if the Box was deleted through the CLI or Console. For a paused Box use `resume`. To update a live project and keep its URLs use `redeploy`.

Each new deployment gets a permanent deployment ID and a private recovery record in `~/.mcp-box/recovery/<deployment-id>.json` or the corresponding directory under `MCP_BOX_HOME`. Keep this record and your original source. The record contains the original Redis location, deployment name, account and configuration fingerprints, and paths to exclude from source uploads. It survives `npx @upstash/mcp-box remove`.

Sign in with the original Upstash account and team with write access. For automation use the original Box key and endpoint. Deployments created with `--dashboard-redis` require the original Redis REST URL and write access. Restore needs the existing dedicated database with its policy and recovery records intact. It will never initialize an empty policy or create another database.

Run one of these commands from your trusted project. A replacement Box can incur charges and uses the original size, browser and keep-alive settings.

```sh
npx @upstash/mcp-box restore weather
npx @upstash/mcp-box restore weather ./my-server --env-file ./runtime.env
npx @upstash/mcp-box restore memory --config ./mcp.json --server memory
npx @upstash/mcp-box restore time -- uvx mcp-server-time
```

- For a local project the CLI builds the current files in the saved subdirectory. Repeat any original `--build` and `--start` overrides. For config and command deployments, supply the entry or command again. Check the project and the commands carefully because they will have access to the existing Redis database.
- The CLI verifies the owner, checks that the previous Box is gone, and locks the deployment before it provisions a replacement. If multiple recovery records have the same name, select one with `--deployment-id <id>`.
- Redis retains dashboard features, tool permissions, rate limits, the latest catalog, local invitation records and unexpired hourly totals. Upstash manages team membership. Restore uses the original transport, endpoint path and access mode, including dashboard changes to the OAuth provider. The new server can refresh the catalog after discovery.
- **Supply server settings again.** Redis stores variable names only. Restore does not automatically read `.env`. Pass a dedicated `--env-file` or use **Settings → Environment** for missing values. For a private server the dashboard can start while MCP requests stay blocked. Remove optional settings you no longer need. Public deployments and variables that cannot be edited in the dashboard require a file before provisioning.
- **Reconnect clients.** The new Box has fresh MCP, dashboard and docs URLs and new credentials. Run `npx @upstash/mcp-box dashboard <name>` to sign in. Old sessions, one-time links and invites no longer work. Upstash team members sign in again through the CLI. For locally invited members, use **New link** on the Team page. Update any external OAuth registrations and remove the retired URL. For Clerk or WorkOS run `npx @upstash/mcp-box register <name>` after startup.
- **Back up application data separately.** The CLI cannot recover files, local application databases, logs or server secret values from a deleted disk. Deleting the dedicated Redis database or losing the local recovery record also prevents restoration.

## Manage an existing server

Run `npx @upstash/mcp-box config --json` in the linked project. From another computer, sign in and specify the deployment name. The CLI enforces the same [role permissions](dashboard.md#sign-in-and-team-access) as the dashboard. This can wake a sleeping Box. A read shows access mode, features, server and tool limits, tool availability and environment variable names. Check `canSwitchOAuth` before requesting a change to gateway authentication. It never returns environment values.

Use `config` without a name in a folder linked to one deployment. Otherwise specify the name, for example `npx @upstash/mcp-box config weather --json`. An explicit name selects the deployment in the signed-in account or team, even if your project is linked to a different Box with that name. If the name is ambiguous or missing there, the command stops. Use `npx @upstash/mcp-box login` to switch accounts. For API-key deployments use the original Box and dashboard Redis credentials.

Run one operation per command. Use the same target for every step. These examples assume a linked project. For a named deployment, include the name each time, for example `npx @upstash/mcp-box config weather --rate-limit 100 --json` followed by `npx @upstash/mcp-box config weather --json`.

```sh
npx @upstash/mcp-box config --rate-limit 100 --json
npx @upstash/mcp-box config --tool get_forecast --rate-limit 10 --json
npx @upstash/mcp-box config --disable-tool get_forecast --json
npx @upstash/mcp-box config --enable-tool get_forecast --json
npx @upstash/mcp-box config --json
```

The server and tool limits both apply across clients. A limit of `0` clears just the selected limit. Use the exact tool name from the configuration, including for disabled tools. The `source` field distinguishes the latest complete scan, other client profiles and inactive tools. An edit applies across all profiles for the tool name.

| Option after `config [name]`                       | Effect                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--usage`                                          | Show calls, blocks and errors. JSON includes the last 24 hourly buckets and up to 100 recent calls. Hours are Unix hours, event timestamps are Unix seconds and elapsed time is in milliseconds.                                                                                         |
| `--refresh`                                        | Run dashboard discovery. For server-managed OAuth, list tools from an authenticated client instead.                                                                                                                                                                                      |
| `--feature publicDocs=off`                         | Restrict tool docs to dashboard users. Set `publicDocs`, `activity`, `toolControls` or `rateLimits` to `on` or `off`. Clear active rate limits before hiding the controls.                                                                                                               |
| `--env-file /private/server.env`                   | Merge a dedicated file of runtime variables and restart. Keep it outside the upload or in an ignored file. Unspecified variables stay unchanged.                                                                                                                                         |
| `--unset-env KEY`                                  | Remove one runtime variable and restart. Removing a required value pauses setup until you supply it.                                                                                                                                                                                     |
| `--restart`                                        | Restart the MCP process without rebuilding.                                                                                                                                                                                                                                              |
| `--oauth clerk --issuer https://login.example.com` | On eligible deployments, switch to [gateway OAuth](deployment.md#gateway-oauth) and restart. Also accepts `workos` and optional `--oauth-org org_…`. Use `--oauth off` to return to bearer access. Check the active MCP URL with `inspect` and update clients and provider registration. |
| `--team`                                           | Show your Upstash team role and Console link, or list local invitations. For local invitations, `active` means the invite was accepted, even if the session later expired.                                                                                                               |
| `--invite Alex`                                    | Create a one-time dashboard invitation. The CLI saves the link to a new private file under `$MCP_BOX_HOME` (default `~/.mcp-box`) and reports only the file path. Share privately and delete the file after use.                                                                         |
| `--renew-invite Alex`                              | Revoke existing access for the label and save a replacement invitation.                                                                                                                                                                                                                  |
| `--remove-member Alex`                             | Revoke membership and outstanding invitations.                                                                                                                                                                                                                                           |

For Upstash team deployments, `config --team` returns your dashboard role and the Console link. Manage membership in the Console. Invitation commands apply to deployments with local invitations only.

A restart can return `starting` while the server boots. Recheck the same deployment with `config` before reporting success. If a write times out, read the relevant settings or team list before retrying. A change may already have taken effect.

## CLI commands

Run `npx @upstash/mcp-box --help` for everyday commands or `npx @upstash/mcp-box --help-all` for the full list. Append `--help` to any command to see its options.

During deployment, the CLI shows the current step and total elapsed time on stderr. In a terminal the timer updates in place each second and completed phases stay visible. In CI, narrow terminals and redirected logs, the CLI prints each step on its own line and repeats long steps every 10 seconds. These updates use a local timer and make no extra calls to the Box. Use `deploy --json` to suppress progress for scripts.

```sh
npx @upstash/mcp-box list --json
npx @upstash/mcp-box inspect memory
npx @upstash/mcp-box url memory
npx @upstash/mcp-box dashboard memory
npx @upstash/mcp-box docs memory
npx @upstash/mcp-box tools memory --describe read_graph
npx @upstash/mcp-box logs memory --lines 50
npx @upstash/mcp-box logs memory --follow
npx @upstash/mcp-box pause memory
npx @upstash/mcp-box resume memory
npx @upstash/mcp-box test memory
```

In a terminal, `docs` opens the docs URL. `dashboard` opens a private single-use link. Use `--no-open` for permanent URLs, or `dashboard --link` for a [private link](deployment.md#dashboard-sign-in) to open manually. Keep private links out of script logs.

Choose **Copy agent prompt** in the dashboard and paste it into Claude Code, Codex or another coding agent. If you used `deploy --no-open`, the CLI prints the connection prompt after a successful deployment. If you need the endpoint later, run `npx @upstash/mcp-box url memory`. To automate Claude Code registration, `npx @upstash/mcp-box connect memory --client claude` uses local scope by default and leaves existing entries intact. It requires `claude mcp add-json` with stdin support. Use `--scope user` for all projects or `--as remote-memory` for a different name.

`list` uses Box labels. Logs, tool queries and tests can wake the server. Inspecting a custom endpoint on a second machine may need to read its metadata from disk.

The gateway keeps server output under `/dev/shm`, rotates at 5 MiB and retains one previous file. Logs can disappear on restart. The CLI reads the current log. With `--follow`, `--lines` controls the initial history and a live session streams subsequent lines. Close it when finished because the session may keep the Box awake.

The gateway filters stdout and stderr before writing either log file. The filter masks known runtime values, common credential fields, authorization headers, cookies and private key blocks. It omits lines over 256 KiB and hides output while settings are unreadable. The CLI also filters build errors, startup diagnostics and log output, including JSON and live streams. An in-place redeploy keeps the installed log writer. Existing log files are unchanged.

Treat logs as sensitive. Short, transformed or partial secrets can escape filtering. Avoid printing credentials in your server and build scripts.

If startup or MCP discovery fails, the CLI tries to collect a likely earlier error and up to 20 recent log lines before deleting the failed Box. See [troubleshooting](troubleshooting.md) for dependency, listener and browser errors. Check diagnostics for private information before sharing them. Redaction is best effort.

Ctrl-C and SIGTERM during deployment trigger cleanup. If creation fails before the SDK returns a Box, the CLI looks for a unique match on both the name and a random attempt label. If cleanup cannot be confirmed, check the Box console using the reported identifier. A forced kill, network outage or late provisioning can leave a Box behind, especially important for `--keep-alive` deployments.

Removing a Box leaves its dedicated Redis database, keys and local recovery record intact. Manage that database separately in the Upstash Console. For gateway OAuth deployments, remove the retired MCP URL from Clerk or WorkOS separately.

Use `npx @upstash/mcp-box register <name>` to add or recheck a [gateway OAuth URL](deployment.md#gateway-oauth) with the provider. It reuses the existing Box and skips an already registered URL.

If you registered `memory` in Claude Code with local scope, remove that entry from the same project. The second command deletes the Box. Deletion permanently removes the deployment's files and URL.

```sh
claude mcp remove memory --scope local
npx @upstash/mcp-box remove memory --yes
```

In a terminal, the bare command and `deploy` open the same wizard. Use `deploy --json` for automation. The `login` command needs browser consent. Use `--json` for one JSON result on stdout or a JSON error on stderr. Follow mode emits a record per update. Exit codes are 0 for success, 1 for an operational or validation error, and 2 for CLI syntax errors. Interrupted deployments exit with 130 for SIGINT or 143 for SIGTERM.

## Diagnose a Box with the Upstash MCP server

Start with `npx @upstash/mcp-box inspect memory --json`, `npx @upstash/mcp-box logs memory --lines 50` and `npx @upstash/mcp-box test memory`. For Box metrics or startup configuration, use the optional [Upstash MCP server](https://upstash.com/docs/agent-resources/mcp) from your agent. This is a separate management connection. The `features=box` filter shows Box tools. Check the account and requested permissions before signing in.

```sh
claude mcp add --scope user --transport http upstash 'https://mcp.upstash.com/mcp?features=box'
npx @upstash/mcp-box inspect memory --json
```

Use the returned `id` in a prompt like “Check the status, memory usage and init command for Box <id>. Explain why it may be failing on wake. Keep the investigation read-only and omit secrets.”

1. Match the returned `id` with the Box in the connected Upstash account. A display name alone can be ambiguous.
2. Ask for status, resource usage and the configured init command. The initial command is `exec sh /workspace/home/.mcp-box/start.sh`. After an in-place update, expect a script under `/workspace/home/.mcp-box/releases/<id>/`. Check recent Box logs if needed and summarize the failure without sharing secrets.
3. Customize tool availability and limits in the [dashboard](dashboard.md) or with [`config`](#manage-an-existing-server). For a different build, listener or startup command, edit the source or supply `--build` and `--start`, preview the plan and deploy under a new name. Verify the new endpoint before switching clients. A new Box has a separate disk, credentials and URLs.

Keep the upstream port private and preserve the generated init command. Exposing that port directly bypasses dashboard controls. Avoid reading `environment.json`, `dashboard.json` or local credential files into a chat.
