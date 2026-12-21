"""Discover exact OAuth routes through the private listener before opening it."""

import asyncio
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import ClientError, ClientTimeout, web
from yarl import URL

if __package__:
    from . import discovery
else:
    import discovery

RESOURCE = "/.well-known/oauth-protected-resource"
OAUTH = "/.well-known/oauth-authorization-server"
OPENID = "/.well-known/openid-configuration"
# Only client-facing routes needed by MCP clients. Never proxy arbitrary
# metadata fields (in particular, management and introspection endpoints).
ENDPOINTS = {
    "authorization_endpoint": ("GET", "POST"),
    "token_endpoint": ("POST",),
    "registration_endpoint": ("POST",),
    "revocation_endpoint": ("POST",),
    "jwks_uri": ("GET",),
}
PLAIN = re.compile(r"/[a-zA-Z0-9._~-]+(?:/[a-zA-Z0-9._~-]+)*/?")
RESERVED = re.compile(
    r"/(?:mcp|admin|dashboard(?:[.]js|[.]css)?|api/(?:overview|refresh|policy|settings|features|team|verify|logout|docs))(?:/|$)"
)
TIMEOUT = ClientTimeout(total=8)


class NotReady(Exception):
    """Upstream is listening but temporarily unavailable."""


def plain_path(path):
    return bool(PLAIN.fullmatch(path)) and not (
        set(path.lower().split("/")) & {".", "..", ".well-known"}
    )


def validate_path(path, mcp):
    normalized = path.lower().rstrip("/")
    if (
        not plain_path(path)
        or normalized == mcp.lower().rstrip("/")
        or RESERVED.match(normalized)
    ):
        raise ValueError("OAuth routes must be exact, non-reserved paths")


def local_path(url, origin):
    if not isinstance(url, str) or any(c.isspace() for c in url):
        raise ValueError("Expected an OAuth URL")
    value = urlsplit(url)
    if (
        value.scheme != "https"
        or not value.hostname
        or value.username is not None
        or value.port == 0
        or value.fragment
        or "\\" in url
    ):
        raise ValueError("Invalid OAuth endpoint. Expected an HTTPS URL.")
    if (value.hostname, value.port or 443) != (origin.hostname, origin.port or 443):
        return None
    if value.query or value.scheme != origin.scheme:
        raise ValueError("OAuth routes must use the public Box origin and a plain path")
    return value.path or "/"


def issuer_paths(path):
    suffix = path.rstrip("/")
    yield OAUTH + suffix
    yield OPENID + suffix
    if suffix:
        yield suffix + OPENID


def route_cache(root: Path):
    # The launcher changes into the active release's app directory. Keep
    # each pin with its release, including while a rollback is possible.
    release_root = root / "releases"
    cwd = Path.cwd()
    if cwd.is_relative_to(release_root):
        parts = cwd.relative_to(release_root).parts
        if (
            len(parts) >= 2
            and re.fullmatch("[0-9a-f]{32}", parts[0])
            and parts[1] == "app"
        ):
            return release_root / parts[0] / "oauth-routes.json"
    return root / "oauth-routes.json"


