# Contributing to MCP Box

Use a current Node.js release (minimum 22.13), npm, Git, a POSIX shell, Python 3.10+ and [uv](https://docs.astral.sh/uv/). Run the local checks from the repository root.

```sh
npm ci
npm run check
node dist/cli.js deploy --dry-run --dashboard -- npx -y @modelcontextprotocol/server-memory@2.2.3
```

The checks install dependencies and use local test servers. They need no Upstash credentials and create no Boxes.

## Where to make changes

| Directory         | Contents                                                                         |
| ----------------- | -------------------------------------------------------------------------------- |
| `src/`            | TypeScript CLI, source selection, build plans, startup scripts and Box lifecycle |
| `dashboard/`      | Python gateway and discovery, HTML, CSS and JavaScript served from the Box       |
| `test/`           | CLI and gateway tests, fixtures and live tests                                   |
| `scripts/`        | npm archive verification                                                         |
| `skills/mcp-box/` | Agent instructions distributed with the CLI                                      |
| `docs/`           | Deployment, dashboard, troubleshooting and release guides                        |

## Checks

- `npm run lint` runs TypeScript and Prettier. `npm run lint:python` checks Python with Ruff.
- `npm test` builds the CLI and runs Node tests with local fixtures.
- `npm run test:dashboard` tests the gateway, discovery, policies, disconnect handling and Redis behavior using local services.
- `npm run test:package` builds the npm archive, checks its contents, installs it in a temporary project and exercises the installed binary and dashboard assets.
- `npm run check` runs all of the above. Use `npm run build` to rebuild just the CLI.

## Optional live tests

`npm run test:integration` **creates billable Boxes** using `UPSTASH_BOX_API_KEY`. Run it only against an account you can use for testing. It deploys a config entry, a local HTTP server, a GitHub workspace, a Python command, a dashboard, a native server with a temporary access token and a server with a local OAuth issuer. The last test exercises registration, authorization code exchange with PKCE, refresh, tool discovery and wake-up using test credentials. Each test attempts to remove its own deployment. If interrupted, check the Box console and match the exact test IDs before removing anything. Pull request CI skips this suite.

## Pull requests

Keep server-specific assumptions out of automatic detection. Include a regression test for a behavior change. Update CLI help, docs and the skill where applicable. For UI changes check desktop and mobile layouts, keyboard access, long tool names and empty lists. Use example data in screenshots.

Keep credentials, private URLs, deployment state and generated archives out of Git. Report suspected vulnerabilities [privately](SECURITY.md). Maintainers can follow the [release guide](docs/releasing.md).
