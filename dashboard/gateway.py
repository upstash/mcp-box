"""MCP gateway, dashboard API and independent server supervision."""

import asyncio
import json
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
    from . import dashboard_auth, discovery, oauth_routes, redis_state, runtime
else:
    # The launcher uses python -I, which excludes the script directory.
    sys.path.insert(0, str(ROOT))
    import dashboard_auth
    import discovery
    import oauth_routes
    import redis_state
    import runtime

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
if redis.call("HEXISTS", KEYS[2], "server") == 0 then return -1 end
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
    """Process-local view. Session, profile and event rows never leave RAM."""

    def __init__(self, state, features):
        self.validate_features(features)
        self.features = features.copy()
        self.state = state
        self.ready = False
        self.writes = set()
        self.catalog_warning = None
        self.lock = asyncio.Lock()
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA temp_store=MEMORY;
            CREATE TABLE IF NOT EXISTS tools(
              name TEXT PRIMARY KEY, description TEXT DEFAULT '', inputs TEXT DEFAULT '[]', enabled INTEGER DEFAULT 1,
              rpm INTEGER DEFAULT 0, last_seen INTEGER, revision INTEGER DEFAULT 0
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
        self.revision = 0
        self.db.execute("INSERT INTO tools(name) VALUES('')")

    async def restore(self):
        async with self.lock:
            if self.ready:
                return True
            try:
                data = await self.state.read_policy()
                features = data.pop("features", self.features)
                self.validate_features(features)
                self.features.update(features)
                catalog = None
                if "catalog" in data:
                    try:
                        catalog = discovery.read_catalog(data.pop("catalog"))
                    except (ValueError, TypeError, KeyError, RecursionError):
                        self.catalog_warning = "unavailable"
                settings = []
                for key, values in data.items():
                    enabled, rpm = values
                    name = "" if key == "server" else key.removeprefix("tool:")
                    if (
                        (
                            key != "server"
                            and (
                                not key.startswith("tool:")
                                or not discovery.valid_name(name)
                            )
                        )
                        or type(enabled) is not bool
                        or type(rpm) is not int
                        or not 0 <= rpm <= 999999
                    ):
                        raise ValueError("Invalid policy")
                    settings.append((name, enabled, rpm))
                with self.db:
                    self.db.executemany(
                        """INSERT INTO tools(name,enabled,rpm) VALUES(?,?,?)
                        ON CONFLICT(name) DO UPDATE SET enabled=excluded.enabled,rpm=excluded.rpm""",
                        settings,
                    )
                    # Restore only display metadata. Access rules come from policy,
                    # including for tools that already have a disabled/limit row.
                    if catalog is not None and self.revision == 0:
                        seen, rows = catalog
                        self.catalog_warning = None
                        self.db.execute("DELETE FROM catalogs WHERE scope='snapshot'")
                        self.db.execute(
                            "INSERT INTO catalogs VALUES('snapshot',0,?,'snapshot')",
                            (seen,),
                        )
                        self.db.executemany(
                            """INSERT INTO tools(name,description,last_seen,inputs) VALUES(?,?,?,?)
                            ON CONFLICT(name) DO UPDATE SET description=excluded.description,
                            last_seen=excluded.last_seen,inputs=excluded.inputs""",
                            rows.values(),
                        )
                        self.db.executemany(
                            "INSERT INTO members VALUES('snapshot',?)",
                            ((n,) for n in rows),
                        )
                if not self.revision and self.features["activity"]:
                    try:
                        usage = await self.state.usage()
                        with self.db:
                            self.db.executemany(
                                "INSERT OR REPLACE INTO usage VALUES(?,?,?,?,?)", usage
                            )
                    except redis_state.FAILURES:
                        pass  # A metrics outage must not override access policy.
                self.ready = True
            except redis_state.FAILURES:
                return False
            return True

    async def save_catalog(self, scan):
        async with self.lock:
            latest = self.db.execute(
                "SELECT revision,seen FROM catalogs ORDER BY revision DESC LIMIT 1"
            ).fetchone()
            if not latest or latest["revision"] != scan.revision:
                return
            try:
                await self.state.update("catalog", scan.catalog(latest["seen"]))
                self.catalog_warning = None
            except redis_state.FAILURES:
                # The live list remains usable and the previous snapshot stays intact.
                self.catalog_warning = "unsaved"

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
            self.db.execute("DELETE FROM catalogs WHERE scope='snapshot'")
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
                """INSERT INTO tools(name,description,last_seen,inputs,revision) VALUES(?,?,?,?,?)
                   ON CONFLICT(name) DO UPDATE SET description=excluded.description,
                   last_seen=excluded.last_seen,inputs=excluded.inputs,revision=excluded.revision
                   WHERE tools.revision < excluded.revision""",
                (
                    (name, desc, now, json.dumps(scan.inputs[name]), scan.revision)
                    for name, desc in scan.tools.items()
                ),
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

    @staticmethod
    def validate_features(features):
        if (
            not isinstance(features, dict)
            or features.keys()
            != {"activity", "toolControls", "rateLimits", "publicDocs"}
            or any(type(v) is not bool for v in features.values())
        ):
            raise ValueError("Invalid features")

    async def set_features(self, changes):
        if not isinstance(changes, dict) or not changes:
            raise web.HTTPBadRequest()
        async with self.lock:
            if not self.ready:
                raise web.HTTPServiceUnavailable()
            # Merge only edits so concurrent changes, including docs privacy, survive.
            features = {**self.features, **changes}
            try:
                self.validate_features(features)
            except ValueError:
                raise web.HTTPBadRequest() from None
            # An owner must clear active limits explicitly before disabling them.
            if (
                not features["rateLimits"]
                and self.db.execute("SELECT 1 FROM tools WHERE rpm > 0").fetchone()
            ):
                raise web.HTTPConflict()
            try:
                await self.state.update("features", features)
            except redis_state.FAILURES:
                self.ready = False
                raise web.HTTPServiceUnavailable() from None
            self.features.update(features)

    async def change(self, body):
        async with self.lock:
            if not self.ready:
                raise web.HTTPServiceUnavailable()
            await self._change(body)

    async def _change(self, body):
        if (
            not isinstance(body, dict)
            or "tool" not in body
            or set(body) - {"tool", "enabled", "limit"}
        ):
            raise web.HTTPBadRequest()
        if ("enabled" in body and not self.features["toolControls"]) or (
            "limit" in body and not self.features["rateLimits"]
        ):
            raise web.HTTPForbidden()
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
        try:
            await self.state.update(
                "tool:" + name if name else "server", [enabled, rpm]
            )
        except redis_state.FAILURES:
            # A timeout can mean the write committed. Re-read before serving calls.
            self.ready = False
            raise web.HTTPServiceUnavailable() from None
        with self.db:
            self.db.execute(
                "UPDATE tools SET enabled=?, rpm=? WHERE name=?", (enabled, rpm, name)
            )

    async def record(self, name, outcome, elapsed, *, background=False):
        if not self.features["activity"]:
            return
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

        async def persist():
            try:
                await self.state.record(name, outcome, elapsed, hour)
            except redis_state.FAILURES:
                pass  # Never retry an increment that may already have committed.

        if not background:
            await persist()
        elif len(self.writes) < 32:
            # Keep remote metrics best-effort and bounded during a Redis outage.
            task = asyncio.create_task(persist())
            self.writes.add(task)
            task.add_done_callback(self.writes.discard)

    async def drain(self):
        if self.writes:
            await asyncio.gather(*self.writes, return_exceptions=True)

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
            "catalogWarning": self.catalog_warning,
            "usage": usage if self.features["activity"] else [],
            "events": events if self.features["activity"] else [],
            "limit": self.tool("")["rpm"],
        }


