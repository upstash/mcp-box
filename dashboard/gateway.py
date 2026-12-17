"""One supervisor and two HTTP listeners, only for dashboard deployments."""

import asyncio
import json
import os
import signal
import sqlite3
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import (
    ClientError,
    ClientSession,
    ClientTimeout,
    DummyCookieJar,
    TCPConnector,
    web,
)

ROOT = Path(__file__).resolve().parent
if __package__:
    from . import discovery, oauth_routes
else:
    # The launcher uses python -I, which excludes the script directory.
    sys.path.insert(0, str(ROOT))
    import discovery
    import oauth_routes

MAX_MESSAGE = discovery.MAX_MESSAGE
HOP = {
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "content-encoding",
    "accept-encoding",  # Let aiohttp advertise only encodings it can decode.
}
# Count admitted calls only. A rejected tool must not consume another tool's quota.
ADMIT = """
local all = tonumber(redis.call("HGET", KEYS[1], "*") or 0)
local calls = tonumber(redis.call("HGET", KEYS[1], ARGV[1]) or 0)
if tonumber(ARGV[2]) > 0 and all >= tonumber(ARGV[2]) then return 0 end
if tonumber(ARGV[3]) > 0 and calls >= tonumber(ARGV[3]) then return 0 end
redis.call("HINCRBY", KEYS[1], "*", 1)
redis.call("HINCRBY", KEYS[1], ARGV[1], 1)
redis.call("EXPIRE", KEYS[1], 120)
return 1
"""


# Release the original reservation, not the current minute. Do not resurrect
# an expired hash or change its TTL when a delayed response arrives.
REFUND = """
if tonumber(redis.call("HGET", KEYS[1], "*") or 0) > 0 and
   tonumber(redis.call("HGET", KEYS[1], ARGV[1]) or 0) > 0 then
    redis.call("HINCRBY", KEYS[1], "*", -1)
    redis.call("HINCRBY", KEYS[1], ARGV[1], -1)
    return 1
end
return 0
"""


