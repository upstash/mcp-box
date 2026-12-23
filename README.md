# MCP Box

Deploy a local MCP server to an HTTPS endpoint with a private dashboard and searchable tool docs. MCP Box supports stdio and Streamable HTTP. The server runs in your Upstash account and wakes on request.

[Deployment guide](docs/deployment.md) · [Dashboard](docs/dashboard.md) · [Operations](docs/operations.md) · [Troubleshooting](docs/troubleshooting.md)

## Deploy

Open a terminal in your MCP project. You'll need Node.js 22.13 or later and npm.

```sh
npx @upstash/mcp-box deploy
```

`npx @upstash/mcp-box` opens the same wizard. Use `npx @upstash/mcp-box deploy ./server` to choose another folder or `npx @upstash/mcp-box deploy --json` for scripts.

**No server yet?** Run the command in an empty folder and choose **Try a sample weather server**. The editable [weather MCP](examples/weather/README.md) uses Open-Meteo’s free non-commercial API without a weather key.

Sign in to Upstash, review the project and the variable names loaded from `.env`, then confirm the deployment. The CLI creates a Box and a dedicated Redis database, prints three URLs and opens your dashboard. If the server needs credentials, add them under **Settings → Environment**.

Only deploy code you trust. It can access the runtime secrets and database. [Box](https://upstash.com/pricing/box) and [Redis](https://upstash.com/pricing/redis) usage can incur charges. Preview locally with `npx @upstash/mcp-box deploy --dry-run`.

![MCP Box dashboard showing tool traffic, latency, rate limits and enabled tools](./docs/assets/dashboard.png)

## Connect

Choose **Copy agent prompt** in the dashboard and paste it into Claude Code, Codex or another coding agent on the deployment machine. Ask it to list the tools. With the weather sample, try “Will I need an umbrella in Istanbul tomorrow?”

- **MCP server** is the URL for clients. It requires a bearer token by default. To share access securely, [retrieve the token locally](docs/deployment.md#access-and-secrets) or [configure OAuth](docs/deployment.md#gateway-oauth). Keep secrets out of chat.
- **Dashboard** is private. With the default setup, run `npx @upstash/mcp-box dashboard` from any computer and sign in to the Upstash account or team that owns the deployment. Manage [team access](docs/dashboard.md#sign-in-and-team-access) in the Upstash Console. Personal deployments use invitations.
- **Docs** shows enabled tools and their inputs. It's public by default. For sensitive tool metadata, deploy with `npx @upstash/mcp-box deploy --no-public-docs` or turn off **Public docs** in Settings.

If two accounts have a server named `weather`, run `npx @upstash/mcp-box dashboard weather` to open the one in your signed-in account. The same rule applies to `docs weather` and `config weather`. Omit the name to use the deployment linked to your project folder.

## Update

Edit your code and run `npx @upstash/mcp-box deploy` again in the same folder. With one linked server, the [update](docs/operations.md#update-server-code) starts immediately and briefly restarts it. Your URLs, dashboard, Redis database and remote settings stay the same. Updates skip the local `.env`.

To change settings without deploying code, use the dashboard or the [management CLI](docs/operations.md#manage-an-existing-server). For example, `npx @upstash/mcp-box config --rate-limit 60` limits the server to 60 tool calls per minute. Agents can inspect the result with `npx @upstash/mcp-box config --json`.

**Updates replace the application folder.** Keep persistent files elsewhere, for example in `/workspace/home/data`. Back them up before removing the Box.

## Remove

```sh
npx @upstash/mcp-box remove <name> --yes
```

This permanently deletes the Box, its files and URLs. Redis and the local [recovery record](docs/operations.md#restore-a-deleted-box) remain. Delete the database separately in the Upstash Console when you no longer need it.

[Noninteractive CLI](docs/deployment.md#noninteractive-deployment) · [Agent skill](skills/mcp-box/SKILL.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
