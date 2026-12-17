# Security

Please report suspected vulnerabilities privately to [security@upstash.com](mailto:security@upstash.com) following [Upstash’s vulnerability disclosure policy](https://upstash.com/trust/vulnerability-disclosure). Keep sensitive details out of public issues and pull requests.

Include the affected CLI version, deployment mode, minimal reproduction with placeholders, expected behavior and impact. Remove tokens, private URLs, dashboard logins, account identifiers and provider data from attachments. If you discover exposed credentials, revoke or rotate them with the issuer.

## Deployment boundaries

- Only deploy code you trust. Dependencies, build steps and server code run inside your Box. Processes running as the same user can access files there, including server secrets.
- Keep `UPSTASH_BOX_API_KEY` local. Pass only necessary server credentials. Protect `~/.mcp-box`, Claude configuration and logs.
- The MCP URL uses a bearer token by default. `--public` removes that protection. `--server-auth` relies on the MCP server to verify client credentials. The dashboard uses a separate Box-generated login.
- With `--dashboard --server-auth`, review the issuer metadata and any `--allow-route` values. Discovered OAuth endpoints and explicitly allowed paths are public on the MCP origin. The server must protect them, including validation of client credentials, consent, redirect URIs and browser sessions. Keep administrative routes separate. Redeploy to change the route list.
- The dashboard checks requests to the gateway. Keep the internal listener private. An enabled tool may perform other operations, and server code has access to the Box.

See [deployment and access](docs/deployment.md#access-and-secrets) for file exclusions and authentication details.