@web.middleware
async def admin_headers(request, handler):
    try:
        response = await handler(request)
    except web.HTTPException as error:
        response = web.Response(status=error.status)
    response.headers.update(
        {
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        }
    )
    return response


def admin_app(store, plan, config, supervisor=None):
    auth = dashboard_auth.DashboardAuth(store, config["admin"])
    app = web.Application(middlewares=[admin_headers, auth.guard], client_max_size=4096)
    auth.register(app)
    shell = (ROOT / "index.html").read_text(encoding="utf-8")

    async def asset(request):
        if request.path in dashboard_auth.PAGES:
            # After wake, use the saved activity preference instead of the
            # original deployment default. Only fixed routes and flags enter HTML.
            if not store.ready:
                await store.restore()
            flags = f'data-route="{request.path}"'
            team_role = request.get(dashboard_auth.TEAM_ROLE)
            if team_role:
                flags += f' data-team-role="{team_role}"'
            elif not request[dashboard_auth.OWNER]:
                flags += " data-member"
            if not store.features["activity"]:
                flags += " data-no-activity"
            return web.Response(
                text=shell.replace('data-route="/"', flags, 1), content_type="text/html"
            )
        file = ROOT / ("signin.html" if request.path == "/login" else request.path[1:])
        return web.FileResponse(file)

    async def overview(request):
        ready = await store.restore()
        return web.json_response(
            dict(
                **store.overview(),
                name=plan["name"],
                transport=plan["transport"],
                runtime=plan["runtime"],
                url=config["url"],
                isOwner=request[dashboard_auth.OWNER],
                teamRole=request.get(dashboard_auth.TEAM_ROLE),
                teamName=request.get(dashboard_auth.TEAM_NAME),
                redis=True,
                policyReady=ready,
                status=supervisor.status() if supervisor else "running",
                auth=plan.get("auth", "bearer"),
                features=store.features,
                serverAuth=bool(config.get("serverAuth")),
                oauth=plan.get("oauth"),
            )
        )

    async def docs(request):
        if not await store.restore():
            raise web.HTTPServiceUnavailable()
        if (
            not store.features["publicDocs"]
            and await auth.role(request) not in dashboard_auth.ROLES
        ):
            raise web.HTTPUnauthorized()
        # Select just the latest enabled catalog, never
        # the dashboard overview, client history, runtime settings or credentials.
        latest = store.db.execute(
            "SELECT scope,seen,source FROM catalogs ORDER BY revision DESC LIMIT 1"
        ).fetchone()
        tools = [
            {
                "name": item["name"],
                "description": item["description"],
                "inputs": json.loads(item["inputs"]),
                "limit": item["rpm"],
            }
            for item in store.db.execute(
                """SELECT t.name, t.description, t.inputs, t.rpm
                FROM tools t JOIN members m ON t.name=m.name
                WHERE m.scope=? AND t.enabled=1 AND t.name!=''
                ORDER BY t.name COLLATE NOCASE""",
                (latest["scope"] if latest else None,),
            )
        ]
        provider = (plan.get("oauth") or {}).get("provider")
        return web.json_response(
            {
                "name": plan["name"],
                "url": config["url"],
                "auth": "server"
                if config.get("serverAuth")
                else plan.get("auth", "bearer"),
                "oauth": {"provider": provider} if provider else None,
                "tools": tools,
                "status": "unavailable"
                if supervisor and supervisor.status() != "running"
                else "running",
                "lastDiscovery": latest["seen"] if latest else None,
                "snapshot": bool(latest and latest["source"] == "snapshot"),
                "catalogWarning": store.catalog_warning,
                "limit": store.tool("")["rpm"],
            }
        )

    async def policy(request):
        try:
            await store.change(await request.json())
        except (ValueError, UnicodeError):
            raise web.HTTPBadRequest()
        return await overview(request)

    refresh_lock = asyncio.Lock()

    async def refresh(request=None):
        if supervisor and supervisor.state != "running":
            raise web.HTTPServiceUnavailable()
        if config.get("serverAuth"):
            return web.json_response({"error": "authentication"}, status=403)
        if not await store.restore():
            raise web.HTTPServiceUnavailable()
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
                await store.save_catalog(scan)
                if supervisor:
                    (supervisor.root / "discovery-failed").unlink(missing_ok=True)
            except PermissionError:
                store.fail_scan(scan, "authentication")
                raise web.HTTPForbidden(
                    text='{"error":"authentication"}', content_type="application/json"
                ) from None
            except (
                asyncio.TimeoutError,
                ClientError,
                ValueError,
                TypeError,
                KeyError,
                AttributeError,
            ):
                store.fail_scan(scan)
                raise web.HTTPBadGateway(
                    text='{"error":"discovery"}', content_type="application/json"
                ) from None
        return web.json_response({"ok": True})

    async def features(request):
        if not await store.restore():
            raise web.HTTPServiceUnavailable()
        await store.set_features(await dashboard_auth.payload(request))
        return await overview(request)

    async def settings(request):
        if request.method == "POST":
            if refresh_lock.locked() or await auth.execute(
                "EXISTS", auth.prefix + "redeploy"
            ):
                raise web.HTTPConflict()
            request = request.clone(client_max_size=300 * 1024)
            body = await dashboard_auth.payload(request)
            if "oauth" in body and not request[dashboard_auth.OWNER]:
                raise web.HTTPForbidden()
            await supervisor.apply(body)
        return web.json_response(supervisor.describe())

    if supervisor:
        supervisor.refresh = refresh
        supervisor.save_runtime = store.state.save_runtime
        app.router.add_get("/api/settings", settings)
        app.router.add_post("/api/settings", settings)
    app.router.add_post("/api/features", features)
    for path in [
        *dashboard_auth.PAGES,
        "/login",
        "/signin.js",
        "/docs.js",
        "/dashboard.js",
        "/dashboard.css",
    ]:
        app.router.add_get(path, asset)
    app.router.add_get("/api/docs", docs)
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


