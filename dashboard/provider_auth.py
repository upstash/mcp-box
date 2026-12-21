"""OAuth resource server for one configured Clerk or WorkOS issuer."""

import asyncio
import json
import re
import time
from urllib.parse import urlsplit

import jwt
from aiohttp import ClientError, ClientTimeout, web

KEY_PATHS = {"clerk": "/.well-known/jwks.json", "workos": "/oauth2/jwks"}
RESOURCE = "/.well-known/oauth-protected-resource"
# Only protocol headers belong on the private hop. OAuth credentials terminate here.
MCP_HEADERS = {
    "accept",
    "content-type",
    "last-event-id",
    "mcp-protocol-version",
    "mcp-session-id",
    "mcp-method",
    "mcp-name",
}
CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
}
PREFLIGHT = {
    **CORS,
    "Access-Control-Allow-Headers": "authorization, " + ", ".join(sorted(MCP_HEADERS)),
    "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
}


class ProviderAuth:
    def __init__(self, client, options, resource):
        self.client = client
        self.provider = options["provider"]
        self.issuer = options["issuer"]
        self.organization = options.get("organization")
        if not re.fullmatch(r"https://(?:[a-z0-9-]+\.)+[a-z]{2,63}", self.issuer):
            raise ValueError("Invalid OAuth issuer")
        if self.organization is not None and not re.fullmatch(
            r"org_[a-zA-Z0-9_-]{1,128}", self.organization
        ):
            raise ValueError("Invalid OAuth organization")
        self.jwks_url = self.issuer + KEY_PATHS[self.provider]
        self.resource = resource
        url = urlsplit(resource)
        self.metadata_path = RESOURCE + url.path.rstrip("/")
        self.challenge = f'Bearer resource_metadata="{url.scheme}://{url.netloc}{self.metadata_path}"'
        self.document = {
            "resource": resource,
            "authorization_servers": [self.issuer],
            "bearer_methods_supported": ["header"],
        }
        if self.provider == "clerk" and self.organization:
            self.document["scopes_supported"] = ["user:org:read"]
            self.challenge += ', scope="user:org:read"'
        self.keys = {}
        self.expires = self.retry_at = 0
        self.lock = asyncio.Lock()

    def register(self, app):
        for path in {RESOURCE, self.metadata_path}:
            app.router.add_get(path, self.metadata)
            app.router.add_options(path, self.metadata)

    def preflight(self):
        return web.Response(status=204, headers=PREFLIGHT)

    def forward_headers(self, headers):
        return {k: v for k, v in headers.items() if k.lower() in MCP_HEADERS}

    def response_headers(self, headers):
        return (
            {
                k: v
                for k, v in headers.items()
                if k.lower()
                not in ("www-authenticate", "set-cookie", "location", "cache-control")
                and not k.lower().startswith("access-control-")
            }
            | CORS
            | {"Cache-Control": "no-store"}
        )

    async def metadata(self, request):
        if request.method == "OPTIONS":
            return self.preflight()
        return web.json_response(self.document, headers=CORS)

    async def download(self, url):
        async with self.client.get(
            url,
            allow_redirects=False,
            timeout=ClientTimeout(total=6),
            headers={"Accept": "application/json"},
        ) as response:
            if response.status != 200:
                raise ValueError("Issuer endpoint unavailable")
            body = bytearray()
            async for chunk in response.content.iter_chunked(16384):
                body.extend(chunk)
                if len(body) > 262144:
                    raise ValueError("Issuer response too large")
            data = json.loads(body)
            if not isinstance(data, dict):
                raise TypeError("Invalid issuer response")
            return data

    async def signing_keys(self):
        # The host and key path come exclusively from the deployment, never
        # from unverified JWT headers or a URL returned by discovery.
        data = await self.download(self.jwks_url)
        keys = {}
        for item in data.get("keys", []):
            if not isinstance(item, dict) or (
                item.get("kty") != "RSA"
                or item.get("use", "sig") != "sig"
                or item.get("alg", "RS256") != "RS256"
                or "d" in item
            ):
                continue
            kid = item.get("kid")
            if not isinstance(kid, str) or not kid or kid in keys:
                raise ValueError("Invalid key ID")
            keys[kid] = jwt.PyJWK(item, algorithm="RS256")
        if not keys:
            raise ValueError("Missing RSA signing keys")
        return keys

    async def check(self):
        # Only deployment checks issuer discovery. Waking a Box must never
        # depend on either the issuer or its key service being online.
        for path in (
            "/.well-known/oauth-authorization-server",
            "/.well-known/openid-configuration",
        ):
            try:
                doc = await self.download(self.issuer + path)
            except (TypeError, ValueError, ClientError, asyncio.TimeoutError):
                continue
            if (
                doc.get("issuer") == self.issuer
                and doc.get("jwks_uri") == self.jwks_url
                and doc.get("authorization_endpoint")
                and doc.get("token_endpoint")
            ):
                try:
                    await self.signing_keys()
                except jwt.PyJWTError as error:
                    raise ValueError("Invalid issuer signing keys") from error
                return doc.get("client_id_metadata_document_supported") is True or bool(
                    doc.get("registration_endpoint")
                )
            break
        raise ValueError("Invalid OAuth authorization server metadata")

    async def key(self, kid):
        async with self.lock:
            now = time.monotonic()
            if now < self.expires and kid in self.keys:
                return self.keys[kid]
            # Bound key rotation lookups even under a stream of unknown IDs.
            if now >= self.retry_at:
                self.retry_at = now + 15
                try:
                    self.keys = await self.signing_keys()
                    self.expires = now + 300
                except (
                    ClientError,
                    asyncio.TimeoutError,
                    ValueError,
                    KeyError,
                    TypeError,
                    jwt.PyJWTError,
                    OverflowError,
                    RecursionError,
                ):
                    raise web.HTTPServiceUnavailable(
                        headers={**CORS, "Retry-After": "15"}
                    ) from None
            if now >= self.expires:
                raise web.HTTPServiceUnavailable(headers={**CORS, "Retry-After": "15"})
            if kid not in self.keys:
                raise jwt.InvalidTokenError()
            return self.keys[kid]

    def deny(self, invalid=False):
        challenge = self.challenge + (', error="invalid_token"' if invalid else "")
        raise web.HTTPUnauthorized(
            headers={**CORS, "WWW-Authenticate": challenge, "Cache-Control": "no-store"}
        )

    async def authenticate(self, request):
        values = request.headers.getall("Authorization", [])
        if not values:
            self.deny()
        if len(values) != 1 or len(values[0]) > 16384:
            self.deny(True)
        scheme, _, token = values[0].partition(" ")
        if (
            scheme.lower() != "bearer"
            or not token
            or not token.isascii()
            or " " in token
        ):
            self.deny(True)
        try:
            header = jwt.get_unverified_header(token)
            kid = header.get("kid")
            if (
                header.get("alg") != "RS256"
                or not isinstance(kid, str)
                or not 0 < len(kid) <= 256
            ):
                raise jwt.InvalidTokenError()
            # Clerk distinguishes access tokens from session tokens via typ.
            # Older WorkOS Connect tokens may omit typ.
            allowed = ("at+jwt",) if self.provider == "clerk" else ("at+jwt", None)
            if header.get("typ") not in allowed:
                raise jwt.InvalidTokenError()
            claims = jwt.decode(
                token,
                await self.key(kid),
                algorithms=["RS256"],
                audience=self.resource,
                issuer=self.issuer,
                options={"require": ["iss", "aud", "sub", "iat", "exp"]},
            )
            if not claims["sub"] or claims.get("sub_profile", "user") != "user":
                raise jwt.InvalidTokenError()
            if self.provider == "workos" and (
                not claims.get("sid") or not claims.get("client_id")
            ):
                raise jwt.InvalidTokenError()
        except (jwt.PyJWTError, ValueError, TypeError, OverflowError, RecursionError):
            self.deny(True)
        if self.organization and claims.get("org_id") != self.organization:
            raise web.HTTPForbidden(
                text="This MCP requires a different organization.", headers=CORS
            )
        return claims["sub"], claims.get("client_id"), claims.get("org_id")
