import {
  auth,
  discoverAuthorizationServerMetadata,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { anonymousStatus, discover, verifyDashboardOAuth } from "./access.js";
import { protect } from "./diagnostics.js";
import { browserCode } from "./login.js";

// Only the selected MCP receives this token. Never use the deployment login.
export async function discoverWithLogin(
  url: string,
  visit: (url: string) => void,
  trustedIssuer?: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const server = new URL(url);
  if (server.protocol !== "https:" || server.username || server.password)
    throw Error("Expected an HTTPS MCP URL.");
  const probe = await anonymousStatus(url);
  if (!probe.oauth) throw Error("Expected an MCP OAuth challenge.");
  const resource = await verifyDashboardOAuth(url, probe);
  const issuer = resource.authorization_servers?.[0];
  if (!issuer) throw Error("Missing MCP authorization server.");
  const origin = new URL(issuer).origin;
  if (
    trustedIssuer
      ? trustedIssuer !== issuer
      : origin !== server.origin && issuer !== "https://clerk.upstash.com"
  )
    throw Error(
      "Check the MCP issuer with your server administrator, then pass its exact HTTPS URL with --issuer. You can also list tools in an authenticated MCP client.",
    );
  const allowed = (value: string | URL) => {
    const endpoint = new URL(value);
    if (
      endpoint.origin !== origin ||
      endpoint.username ||
      endpoint.password ||
      endpoint.hash ||
      endpoint.protocol !== "https:"
    )
      throw Error("OAuth endpoints must use the trusted issuer origin.");
    return endpoint;
  };
  const fetchFn: typeof fetch = async (input, init) => {
    allowed(input instanceof Request ? input.url : input);
    return fetch(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
  };
  const metadata = await discoverAuthorizationServerMetadata(issuer, {
    fetchFn,
  });
  if (
    metadata?.issuer !== issuer ||
    !metadata.registration_endpoint ||
    !metadata.authorization_endpoint ||
    !metadata.token_endpoint ||
    !metadata.code_challenge_methods_supported?.includes("S256")
  )
    throw Error(
      "This issuer must support dynamic client registration and PKCE. List tools in an authenticated MCP client instead.",
    );
  allowed(metadata.registration_endpoint);
  allowed(metadata.token_endpoint);
  allowed(metadata.authorization_endpoint);
  const resourceMetadata = {
    ...resource,
    scopes_supported: resource.scopes_supported?.filter(
      (s) => s !== "offline_access",
    ),
  };
  const options = { serverUrl: url, fetchFn };
  let client: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = "";
  let authorization: URL | undefined;
  let provider: OAuthClientProvider;
  const { code } = await browserCode(
    "MCP",
    issuer,
    visit,
    async (redirectUrl, state) => {
      provider = {
        redirectUrl,
        clientMetadata: {
          client_name: "MCP Box tool discovery",
          redirect_uris: [redirectUrl],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        discoveryState: () => ({
          authorizationServerUrl: issuer,
          authorizationServerMetadata: metadata,
          resourceMetadata,
        }),
        state: () => state,
        clientInformation: () => client,
        saveClientInformation: (value) => {
          client = value;
        },
        tokens: () => tokens,
        saveTokens: (value) => {
          tokens = value;
          protect(value.access_token, value.refresh_token ?? "");
        },
        saveCodeVerifier: (value) => {
          verifier = value;
        },
        codeVerifier: () => verifier,
        redirectToAuthorization: (value) => {
          authorization = allowed(value);
        },
      };
      const status = await auth(provider, options).catch(() => {
        throw Error(
          "MCP client registration failed. Check your issuer's registration settings.",
        );
      });
      if (
        status !== "REDIRECT" ||
        !authorization ||
        authorization.searchParams.get("state") !== state ||
        authorization.searchParams.get("redirect_uri") !== redirectUrl ||
        authorization.searchParams.get("code_challenge_method") !== "S256"
      )
        throw Error("Invalid MCP authorization request.");
      return authorization;
    },
    signal,
  );
  signal?.throwIfAborted();
  protect(code);
  const status = await auth(provider!, {
    ...options,
    authorizationCode: code,
  }).catch(() => {
    throw Error(
      "MCP token exchange failed. Retry sign-in or use your MCP client.",
    );
  });
  if (
    status !== "AUTHORIZED" ||
    !tokens?.access_token ||
    tokens.token_type.toLowerCase() !== "bearer"
  )
    throw Error("MCP sign-in did not return a Bearer token.");
  return discover({ url, token: tokens.access_token, auth: "server" });
}