def provider_auth(client, plan, config):
    # Only deployments using gateway OAuth install PyJWT.
    if __package__:
        from .provider_auth import ProviderAuth
    else:
        from provider_auth import ProviderAuth
    return ProviderAuth(client, plan["oauth"], config["url"])


async def check_private_mcp(client, plan, config):
    try:
        client_registration = await provider_auth(client, plan, config).check()
    except (
        ValueError,
        TypeError,
        KeyError,
        ClientError,
        asyncio.TimeoutError,
        RecursionError,
        OverflowError,
    ):
        raise SystemExit(
            "Cannot verify provider discovery and signing keys. Check --issuer and enable OAuth on your provider."
        ) from None
    scan = discovery.Scan(discovery.BASIC_SCOPE, 1)
    try:
        await asyncio.wait_for(
            discovery.refresh(scan, upstream_url(plan), config["version"]), 60
        )
    except PermissionError:
        raise SystemExit(
            "The private MCP requires authentication. Use --server-auth for a server with its own OAuth."
        ) from None
    except (
        ValueError,
        TypeError,
        KeyError,
        ClientError,
        asyncio.TimeoutError,
        AttributeError,
        RecursionError,
    ):
        raise SystemExit(
            "Could not initialize the private MCP and list tools. Check its command, port and path."
        ) from None
    await redis_state.RedisState(client, config).update(
        "catalog", scan.catalog(int(time.time()))
    )
    print(
        json.dumps(
            {"tools": len(scan.tools), "clientRegistration": client_registration}
        )
    )


