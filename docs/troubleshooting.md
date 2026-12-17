# Troubleshooting MCP Box

## Find the first error

If startup or tool discovery fails, save the CLI error before retrying. The CLI tries to collect the logs and delete the failed Box. With `--json`, the same message appears in the `error` field on stderr.

- **Earlier startup output** shows a likely cause when the CLI detects an error before the final log excerpt. Start here if the last message only says `Connection closed` or `MCP server exited during startup`.
- **Server log** shows up to 20 recent lines. In large logs, the CLI samples the beginning and end of the current file. It can miss an error in the middle.
- **Cleanup failed** or **Could not confirm cleanup** means the Box may still exist. Check `mcp-box list` and match the exact Box ID or attempt label before deleting anything.

Treat logs as sensitive. Review them privately and remove secrets, private URLs and account details before sharing. Redaction is best effort.

For a deployment that still exists, replace `memory` with its name and run these checks.

```sh
mcp-box inspect memory
mcp-box logs memory --lines 50
mcp-box test memory
```

Log reads and tests can wake a sleeping Box. To test a full restart on a disposable deployment, use `mcp-box test memory --sleep`. Pausing interrupts active work.

## Fix dependency errors

Pin the server version first. If the same command fails locally, check its dependencies before changing the Box settings. These examples cover specific versions tested with MCP Box 0.1.0. Recheck the pins when upgrading.

### SQLite reports a missing `list_resources` method

With `mcp-server-sqlite@2025.4.25`, an incompatible Python MCP SDK caused `AttributeError: 'Server' object has no attribute 'list_resources'`. Use [uvx’s `--with` option](https://docs.astral.sh/uv/guides/tools/#commands-with-plugins) to constrain the SDK for this command.

```sh
mcp-box deploy --name books --dashboard -- \
  uvx --with 'mcp<2' mcp-server-sqlite@2025.4.25 --db-path /workspace/home/app/books.sqlite
```

The database path is inside the Box. To bring an existing database, include a safe copy in a local source directory and use a custom start command.

### MarkItDown reports unsatisfiable requirements

With `markitdown-mcp@0.0.1a9`, the resolver needed a specific [prerelease](https://docs.astral.sh/uv/concepts/resolution/#pre-release-handling) of `azure-ai-contentunderstanding`. Pin that dependency explicitly. Run the command below from a directory containing only the files you want to upload.

```sh
mcp-box deploy . --name converter --runtime python --dashboard \
  --build 'uvx --with azure-ai-contentunderstanding==1.2.0b3 markitdown-mcp@0.0.1a9 --help' \
  --start 'exec uvx --with azure-ai-contentunderstanding==1.2.0b3 markitdown-mcp@0.0.1a9'
```

The build runs the server’s `--help` command once, so dependency failures appear during installation. The start command uses the same versions on every wake. Only use this pattern if the server’s help command exits without starting a listener.

## Check a custom HTTP server

If the port never opens, check the startup command and listener. If the port opens but discovery returns 404, check `--path`. For example, a Node project with a lockfile and an MCP endpoint at `/api/mcp` can use the following command.

```sh
mcp-box deploy ./my-server --dry-run --transport http --port 8080 --path /api/mcp \
  --build 'npm ci && npm run build' --start 'exec node dist/server.js'
```

Check the preview, then remove `--dry-run` to deploy. The server should read `HOST` and `PORT` or bind to `0.0.0.0:8080` itself. A custom `--build` replaces automatic installation and compilation. The CLI passes arguments after `--` directly to a command. Use `--build` and `--start` with a source directory or repository.

## Browser tools appear but navigation fails

After listing tools, open a trusted page and check its snapshot. Place `--browser` before `--` to provision Chromium. Configure the MCP server’s browser executable and launch options after `--`. This preview checks the deployment plan only.

```sh
mcp-box deploy --dry-run --name browser --browser --dashboard -- \
  npx -y @playwright/mcp@0.0.87 --headless --isolated --executable-path /usr/bin/chromium
```

When we deployed this Playwright version without `--dry-run`, the test Box listed tools but reported `Chromium sandboxing failed` on the first navigation. Prefer a browser configuration that supports sandboxing. In a disposable Box with no credentials, appending `--no-sandbox` to the Playwright command let the test open a trusted page. **This disables Chromium’s process sandbox.** Avoid that workaround for untrusted pages or sensitive sessions. Review the [Playwright security guidance](https://playwright.dev/docs/docker#crawling-and-scraping).

## The client needs authentication

Keep the default Box bearer protection for ordinary servers. Register the deployment with `mcp-box connect memory --client claude` from the project where you run Claude Code. For a server that enforces its own OAuth login, use `--server-auth` and sign in from the client. The dashboard learns tools when that client lists them. A static Bearer server without OAuth metadata requires deploying without `--dashboard`.

See [server-managed OAuth](https://github.com/upstash/mcp-box/blob/main/docs/deployment.md#server-managed-oauth) for discovery, custom login paths and a complete Upstash example.