class Store:
    """Small, durable single-writer policy store. Never store RPC payloads."""

    def __init__(self, file, initial_limit):
        self.db = sqlite3.connect(file)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS tools(
              name TEXT PRIMARY KEY, description TEXT DEFAULT '', enabled INTEGER DEFAULT 1,
              rpm INTEGER DEFAULT 0, minute INTEGER DEFAULT 0, used INTEGER DEFAULT 0
            );
            PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS catalogs(
              scope TEXT PRIMARY KEY, revision INTEGER UNIQUE, seen INTEGER, source TEXT
            );
            CREATE TABLE IF NOT EXISTS discovery_failure(
              id INTEGER PRIMARY KEY, revision INTEGER, seen INTEGER, reason TEXT
            );
            CREATE TABLE IF NOT EXISTS members(
              scope TEXT REFERENCES catalogs(scope) ON DELETE CASCADE, name TEXT,
              PRIMARY KEY(scope, name)
            );
            CREATE INDEX IF NOT EXISTS by_name ON members(name);
            CREATE TABLE IF NOT EXISTS usage(
              hour INTEGER, name TEXT, outcome TEXT, calls INTEGER, elapsed INTEGER,
              PRIMARY KEY(hour, name, outcome)
            );
            CREATE TABLE IF NOT EXISTS events(
              id INTEGER PRIMARY KEY, ts INTEGER, name TEXT, outcome TEXT, elapsed INTEGER
            );
        """)
        self.revision = self.db.execute(
            """SELECT coalesce(max(revision),0) FROM
               (SELECT revision FROM catalogs UNION ALL SELECT revision FROM discovery_failure)"""
        ).fetchone()[0]
        with self.db:
            # Old rows retain their policies, but have no verified last-seen date.
            if "last_seen" not in {
                r["name"] for r in self.db.execute("PRAGMA table_info(tools)")
            }:
                self.db.execute("ALTER TABLE tools ADD COLUMN last_seen INTEGER")
            self.db.execute(
                "INSERT OR IGNORE INTO tools(name,rpm) VALUES('',?)", (initial_limit,)
            )

    def tool(self, name):
        return self.db.execute("SELECT * FROM tools WHERE name=?", (name,)).fetchone()

    def start_scan(self, scope):
        self.revision += 1
        return discovery.Scan(scope, self.revision)

    def fail_scan(self, scan, reason="discovery"):
        # Keep a single sanitized failure until superseded by a successful scan.
        with self.db:
            self.db.execute(
                """INSERT OR REPLACE INTO discovery_failure
                   SELECT 1,?,?,? WHERE NOT EXISTS (SELECT 1 FROM catalogs WHERE revision >= ?)
                   AND NOT EXISTS (SELECT 1 FROM discovery_failure WHERE revision >= ?)""",
                (scan.revision, int(time.time()), reason, scan.revision, scan.revision),
            )

    def publish(self, scan, source="client"):
        # A slower, earlier request must not undo a newer complete list.
        now = int(time.time())
        with self.db:
            changed = self.db.execute(
                """INSERT INTO catalogs VALUES(?,?,?,?) ON CONFLICT(scope)
                   DO UPDATE SET revision=excluded.revision, seen=excluded.seen,
                   source=excluded.source WHERE catalogs.revision < excluded.revision""",
                (scan.scope, scan.revision, now, source),
            )
            if not changed.rowcount:
                return
            self.db.execute(
                "DELETE FROM discovery_failure WHERE revision < ?", (scan.revision,)
            )
            self.db.execute("DELETE FROM members WHERE scope=?", (scan.scope,))
            self.db.executemany(
                """INSERT INTO tools(name,description,last_seen) VALUES(?,?,?)
                   ON CONFLICT(name) DO UPDATE SET description=excluded.description,
                   last_seen=excluded.last_seen""",
                ((name, desc, now) for name, desc in scan.tools.items()),
            )
            self.db.executemany(
                "INSERT INTO members VALUES(?,?)",
                ((scan.scope, name) for name in scan.tools),
            )
            # Bound profile history even if a provider rotates credentials often.
            self.db.execute("""DELETE FROM catalogs WHERE scope IN
                (SELECT scope FROM catalogs ORDER BY revision DESC LIMIT -1 OFFSET 64)""")

    def visible(self, tools):
        disabled = {
            row[0] for row in self.db.execute("SELECT name FROM tools WHERE enabled=0")
        }
        return [tool for tool in tools if tool["name"] not in disabled]

    def change(self, body):
        if (
            not isinstance(body, dict)
            or "tool" not in body
            or set(body) - {"tool", "enabled", "limit"}
        ):
            raise web.HTTPBadRequest()
        name = body["tool"]
        if name is None:
            name = ""
        elif not discovery.valid_name(name):
            raise web.HTTPBadRequest()
        row = self.tool(name)
        if not row:
            raise web.HTTPNotFound()
        rpm = body.get("limit", row["rpm"])
        enabled = body.get("enabled", bool(row["enabled"]))
        if (
            type(rpm) is not int
            or not 0 <= rpm <= 999999
            or type(enabled) is not bool
            or (not name and "enabled" in body)
        ):
            raise web.HTTPBadRequest()
        with self.db:
            self.db.execute(
                "UPDATE tools SET enabled=?, rpm=? WHERE name=?", (enabled, rpm, name)
            )

    def admit(self, row, server, minute):
        with self.db:
            for item in [server, row]:
                if (
                    item
                    and item["rpm"]
                    and item["minute"] == minute
                    and item["used"] >= item["rpm"]
                ):
                    return False
            self.db.execute(
                """UPDATE tools SET used=CASE WHEN minute=? THEN used+1 ELSE 1 END, minute=?
                              WHERE name='' OR name=?""",
                (minute, minute, row["name"] if row else ""),
            )
        return True

    def refund(self, label, minute):
        with self.db:
            self.db.execute(
                """UPDATE tools SET used=used-1
                   WHERE (name='' OR name=?) AND minute=? AND used>0""",
                (label, minute),
            )

    def record(self, name, outcome, elapsed):
        now = int(time.time())
        hour = now // 3600
        with self.db:
            self.db.execute(
                """INSERT INTO usage VALUES(?,?,?,1,?) ON CONFLICT(hour,name,outcome)
                    DO UPDATE SET calls=calls+1, elapsed=elapsed+excluded.elapsed""",
                (hour, name, outcome, elapsed),
            )
            self.db.execute("DELETE FROM usage WHERE hour<?", (hour - 23,))
            self.db.execute(
                "INSERT INTO events(ts,name,outcome,elapsed) VALUES(?,?,?,?)",
                (now, name, outcome, elapsed),
            )
            self.db.execute(
                "DELETE FROM events WHERE id <= last_insert_rowid()-100 OR ts<?",
                (now - 86400,),
            )

    def overview(self):
        now = int(time.time())
        latest = self.db.execute(
            "SELECT scope,seen,source FROM catalogs ORDER BY revision DESC LIMIT 1"
        ).fetchone()
        failure = self.db.execute(
            "SELECT seen,reason FROM discovery_failure"
        ).fetchone()
        groups = {"tools": [], "otherTools": [], "inactiveTools": []}
        for row in self.db.execute(
            """SELECT name,description,enabled,rpm,last_seen AS lastSeen,
                 CASE WHEN EXISTS (SELECT 1 FROM members m WHERE m.name=t.name AND m.scope=?)
                      THEN 'tools'
                      WHEN EXISTS (SELECT 1 FROM members m WHERE m.name=t.name)
                      THEN 'otherTools' ELSE 'inactiveTools' END AS category
               FROM tools t WHERE name!='' ORDER BY name COLLATE NOCASE""",
            (latest["scope"] if latest else None,),
        ):
            tool = dict(row)
            groups[tool.pop("category")].append(tool)
        usage = [
            dict(r)
            for r in self.db.execute(
                "SELECT * FROM usage WHERE hour>=?", (now // 3600 - 23,)
            )
        ]
        events = [
            dict(r)
            for r in self.db.execute(
                "SELECT * FROM events WHERE ts>=? ORDER BY id DESC", (now - 86400,)
            )
        ]
        return {
            "now": now,
            **groups,
            "discoveryFailure": dict(failure) if failure else None,
            "lastDiscovery": latest["seen"] if latest else None,
            "discoverySource": latest["source"] if latest else None,
            "usage": usage,
            "events": events,
            "limit": self.tool("")["rpm"],
        }


async def redis_command(client, config, command):
    async with client.post(
        config["url"],
        headers={"Authorization": "Bearer " + config["token"]},
        json=command,
        allow_redirects=False,
        timeout=ClientTimeout(total=4),
    ) as response:
        if response.status != 200:
            raise ValueError("Redis unavailable")
        return (await response.json())["result"]


@web.middleware
async def admin_headers(request, handler):
    response = await handler(request)
    response.headers.update(
        {
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        }
    )
    return response


def admin_app(store, plan, config):
    app = web.Application(middlewares=[admin_headers], client_max_size=4096)

    async def asset(request):
        file = ROOT / (request.path[1:] or "index.html")
        return web.FileResponse(file)

    async def overview(request):
        return web.json_response(
            dict(
                **store.overview(),
                name=plan["name"],
                transport=plan["transport"],
                runtime=plan["runtime"],
                url=config["url"],
                redis=bool(config.get("redis")),
                serverAuth=bool(config.get("serverAuth")),
            )
        )

    def require_admin(request):
        # Basic auth is enforced by the separate Box URL. Mutations also require a
        # same-origin browser request and a non-simple header. Never enable CORS.
        if (
            request.headers.get("Origin") != config["admin"]
            or request.headers.get("X-MCP-Box") != "dashboard"
            or request.content_type != "application/json"
        ):
            raise web.HTTPForbidden()

    async def policy(request):
        require_admin(request)
        try:
            store.change(await request.json())
        except (ValueError, UnicodeError):
            raise web.HTTPBadRequest()
        return await overview(request)

    refresh_lock = asyncio.Lock()

    async def refresh(request):
        require_admin(request)
        if config.get("serverAuth"):
            return web.json_response({"error": "authentication"}, status=403)
        if refresh_lock.locked():
            raise web.HTTPConflict()
        url = upstream_url(plan)
        async with refresh_lock:
            try:
                scan = store.start_scan(discovery.BASIC_SCOPE)
                await asyncio.wait_for(
                    discovery.refresh(scan, url, config.get("version", "dev")),
                    timeout=30,
                )
                store.publish(scan, "dashboard")
            except PermissionError:
                store.fail_scan(scan, "authentication")
                return web.json_response({"error": "authentication"}, status=403)
            except (
                asyncio.TimeoutError,
                ClientError,
                ValueError,
                TypeError,
                KeyError,
                AttributeError,
            ):
                store.fail_scan(scan)
                return web.json_response({"error": "discovery"}, status=502)
        return web.json_response({"ok": True})

    for path in ["/", "/dashboard.js", "/dashboard.css"]:
        app.router.add_get(path, asset)
    app.router.add_get("/api/overview", overview)
    app.router.add_post("/api/policy", policy)
    app.router.add_post("/api/refresh", refresh)
    return app


def rpc_error(rpc, status, code, message, retry=None):
    return web.json_response(
        {
            "jsonrpc": "2.0",
            "id": rpc.get("id"),
            "error": {"code": code, "message": message},
        },
        status=status,
        headers={"Retry-After": str(retry)} if retry else {},
    )


def headers(source):
    blocked = HOP.union(
        part.strip().lower() for part in source.get("Connection", "").split(",")
    )
    return {key: value for key, value in source.items() if key.lower() not in blocked}


def upstream_url(plan):
    return f"http://127.0.0.1:{plan['port']}{plan['path']}"


class Gateway:
    def __init__(self, store, client, plan, config, streams=None):
        self.streams = streams or client
        self.store, self.client, self.plan, self.config = store, client, plan, config
        self.url = upstream_url(plan)
        self.tracker = discovery.Tracker(store, plan.get("auth") == "bearer")
        self.oauth = plan.get("transport") == "http" and plan.get("auth") in (
            "server",
            "public",
        )
        self.config["serverAuth"] = plan.get("auth") == "server"
        self.challenge = "Bearer"
        origin = urlsplit(config["url"])
        self.external = {
            "X-Forwarded-Host": origin.netloc,
            "X-Forwarded-Proto": origin.scheme,
        }

        self.login = None

    def routes(self, app):
        path = self.plan["path"]
        app.router.add_route("*", path, self.handle)
        if self.oauth:
            if self.login:
                self.login.register(app, self.metadata)
            root = oauth_routes.RESOURCE
            for route in {root, root + path.rstrip("/")}:
                app.router.add_get(route, self.metadata, allow_head=False)
                app.router.add_options(route, self.metadata)

    async def metadata(self, request):
        # Only public resource and issuer metadata. Never proxy arbitrary routes, client
        # credentials, query parameters, request bodies or upstream redirects.
        target = f"http://127.0.0.1:{self.plan['port']}{request.path}"
        outbound = dict(self.external)
        for key in (
            "Origin",
            "Access-Control-Request-Method",
            "Access-Control-Request-Headers",
            "MCP-Protocol-Version",
        ):
            if key in request.headers:
                outbound[key] = request.headers[key]
        try:
            async with self.client.request(
                request.method,
                target,
                headers=outbound,
                allow_redirects=False,
                timeout=ClientTimeout(total=8),
            ) as response:
                cors = {
                    k: v
                    for k, v in response.headers.items()
                    if k.lower().startswith("access-control-")
                }
                if response.status in (404, 405):
                    raise web.HTTPNotFound()
                if request.method == "OPTIONS":
                    return web.Response(
                        status=204 if response.ok else 405, headers=cors
                    )
                if (
                    response.status != 200
                    or response.content_type != "application/json"
                ):
                    raise web.HTTPBadGateway()
                document = json.loads(await discovery.read_body(response.content))
                if not isinstance(document, dict):
                    raise web.HTTPBadGateway()
                return web.json_response(document, headers=cors)
        except (ClientError, asyncio.TimeoutError, ValueError, RecursionError) as exc:
            raise web.HTTPBadGateway() from exc

    def forward_headers(self, request):
        forwarded = headers(request.headers)
        if self.oauth:
            # Publish only the Box origin. Never trust client-supplied forwarding headers.
            forwarded = {
                k: v
                for k, v in forwarded.items()
                if k.lower() != "forwarded" and not k.lower().startswith("x-forwarded-")
            }
            forwarded.update(self.external)
        return forwarded

    async def check_auth(self):
        if self.config["serverAuth"]:
            try:
                await asyncio.wait_for(self.wait_for_auth(), timeout=45)
            except asyncio.TimeoutError as error:
                raise RuntimeError(
                    "Timed out waiting for OAuth readiness after 45s"
                ) from error

    async def wait_for_auth(self):
        delay = 0.25
        while True:
            try:
                await self.probe_auth()
                self.login = oauth_routes.LoginRoutes(
                    self.client, self.plan, self.config, self.external
                )
                await self.login.discover(self.challenge, ROOT / "oauth-routes.json")
                return
            except (ClientError, asyncio.TimeoutError, oauth_routes.NotReady):
                await asyncio.sleep(delay)
                delay = min(3, delay * 2)

    async def probe_auth(self):
        # Refuse to open a server-auth gateway around an anonymous listener.
        probe = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": {
                    "name": "mcp-box-probe",
                    "version": self.config.get("version", "dev"),
                },
            },
        }
        async with self.client.post(
            self.url,
            json=probe,
            allow_redirects=False,
            timeout=ClientTimeout(total=10),
            headers={**self.external, "Accept": "application/json, text/event-stream"},
        ) as response:
            if response.status >= 500:
                raise oauth_routes.NotReady()
            auth = response.headers.get("WWW-Authenticate", "").split()
            if response.status != 401 or not auth or auth[0].lower() != "bearer":
                raise RuntimeError(
                    "--server-auth expected a 401 Bearer challenge from the MCP server"
                )
            self.challenge = response.headers["WWW-Authenticate"]

    def counter_key(self, minute):
        return f"mcp-box:{self.config['id']}:limit:{minute}"

    async def refund(self, label, minute):
        redis = self.config.get("redis")
        if not redis:
            self.store.refund(label, minute)
            return
        try:
            await redis_command(
                self.client,
                redis,
                ["EVAL", REFUND, 1, self.counter_key(minute), "tool:" + label],
            )
        except (asyncio.TimeoutError, ClientError, ValueError, KeyError, TypeError):
            # Don't retry a possibly completed decrement or mask the challenge.
            print("Rate counter refund unavailable", file=sys.stderr)

    async def authorize(self, name, rpc, row, minute):
        server = self.store.tool("")
        if row and not row["enabled"]:
            self.store.record(name, "disabled", 0)
            return rpc_error(rpc, 403, -32003, "This tool is disabled")
        # Never create unbounded metric series from client-supplied names.
        label = name if row else ""
        redis = self.config.get("redis")
        if redis:
            key = self.counter_key(minute)
            try:
                allowed = await redis_command(
                    self.client,
                    redis,
                    [
                        "EVAL",
                        ADMIT,
                        1,
                        key,
                        "tool:" + label,
                        server["rpm"],
                        row["rpm"] if row else 0,
                    ],
                )
                if allowed not in (0, 1):
                    raise ValueError()
            except (asyncio.TimeoutError, ClientError, ValueError, KeyError, TypeError):
                self.store.record(label, "error", 0)
                return rpc_error(rpc, 503, -32005, "Rate counter unavailable")
            # An operator may have disabled the tool during the Redis round trip.
            latest = self.store.tool(name)
            if latest and not latest["enabled"]:
                if allowed:
                    await self.refund(label, minute)
                self.store.record(name, "disabled", 0)
                return rpc_error(rpc, 403, -32003, "This tool is disabled")
        else:
            allowed = self.store.admit(row, server, minute)
        if not allowed:
            self.store.record(label, "limited", 0)
            return rpc_error(
                rpc,
                429,
                -32029,
                "Tool call rate limit reached",
                60 - int(time.time()) % 60,
            )
        return None

    async def handle(self, request):
        if request.method not in ("POST", "GET", "DELETE") and not (
            self.oauth and request.method == "OPTIONS"
        ):
            raise web.HTTPMethodNotAllowed(request.method, ["POST", "GET", "DELETE"])
        rpc = {}
        body = None
        if request.method == "POST":
            if request.content_type != "application/json":
                raise web.HTTPUnsupportedMediaType()
            try:
                rpc = await request.json()
                if not isinstance(rpc, dict) or rpc.get("jsonrpc") != "2.0":
                    raise ValueError()
                # Parse once, then send exactly the object inspected. Batches are unsupported.
                body = json.dumps(rpc, allow_nan=False).encode()
            except (ValueError, UnicodeError, RecursionError):
                raise web.HTTPBadRequest(text="Expected one JSON-RPC message")
        method = rpc.get("method")
        scan = None
        if method == "tools/list":
            try:
                scan = self.tracker.begin(request, rpc)
                body = json.dumps(rpc, allow_nan=False).encode()
            except (ValueError, AttributeError, TypeError):
                return rpc_error(
                    rpc,
                    400,
                    -32602,
                    "Invalid or expired tool cursor. Restart tools/list.",
                )
        tool = None
        if method == "tools/call":
            if self.config.get("serverAuth") and not request.headers.get(
                "Authorization"
            ):
                return web.Response(
                    status=401, headers={"WWW-Authenticate": self.challenge}
                )
            params = rpc.get("params")
            name = params.get("name") if isinstance(params, dict) else None
            if not discovery.valid_name(name):
                return rpc_error(rpc, 400, -32602, "Invalid tool name")
            row = self.store.tool(name)
            minute = int(time.time()) // 60
            denied = await self.authorize(name, rpc, row, minute)
            if denied is not None:
                return denied
            tool = name if row else ""
        start = time.monotonic()
        outcome = "error"
        stream = None
        try:
            target = self.url + (
                "?" + request.rel_url.raw_query_string if request.query_string else ""
            )
            forwarded = self.forward_headers(request)
            client = self.streams if request.method == "GET" else self.client
            async with client.request(
                request.method,
                target,
                headers=forwarded,
                data=body,
                allow_redirects=False,
            ) as response:
                # Only a rejection from the upstream server releases an admitted
                # call. Local 403/429 responses have no outstanding reservation.
                if (
                    tool is not None
                    and self.config["serverAuth"]
                    and response.status in (401, 403)
                ):
                    await self.refund(tool, minute)
                out_headers = headers(response.headers)
                if (
                    self.oauth
                    and not self.config["serverAuth"]
                    and method == "initialize"
                    and response.status == 401
                    and not request.headers.get("Authorization")
                ):
                    # Never cache a client-specific challenge for another caller.
                    auth = response.headers.get("WWW-Authenticate", "").split()
                    if auth and auth[0].lower() == "bearer":
                        self.config["serverAuth"] = True
                if method == "initialize" and response.status == 200:
                    self.tracker.initialized(
                        request, response.headers.get("Mcp-Session-Id"), rpc
                    )
                if request.method == "DELETE" and response.status < 300:
                    self.tracker.sessions.pop(self.tracker.owner(request), None)
                if (
                    method not in ("tools/list", "tools/call")
                    or not 200 <= response.status < 300
                ):
                    out = web.StreamResponse(
                        status=response.status, headers=out_headers
                    )
                    await out.prepare(request)
                    async for chunk in response.content.iter_any():
                        await out.write(chunk)
                    return out

                def inspect(data):
                    nonlocal outcome, scan
                    reply = json.loads(data)
                    result = reply.get("result")
                    if (
                        reply.get("jsonrpc") == "2.0"
                        and "method" not in reply
                        and rpc.get("id") is not None
                        and "id" in reply
                        and reply["id"] == rpc.get("id")
                        and isinstance(result, dict)
                    ):
                        outcome = (
                            "error"
                            if result.get("isError") or reply.get("error")
                            else "ok"
                        )
                        if method == "tools/list":
                            if scan is None or "error" in reply:
                                raise ValueError("Invalid tools/list reply")
                            self.tracker.page(request, scan, result)
                            scan = None
                            return json.dumps(reply).encode()
                    return data

                if response.content_type == "text/event-stream":
                    out = web.StreamResponse(
                        status=response.status, headers=out_headers
                    )
                    await out.prepare(request)
                    stream = out
                    async for event in discovery.events(response.content):
                        payload = discovery.payload(event)
                        if payload:
                            filtered = inspect(payload)
                            if filtered != payload:
                                meta = [
                                    line
                                    for line in event.replace(b"\r\n", b"\n").split(
                                        b"\n"
                                    )
                                    if line and not line.startswith(b"data:")
                                ]
                                event = b"\n".join(
                                    [*meta, b"data: " + filtered, b"", b""]
                                )
                        await out.write(event)
                    return out
                data = await discovery.read_body(response.content)
                return web.Response(
                    status=response.status,
                    headers=out_headers,
                    body=inspect(data) if data else b"",
                )
        except (
            asyncio.TimeoutError,
            ClientError,
            ValueError,
            TypeError,
            KeyError,
            AttributeError,
        ):
            error = rpc_error(
                rpc, 502, -32002, "Invalid or unavailable upstream MCP response"
            )
            if stream is not None:
                # Headers are already on the wire. Finish the RPC within this SSE stream.
                await stream.write(b"event: message\ndata: " + error.body + b"\n\n")
                return stream
            return error
        finally:
            if scan is not None:
                self.store.fail_scan(scan)
            if tool is not None:
                self.store.record(
                    tool, outcome, round((time.monotonic() - start) * 1000)
                )


async def serve(app, port):
    runner = web.AppRunner(
        app, access_log=None, shutdown_timeout=2, handler_cancellation=True
    )
    await runner.setup()
    await web.TCPSite(runner, "0.0.0.0", port).start()
    return runner


async def main():
    plan = json.loads((ROOT / "deployment.json").read_text())
    config = json.loads((ROOT / "dashboard.json").read_text())
    options = plan["dashboard"]
    # Deployment explicitly runs this probe once. A counter outage on a later
    # boot must not prevent the admin UI or MCP discovery from coming online.
    if sys.argv[1:] == ["--check-redis"]:
        async with ClientSession(cookie_jar=DummyCookieJar()) as client:
            try:
                if await redis_command(client, config["redis"], ["PING"]) == "PONG":
                    return
            except (asyncio.TimeoutError, ClientError, KeyError, TypeError, ValueError):
                pass
        raise SystemExit("Dashboard Redis health check failed")
    store = Store(ROOT / "dashboard.db", options["rateLimit"])
    timeout = ClientTimeout(total=None, sock_connect=5)
    # Quiet GET subscriptions can live indefinitely. Keep them out of the
    # request/Redis pool and bound the wait for a free subscription slot.
    async with (
        ClientSession(timeout=timeout, cookie_jar=DummyCookieJar()) as client,
        ClientSession(
            connector=TCPConnector(limit=256),
            timeout=ClientTimeout(total=None, connect=5),
            cookie_jar=DummyCookieJar(),
        ) as streams,
    ):
        child = await asyncio.create_subprocess_exec(
            *sys.argv[1:], start_new_session=True
        )
        runners = []

        def stop():
            if child.returncode is None:
                try:
                    os.killpg(child.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass

        for sig in (signal.SIGINT, signal.SIGTERM):
            asyncio.get_running_loop().add_signal_handler(sig, stop)
        try:
            # The Box preview holds the first wake request until our port opens.
            for _ in range(450):
                if child.returncode is not None:
                    raise RuntimeError("MCP server exited during startup")
                try:
                    _, writer = await asyncio.open_connection("127.0.0.1", plan["port"])
                    writer.close()
                    await writer.wait_closed()
                    break
                except OSError:
                    await asyncio.sleep(0.2)
            else:
                raise RuntimeError("MCP server did not listen on its configured port")
            app = web.Application(client_max_size=MAX_MESSAGE)
            gateway = Gateway(store, client, plan, config, streams)
            await gateway.check_auth()
            gateway.routes(app)
            runners.append(
                await serve(admin_app(store, plan, config), options["adminPort"])
            )
            runners.append(await serve(app, options["gatewayPort"]))
            await child.wait()
        finally:
            stop()
            for runner in runners:
                await runner.cleanup()
            store.db.close()


if __name__ == "__main__":
    asyncio.run(main())
