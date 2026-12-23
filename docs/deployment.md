# Deploy a server

## Interactive setup

In a terminal, `npx @upstash/mcp-box` and `npx @upstash/mcp-box deploy` open the same wizard. Pass a directory or local JSON config to `deploy` to select another project. The wizard checks project manifests and stdio entries in `.mcp.json`, `mcp.json` and `claude_desktop_config.json`. It uses a single match automatically, asks you to choose among multiple matches and requests a path if the current directory has none. Use `npx @upstash/mcp-box deploy --dry-run` to preview without a login. The review shows the names of the [runtime settings](#runtime-settings) it will send. The wizard asks before creating resources.

In an empty folder, choose **Try a sample weather server** to create `server.js`, `package.json`, `README.md` and `.gitignore` before signing in. The files stay local if you cancel deployment. The [sample](../examples/weather/README.md) uses Open-Meteo for non-commercial demos and needs no weather API key. Select **Choose an existing MCP project** to enter a path instead. A preview with `deploy --dry-run` leaves the folder untouched.

The wizard checks local stdio configs, a single package in `server.json` and common Node and Python entry points for transport hints. A custom `--start` command can specify its transport with `--transport`. When the mode is unclear, choose how you connect locally. Pick the command option for stdio or the URL option for HTTP. Override detection with `deploy --transport stdio` or `deploy --transport http`. The wizard lists missing required variables before deployment. For normal private and server-managed deployments, it opens the [environment editor](dashboard.md#settings) and leaves the MCP offline until you supply the values. Public deployments and explicit provider provisioning still require a working server at deployment time. It never prompts for those credentials or fills them from your shell.

Use `npx @upstash/mcp-box deploy --name staging --no-open` to supply a deployment name and leave the dashboard closed. Upstash sign-in can still open a browser. Before the review, the wizard checks names in the signed-in account. If the default or supplied name is taken, press Enter to accept a suggestion such as `staging-2` or type another name. Submitting the name after the review confirms deployment. A preselected name or guided provider setup uses a separate confirmation. Existing deployments stay intact. Offline previews skip the lookup. Noninteractive `deploy` still fails on a conflict and suggests a free name.

The wizard uses a private Box token by default. Open **Settings → Features** and **Settings → Authentication** after deployment. For guided provider setup during deployment, use `deploy --oauth clerk` or `deploy --oauth workos`. For intentional anonymous access, use `deploy --public`.

The wizard and noninteractive CLI check conventional Node entry points in the project root and `src` for required MCP authentication together with OAuth discovery. When detected, both select HTTP and **Server OAuth** and skip Clerk and WorkOS. Review this choice before confirming. The CLI never runs your source locally to detect authentication. Deployment still checks the running server for a Bearer challenge and OAuth metadata. A dependency or API key alone cannot establish that the server signs in MCP clients.

HTTP defaults to port 3000 and `/mcp` unless MCP Box detects a [Python listener](#python-projects). For a custom listener, use `npx @upstash/mcp-box deploy --port 8080 --path /rpc`.

If the wizard misses a server’s built-in OAuth, use `deploy --server-auth`. This selects HTTP and skips provider setup. Use `--start` to override the startup command.

After editing code, run `npx @upstash/mcp-box` again in the same folder. The wizard [updates a single linked deployment automatically](operations.md#update-server-code) and asks which one to update if the folder has several. Updates keep the remote environment and skip your local `.env`. Use `deploy --no-open` to keep the dashboard closed. To create a separate server, run `npx @upstash/mcp-box deploy --name staging`. In the wizard, setup flags such as `--env-file` and `--transport` also start the new deployment flow. To [change settings on an existing server](operations.md#manage-an-existing-server), use `npx @upstash/mcp-box config`.

## Runtime settings

For a new local deployment, the interactive wizard looks for a regular `.env` in the selected server directory, including when Git ignores it. The wizard shows variable names and sends the listed values to the Box after confirmation. The source archive excludes the file itself. Values are available at runtime and on wake. They are separate from the build environment.

- `deploy --no-env` skips automatic loading. `deploy --env-file ./runtime.env` replaces the default file without merging. Use a dedicated file if the local one contains unrelated secrets.
- The wizard skips parent directories, `.env.local` and `.env.example`. It never loads a neighboring `.env` for a JSON config entry.
- Automatic loading keeps `MCP_BOX_*`, `MCP_PROXY_AUTH_TOKEN`, `UPSTASH_BOX_API_KEY`, `UPSTASH_EMAIL`, `UPSTASH_API_KEY`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `CLERK_SECRET_KEY`, `WORKOS_API_KEY` and `RESEND_API_KEY` local. Other settings can contain secrets. Review every name. Use an explicit file for dedicated server credentials where permitted. For a Resend MCP, supply `RESEND_API_KEY` through `--env-file` or **Settings → Environment**.
- For a dynamic public origin, put the literal `${MCP_BOX_ORIGIN}` in the server's URL setting. See the [public origin example](#configure-the-public-origin).
- Noninteractive `npx @upstash/mcp-box deploy --json` reads an environment file only with `--env-file`. This keeps CI behavior explicit.

## Upstash login and Redis

After project selection, the wizard checks your saved Upstash session. If needed, it opens the Upstash Console in your browser. Choose a personal account or team with write access. The CLI uses this OAuth session to provision both Box and Redis. It keeps the session on your computer. The optional MCP OAuth feature controls client access separately. Use `npx @upstash/mcp-box login` to sign in separately, `npx @upstash/mcp-box whoami` to check the active account and `npx @upstash/mcp-box logout` to remove the saved login and request revocation. With `login --no-browser`, open the printed URL on the CLI machine. Sign-in returns to a temporary listener on `127.0.0.1`. This grant covers the account or team and can manage resources beyond the current Box.

The CLI uses OAuth authorization code flow with PKCE. Long-running deployments and rollbacks refresh the access token as needed. For `dashboard <name>`, `docs <name>` and `config <name>`, your signed-in account or team takes precedence over an exported Box API key. The CLI matches saved credentials by Box ID. It saves refresh and access tokens in `~/.mcp-box/.upstash-login.json` with mode 0600. Set `MCP_BOX_HOME` to move all CLI credentials. No MCP Box service receives the login. Your MCP client's [server login](#server-managed-oauth) is separate.

The wizard automatically creates a dedicated Redis database in `us-east-1` after you confirm deployment. It skips listing your databases and ignores `MCP_BOX_REDIS_DB`. Explicitly passing `--dashboard-redis` selects Redis REST credentials and uses `UPSTASH_BOX_API_KEY` when set. To reuse an existing empty database, pass `npx @upstash/mcp-box deploy --redis-db <id>`. Removing a working Box leaves Redis available for recovery. On a failed initial deployment, the CLI removes its uncommitted policy and staged scan after deleting the Box. It also attempts to delete a database created by that run if it can verify the ID and endpoint, the original reservation is still present, and there are no other keys. It never deletes a database you supplied. If cleanup cannot be verified, check the reported resources in the Upstash Console before retrying.

The default database name is `mcp-box-<deployment>`. If Upstash rejects that name as a duplicate, the CLI appends a random suffix and tries once more. This creates a separate database and leaves the original intact. The MCP deployment name stays the same. A timeout or server error does not trigger another creation attempt.

Every new deployment needs an empty, dedicated Upstash Redis database with eviction off. The CLI checks for existing keys and reserves the database during setup. If you supply REST credentials directly, check the eviction setting yourself in the Console. Choose one method for noninteractive deployment.

| Method               | Configuration                                                                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing database    | Sign in and pass `--redis-db <id>` or set `MCP_BOX_REDIS_DB`. The account needs access to write credentials.                                                                                |
| New database         | New deployments with browser login create a database in `us-east-1` by default. Use `--create-redis` to override `MCP_BOX_REDIS_DB`. Charges may apply. Normal Box removal preserves Redis. |
| CI or headless setup | Use `--dashboard-redis` with local `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Use `UPSTASH_BOX_API_KEY` for Box access without browser login.                                 |

For `list`, `whoami` and new scripted deployments, an exported `UPSTASH_BOX_API_KEY` takes precedence over browser login. Unset it to select or create Redis using the signed-in account. Deployment lifecycle commands use the saved authentication method when available. Keep these credentials out of the server's `--env-file`. See the [Box key guide](https://upstash.com/docs/box/overall/quickstart#1-get-your-api-key), [Redis REST setup](https://upstash.com/docs/redis/features/restapi#get-started) and [dashboard data boundaries](dashboard.md#gateway-and-storage).

## Dashboard sign-in

With the default setup, reopen the dashboard from any computer with Node.js and npm.

```sh
npx @upstash/mcp-box dashboard
```

Sign in to the personal account or team that owns the deployment. The CLI opens the browser for Upstash sign-in when needed. With no name, it uses the linked project when available. Otherwise it finds deployments in the selected account and asks you to choose if there are several. Use `npx @upstash/mcp-box login` to switch accounts.

Cross-device sign-in requires a new deployment created with Upstash browser login and an automatically created Redis database or one selected by ID. The MCP server itself can use any supported authentication method. The CLI reads routing information from the selected Box, verifies its dashboard URL and checks the database and account binding. This can wake the selected Box. Your Upstash login stays on this computer. The original project, recovery record and MCP client token stay on the deployment computer.

- The browser opens a private link valid for 60 seconds. **Anyone who redeems it first gets your dashboard role.** Keep it out of chat, screenshots and logs. Use `--link` to open it manually. See [team roles and session lifetimes](dashboard.md#sign-in-and-team-access).
- With `--no-open`, `--json` or redirected output, the CLI prints a permanent URL. Opening that URL still requires a session. Run `npx @upstash/mcp-box login` first if the CLI needs a login.
- Box API key and `--dashboard-redis` deployments require the original local deployment record and Redis credentials. Use a separate `MCP_BOX_HOME` for API-key automation if you also sign in to another account.
- Deployments created with 0.3.x or earlier lack account discovery metadata. Use the original CLI version and profile for those dashboards. To enable cross-device access, create a new deployment with a distinct name. It gets new URLs and a separate database. Updating application code alone keeps the old gateway.

## Noninteractive deployment

To give a coding agent the deployment workflow, install the [agent skill](../skills/mcp-box/SKILL.md) with `npx skills add upstash/mcp-box --skill mcp-box --agent claude-code` or use `--agent codex`.

Use `deploy --json` for automation. Redirecting input or output also skips the wizard. Run these commands from the project folder. The preview reads local files without logging in, building or creating resources.

```sh
npx @upstash/mcp-box deploy --dry-run --json
npx @upstash/mcp-box deploy --json
```

The preview's `operation` tells you what the live command will do.

- **`deploy`** creates a Box. A browser login creates a dedicated Redis database by default. Both can incur charges. Check [Redis options](#upstash-login-and-redis) for existing databases and API keys. Check `transport`, `auth`, `missing` and `warnings` before deploying. For runtime values, supply a dedicated `--env-file` or finish private server setup in the dashboard.
- **`redeploy`** updates the one server linked to this folder and checks its owner before uploading. It reuses the original URLs, Redis and remote settings. [Code updates](operations.md#update-server-code) restart the server briefly. The preview uses local records only.

An explicit `--name` always requests a new deployment. An existing name fails safely. With multiple links or setup flags on a linked folder, the CLI stops and lists the candidates. Use `npx @upstash/mcp-box redeploy <name>` for a specific code update or `npx @upstash/mcp-box config <name> --json` to read existing settings. Config entries and standalone commands always create new deployments.

Read JSON from stdout on success and stderr on failure. If registration fails after deployment, the CLI returns the existing deployment on stdout with a nonzero exit code. Check the status before retrying.

| Status                 | What to do                                                                                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connected`            | Share `url` and `docsUrl` with the user. Keep `dashboardUrl` for administrators.                                                                                                         |
| `needs-source`         | Supply a local MCP project path. The noninteractive CLI never generates a sample.                                                                                                        |
| `needs-login`          | Have the user run `npx @upstash/mcp-box login` locally, then retry.                                                                                                                      |
| `needs-restore`        | The linked deployment was removed or its credentials are unavailable. Check the target. Use `action` to restore or `fresh` with a new name for a new deployment. Both can incur charges. |
| `needs-selection`      | Check `deployments` and identify the intended target before updating.                                                                                                                    |
| `needs-configuration`  | Check `missing`. If deployed, use Settings or `config --env-file`. Otherwise fix the inputs before retrying.                                                                             |
| `needs-authentication` | The server is deployed. Have the user complete MCP sign-in through the client or the returned login command.                                                                             |
| `needs-registration`   | Follow `retry` for the existing deployment.                                                                                                                                              |

Use `action` as guidance when present. Leave interactive sign-in and secrets to the user. For other failures, inspect `error`. Clone repositories locally first. Put server arguments after `--`.

```sh
npx @upstash/mcp-box deploy --json --subdir packages/server
npx @upstash/mcp-box deploy ./my-server --json --env-file ./runtime.env
npx @upstash/mcp-box deploy --json --name time -- uvx mcp-server-time
npx @upstash/mcp-box deploy --json --config ./mcp.json --server memory
```

| Input       | How it works                                                                                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Directory   | Archives your working tree, including uncommitted files. Use `--subdir` to change the working directory within the upload.                                                                    |
| Command     | Runs the specified program inside the Box. Your local files, executables, paths, devices and environment do not transfer automatically.                                                       |
| JSON config | Selects one entry under `mcpServers` with `command`, optional `args` and string `env` values. Existing remote URLs are not executable commands. Use literal values or `--env-file` overrides. |

## Detection and overrides

For Node projects, the CLI selects npm, pnpm or Bun from the package’s `packageManager` field or the workspace root’s field. Otherwise it checks the selected directory and then the root for `pnpm-lock.yaml`, `bun.lock`, `bun.lockb` or `package-lock.json`. It defaults to npm. A root `server.json` can identify the server package in a workspace.

Automatic builds reuse the Box’s installed package manager. If the project pins an exact version such as `bun@1.3.11` and the installed version differs, the CLI installs that version privately for the deployment. Bun and pnpm use `--frozen-lockfile` when their lockfile is present. The CLI runs the package’s build script if available and prefers the package binary over the start script.

For Python, see [Python projects](#python-projects). Use `--build` and `--start` for custom repositories. These are shell commands executed inside your Box. A custom build replaces both installation and build, including package manager setup.

Run `npx @upstash/mcp-box deploy ./my-server --dry-run --json` to review the plan. For automatic Node builds, check `packageManager` and any exact `packageManagerVersion` pin. Check `warnings` for skipped `.npmrc` files, local Git submodules, Yarn projects that need a custom build, and conflicting HTTP listener settings. Git submodule contents are excluded. Include required code as regular files or fetch it explicitly in a trusted build. The CLI excludes `.npmrc` because it can contain registry tokens.

The CLI ignores `PATH` in config entries and env files with a warning. Use the Box search path or set a custom path in `--start`.

The CLI reads a single package in `server.json`, recognizes conventional Node transports and checks Python listeners. HTTP arguments, `--path` or `--server-auth` select native HTTP. If detection is inconclusive, scripted deploys default to stdio. Explicit `--transport stdio` or `--transport http` takes precedence. For native HTTP the CLI sets `HOST=127.0.0.1` and `PORT` to the selected port, overriding conflicting config and env-file values. Use `--port` to change the port. The CLI sets `MCP_BOX_ORIGIN` to the public origin. If the server reads another variable, use a line such as `PUBLIC_URL=${MCP_BOX_ORIGIN}` in the file passed to `--env-file`. The supervisor replaces this exact value with the active origin when starting the server. It leaves other variables, partial matches and shell expressions literal.

```sh
npx @upstash/mcp-box deploy ./api --name api --transport http --port 8080 --path /api/mcp \
  --build 'npm ci && npm run build' --start 'node dist/server.js'
```

Use `--runtime` to select an image, `--size` to change capacity, and `--keep-alive` for always-on billing.

Browser support is opt-in. Place `--browser` before `--` to request a browser-enabled Box. The CLI passes server arguments through unchanged. Configure browser startup and connection settings in your server, its arguments or a custom `--start` command. See [troubleshooting](troubleshooting.md) for browser launch options and dependency pins.

## Python projects

Run `npx @upstash/mcp-box deploy --dry-run` in the project directory. The wizard looks for an MCP dependency or import and previews the runtime, entry file and transport. It reads source text locally without importing your code. The Box installs dependencies with uv. Local `.venv` directories stay on your machine.

| Project files                                                  | What runs in the Box                                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `pyproject.toml` with an installable `[project.scripts]` entry | `uv sync --no-dev`, then `uv run --no-sync <script>`                                     |
| `pyproject.toml` and `main.py` or `server.py`                  | `uv sync --no-dev`, then `uv run --no-sync python <file>`                                |
| `requirements.txt` and `server.py` or `main.py`                | Create `.venv`, install the requirements with `uv pip` and run `.venv/bin/python <file>` |

Include `uv.lock` when your project uses it. A declared project script takes priority. If both Python files are present without a declared script, choose a start command in the wizard or supply `--start`. The file must start the server when run. An import-only module needs a launch command. For a project that also has a Node manifest, use `deploy --runtime python` to select Python.

MCP Box recognizes simple `FastMCP` and `MCPServer` calls such as `app.run()` for stdio and `app.run(transport="streamable-http", port=8080)` for HTTP. It uses a literal port when detected and assumes 8000 for a recognized HTTP call with no port. For dynamic settings, custom commands or other paths, specify the listener explicitly.

```sh
npx @upstash/mcp-box deploy --dry-run --start "python server.py"
npx @upstash/mcp-box deploy --dry-run --json --transport http --port 9000 --path /rpc
```

Keep runtime dependencies in the project’s regular dependencies or in `requirements.txt`. For custom dependency managers, supply both `--build` and `--start` to `deploy`.

## Access and secrets

- Deploy code you trust. Installation scripts run in the Box. Only pass credentials the server needs. Keep secrets out of command arguments, which can appear in process listings and logs.
- By default Box protects the URL with a bearer token. The CLI saves it in `~/.mcp-box/<box-id>.json` with mode 0600. Override the directory with `MCP_BOX_HOME`. Claude registration places the bearer header in your private Claude configuration. Treat both locations as secrets.
- Run `npx @upstash/mcp-box token <name>` on the original deployment machine to print the saved bearer token. This command writes the secret directly to stdout and refuses `--json`. Use a private terminal or direct it into a secret manager. Anyone with the token can use the enabled tools.
- Docs are public by default even on a protected server. Use `--no-public-docs` with `deploy` to require dashboard sign-in from the start.
- From a different machine use the same Box account and provide the deployment's URL token through `MCP_BOX_TOKEN`. Box returns a token only on URL creation. Listing deployments does not recover it.
- `--oauth clerk` and `--oauth workos` let the gateway enforce a login for a stdio or native HTTP server. Supply the HTTPS issuer for your application.
- `--server-auth` turns off Box bearer protection and requires a native HTTP server to issue a Bearer challenge. The server validates each client's credentials. Use this only when the server enforces authentication itself.
- `--public` disables Box URL authentication and allows an anonymous server. Only use it when you intend to make the server public. A native server returning a Bearer challenge still triggers authentication detection. These flags are mutually exclusive.
- Review your upload before deployment. The CLI skips symlinks, Git metadata, local dependencies, common credentials (including `.envrc`, `.env-*`, `.git-credentials`, `credentials.json`, `secrets.json`, `service-account.json` and SSH private keys with standard names), `.clerk`, `.workos`, dotenv files and the selected env file. Use regular files for manifests and ignore rules. In a local Git worktree, Git applies its standard exclusions including parent `.gitignore` rules. The CLI also omits tracked files matching those rules. Outside Git it reads `.gitignore` files within the source tree. Use a root `.mcpboxignore` for additional exclusions. Uploads are limited to 100 MiB and 20,000 files. Subdirectory selection still includes the rest of the repository for workspace dependencies.
- Selected config and env-file values are stored in a private `environment.json` file in the Box and passed to the running server. They are available to code running as the Box user. Treat server logs as potentially sensitive.

See [dashboard controls](dashboard.md) and [operations](operations.md).

## Gateway OAuth

Use this mode for an MCP server that works without user login on the private listener. The Box gateway acts as the OAuth resource server. The MCP client signs in directly with your provider. Supply your issuer’s HTTPS origin and the [Redis settings](#upstash-login-and-redis). Only automatic URL registration needs local access to the provider’s management API.

**Decide who can use the tools first.** Every user who can obtain a valid token for the endpoint gets the same enabled tools and server credentials. Check your provider’s sign-up policy. Add `--oauth-org org_…` to require an exact `org_id` claim. The gateway checks the organization in the signed token at request time. Membership changes and revocations may take time to take effect. This mode provides no per-user storage, permissions or quotas. Use server-managed OAuth if the MCP needs a caller’s own credentials.

### Start without a provider application

Run `npx @upstash/mcp-box deploy --oauth clerk` or `npx @upstash/mcp-box deploy --oauth workos` in the project. The wizard checks your login and reads existing applications when needed. A preview skips provider calls entirely. The final approval covers creating the provider resource, the Box and any new Redis database.

- **Clerk** — Choose **Sign in or create a Clerk account**. The [Clerk CLI](https://clerk.com/docs/cli) opens browser login if necessary. Pick an existing app and instance, or create a development app named after the deployment. The wizard derives the issuer with a read-only configuration preview. Review instance-wide changes before accepting them. No SDK is installed in your server. If creation is interrupted, select the app from the list on your next run.
- **WorkOS** — Choose **Create a WorkOS sandbox** for an [unclaimed environment](https://workos.com/auth.md). The CLI saves its API key and claim token under `~/.mcp-box/.workos/` with private file permissions. Keep that directory until you claim the environment. The wizard can also reuse a saved environment. You may need to claim it and enable a client registration method in [Connect → Configuration](https://workos.com/docs/authkit/mcp) before connecting Claude.

To claim a WorkOS environment later, run the following on the same computer. Use `--no-browser` on the second command to get a private link instead. Keep that link confidential. The CLI removes the local claim token once WorkOS confirms the claim.

```sh
npx @upstash/mcp-box workos list
npx @upstash/mcp-box workos claim <client-id>
```

The CLI uses available provider commands or downloads pinned versions into a temporary directory with npm when needed. No global installation is required. A new app or sandbox remains available if a later step fails. Select it during the next run. Removing the Box leaves provider resources intact.

### Existing issuers and scripts

1. In the wizard, choose manual setup to enter a known HTTPS issuer. In scripts, use one of these commands.

   ```sh
   npx @upstash/mcp-box deploy --name memory --oauth clerk --issuer https://your-instance.clerk.accounts.dev --register \
     -- npx -y @modelcontextprotocol/server-memory@2.2.3
   npx @upstash/mcp-box deploy ./api --name api --transport http --path /rpc \
     --oauth workos --issuer https://your-domain.authkit.app --oauth-org org_example --register
   ```

2. Set up your provider before starting the deployment.
   - **Clerk** — For [CLI registration](https://clerk.com/docs/guides/ai/mcp/register-with-cli), run `clerk auth login` and `clerk link` in the source project, or specify `--clerk-app app_…` after login. The default is development. Select production with `--clerk-instance prod` or use an instance ID. The CLI previews changes, checks the issuer, registers the exact URL and verifies the result. The first MCP may need audience claims and Client ID Metadata Documents enabled across the instance. Review these changes before choosing that option in the wizard or passing `--allow-clerk-settings`. With `--oauth-org`, enable Organizations, grant `user:org:read` and select the required organization at consent.
   - **WorkOS** — Use the matching environment’s `WORKOS_API_KEY` locally, enter a key at the masked prompt, or use an active WorkOS CLI profile with an environment API key. Verify the environment yourself. The [resource API](https://workos.com/docs/reference/authkit/oauth-resource) does not identify the issuer. The CLI adds the exact MCP URL as a resource indicator and verifies it without changing the default. In [Connect → Configuration](https://workos.com/docs/authkit/mcp), enable Client ID Metadata Documents or Dynamic Client Registration if your client needs them, or use a pre-registered client. URL registration leaves these settings alone. For organization restrictions, use a [Connect user token](https://workos.com/docs/authkit/connect/token-claims) for the selected organization.
3. Once registration is complete, copy the setup prompt from the dashboard into Claude Code or Codex. Follow the client’s sign-in flow and check the tool list. Use [CLI sign-in](#dashboard-sign-in) for the dashboard. Share the public docs URL with users. Inviting someone to the dashboard grants no MCP access.

For manual setup, omit `--register`. Use the **MCP server** URL including its path. Run `clerk agents mcp configure '<MCP-URL>'` and `clerk agents mcp check '<MCP-URL>'` for Clerk (append `--instance prod` to both for production), or add the URL as a WorkOS resource indicator. `npx @upstash/mcp-box inspect <name>` repeats the manual instructions.

With `--register` the CLI checks local provider access before creating a Box. It verifies the public `401` challenge, protected resource metadata, issuer discovery and signing keys, then initializes the private server and lists tools before writing to the provider. `--dry-run` skips provider access and deployment. In JSON results, `registration` is `registered` or `already-registered` on success. `needs-authentication` means the MCP client still needs to sign in. Check `setup` for any additional client configuration. `npx @upstash/mcp-box test <name> --sleep` checks the public challenge and metadata after a restart. Use a signed-in client to test access.

If provider registration fails after deployment, the CLI exits with a nonzero code and returns `needs-registration`, all three URLs and a `retry` command. The protected Box stays deployed and can incur charges. Run `npx @upstash/mcp-box register <name>` with the same provider access and instance options to retry safely. This also works after manual deployment. When retiring the server, remove its URL from the provider separately.

The gateway validates RS256 JWT access tokens with the configured issuer, expiry and full MCP URL audience. It accepts Clerk OAuth tokens with `typ: at+jwt` and WorkOS Connect user tokens, including older tokens without `typ`. Opaque tokens, session tokens, ID tokens and machine identities are unsupported. The gateway strips client authorization, cookies and query parameters before forwarding MCP requests. Signing keys are cached for up to five minutes. Wake works while the issuer is offline. Requests that need unavailable keys get `503`. Reinitialize MCP sessions after a restart.

## Server-managed OAuth

Run `npx @upstash/mcp-box deploy --server-auth` for a native HTTP server that already handles OAuth. Configure the server to generate public URLs using `MCP_BOX_ORIGIN`. The server must require authentication for initialization and tool access. On deployment and wake the gateway waits for a `401` Bearer challenge before opening either listener. It retries connection errors, timeouts and HTTP 5xx for up to 45 seconds. Anonymous success fails the check immediately.

The CLI verifies [protected resource metadata](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery) at `/.well-known/oauth-protected-resource` or the corresponding path-specific location on the Box. Advertise the full public MCP URL as `resource` when possible. The [MCP SDK resource check](https://github.com/modelcontextprotocol/typescript-sdk/blob/1.32.2/src/shared/auth-utils.ts) also accepts the same origin or a parent path that covers the MCP endpoint. The CLI verifies this metadata before offering MCP sign-in. On another machine using the same Box account, the CLI can read the deployment's auth mode and path from the Box. Creating an owner link still requires the original local deployment record.

### Load tools before connecting an AI client

For server-managed OAuth, the deployment login alone cannot list tools. The wizard offers a separate browser sign-in after deployment. Gateway OAuth can discover tools over the private listener. To skip this step, decline or use `deploy --no-open`. To populate the dashboard later, run `npx @upstash/mcp-box tools <name> --login` on the deployment machine and refresh the dashboard or docs. Use `--no-browser` to print a private sign-in URL on stderr and open it on the same machine.

The CLI acts as an MCP client for one scan. It registers a public OAuth client, checks the browser callback on loopback, completes PKCE and lists all pages without calling tools. It keeps the MCP token in process memory only. The issuer may retain the client registration. Review the permissions and the MCP URL before signing in. Other clients still need their own grants.

The issuer must support dynamic registration, S256 PKCE, loopback redirects and authorization, registration and token endpoints on its own HTTPS origin. For server-managed login, the CLI recognizes the Box origin and `https://clerk.upstash.com`. For another external issuer, verify the issuer independently and provide its exact URL with `--issuer`. If the provider requires pre-registration, list tools in an authorized MCP client and refresh the page.

### Hosting the login on the Box

For an external HTTPS issuer, the client signs in directly with that provider. For an issuer on the Box's own HTTPS origin, the gateway checks OAuth authorization server metadata and falls back to OpenID Connect discovery. The advertised issuer must match the metadata and include authorization and token endpoints. The gateway exposes the discovery document and only the following same-origin endpoints when advertised.

| Metadata field                                                   | Allowed methods |
| ---------------------------------------------------------------- | --------------- |
| `authorization_endpoint`                                         | GET, POST       |
| `token_endpoint`, `registration_endpoint`, `revocation_endpoint` | POST            |
| `jwks_uri`                                                       | GET             |

If authorization redirects to a custom login or consent page on the same server, allow each additional path explicitly. For example, a server that uses both `/login` and `/consent` can run with these options.

```sh
npx @upstash/mcp-box deploy --server-auth --allow-route /login --allow-route /consent
```

**Each extra path becomes public** on the MCP origin for GET and POST. The gateway also forwards OPTIONS for preflight. The server handles authentication, cookies, consent and redirects. Only add paths intended for public access. The gateway never crawls login pages or follows redirects. Add required callbacks and assets individually. Do not expose administrative handlers or alternate MCP endpoints.

Routes use literal paths. Wildcards, query strings in route definitions, encoded paths, dot segments and reserved paths are rejected. Requests can include query parameters. POSTs accept URL-encoded forms and JSON objects without `method` or `jsonrpc` fields. The gateway pins the validated paths separately for each release. Sleep and wake preserve the routes. Redeploying or restarting from Settings discovers them again. Rolling back restores the previous release’s paths. Persist sessions and token state in your server if they must survive sleep.

### Configure the public origin

The Box URL is assigned during deployment. A native HTTP server that builds OAuth metadata from `PUBLIC_URL` can use this line in its project’s `.env` or a dedicated `runtime.env` file. Replace `PUBLIC_URL` with the setting your server reads.

```dotenv
PUBLIC_URL=${MCP_BOX_ORIGIN}
```

Keep `${MCP_BOX_ORIGIN}` literal. The gateway supplies the active origin when starting the server. If the server already reads `MCP_BOX_ORIGIN`, no mapping is needed.

From a local HTTP project with its own OAuth support, preview the configuration before deploying.

```sh
npx @upstash/mcp-box deploy --dry-run --server-auth --env-file ./runtime.env
npx @upstash/mcp-box deploy --server-auth --env-file ./runtime.env
```

Use the deployment name from the CLI with `npx @upstash/mcp-box tools <name> --login`, or list tools in a signed-in MCP client. The dashboard and docs keep the latest complete catalog in Redis. A `needs-authentication` result from `npx @upstash/mcp-box test <name>` means the endpoint challenged the anonymous probe. Test actual tool calls from a signed-in client.

### Compatibility

Use `--server-auth` for servers that host OAuth endpoints on the Box. `--public` does not enable discovery of those endpoints. Static Bearer servers without OAuth metadata, custom discovery locations and flows requiring unsupported paths or request formats are unsupported. Provider-specific client registration, redirect URIs and resource restrictions still apply.