class Gateway:
    def __init__(self, store, client, plan, config, streams=None):
        self.streams = streams or client
        self.store, self.client, self.plan, self.config = store, client, plan, config
        self.url = upstream_url(plan)
        self.provider = None
        if plan.get("auth") == "oauth":
            self.provider = provider_auth(client, plan, config)
        elif plan.get("oauth") is not None:
            raise ValueError("Inconsistent OAuth configuration")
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
        if self.provider:
            self.provider.register(app)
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
        if self.provider:
            return self.provider.forward_headers(forwarded)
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
                await self.login.discover(
                    self.challenge, oauth_routes.route_cache(ROOT)
                )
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
        return self.store.state.prefix + f"limit:{minute}"

    async def refund(self, label, minute):
        if minute is None:
            return
        try:
            await self.store.state.execute(
                "EVAL", REFUND, 1, self.counter_key(minute), "tool:" + label
            )
        except (asyncio.TimeoutError, ClientError, ValueError, KeyError, TypeError):
            # Don't retry a possibly completed decrement or mask the challenge.
            print("Rate counter refund unavailable", file=sys.stderr)

    async def authorize(self, name, rpc, row, minute):
        server = self.store.tool("")
        if row and not row["enabled"]:
            await self.store.record(name, "disabled", 0, background=True)
            return rpc_error(rpc, 403, -32003, "This tool is disabled")
        if minute is None:
            return None
        # Never create unbounded metric series from client-supplied names.
        label = name if row else ""
        try:
            allowed = await self.store.state.execute(
                "EVAL",
                ADMIT,
                2,
                self.counter_key(minute),
                self.store.state.policy,
                "tool:" + label,
                server["rpm"],
                row["rpm"] if row else 0,
            )
            if allowed not in (0, 1):
                self.store.ready = False
                raise ValueError()
        except redis_state.FAILURES:
            return rpc_error(rpc, 503, -32005, "Rate counter unavailable")
        latest = self.store.tool(name)
        if not self.store.ready or (latest and not latest["enabled"]):
            if allowed:
                await self.refund(label, minute)
            if not self.store.ready:
                return rpc_error(rpc, 503, -32005, "Policy unavailable")
            await self.store.record(name, "disabled", 0, background=True)
            return rpc_error(rpc, 403, -32003, "This tool is disabled")
        if not allowed:
            await self.store.record(label, "limited", 0, background=True)
            return rpc_error(
                rpc,
                429,
                -32029,
                "Tool call rate limit reached",
                60 - int(time.time()) % 60,
            )
        return None

    async def handle(self, request):
        if self.provider:
            if request.method == "OPTIONS":
                return self.provider.preflight()
            identity = await self.provider.authenticate(request)
            request[discovery.OAUTH_IDENTITY] = discovery.fingerprint(*identity)
            # Sessions belong to the signed-in user and client, even across
            # token refresh. An unknown session after wake needs reinitialization.
            sessions = request.headers.getall("Mcp-Session-Id", [])
            if sessions and (
                len(sessions) != 1
                or self.tracker.owner(request) not in self.tracker.sessions
            ):
                raise web.HTTPNotFound(text="Unknown MCP session")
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
        if method in ("tools/list", "tools/call") and not await self.store.restore():
            return rpc_error(rpc, 503, -32005, "Dashboard policy unavailable")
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
            limited = self.store.features["rateLimits"] and (
                self.store.tool("")["rpm"] or (row and row["rpm"])
            )
            minute = int(time.time()) // 60 if limited else None
            denied = await self.authorize(name, rpc, row, minute)
            if denied is not None:
                return denied
            tool = name if row else ""
        start = time.monotonic()
        outcome = "error"
        stream = None
        try:
            target = self.url + (
                "?" + request.rel_url.raw_query_string
                if request.query_string and not self.provider
                else ""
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
                if self.provider:
                    out_headers = self.provider.response_headers(out_headers)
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
                        self.plan["auth"] = "server"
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

                async def inspect(data):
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
                            if not result.get("nextCursor"):
                                await self.store.save_catalog(scan)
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
                            filtered = await inspect(payload)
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
                    body=await inspect(data) if data else b"",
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
                await self.store.record(
                    tool,
                    outcome,
                    round((time.monotonic() - start) * 1000),
                    background=True,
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
    if sys.argv[1:] == ["--check-mcp"]:
        runtime.select_url(plan, config)
        async with ClientSession(cookie_jar=DummyCookieJar()) as client:
            await check_private_mcp(client, plan, config)
        return
    # Only deployment may initialize a policy. Wake must never recreate a lost policy.
    if sys.argv[1:] == ["--check-restore"]:
        async with ClientSession(cookie_jar=DummyCookieJar()) as client:
            store = Store(redis_state.RedisState(client, config), options["features"])
            try:
                if not await store.restore():
                    raise SystemExit("Could not restore the existing dashboard policy")
            finally:
                store.db.close()
        return
    if sys.argv[1:] == ["--check-redis"]:
        async with ClientSession(cookie_jar=DummyCookieJar()) as client:
            try:
                await redis_state.RedisState(client, config).initialize(
                    options["rateLimit"], options.get("disabled", [])
                )
                return
            except redis_state.FAILURES:
                raise SystemExit("Dashboard Redis write check failed") from None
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
        store = Store(redis_state.RedisState(client, config), options["features"])
        supervisor = runtime.Runtime(
            ROOT,
            sys.argv[1:],
            plan,
            config,
            lambda current, urls: Gateway(store, client, current, urls, streams),
            serve,
        )
        shutdown = asyncio.Event()
        for sig in (signal.SIGTERM, signal.SIGINT):
            asyncio.get_running_loop().add_signal_handler(sig, shutdown.set)
        admin = await serve(
            admin_app(store, plan, config, supervisor), options["adminPort"]
        )
        try:
            supervisor.task = asyncio.create_task(supervisor.restart(initial=True))
            await shutdown.wait()
        finally:
            await admin.cleanup()
            await supervisor.close()
            await store.drain()
            store.db.close()


if __name__ == "__main__":
    asyncio.run(main())
