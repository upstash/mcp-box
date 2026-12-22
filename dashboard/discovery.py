"""Collect MCP tool inventories without retaining RPC bodies or client credentials."""

import asyncio
import hashlib
import json
import secrets
import time
from collections import OrderedDict

from aiohttp import ClientError, ClientSession, ClientTimeout, DummyCookieJar, web

OAUTH_IDENTITY = web.RequestKey("oauth_identity", str)

MAX_MESSAGE = 16 * 1024 * 1024
MAX_PAGES = 1000
MAX_DESCRIPTION = 500


def valid_name(value):
    return isinstance(value, str) and 0 < len(value) <= 512 and "\x00" not in value


def input_type(spec):
    if not isinstance(spec, dict):
        return "any"
    kind = spec.get("type")
    if isinstance(kind, str):
        return kind
    if not isinstance(kind, list):
        variants = spec.get("anyOf", spec.get("oneOf"))
        if not isinstance(variants, list):
            return "any"
        kind = [v.get("type") if isinstance(v, dict) else None for v in variants]
    if not all(isinstance(v, str) for v in kind):
        return "any"
    return " | ".join(dict.fromkeys(v for v in kind if v != "null")) or "any"


def fingerprint(*values):
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()


BASIC_SCOPE = fingerprint(fingerprint(None, None, ""), fingerprint({}))


class Scan:
    """One list operation. Only the terminal page can publish this inventory."""

    def __init__(self, scope, revision):
        self.scope, self.revision = scope, revision
        self.tools = {}
        self.inputs = {}
        self.cursors = set()
        self.size = 0

    def add(self, result):
        tools = result.get("tools")
        if not isinstance(tools, list) or result.get("isError"):
            raise ValueError("Invalid tool list")
        for tool in tools:
            if not isinstance(tool, dict) or not valid_name(tool.get("name")):
                raise ValueError("Invalid tool name")
            name = tool["name"]
            description = tool.get("description", "")
            if not isinstance(description, str):
                raise TypeError("Invalid description")
            # Keep only the public shape of inputs. Defaults,
            # examples and tool call arguments do not belong in the docs.
            fields = []
            schema = tool.get("inputSchema")
            if isinstance(schema, dict) and isinstance(schema.get("properties"), dict):
                required = schema.get("required", [])
                required = (
                    {v for v in required if isinstance(v, str)}
                    if isinstance(required, list)
                    else set()
                )
                for key, spec in schema["properties"].items():
                    if not isinstance(key, str):
                        continue
                    field = {
                        "name": key,
                        "type": input_type(spec),
                        "required": key in required,
                    }
                    detail = spec.get("description") if isinstance(spec, dict) else None
                    if isinstance(detail, str) and detail:
                        field["description"] = detail[:MAX_DESCRIPTION]
                    fields.append(field)
                    self.size += (
                        len(key)
                        + len(field["type"])
                        + len(field.get("description", ""))
                        + 128
                    )
                    if self.size > MAX_MESSAGE:
                        raise ValueError("Tool inventory too large")
            self.inputs[name] = fields
            self.tools[name] = description[:MAX_DESCRIPTION]
            self.size += 128 + len(name) + len(self.tools[name])
        cursor = result.get("nextCursor")
        if cursor is not None:
            if (
                not isinstance(cursor, str)
                or not cursor
                or cursor in self.cursors
                or len(self.cursors) >= MAX_PAGES - 1
            ):
                raise ValueError("Invalid tool pagination")
            self.cursors.add(cursor)
            self.size += len(cursor)
        if self.size > MAX_MESSAGE:
            raise ValueError("Tool inventory too large")
        return cursor

    def catalog(self, seen):
        # Only persist the fields shown in the dashboard and docs. In particular,
        # never include the scope, cursors, raw schemas or MCP credentials.
        return {
            "version": 2,
            "seen": seen,
            "tools": [
                [name, description, self.inputs[name]]
                for name, description in self.tools.items()
            ],
        }


def read_catalog(value):
    """Validate an entire saved list before applying any of it to the dashboard."""
    if not isinstance(value, dict) or value.get("version") != 2:
        raise ValueError("Unknown catalog format")
    seen, tools = value["seen"], value["tools"]
    if type(seen) is not int or not 0 <= seen < 2**63 or not isinstance(tools, list):
        raise ValueError("Invalid catalog")
    rows = {}
    for tool in tools:
        if not isinstance(tool, list) or len(tool) != 3:
            raise ValueError("Invalid catalog entry")
        name, description, inputs = tool
        if (
            not valid_name(name)
            or name in rows
            or not isinstance(description, str)
            or len(description) > MAX_DESCRIPTION
            or not isinstance(inputs, list)
        ):
            raise ValueError("Invalid catalog entry")
        # SQLite requires UTF-8 text. Reject malformed strings before the policy transaction.
        name.encode("utf-8")
        description.encode("utf-8")
        for field in inputs:
            if (
                not isinstance(field, dict)
                or field.keys() - {"description"} != {"name", "type", "required"}
                or not isinstance(field.get("description", ""), str)
                or len(field.get("description", "")) > MAX_DESCRIPTION
                or not isinstance(field["name"], str)
                or not isinstance(field["type"], str)
                or type(field["required"]) is not bool
            ):
                raise ValueError("Invalid catalog input")
        rows[name] = (name, description, seen, json.dumps(inputs))
    return seen, rows