class LoginRoutes:
    def __init__(self, client, plan, config, external):
        self.client = client
        self.upstream = f"http://127.0.0.1:{plan['port']}"
        self.origin = urlsplit(config["url"])
        self.mcp = plan["path"]
        self.require_metadata = bool(plan.get("required"))
        self.external = external
        self.methods = {}
        self.metadata = set()
        for path in plan["dashboard"].get("allowRoutes", []):
            self.add(path, ("GET", "POST"))

    def add(self, path, verbs):
        validate_path(path, self.mcp)
        self.methods.setdefault(path, set()).update(verbs)

    async def read_document(self, paths):
        for path in paths:
            async with self.client.get(
                self.upstream + path,
                headers={**self.external, "Accept": "application/json"},
                allow_redirects=False,
                timeout=TIMEOUT,
            ) as response:
                if response.status >= 500:
                    raise NotReady()
                if response.status in (404, 405):
                    continue
                if (
                    response.status != 200
                    or response.content_type != "application/json"
                ):
                    break
                doc = json.loads(await discovery.read_body(response.content))
                if isinstance(doc, dict):
                    return path, doc
                break
        return None, {}

    async def discover(self, challenge, cache: Path):
        # Pin the route set for this deployment. Waking only needs the fresh
        # Bearer challenge. No authorization documents, cookies or tokens persist.
        if cache.exists():
            pinned = json.loads(cache.read_text())
            for path, methods in pinned["routes"].items():
                self.add(path, methods)
            self.metadata.update(pinned["metadata"])
            return
        paths = list(dict.fromkeys((RESOURCE + self.mcp.rstrip("/"), RESOURCE)))
        hint = re.search(
            r'\bresource_metadata\s*=\s*"?([^"\s,]+)', challenge, re.IGNORECASE
        )
        if hint:
            allowed = self.origin._replace(path="", query="", fragment="").geturl()
            paths = [p for p in paths if hint[1] == allowed + p]
        _, document = await self.read_document(paths)
        # A deferred deployment has no CLI waiting to verify the public
        # discovery response. Check the resource boundary before opening it.
        if self.require_metadata:
            resource = document.get("resource")
            prefix = local_path(resource, self.origin)
            if (
                not prefix
                or not (self.mcp.rstrip("/") + "/").startswith(prefix.rstrip("/") + "/")
                or any(part in (".", "..") for part in prefix.split("/"))
            ):
                raise ValueError("OAuth metadata must cover the public MCP URL")
        issuers = document.get("authorization_servers")
        if not isinstance(issuers, list) or not issuers:
            if self.require_metadata:
                raise ValueError("Missing OAuth authorization servers")
            # The CLI reports incompatible or missing resource metadata.
            return
        if not all(isinstance(issuer, str) for issuer in issuers):
            raise ValueError("Expected HTTPS OAuth issuers")
        for issuer in dict.fromkeys(issuers):
            if self.require_metadata and urlsplit(issuer).query:
                raise ValueError("Invalid OAuth issuer")
            path = local_path(issuer, self.origin)
            if path is None:
                continue  # External identity providers are contacted directly by clients.
            # An issuer identifier may be the MCP URL itself. Only use the
            # prefix for discovery, never make it a login route.
            if path != "/" and not plain_path(path):
                raise ValueError("OAuth issuer must use a plain path")
            location, fields = await self.read_document(issuer_paths(path))
            if not location or fields.get("issuer") != issuer:
                raise ValueError(
                    "Missing or mismatched same-origin OAuth issuer metadata"
                )
            if not fields.get("authorization_endpoint") or not fields.get(
                "token_endpoint"
            ):
                raise ValueError(
                    "OAuth metadata must include authorization and token endpoints"
                )
            self.metadata.add(location)
            for field, methods in ENDPOINTS.items():
                if field in fields:
                    route = local_path(fields[field], self.origin)
                    if route is not None:
                        self.add(route, methods)
        temp = cache.with_suffix(".tmp")
        temp.write_text(
            json.dumps(
                {
                    "routes": {p: sorted(v) for p, v in self.methods.items()},
                    "metadata": sorted(self.metadata),
                }
            )
        )
        temp.replace(cache)

    def register(self, app, metadata_handler):
        for path in self.metadata:
            app.router.add_get(path, metadata_handler, allow_head=False)
            app.router.add_options(path, metadata_handler)
        for path, methods in self.methods.items():
            for verb in methods | {"OPTIONS"}:
                app.router.add_route(verb, path, self.handle)

    async def handle(self, request):
        # The route is a literal. Send only to the private MCP listener and
        # leave redirects to the browser. Never proxy an MCP message here.
        path = request.rel_url.raw_path
        if path not in self.methods:
            raise web.HTTPNotFound()
        body = None
        if request.method == "POST":
            body = await request.read()
            if request.content_type == "application/json":
                try:
                    obj = json.loads(body)
                except (ValueError, RecursionError) as error:
                    raise web.HTTPBadRequest() from error
                if not isinstance(obj, dict) or "jsonrpc" in obj or "method" in obj:
                    raise web.HTTPBadRequest()
            elif request.content_type != "application/x-www-form-urlencoded":
                raise web.HTTPUnsupportedMediaType()
        outbound = dict(self.external)
        for name in (
            "Accept",
            "Authorization",
            "Content-Type",
            "Cookie",
            "Origin",
            "Access-Control-Request-Method",
            "Access-Control-Request-Headers",
        ):
            if name in request.headers:
                outbound[name] = request.headers[name]
        target = URL(self.upstream + request.rel_url.raw_path_qs, encoded=True)
        try:
            async with self.client.request(
                request.method,
                target,
                headers=outbound,
                data=body,
                allow_redirects=False,
                timeout=ClientTimeout(total=30),
            ) as response:
                result = web.Response(
                    status=response.status,
                    body=await discovery.read_body(response.content),
                )
                for key, value in response.headers.items():
                    if key.lower() in {
                        "location",
                        "set-cookie",
                        "www-authenticate",
                        "content-security-policy",
                        "referrer-policy",
                        "x-frame-options",
                        "vary",
                        "pragma",
                    } or key.lower().startswith("access-control-"):
                        result.headers.add(key, value)
                if "Content-Type" in response.headers:
                    result.headers["Content-Type"] = response.headers["Content-Type"]
                result.headers["Cache-Control"] = "no-store"
                result.headers["X-Content-Type-Options"] = "nosniff"
                return result
        except (ClientError, asyncio.TimeoutError, ValueError) as error:
            raise web.HTTPBadGateway() from error
