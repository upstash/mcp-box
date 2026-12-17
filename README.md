# MCP Box

Deploy an MCP server to your own [Upstash Box](https://upstash.com/docs/box/overall/quickstart) and connect to it over Streamable HTTP. The CLI builds the server, protects its URL with a bearer token and checks tool discovery. A request wakes a sleeping Box.

Use a local project, GitHub repository, stdio command or Claude-style config. The CLI is noninteractive. The optional dashboard runs in the same Box. You only need a Box account and the credentials your server requires.

## Quickstart

Use Node.js 22.13 or later and npm. GitHub sources also require Git.

```sh
npm install -g @upstash/mcp-box
mcp-box deploy --dry-run --name memory --dashboard -- npx -y @modelcontextprotocol/server-memory@2.2.3
```

The preview works without a key. For a live deployment, set `UPSTASH_BOX_API_KEY` in your environment. Deployments may incur [compute and storage charges](https://upstash.com/pricing/box).

```sh
mcp-box deploy --name memory --dashboard -- npx -y @modelcontextprotocol/server-memory@2.2.3
mcp-box tools memory
mcp-box connect memory --client claude
```

Start Claude Code in the same project and open `/mcp`. The registration uses local scope by default. To check a fresh connection after pausing this example, run `mcp-box test memory --sleep`. Pausing interrupts active work.

To try an unpublished checkout, run `npm ci`, `npm run build` and `npm link` in the repository first.

## Deploy your own server

Run `mcp-box deploy` in your project root. It works exactly like `mcp-box deploy .`. Each example below is a separate deployment.

```sh
mcp-box deploy
mcp-box deploy ./my-server --env-file ./runtime.env
mcp-box deploy https://github.com/modelcontextprotocol/servers --subdir src/everything
mcp-box deploy --config ./mcp.json --server memory
mcp-box deploy --name time -- uvx mcp-server-time
```

Use `--dry-run --json` to preview the source, runtime, build and warnings. Place CLI flags before `--`. Only deploy trusted code. Review [file exclusions, private repositories, build overrides and authentication](docs/deployment.md) before uploading a working tree.

## Manage tools

Add `--dashboard` when deploying. Run `mcp-box dashboard memory` to get the dashboard URL. Use `mcp-box dashboard memory --credentials` in a private terminal for the generated login. The dashboard password and MCP bearer token are separate.

![MCP Box dashboard showing example traffic, per-tool rate limits and enabled tools for the memory server](https://raw.githubusercontent.com/upstash/mcp-box/main/docs/assets/dashboard.png)

Disable a tool to hide it from discovery and block direct calls. Set server and per-tool limits or inspect calls under **Activity**. The [dashboard](docs/dashboard.md) stores settings and history on disk and starts with the server on wake. Redis counters are optional. Use [`--server-auth --dashboard`](docs/deployment.md#server-managed-oauth) for HTTP servers that host their own OAuth endpoints or use an external provider. Users sign in through their MCP client. For a custom login page on the server, add its exact path with `--allow-route /login`. The dashboard learns the tools that each authenticated client lists.

## Use the agent skill

The [MCP Box skill](skills/mcp-box/SKILL.md) helps an agent plan a deployment, test the endpoint and troubleshoot failures. Install the CLI first. From the project where you want to use the skill, run the [Skills CLI](https://github.com/vercel-labs/skills).

```sh
npx skills add upstash/mcp-box --skill mcp-box --agent claude-code
```

For Codex, use `--agent codex`. For a local checkout, replace `upstash/mcp-box` with its absolute path. Try asking “Use the mcp-box skill to inspect this project and preview a deployment with a dashboard. Stop before creating a Box.”

## Debug with the Upstash MCP server

For deeper Box diagnostics, optionally connect Claude Code to the [Upstash MCP server](https://github.com/upstash/upstash-mcp-server). This is a separate management connection. The `features=box` filter shows Box tools. Choose the account and permissions carefully when [signing in](https://upstash.com/docs/agent-resources/mcp).

```sh
claude mcp add --scope user --transport http upstash 'https://mcp.upstash.com/mcp?features=box'
mcp-box inspect memory --json
```

Use the returned `id` in a prompt like “Check the status, memory usage and init command for Box <id>. Explain why it may be failing on wake. Keep the investigation read-only and omit secrets.”

See [operations](docs/operations.md) for logs, safe startup changes, sleep tests and automation.

## Clean up

Remove the example from Claude Code in the same project, then permanently delete its Box, files and URLs.

```sh
claude mcp remove memory --scope local
mcp-box remove memory --yes
```

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
