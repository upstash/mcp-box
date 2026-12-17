# Deploy a server

Run `mcp-box deploy` from a project directory to deploy the current directory. It is equivalent to `mcp-box deploy .`. A different source, a command or a config entry replaces this default. Use `--dry-run` first to check the name, file count, runtime and warnings without creating a Box.

Place CLI options before `--`. Everything that follows is the remote process and its arguments.

```sh
mcp-box deploy --dry-run
mcp-box deploy --dashboard
mcp-box deploy https://github.com/modelcontextprotocol/servers --subdir src/everything --name everything
mcp-box deploy https://github.com/upstash/context7 --subdir packages/mcp
mcp-box deploy ./my-server --env-file ./runtime.env
mcp-box deploy --name time -- uvx mcp-server-time
mcp-box deploy --config ./mcp.json --server memory
```

| Input             | How it works                                                                                                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub repository | Uses local Git to fetch the repository into a temporary directory. Pass `--ref` to pin a commit, tag or branch. Private repositories need working non-interactive HTTPS credentials on this machine. Git history and Git credentials stay local. |
| Directory         | Archives your working tree, including uncommitted files. Use `--subdir` to change the working directory within the upload.                                                                                                                       |
| Command           | Runs the specified program inside the Box. Your local files, executables, paths, devices and environment do not transfer automatically.                                                                                                          |
| JSON config       | Selects one entry under `mcpServers` with `command`, optional `args` and string `env` values. Existing remote URLs are not executable commands. Use literal values or `--env-file` overrides.                                                    |

## Detection and overrides

For Node projects, the CLI selects npm, pnpm or Bun from the package’s `packageManager` field or the workspace root’s field. Otherwise it checks the selected directory and then the root for `pnpm-lock.yaml`, `bun.lock`, `bun.lockb` or `package-lock.json`. It defaults to npm. A root `server.json` can identify the server package in a workspace.

Automatic builds reuse the Box’s installed package manager. If the project pins an exact version such as `bun@1.3.11` and the installed version differs, the CLI installs that version privately for the deployment. Bun and pnpm use `--frozen-lockfile` when their lockfile is present. The CLI runs the package’s build script if available and prefers the package binary over the start script.

Python projects with a `[project.scripts]` entry use uv. Use `--build` and `--start` for custom repositories. These are shell commands executed inside your Box. A custom build replaces both installation and build, including package manager setup.

Run `mcp-box deploy ./my-server --dry-run --json` to review the plan. For automatic Node builds, check `packageManager` and any exact `packageManagerVersion` pin. Check `warnings` for skipped `.npmrc` files, local Git submodules, Yarn projects that need a custom build, and conflicting HTTP listener settings. Git submodule contents are excluded. Include required code as regular files or fetch it explicitly in a trusted build. The CLI excludes `.npmrc` because it can contain registry tokens.

The CLI ignores `PATH` in config entries and env files with a warning. Use the Box search path or set a custom path in `--start`.

The default transport is stdio. An HTTP transport argument, `--path` or `--server-auth` selects native HTTP in auto mode. Explicit `--transport stdio` or `--transport http` takes precedence. For native HTTP the CLI sets `HOST=0.0.0.0` and `PORT` to the selected port (default 3000), overriding conflicting config and env-file values. Use `--port` to change the port. The CLI sets `MCP_BOX_ORIGIN` to the public origin. Match any server-specific flags to these settings.

```sh
mcp-box deploy ./api --name api --transport http --port 8080 --path /api/mcp \
  --build 'npm ci && npm run build' --start 'node dist/server.js'
```

Use `--runtime` to select an image, `--size` to change capacity, and `--keep-alive` for always-on billing.

Browser support is opt-in. Place `--browser` before `--` to request a browser-enabled Box. The CLI passes server arguments through unchanged. Configure browser startup and connection settings in your server, its arguments or a custom `--start` command. See [troubleshooting](troubleshooting.md) for browser launch options and dependency pins.

## Access and secrets

- Deploy code you trust. Installation scripts run in the Box. Only pass credentials the server needs. Keep secrets out of command arguments, which can appear in process listings and logs.
- By default Box protects the URL with a bearer token. The CLI saves it in `~/.mcp-box/<box-id>.json` with mode 0600. Override the directory with `MCP_BOX_HOME`. Claude registration places the bearer header in your private Claude configuration. Treat both locations as secrets.
- From a different machine use the same Box account and provide the deployment's URL token through `MCP_BOX_TOKEN`. Box returns a token only on URL creation. Listing deployments does not recover it.
- `--server-auth` turns off Box bearer protection and requires a native HTTP server to issue a Bearer challenge. The server validates each client's credentials. Use this only when the server enforces authentication itself.
- `--public` disables Box URL authentication and allows an anonymous server. Only use it when you intend to make the server public. A native server returning a Bearer challenge still triggers authentication detection. These flags are mutually exclusive.
- Review your upload before deployment. The CLI skips symlinks, Git metadata, local dependencies, common credentials, dotenv files, and the selected env file. Use regular files for manifests and ignore rules. In a local Git worktree, Git applies its standard exclusions including parent `.gitignore` rules. The CLI also omits tracked files matching those rules. Outside Git it reads `.gitignore` files within the source tree. Use a root `.mcpboxignore` for additional exclusions. Uploads are limited to 100 MiB and 20,000 files. Subdirectory selection still includes the rest of the repository for workspace dependencies.
- Selected config and env-file values are stored in a private startup file in the Box and passed to the running server. They are available to code running as the Box user. Treat server logs as potentially sensitive.

