# Troubleshooting MCP Box

## Sign-in and Redis

The wizard uses Upstash OAuth for both Box and Redis. To check the saved browser login with `npx @upstash/mcp-box whoami`, unset `UPSTASH_BOX_API_KEY` first. Named `dashboard`, `docs` and `config` commands prefer your Upstash login even when a Box API key is set. Run `npx @upstash/mcp-box login --no-browser` to open the link manually on the same machine. Verify the account or team has write access and can read the dedicated database's credentials. See [Upstash login and Redis](deployment.md#upstash-login-and-redis) for CI instructions.

For a code change, run `npx @upstash/mcp-box deploy` from the linked project folder. With a single link, the update starts immediately and reuses the dedicated database and URLs. The Box restarts briefly. Keep persistent files outside the project directory.

If a Redis name is taken, the CLI tries once with a unique suffix. Check the Upstash Console for unused databases from earlier attempts. If you reach the database limit, use `npx @upstash/mcp-box deploy --redis-db <id>` with an empty dedicated database with eviction disabled, or review your account limits.

If failed deployment cleanup leaves a database behind, reuse its ID with `--redis-db` only if the database is empty. A temporary reservation can last up to 15 minutes. Uncommitted policies and staged tool scans expire after 30 minutes. Preserve existing data and choose a fresh database when needed. An unavailable policy after wake blocks tool calls until Redis recovers. Restore deleted policy data from a trusted backup or create a new deployment. A restart never resets a missing policy to allow all tools.

## The dashboard says setup is required

