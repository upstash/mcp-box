"""Local gateway and admin protocol tests. No Box or Redis account required."""

import asyncio
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer
from fakeredis import FakeRedis

from dashboard.gateway import Gateway, Store, admin_app

PLAN = {
    "name": "demo",
    "path": "/rpc",
    "port": 3000,
    "transport": "http",
    "runtime": "node",
}
CONFIG = {
    "url": "https://mcp.invalid/rpc",
    "admin": "https://admin.invalid",
    "id": "box-test",
}
TOOLS = [{"name": "echo", "description": "<untrusted>"}, {"name": "calc"}]
HEADERS = {"Origin": CONFIG["admin"], "X-MCP-Box": "dashboard"}


class Controls(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / "test.db"
        self.store = Store(self.db, 0)
        self.addCleanup(self.store.db.close)
        self.config = CONFIG.copy()
        self.client = ClientSession()
        self.addAsyncCleanup(self.client.close)
        self.gateway = Gateway(self.store, self.client, PLAN, self.config)
        self.calls = []
        self.reject = None
        self.sse = False
        upstream = web.Application()
        self.pages = {None: {"tools": TOOLS}}
        self.log = []
        self.capabilities = {"tools": {}}
        upstream.router.add_route("*", "/rpc", self.upstream)
        server = TestServer(upstream)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        self.gateway.url = str(server.make_url("/rpc"))
        app = web.Application()
        app.router.add_route("*", "/rpc", self.gateway.handle)
        self.mcp = await self.connect(app)
        self.admin = await self.connect(
            admin_app(self.store, dict(PLAN, port=server.port), self.config)
        )

    async def connect(self, app):
        client = TestClient(TestServer(app))
        await client.start_server()
        self.addAsyncCleanup(client.close)
        return client

    async def upstream(self, request):
        if request.method == "DELETE":
            self.log.append(("DELETE", request.headers))
            return web.Response(status=204)
        msg = await request.json()
        self.log.append((msg["method"], request.headers))
        if msg["method"] == "initialize":
            result = {
                "protocolVersion": "2025-03-26",
                "capabilities": self.capabilities,
                "serverInfo": {"name": "server", "version": "1"},
            }
        elif msg["method"] == "notifications/initialized":
            return web.Response(status=202)
        elif msg["method"] == "tools/list":
            result = self.pages[msg.get("params", {}).get("cursor")]
            if isinstance(result, int):
                return web.Response(status=result, text="private error")
            if result == "error":
                return web.json_response(
                    {
                        "jsonrpc": "2.0",
                        "id": msg["id"],
                        "error": {"code": -1, "message": "private error"},
                    }
                )
        else:
            if self.reject:
                return web.Response(
                    status=self.reject, headers={"WWW-Authenticate": "Bearer"}
                )
            self.calls.append(msg)
            result = {
                "content": [{"type": "text", "text": "private result"}],
                "isError": msg["params"]["name"] == "calc",
            }
        answer = {"jsonrpc": "2.0", "id": msg["id"], "result": result}
        common = {"Mcp-Session-Id": request.headers.get("Test-Session", "test-session")}
        if not self.sse:
            return web.json_response(answer, headers=common)
        response = web.StreamResponse(
            headers={**common, "Content-Type": "text/event-stream"}
        )
        await response.prepare(request)
        await response.write(b": ping\r\n\r\nid: 7\r\nevent: message\r\ndat")
        await response.write(b"a: " + json.dumps(answer).encode() + b"\r\n\r\n")
        return response

    async def rpc(self, tool=None, headers=None):
        return await self.mcp.post(
            "/rpc",
            headers=headers,
            json={
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call" if tool else "tools/list",
                "params": {"name": tool, "arguments": {"value": "private input"}}
                if tool
                else {},
            },
        )

    async def change(self, tool=None, **kw):
        response = await self.admin.post(
            "/api/policy", json={"tool": tool, **kw}, headers=HEADERS
        )
        self.assertEqual(response.status, 200)
        return await response.json()

    async def test_disabled_hidden_in_json_and_sse_and_blocked_before_forward(self):
        await self.rpc()
        await self.change("echo", enabled=False)
        for self.sse in (False, True):
            response = await self.rpc()
            self.assertEqual(response.headers["Mcp-Session-Id"], "test-session")
            body = await response.text()
            if self.sse:
                self.assertIn("id: 7", body)
                body = body.split("data: ")[1]
            self.assertEqual(
                json.loads(body)["result"],
                {"tools": [TOOLS[1]]},
            )
            self.assertEqual((await self.rpc("echo")).status, 403)
        self.assertFalse(self.calls)
        self.assertEqual((await self.admin.get("/rpc")).status, 404)
        self.assertEqual((await self.mcp.get("/api/overview")).status, 404)
        await self.change("echo", enabled=True)
        self.assertIn("private result", await (await self.rpc("echo")).text())
        self.assertEqual(len(self.calls), 1)

    async def test_mutations_require_same_origin_header_and_valid_values(self):
        await self.rpc()
        for headers in (
            {},
            {"Origin": CONFIG["admin"]},
            {**HEADERS, "Origin": "https://other.invalid"},
        ):
            res = await self.admin.post(
                "/api/policy", json={"tool": "echo", "enabled": False}, headers=headers
            )
            self.assertEqual(res.status, 403)
        for body in [
            {"enabled": False},
            {"tool": None, "enabled": False},
            {"tool": "echo", "limit": True},
            {"tool": "echo", "enabled": 1},
            {"tool": "echo", "limit": -1},
            {"tool": "echo", "limit": 1000000},
        ]:
            res = await self.admin.post("/api/policy", json=body, headers=HEADERS)
            self.assertEqual(res.status, 400)
        self.assertTrue(self.store.tool("echo")["enabled"])
        self.assertEqual(
            (await self.mcp.post("/rpc", json=[{"method": "tools/call"}])).status, 400
        )
        self.assertEqual((await self.mcp.post("/rpc", data="plain")).status, 415)
        self.assertFalse(self.calls)

    async def test_quota_is_shared_and_atomic_across_concurrent_calls(self):
        await self.rpc()
        await self.change(limit=4)
        await self.change("echo", limit=3)
        with patch("dashboard.gateway.time.time", return_value=1777777777):
            results = await asyncio.gather(*(self.rpc("echo") for _ in range(10)))
            self.assertEqual(sorted(r.status for r in results), [200] * 3 + [429] * 7)
            self.assertTrue(
                all("Retry-After" in r.headers for r in results if r.status == 429)
            )
            self.assertEqual((await self.rpc("calc")).status, 200)
            self.assertEqual((await self.rpc("calc")).status, 429)
            self.assertEqual((await self.rpc()).status, 200)
            snapshot = self.store.overview()
            self.assertEqual(len(self.calls), 4)
            self.assertEqual(snapshot["events"][1]["outcome"], "error")
            self.assertNotIn("private", json.dumps(snapshot))
        with patch("dashboard.gateway.time.time", return_value=1777777837):
            self.assertEqual((await self.rpc("echo")).status, 200)

    async def enable_redis(self):
        fake = FakeRedis()
        self.addCleanup(fake.close)

        async def rest(request):
            if request.headers.get("Authorization") != "Bearer fixture":
                return web.Response(status=401)
            command = await request.json()
            self.assertNotIn("private", json.dumps(command))
            return web.json_response({"result": fake.execute_command(*command)})

        app = web.Application()
        app.router.add_post("/", rest)
        redis = await self.connect(app)
        self.config["redis"] = {"url": str(redis.make_url("/")), "token": "fixture"}
        return fake

    async def test_redis_rest_script_enforces_both_limits_and_fails_closed(self):
        fake = await self.enable_redis()
        await self.rpc()
        await self.change("calc", limit=1)
        await self.change(limit=2)
        with patch("dashboard.gateway.time.time", return_value=1777777777):
            statuses = [
                (await self.rpc(tool)).status
                for tool in ["calc", "calc", "echo", "echo"]
            ]
            self.assertEqual(statuses, [200, 429, 200, 429])
            key = fake.keys()[0]
            self.assertTrue(key.startswith(b"mcp-box:box-test:limit:"))
            self.assertGreater(fake.ttl(key), 0)
        self.config["redis"]["token"] = "wrong"
        self.assertEqual((await self.rpc("echo")).status, 503)
        self.assertEqual(len(self.calls), 2)

    async def test_settings_and_bounded_activity_survive_reopen(self):
        await self.rpc()
        await self.change("echo", enabled=False, limit=5)
        await self.change(limit=100)
        for i in range(150):
            self.store.record("echo", "disabled", i)
        reopened = Store(self.db, 999)
        self.addCleanup(reopened.db.close)
        self.assertFalse(reopened.tool("echo")["enabled"])
        self.assertEqual(reopened.tool("echo")["rpm"], 5)
        self.assertEqual(reopened.tool("")["rpm"], 100)
        self.assertEqual(len(reopened.overview()["events"]), 100)
        self.assertEqual(sum(x["calls"] for x in reopened.overview()["usage"]), 150)

    async def page(self, cursor=None, **headers):
        res = await self.mcp.post(
            "/rpc",
            headers=headers,
            json={
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/list",
                "params": {"cursor": cursor} if cursor else {},
            },
        )
        self.assertEqual(res.status, 200)
        data = (await res.text()).split("data: ")[-1]
        return json.loads(data)["result"]

    def names(self, group="tools"):
        return [tool["name"] for tool in self.store.overview()[group]]

    async def refresh(self, headers=HEADERS):
        return await self.admin.post("/api/refresh", headers=headers, json={})

    async def test_publish_only_complete_lists_and_preserve_retired_policies(self):
        await self.rpc()
        await self.change("echo", enabled=False, limit=3)
        original = self.store.overview()
        self.pages = {
            None: {
                "tools": [{"name": "echo", "description": "changed"}],
                "nextCursor": "next",
            },
            "next": {"tools": [{"name": "new"}]},
        }
        self.sse = True
        first = await self.page()
        self.assertEqual(first["tools"], [])
        self.assertEqual(self.store.overview()["tools"], original["tools"])
        await self.page(first["nextCursor"])
        self.assertEqual(self.names(), ["echo", "new"])
        self.assertEqual(self.names("inactiveTools"), ["calc"])
        self.assertEqual(self.store.tool("echo")["description"], "changed")
        self.pages = {None: {"tools": []}}
        await self.page()
        self.assertEqual(self.names(), [])
        self.assertEqual(self.names("inactiveTools"), ["calc", "echo", "new"])
        self.assertEqual((await self.rpc("echo")).status, 403)
        self.pages = {None: {"tools": TOOLS}}
        self.assertEqual((await self.page())["tools"], [TOOLS[1]])
        self.assertEqual(self.store.tool("echo")["rpm"], 3)
        self.assertTrue(self.store.tool("echo")["last_seen"])

    async def test_abandoned_failed_and_looping_pages_cannot_publish(self):
        await self.rpc()
        before = self.store.overview()
        self.pages[None] = {"tools": [{"name": "partial"}], "nextCursor": "next"}
        await self.page()
        self.assertIsNone(self.store.tool("partial"))
        for failure, status in [
            (503, 503),
            ("error", 200),
            ({"tools": None}, 502),
            ({"tools": [{"name": ""}]}, 502),
            ({"tools": [], "nextCursor": "next"}, 502),
        ]:
            self.pages["next"] = failure
            cursor = (await self.page())["nextCursor"]
            response = await self.mcp.post(
                "/rpc",
                json={
                    "jsonrpc": "2.0",
                    "method": "tools/list",
                    "id": 4,
                    "params": {"cursor": cursor},
                },
            )
            self.assertEqual(response.status, status)
            self.assertIsNotNone(self.store.overview()["discoveryFailure"])
            self.assertIsNone(self.store.tool("partial"))
            self.assertEqual(self.store.overview()["tools"], before["tools"])
            self.assertEqual(
                self.store.overview()["lastDiscovery"], before["lastDiscovery"]
            )

    async def test_sse_error_finishes_rpc_and_survives_reopen_until_next_success(self):
        await self.rpc()
        self.sse = True
        self.pages[None] = {"tools": [{"name": "broken"}], "nextCursor": "loop"}
        self.pages["loop"] = self.pages[None]
        cursor = (await self.page())["nextCursor"]
        response = await self.mcp.post(
            "/rpc",
            json={
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/list",
                "params": {"cursor": cursor},
            },
        )
        reply = json.loads((await response.text()).split("data: ")[-1])
        self.assertEqual(reply["id"], 5)
        self.assertEqual(reply["error"]["code"], -32002)
        self.assertIsNone(self.store.tool("broken"))
        reopened = Store(self.db, 0)
        self.addCleanup(reopened.db.close)
        self.assertEqual(reopened.overview()["discoveryFailure"]["reason"], "discovery")
        self.pages[None] = {"tools": []}
        await self.page()
        self.assertIsNone(reopened.overview()["discoveryFailure"])
        self.assertEqual(self.names(), [])

    async def test_cursors_are_bound_to_the_requesting_profile_and_expire(self):
        self.pages[None] = {"tools": TOOLS, "nextCursor": "two"}
        self.pages["two"] = {"tools": []}
        cursor = (await self.page(Authorization="Bearer user"))["nextCursor"]
        body = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list",
            "params": {"cursor": cursor},
        }
        res = await self.mcp.post("/rpc", json=body)
        self.assertEqual(res.status, 400)
        self.assertEqual(self.names(), [])
        await self.page(cursor, Authorization="Bearer user")
        self.assertEqual(self.names(), ["calc", "echo"])
        self.pages[None] = {"tools": [{"name": "orphan"}], "nextCursor": "two"}
        body["params"]["cursor"] = (await self.page())["nextCursor"]
        with patch(
            "dashboard.discovery.time", **{"monotonic.return_value": float("inf")}
        ):
            res = await self.mcp.post("/rpc", json=body)
        self.assertEqual(res.status, 400)
        self.assertIsNone(self.store.tool("orphan"))

    async def test_concurrent_scans_with_identical_offsets_do_not_mix_or_rewind(self):
        self.pages[None] = {"tools": [{"name": "old"}], "nextCursor": "2"}
        first = await self.page()
        self.pages[None] = {"tools": [{"name": "new"}], "nextCursor": "2"}
        second = await self.page()
        self.assertNotEqual(first["nextCursor"], second["nextCursor"])
        self.pages["2"] = {"tools": [{"name": "new-tail"}]}
        await self.page(second["nextCursor"])
        self.pages["2"] = {"tools": [{"name": "old-tail"}]}
        await self.page(first["nextCursor"])
        self.assertEqual(self.names(), ["new", "new-tail"])
        self.assertEqual(self.names("inactiveTools"), [])

    async def test_profile_membership_is_separate_from_server_wide_policy(self):
        guest = {"Authorization": "Bearer guest-secret"}
        staff = {"Authorization": "Bearer staff-secret"}
        await self.page(**guest)
        await self.change("echo", enabled=False)
        self.pages[None] = {"tools": [TOOLS[0], {"name": "staff"}]}
        self.assertEqual((await self.page(**staff))["tools"], [{"name": "staff"}])
        self.assertEqual(self.names(), ["echo", "staff"])
        self.assertEqual(self.names("otherTools"), ["calc"])
        self.pages[None] = {"tools": []}
        await self.page(**guest)
        self.assertEqual(self.names(), [])
        self.assertEqual(self.names("otherTools"), ["echo", "staff"])
        self.assertEqual(self.names("inactiveTools"), ["calc"])
        self.assertNotIn("-secret", "".join(self.store.db.iterdump()))
        reopened = Store(self.db, 0)
        self.addCleanup(reopened.db.close)
        for group in ("tools", "otherTools", "inactiveTools", "lastDiscovery"):
            self.assertEqual(reopened.overview()[group], self.store.overview()[group])

    async def test_reconnecting_sessions_share_capability_profiles(self):
        for session, caps, tools in [
            ("first", {}, TOOLS),
            ("rich", {"roots": {}}, [{"name": "roots"}]),
            ("second", {}, [TOOLS[0]]),
        ]:
            await self.mcp.post(
                "/rpc",
                headers={"Test-Session": session},
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {"capabilities": caps},
                },
            )
            self.pages[None] = {"tools": tools}
            await self.page(**{"Mcp-Session-Id": session})
        self.assertEqual(self.names(), ["echo"])
        self.assertEqual(self.names("otherTools"), ["roots"])
        self.assertEqual(self.names("inactiveTools"), ["calc"])

    async def test_refresh_lists_every_page_without_forwarding_credentials(self):
        self.assertEqual((await self.refresh({})).status, 403)
        await self.admin.get("/api/overview")
        self.assertEqual(self.log, [])
        self.sse = True
        self.pages = {
            None: {"tools": [TOOLS[1]], "nextCursor": "two"},
            "two": {"tools": [TOOLS[0]]},
        }
        response = await self.refresh(
            dict(HEADERS, Authorization="Basic admin-secret", Cookie="test=secret")
        )
        self.assertEqual(response.status, 200)
        self.assertEqual(self.names(), ["calc", "echo"])
        self.assertEqual(self.store.overview()["discoverySource"], "dashboard")
        self.assertEqual(
            [m for m, h in self.log],
            [
                "initialize",
                "notifications/initialized",
                "tools/list",
                "tools/list",
                "DELETE",
            ],
        )
        for method, headers in self.log:
            self.assertNotIn("Authorization", headers)
            self.assertNotIn("Cookie", headers)
            if method != "initialize":
                self.assertEqual(headers.get("Mcp-Session-Id"), "test-session")
                self.assertEqual(headers.get("MCP-Protocol-Version"), "2025-03-26")
        self.capabilities = {}
        self.assertEqual((await self.refresh()).status, 200)
        self.assertEqual(self.names(), [])
        self.assertEqual(self.names("inactiveTools"), ["calc", "echo"])

    async def test_failed_refresh_keeps_snapshot_and_sanitizes_errors(self):
        await self.rpc()
        self.pages[None] = {"tools": [{"name": "partial"}], "nextCursor": "next"}
        for failure, status in [(503, 502), (401, 403), ("error", 502)]:
            self.pages["next"] = failure
            response = await self.refresh()
            self.assertEqual(response.status, status)
            self.assertNotIn("private", await response.text())
            self.assertEqual(self.names(), ["calc", "echo"])
            self.assertIsNone(self.store.tool("partial"))
            self.assertEqual(self.log[-1][0], "DELETE")

    async def test_legacy_tools_are_unverified_until_first_complete_list(self):
        path = Path(self.tmp.name) / "old.db"
        legacy = sqlite3.connect(path)
        legacy.executescript("""CREATE TABLE tools(name TEXT PRIMARY KEY,description TEXT DEFAULT '',
            enabled INTEGER DEFAULT 1,rpm INTEGER DEFAULT 0,minute INTEGER DEFAULT 0,used INTEGER DEFAULT 0);
            INSERT INTO tools(name,enabled,rpm) VALUES('echo',0,17);""")
        legacy.close()
        store = Store(path, 0)
        self.addCleanup(store.db.close)
        self.assertIsNone(store.overview()["lastDiscovery"])
        self.assertIsNone(store.overview()["inactiveTools"][0]["lastSeen"])
        scan = store.start_scan("default")
        scan.add({"tools": TOOLS})
        store.publish(scan)
        self.assertEqual(store.visible(TOOLS), [TOOLS[1]])
        self.assertEqual(store.tool("echo")["rpm"], 17)

    async def check_auth_quota(self, redis):
        await self.rpc()
        self.config["serverAuth"] = True
        await self.change(limit=1)
        await self.change("echo", limit=1)
        caller = {"Authorization": "Bearer fixture"}
        with patch("dashboard.gateway.time.time", return_value=1777777777) as clock:
            for status in [401, 403, 401, 403, 401]:
                self.reject = status
                response = await self.rpc("echo", headers=caller)
                self.assertEqual(response.status, status)
                self.assertEqual(response.headers["WWW-Authenticate"], "Bearer")
            self.reject = None
            self.assertEqual((await self.rpc("echo", headers=caller)).status, 200)
            self.assertEqual((await self.rpc("echo", headers=caller)).status, 429)
            self.assertEqual((await self.rpc("calc", headers=caller)).status, 429)
            old_minute = clock.return_value // 60
            clock.return_value += 60
            self.assertEqual((await self.rpc("echo", headers=caller)).status, 200)
            await self.gateway.refund("echo", old_minute)
            self.assertEqual((await self.rpc("echo", headers=caller)).status, 429)
            if redis is not None:
                key = self.gateway.counter_key(old_minute)
                redis.delete(key)
                await self.gateway.refund("echo", old_minute)
                self.assertFalse(redis.exists(key))
            self.assertEqual(len(self.calls), 2)

    async def test_auth_rejections_refund_sqlite_counters(self):
        await self.check_auth_quota(None)

    async def test_auth_rejections_refund_redis_counters(self):
        await self.check_auth_quota(await self.enable_redis())