See [dashboard controls](dashboard.md) and [operations](operations.md).

## Server-managed OAuth

Run `mcp-box deploy --dashboard --server-auth` for a native HTTP server that already handles OAuth. Configure the server to generate public URLs using `MCP_BOX_ORIGIN`. The server must require authentication for initialization and tool access. On deployment and wake the gateway waits for a `401` Bearer challenge before opening either listener. It retries connection errors, timeouts and HTTP 5xx for up to 45 seconds. Anonymous success fails the check immediately.

The CLI verifies [protected resource metadata](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery) at `/.well-known/oauth-protected-resource` or the corresponding path-specific location on the Box. Advertise the full public MCP URL as `resource` when possible. The [MCP SDK resource check](https://github.com/modelcontextprotocol/typescript-sdk/blob/1.32.2/src/shared/auth-utils.ts) also accepts the same origin or a parent path that covers the MCP endpoint. The CLI never signs in or requests a provider token. On another machine using the same Box account, the CLI can read the deployment's auth mode and path from the Box. Dashboard credentials remain on the original machine.

### Hosting the login on the Box

For an external HTTPS issuer, the client signs in directly with that provider. For an issuer on the Box's own HTTPS origin, the gateway checks OAuth authorization server metadata and falls back to OpenID Connect discovery. The advertised issuer must match the metadata and include authorization and token endpoints. The gateway exposes the discovery document and only the following same-origin endpoints when advertised.

| Metadata field                                                   | Allowed methods |
| ---------------------------------------------------------------- | --------------- |
| `authorization_endpoint`                                         | GET, POST       |
| `token_endpoint`, `registration_endpoint`, `revocation_endpoint` | POST            |
| `jwks_uri`                                                       | GET             |

If authorization redirects to a custom login or consent page on the same server, allow each additional path explicitly. For example, a server that uses both `/login` and `/consent` can run with these options.

```sh
mcp-box deploy --dashboard --server-auth --allow-route /login --allow-route /consent
```

**Each extra path becomes public** on the MCP origin for GET and POST. The gateway also forwards OPTIONS for preflight. The server handles authentication, cookies, consent and redirects. Only add paths intended for public access. The gateway never crawls login pages or follows redirects. Add required callbacks and assets individually. Do not expose administrative handlers or alternate MCP endpoints.

Routes use literal paths. Wildcards, query strings in route definitions, encoded paths, dot segments and reserved paths are rejected. Requests can include query parameters. POSTs accept URL-encoded forms and JSON objects without `method` or `jsonrpc` fields. The gateway saves the route list on the Box and reuses it on wake. Redeploy if the issuer's paths change. Persist sessions and token state in your server if they must survive sleep.

### Example with upstash-mcp-server

From a checkout of [upstash/upstash-mcp-server](https://github.com/upstash/upstash-mcp-server), create `runtime.env` outside the upload or select it with `--env-file`. The following settings are public service addresses.

```dotenv
CLERK_ISSUER=https://clerk.upstash.com
BACKEND_URL=https://api.upstash.com
```

The CLI supplies `MCP_BOX_ORIGIN` when the Box URL is known. Map it to this project's `MCP_DEFAULT_ORIGIN` in the startup command. Keep the single quotes so the shell inside the Box expands the variable.

```sh
mcp-box deploy --name upstash-auth --dashboard --server-auth --env-file ./runtime.env \
  --start 'MCP_DEFAULT_ORIGIN="$MCP_BOX_ORIGIN" exec pnpm start'
mcp-box connect upstash-auth --client claude
mcp-box dashboard upstash-auth
```

Open `/mcp` in Claude Code in the same project and authenticate. List tools, then refresh the dashboard. Use `mcp-box dashboard upstash-auth --credentials` in a private terminal for the separate dashboard login.

`needs-authentication` means the client still has to sign in. `mcp-box test upstash-auth --sleep` checks the challenge and dashboard discovery after a pause. Use the signed-in client for tool listing and calls. `mcp-box tools` has no access to that client's tokens.

### Compatibility

Use `--server-auth` for servers that host OAuth endpoints on the Box. `--public` does not enable discovery of those endpoints. For a static Bearer token without OAuth metadata, custom discovery locations or a login flow that requires unsupported paths or request formats, deploy without `--dashboard`. Provider-specific client registration, redirect URIs and resource restrictions still apply.
