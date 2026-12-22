# Contributing to MCP Box

Use a current Node.js release (minimum 22.13), npm, Git, a POSIX shell, Python 3.10+ and [uv](https://docs.astral.sh/uv/). Run the local checks from the repository root.

```sh
npm ci
npm run check
node dist/cli.js deploy --dry-run -- npx -y @modelcontextprotocol/server-memory@2.2.3
```

The checks install dependencies and use local test servers. They need no Upstash credentials and create no Boxes.

## Where to make changes

| Directory           | Contents                                                                         |
| ------------------- | -------------------------------------------------------------------------------- |
| `src/`              | TypeScript CLI, source selection, build plans, startup scripts and Box lifecycle |
| `dashboard/`        | Python gateway and discovery, HTML, CSS and JavaScript served from the Box       |
| `test/`             | CLI and gateway tests, fixtures and live tests                                   |
| `scripts/`          | Package verification and local dashboard preview                                 |
| `redis/`            | Redis scripts for committing a deployment or rolling back a failed setup         |
| `skills/mcp-box/`   | Agent instructions distributed with the CLI                                      |
| `examples/weather/` | Editable sample MCP offered in an empty directory                                |
| `docs/`             | Deployment, dashboard, troubleshooting and release guides                        |

## Checks

- `npm run lint` runs TypeScript and Prettier. `npm run lint:python` checks Python with Ruff.
- `npm test` builds the CLI and runs Node tests with local fixtures.
- `npm run test:dashboard` tests the gateway, discovery, policies, disconnect handling and Redis behavior using local services. Run `npm run build` first to include the CLI-to-dashboard tests. These exercise the local gateway with simulated Box and Redis infrastructure.
- `npm run test:package` builds the npm archive, checks its contents and installs it into a temporary project. It verifies the installed CLI, dashboard assets, documented commands and flags, relative links and screenshot files.
- `npm run check` runs all of the above. Use `npm run build` to rebuild just the CLI.

## Browser checks

Run `npm run preview:dashboard` to start a loopback preview using the browser test data. Open the URL printed in the terminal. Tool switches, limits and team changes last until you stop the preview with Ctrl+C. Invitations are simulated. Use sample data only. No account, Upstash services or real MCP endpoints are involved.

Run `npx playwright install chromium` once and then `npm run test:browser` to check the dashboard in headless Chromium. The browser suite uses local assets and fixture responses. Set `DASHBOARD_SHOTS` to an output directory to capture the example screens for review.

## Optional live tests

`npm run test:integration` **creates billable Boxes** using `UPSTASH_BOX_API_KEY` and writes to an empty, disposable test database with eviction disabled using `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. The suite issues single-use links through the CLI and checks cookie sessions and replay rejection. Each trial cleans up keys in its own Redis namespace after removing the test Box. An interruption can leave keys behind. Run it only against an account you can use for testing. It deploys a config entry, a local HTTP server, a local workspace, a Python command, a dashboard, a native server with a temporary access token and a server with a local OAuth issuer. The last test exercises registration, authorization code exchange with PKCE, refresh, tool discovery and wake-up using test credentials. Each test attempts to remove its own deployment. If interrupted, check the Box console and match the exact test IDs before removing anything. Pull request CI skips this suite.

## Pull requests

Keep server-specific assumptions out of automatic detection. Include a regression test for a behavior change. Update CLI help, docs and the skill where applicable. For UI changes check desktop and mobile layouts, keyboard access, long tool names and empty lists. Use example data in screenshots.

Keep credentials, private URLs, deployment state and generated archives out of Git. Report suspected vulnerabilities [privately](SECURITY.md). Maintainers can follow the [release guide](docs/releasing.md).
