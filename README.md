# @upstash/mcp-box

Run an MCP server from GitHub, your computer, or an existing stdio command in **your own Upstash Box**. The CLI builds it, registers its startup command, protects the public URL, and tests MCP discovery. Everything runs on your machine and the Box you create. There is no separate control service, AI key, or hosted dashboard.

## Try it from source

Use Node.js 22.13+ and Git. Set `UPSTASH_BOX_API_KEY` in your shell or CI secret store. A dry run works without a key. A live deployment uses your Upstash account and may incur [compute and storage charges](https://upstash.com/pricing/box).

```sh
npm ci
npm run build
node dist/cli.js deploy --dry-run --name memory -- npx -y @modelcontextprotocol/server-memory@2.2.3
node dist/cli.js deploy --name memory -- npx -y @modelcontextprotocol/server-memory@2.2.3
node dist/cli.js tools memory
node dist/cli.js test memory --sleep
node dist/cli.js connect memory --client claude
```

The last command adds the authenticated endpoint to Claude Code in the current project. Start a new Claude Code session in the same directory and open `/mcp`. To make the CLI executable available locally, run `npm link` after building. The examples below use the installed `mcp-box` command.

## Deploy

Choose one input per deployment. Place CLI options before `--`. Everything that follows is the remote process and its arguments.

```sh
mcp-box deploy https://github.com/microsoft/playwright-mcp --name playwright
mcp-box deploy https://github.com/upstash/context7 --subdir packages/mcp
mcp-box deploy ./my-server --env-file ./runtime.env
mcp-box deploy --name time -- uvx mcp-server-time
mcp-box deploy --config ./mcp.json --server memory
```

| Input | How it works |
| --- | --- |
| GitHub repository | Uses local Git to fetch the repository into a temporary directory. Pass `--ref` to pin a commit, tag or branch. Private repositories need working non-interactive HTTPS credentials on this machine. Git history and Git credentials stay local. |
| Directory | Archives your working tree, including uncommitted files. Use `--subdir` to change the working directory within the upload. |
| Command | Runs the specified program inside the Box. Your local files, executables, paths, devices and environment do not transfer automatically. |
| JSON config | Selects one entry under `mcpServers` with `command`, optional `args` and string `env` values. Existing remote URLs are not executable commands. Use literal values or `--env-file` overrides. |

### Detection and overrides

For Node projects, the CLI uses npm or pnpm, honors lockfiles, runs a build script when available and prefers the package binary over the start script. A root `server.json` can identify an npm workspace. Python projects with a `[project.scripts]` entry use uv. Use `--build` and `--start` for custom repositories. These are shell commands executed inside your Box. A custom build replaces both install and build.

The default transport is stdio. An explicit HTTP transport argument or `--path` selects native HTTP in auto mode. Explicit `--transport stdio` or `--transport http` takes precedence. Native HTTP servers must bind to `0.0.0.0` on the selected port. They receive `PORT`, `HOST` and `MCP_BOX_ORIGIN`. The CLI cannot infer every framework's flags or OAuth settings.

```sh
mcp-box deploy ./api --name api --transport http --port 8080 --path /api/mcp \
  --build 'npm ci && npm run build' --start 'node dist/server.js'
```

Use `--runtime` to select an image, `--size` to change capacity, and `--keep-alive` for always-on billing. Playwright MCP and Chrome DevTools MCP automatically request a browser when recognized. Their default launch scripts start Box-managed Chromium and use loopback CDP. Custom start commands must configure their own connection. Use `--browser` to provision the browser image explicitly.

### What survives sleep

Each deployment owns one labeled Box. The app lives in `/workspace/home/app`. Scripts and metadata live in `/workspace/home/.mcp-box`. The init command is `exec sh /workspace/home/.mcp-box/start.sh`. It runs on resume. For stdio the script starts [mcp-proxy](https://github.com/sparfenyuk/mcp-proxy) in stateless mode and launches the server as a subprocess. The gateway, build output and package caches stay on disk. Pin package versions for repeatable deployments.

A [Box public URL](https://upstash.com/docs/box/overall/preview) wakes a paused Box on request. Files survive a restart. In-memory sessions, browser tabs and in-flight work may be lost. The sleep test checks a fresh MCP connection and tool discovery. A successful listing does not guarantee that every tool has working provider credentials.

## Manage a deployment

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

To clean up the quickstart, remove the client entry from the same project, then delete the Box. Deletion permanently removes the deployment's files and URL.

```sh
claude mcp remove memory --scope local
mcp-box remove memory --yes
```

All operations are non-interactive. Use `--json` for one JSON result on stdout or a JSON error on stderr. Follow mode emits a record per update. Exit codes are 0 for success, 1 for an operational or validation error, and 2 for CLI syntax errors.

## Access and secrets

- Deploy code you trust. Installation scripts run in the Box. Only pass credentials the server needs. Keep secrets out of command arguments, which can appear in process listings and logs.
- By default Box protects the URL with a bearer token. The CLI saves it in `~/.mcp-box/<box-id>.json` with mode 0600. Override the directory with `MCP_BOX_HOME`. Claude registration places the bearer header in your private Claude configuration. Treat both locations as secrets.
- From a different machine use the same Box account and provide the deployment's URL token through `MCP_BOX_TOKEN`. Box returns a token only on URL creation. Listing deployments does not recover it.
- `--public` disables Box URL authentication and lets anyone reach the service. Reserve this for intentionally public servers or native servers that authenticate requests themselves. A native HTTP bearer challenge is reported as `needs-authentication`. Finish OAuth inside the client. The CLI does not manage provider OAuth tokens.
- Review your upload before deployment. The CLI skips symlinks, Git metadata, local dependencies, common credentials, dotenv files, and the selected env file. Local sources honor .gitignore rules. Use a root `.mcpboxignore` for additional exclusions. Uploads are limited to 100 MiB and 20,000 files. Subdirectory selection still includes the rest of the repository for workspace dependencies.
- Selected config and env-file values are stored in a private startup file in the Box and passed to the running server. They are available to code running as the Box user. Treat server logs as potentially sensitive.

## Development

```sh
npm test
npm run lint
npm pack
```

`npm run test:integration` uses your Box key to create real temporary deployments and exercise authenticated HTTP, disk persistence, browser navigation and Python tools. The suite deletes its own test Boxes. Check the Box console if a test run is interrupted.

MIT licensed.