class Tracker:
    def __init__(self, store, box_auth):
        self.store = store
        self.box_auth = box_auth
        self.sessions = OrderedDict()
        self.pending = OrderedDict()
        self.size = 0

    def owner(self, request, session=None):
        # Box's own preview token is common to all callers. Never retain header values.
        identity = request.get(OAUTH_IDENTITY) or fingerprint(
            None if self.box_auth else request.headers.get("Authorization"),
            request.headers.get("Cookie"),
            request.rel_url.raw_query_string,
        )
        return identity, fingerprint(session or request.headers.get("Mcp-Session-Id"))

    def initialized(self, request, session, rpc):
        if session:
            key = self.owner(request, session)
            self.sessions[key] = fingerprint(
                (rpc.get("params") or {}).get("capabilities", {})
            )
            self.sessions.move_to_end(key)
            if len(self.sessions) > 1024:
                self.sessions.popitem(last=False)

    def begin(self, request, rpc):
        params = rpc.get("params") or {}
        owner = self.owner(request)
        cursor = params.get("cursor")
        if cursor is None:
            caps = (params.get("_meta") or {}).get(
                "io.modelcontextprotocol/clientCapabilities"
            )
            capabilities = (
                fingerprint(caps)
                if caps is not None
                else self.sessions.get(owner, fingerprint({}))
            )
            return self.store.start_scan(fingerprint(owner[0], capabilities))
        # Give each client a distinct opaque continuation, even if stateless
        # upstreams use the same offset (e.g. "10") for simultaneous scans.
        if not isinstance(cursor, str):
            raise TypeError("Invalid cursor")
        pending = self.pending.get(cursor)
        if not pending or pending[0] != owner or pending[1] < time.monotonic():
            raise ValueError("Unknown or expired cursor")
        _, _, params["cursor"], scan = self.pending.pop(cursor)
        self.size -= scan.size
        return scan

    def page(self, request, scan, result):
        cursor = scan.add(result)
        if cursor is None:
            self.store.publish(scan)
        else:
            now = time.monotonic()
            while self.pending and (
                len(self.pending) >= 128
                or self.size + scan.size > MAX_MESSAGE
                or next(iter(self.pending.values()))[1] < now
            ):
                self.size -= self.pending.popitem(last=False)[1][-1].size
            token = secrets.token_urlsafe(24)
            self.pending[token] = (self.owner(request), now + 120, cursor, scan)
            self.size += scan.size
            result["nextCursor"] = token
        result["tools"] = self.store.visible(result["tools"])


async def events(stream):
    """Read whole SSE events, including multi-line data, before rewriting tool lists."""
    buffer = bytearray()
    async for chunk in stream.iter_any():
        buffer.extend(chunk)
        while True:
            index = buffer.find(b"\n\n")
            crlf = buffer.find(b"\r\n\r\n")
            if index < 0 and crlf < 0:
                break
            end = crlf + 4 if crlf >= 0 and (index < 0 or crlf < index) else index + 2
            if end > MAX_MESSAGE:
                raise ValueError("SSE event too large")
            yield bytes(buffer[:end])
            del buffer[:end]
        if len(buffer) > MAX_MESSAGE:
            raise ValueError("SSE event too large")
    if buffer:
        yield bytes(buffer)


def payload(event):
    return b"\n".join(
        line[5:].lstrip(b" ")
        for line in event.replace(b"\r\n", b"\n").split(b"\n")
        if line.startswith(b"data:")
    )


async def read_body(stream):
    data = bytearray()
    async for chunk in stream.iter_any():
        data.extend(chunk)
        if len(data) > MAX_MESSAGE:
            raise ValueError("Response too large")
    return bytes(data)


async def messages(response):
    if response.content_type == "text/event-stream":
        async for event in events(response.content):
            data = payload(event)
            if data:
                yield json.loads(data)
    else:
        yield json.loads(await read_body(response.content))


async def refresh(scan, url, version):
    """List as a basic client on loopback. Never replay an admin or MCP user's login."""
    headers = {"Accept": "application/json, text/event-stream"}
    async with ClientSession(cookie_jar=DummyCookieJar()) as client:

        async def send(method, params, request_id=None):
            body = {"jsonrpc": "2.0", "method": method, "params": params}
            if request_id is not None:
                body["id"] = request_id
            async with client.post(
                url, json=body, headers=headers, allow_redirects=False
            ) as response:
                if response.status in (401, 403):
                    raise PermissionError()
                if not 200 <= response.status < 300:
                    raise ValueError("MCP request failed")
                if request_id is None:
                    return
                if method == "initialize" and "Mcp-Session-Id" in response.headers:
                    headers["Mcp-Session-Id"] = response.headers["Mcp-Session-Id"]
                async for reply in messages(response):
                    if reply.get("id") != request_id or "method" in reply:
                        continue
                    if (
                        reply.get("jsonrpc") != "2.0"
                        or "error" in reply
                        or not isinstance(reply.get("result"), dict)
                    ):
                        raise ValueError("Invalid MCP reply")
                    return reply["result"]
                raise ValueError("Missing MCP reply")

        try:
            hello = await send(
                "initialize",
                {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": {"name": "mcp-box", "version": version},
                },
                1,
            )
            if not isinstance(hello.get("capabilities"), dict) or not isinstance(
                hello.get("protocolVersion"), str
            ):
                raise TypeError("Invalid MCP initialization")
            headers["MCP-Protocol-Version"] = hello["protocolVersion"]
            await send("notifications/initialized", {})
            if "tools" in hello["capabilities"]:
                cursor = None
                for request_id in range(2, MAX_PAGES + 2):
                    page = await send(
                        "tools/list", {"cursor": cursor} if cursor else {}, request_id
                    )
                    cursor = scan.add(page)
                    if cursor is None:
                        break
        finally:
            if "Mcp-Session-Id" in headers:
                try:
                    async with client.delete(
                        url,
                        headers=headers,
                        allow_redirects=False,
                        timeout=ClientTimeout(total=2),
                    ):
                        pass
                except (ClientError, asyncio.TimeoutError):
                    pass
