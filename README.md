# MCP Box

Turn a local MCP server, GitHub repository or stdio command into a remote MCP endpoint on [Upstash Box](https://upstash.com/docs/box/overall/quickstart).

`mcp-box` builds and runs the server in your own Box, protects the URL with a bearer token by default and checks tool discovery. Connect over Streamable HTTP from Claude Code or another MCP client. The next request wakes the Box after it goes to sleep.

[Deployment guide](docs/deployment.md) · [Dashboard](docs/dashboard.md) · [Troubleshooting](docs/troubleshooting.md) · [Contributing](CONTRIBUTING.md)

## Quickstart

You need Node.js 22.13 or later and npm. GitHub deployments also require Git.

```sh
npm install -g @upstash/mcp-box
```

<details>
<summary>Run from a local checkout</summary>

Run `npm ci` and `npm run build` from the repository root. Use `node dist/cli.js` in place of `mcp-box`, or run `npm link` to make the local CLI available in other directories.

</details>

Preview a memory server without an API key or a running Box.

```sh
mcp-box deploy --dry-run --name memory --dashboard -- npx -y @modelcontextprotocol/server-memory@2.2.3
```

[Get a Box API key](https://upstash.com/docs/box/overall/quickstart#1-get-your-api-key) and set `UPSTASH_BOX_API_KEY` in your local environment. Then deploy and list the tools. Live deployments can incur [compute and storage charges](https://upstash.com/pricing/box).

```sh
mcp-box deploy --name memory --dashboard -- npx -y @modelcontextprotocol/server-memory@2.2.3
mcp-box tools memory
```

To use the server in Claude Code, run the following command in your project. Start Claude Code there and open `/mcp` to check the connection.

```sh
mcp-box connect memory --client claude
```

## Deploy your own server

| Source                                   | Command                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| Current directory                        | `mcp-box deploy`                                                                         |
| Local project with environment variables | `mcp-box deploy ./my-server --env-file ./runtime.env`                                    |
| GitHub repository                        | `mcp-box deploy https://github.com/modelcontextprotocol/servers --subdir src/everything` |
| Stdio command                            | `mcp-box deploy --name time -- uvx mcp-server-time`                                      |
| Claude-style config entry                | `mcp-box deploy --config ./mcp.json --server memory`                                     |

`mcp-box deploy` is equivalent to `mcp-box deploy .`. The CLI runs noninteractively. Use `mcp-box deploy --dry-run --json` to inspect a plan in a script. Put CLI flags before `--` and the server command after it.

Only deploy trusted code. Review [file exclusions, private repositories and build overrides](docs/deployment.md) before uploading a working tree. If the server handles its own OAuth login, use [`--server-auth`](docs/deployment.md#server-managed-oauth) and sign in through your MCP client.

## Manage tools

Add `--dashboard` to run a password-protected dashboard in the same Box. The first command prints the URL. The second reveals the dashboard login, so run it in a private terminal.

```sh
mcp-box dashboard memory
mcp-box dashboard memory --credentials
```

![MCP Box dashboard showing example traffic, per-tool rate limits and enabled tools for the memory server](./docs/assets/dashboard.png)

- Disable a tool to hide it from discovery and block direct calls.
- Set a shared rate limit or a separate limit for each tool.
- Review calls, blocked requests, errors and latency under **Activity**.

The [dashboard](docs/dashboard.md) stores settings and history on disk and starts with the server on wake. To use [optional Redis counters](docs/dashboard.md#optional-redis-counters), [get the Redis REST URL and token](https://upstash.com/docs/redis/features/restapi#get-started) and add `--dashboard-redis` when deploying.

## Use the agent skill

The [MCP Box skill](skills/mcp-box/SKILL.md) helps an agent preview deployments, test connections and troubleshoot failures. Install the CLI first, then run the [Skills CLI](https://github.com/vercel-labs/skills) in your project.

```sh
npx skills add upstash/mcp-box --skill mcp-box --agent claude-code
```

For Codex, use `--agent codex`. For a local checkout, replace `upstash/mcp-box` with its absolute path. Try asking “Use the mcp-box skill to preview a deployment of this project with a dashboard. Stop before creating a Box.”

## Troubleshooting

Start with the [troubleshooting guide](docs/troubleshooting.md) for startup errors, dependency versions, custom commands and browser compatibility. See [operations](docs/operations.md) for logs, sleep tests and [Box diagnostics with the Upstash MCP server](docs/operations.md#diagnose-a-box-with-the-upstash-mcp-server).

## Clean up

If you connected the example to Claude Code, remove it from the same project. The second command permanently deletes the Box, its files and its URLs.

```sh
claude mcp remove memory --scope local
mcp-box remove memory --yes
```

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