Open **Settings → Environment** as the personal owner or an Upstash team Owner, Admin or Dev. Supply missing server credentials, then choose **Save & restart**. For `@upstash/mcp-server`, enter your Upstash email and a dedicated [Developer API key](https://console.upstash.com/account/api). The Upstash sign-in used to create Box and Redis stays local. For other projects, check their documentation for settings absent from `server.json`.

To check which settings are missing from a linked project, run `npx @upstash/mcp-box config --json`. To supply them from a private file, use `npx @upstash/mcp-box config --env-file /private/server.env`. This merges runtime variables and restarts the MCP process.

If the server exits, open **Settings → Logs & restart**. Use `npx @upstash/mcp-box logs <name>` locally for full output. Fix the values and restart the existing server. For source changes, [update the linked server](operations.md#update-server-code). A different build command requires a new deployment.

## The dashboard asks me to sign in

Run `npx @upstash/mcp-box dashboard` from a terminal. On a new computer, sign in to the Upstash account or team that owns the Box and its Redis database. If your server is missing, run `npx @upstash/mcp-box login` to select the right account, then try `npx @upstash/mcp-box dashboard <name>`. Team sessions expire after 15 minutes. If Upstash withholds Redis write credentials, check access to that database and its **Protect Credentials** setting with your account administrator. For deployments that use Box API keys or manual Redis credentials, use the original CLI profile. For a gateway installed before account discovery, use the original CLI version and profile or create a new deployment. See [dashboard sign-in](deployment.md#dashboard-sign-in).

On a deployment with local invitations, the owner can choose **New link** next to the member in **Team** or run `npx @upstash/mcp-box config --renew-invite Alex` with the member’s exact label. This revokes prior access and produces a new single-use link.

## Two accounts have a deployment with the same name

Run `npx @upstash/mcp-box login` and select the account or team you intend to manage. Then use the name explicitly, for example `npx @upstash/mcp-box dashboard weather` or `npx @upstash/mcp-box config weather --json`. If that account has no match or several matches, check the Boxes in the Console. Keep the same name when making and verifying a change.

Omitting the name in a linked project keeps its original Box. Switching accounts leaves that link in place. A mismatched Box ID stops the update.

## Find the first error

If the wizard opens Settings, correct the configuration there. If deployment fails instead, save the CLI error before retrying. The CLI tries to collect the logs and delete the failed Box. With `--json`, the same message appears in the `error` field on stderr.

- **Earlier startup output** shows a likely cause when the CLI detects an error before the final log excerpt. Start here if the last message only says `Connection closed` or `MCP server exited during startup`.
- **Server log** shows up to 20 recent lines. In large logs, the CLI samples the beginning and end of the current file. It can miss an error in the middle.
- **Cleanup failed** or **Could not confirm cleanup** means the Box may still exist. Check `npx @upstash/mcp-box list` and match the exact Box ID or attempt label before deleting anything.

Treat logs as sensitive. Review them privately and remove secrets, private URLs and account details before sharing. Redaction is best effort.

For a deployment that still exists, replace `memory` with its name and run these checks.

```sh
npx @upstash/mcp-box inspect memory
npx @upstash/mcp-box logs memory --lines 50
npx @upstash/mcp-box test memory
```

Log reads and tests can wake a sleeping Box. To test a full restart on a disposable deployment, use `npx @upstash/mcp-box test memory --sleep`. Pausing interrupts active work.

## Fix dependency errors

Pin the server version first. If the same command fails locally, check its dependencies before changing the Box settings. These workarounds apply to the specific upstream versions shown. Recheck the pins when upgrading. The examples use `--dry-run`. Remove it to deploy. The wizard creates dedicated Redis by default. See [Redis options](deployment.md#upstash-login-and-redis) to use an existing empty database.

### SQLite reports a missing `list_resources` method

With `mcp-server-sqlite@2025.4.25`, an incompatible Python MCP SDK caused `AttributeError: 'Server' object has no attribute 'list_resources'`. Use [uvx’s `--with` option](https://docs.astral.sh/uv/guides/tools/#commands-with-plugins) to constrain the SDK for this command.

```sh
npx @upstash/mcp-box deploy --dry-run --name books -- \
  uvx --with 'mcp<2' mcp-server-sqlite@2025.4.25 --db-path /workspace/home/books.sqlite
```

The database path is inside the Box. To bring an existing database, include a safe copy in a local source directory and use a custom start command.

### MarkItDown reports unsatisfiable requirements

With `markitdown-mcp@0.0.1a9`, the resolver needed a specific [prerelease](https://docs.astral.sh/uv/concepts/resolution/#pre-release-handling) of `azure-ai-contentunderstanding`. Pin that dependency explicitly. Run the command below from a directory containing only the files you want to upload.

```sh
npx @upstash/mcp-box deploy . --dry-run --name converter --runtime python \
  --build 'uvx --with azure-ai-contentunderstanding==1.2.0b3 markitdown-mcp@0.0.1a9 --help' \
  --start 'exec uvx --with azure-ai-contentunderstanding==1.2.0b3 markitdown-mcp@0.0.1a9'
```

The build runs the server’s `--help` command once, so dependency failures appear during installation. The start command uses the same versions on every wake. Only use this pattern if the server’s help command exits without starting a listener.

## OAuth discovery points to a different host

If `resource_metadata` fails validation after the server starts, check which variable the server uses for its public origin. The internal listener may correctly show `localhost:3000` even when OAuth advertises the wrong host. Set the server’s origin variable to the literal `${MCP_BOX_ORIGIN}` in your project’s `.env` or an explicit `--env-file`. The CLI resolves this value after the Box gets its URL. Keep the issuer and API base URL pointed at the intended services.

See the [public origin example](deployment.md#configure-the-public-origin). The wizard sends the settings at runtime. The file itself stays outside the source archive, so a startup log about a missing optional `.env` can be normal.

## Check a custom HTTP server

If the port never opens, check the startup command and listener. If the port opens but discovery returns 404, check `--path`. For example, a Node project with a lockfile and an MCP endpoint at `/api/mcp` can use the following command.

```sh
npx @upstash/mcp-box deploy ./my-server --dry-run --transport http --port 8080 --path /api/mcp \
  --build 'npm ci && npm run build' --start 'exec node dist/server.js'
```

Remove `--dry-run` to deploy. The server should read `HOST` and `PORT` or bind to `127.0.0.1:8080` itself. A custom `--build` replaces automatic installation and compilation. The CLI passes arguments after `--` directly to a command. Use `--build` and `--start` with a local source directory.

## Browser tools appear but navigation fails

After listing tools, open a trusted page and check its snapshot. Place `--browser` before `--` to provision Chromium. Configure the MCP server’s browser executable and launch options after `--`. This preview checks the deployment plan only.

```sh
npx @upstash/mcp-box deploy --dry-run --name browser --browser -- \
  npx -y @playwright/mcp@0.0.87 --headless --isolated --executable-path /usr/bin/chromium
```

When we deployed this Playwright version without `--dry-run`, the test Box listed tools but reported `Chromium sandboxing failed` on the first navigation. Prefer a browser configuration that supports sandboxing. In a disposable Box with no credentials, appending `--no-sandbox` to the Playwright command let the test open a trusted page. **This disables Chromium’s process sandbox.** Avoid that workaround for untrusted pages or sensitive sessions. Review the [Playwright security guidance](https://playwright.dev/docs/docker#crawling-and-scraping).

## The client needs authentication

For `--oauth clerk` or `--oauth workos`, run `npx @upstash/mcp-box inspect <name>` and compare the registered URL and token audience with the entire MCP URL including its path. If deployment returns `needs-registration`, the protected Box still exists. Verify the local Clerk app and instance or the WorkOS environment key, then use the printed retry command or `npx @upstash/mcp-box register <name>`. After changes, reconnect and authorize again. Never paste tokens into issue reports.

If WorkOS has the URL but the client cannot start login, review **Connect → Configuration**. A new client needs a supported registration method such as Client ID Metadata Documents or Dynamic Client Registration, or you must supply a pre-registered client. Check that the key used to register the URL belongs to the same environment as the issuer.

- A `401` before sign-in starts discovery. Repeated `401` responses can indicate an expired token, the wrong issuer or audience, or an unsupported token type. Use JWT access tokens.
- An organization `403` means the token lacks the required `org_id`. With Clerk, grant `user:org:read`. Select the required organization during sign-in.
- A `503` during token verification can mean the signing keys are unavailable. Check issuer availability and retry after the indicated delay. Dashboard sign-in remains independent.

See [gateway OAuth setup](deployment.md#gateway-oauth) for the provider settings.

Keep the default Box bearer protection for ordinary servers. Paste the setup prompt from the dashboard into Claude Code or Codex on the computer where you deployed. For a server that enforces its own OAuth login, use `--server-auth`. If an OAuth server’s tools or docs are empty, run `npx @upstash/mcp-box tools <name> --login`, approve access in your browser and reload the page. Your Upstash deployment session cannot authorize MCP calls. For issuers without dynamic registration or loopback callbacks, list tools in a signed-in MCP client and reload. Static Bearer servers without OAuth metadata are unsupported.

See [server-managed OAuth](deployment.md#server-managed-oauth) for discovery, custom login paths and public origin configuration.
