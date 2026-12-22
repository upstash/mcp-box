"""Exercise the shipped supervisor and its real HTTP listeners without a Box."""

import asyncio
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from aiohttp import ClientError, ClientSession, ClientTimeout, TCPConnector, web
from aiohttp.test_utils import unused_port
from fakeredis import FakeRedis

from dashboard.dashboard_auth import COOKIE, digest
from dashboard.runtime import Runtime


class Supervisor(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for asset in [
            "gateway.py",
            "runtime.py",
            "dashboard_auth.py",
            "signin.html",
            "redis_state.py",
            "discovery.py",
            "oauth_routes.py",
            "provider_auth.py",
            "index.html",
            "dashboard.js",
            "dashboard.css",
            "docs.html",
            "docs.js",
            "signin.js",
        ]:
            shutil.copyfile(
                Path(__file__).resolve().parents[1] / "dashboard" / asset,
                self.root / asset,
            )
        self.active = 0
        self.redis_online = True
        self.db = FakeRedis(decode_responses=True)
        self.addCleanup(self.db.close)
        for name in ["test", "fixture"]:
            self.db.hset("mcp-box:{" + name + "}:policy", "server", "[true,1]")
            prefix = "mcp-box:{" + name + "}:"
            self.db.hset(prefix + "deployment", "session", "current")
            self.db.hset(prefix + "owner", "owner", "owner@example.com")
            self.db.set(
                prefix + "auth:current:session:" + digest("x" * 43),
                "owner@example.com|owner",
            )
        self.cookie = {"Cookie": COOKIE + "=" + "x" * 43}
        self.commands = []
        self.encodings = []
        self.auth = False
        self.unavailable = 0
        self.forwarded = []
        self.meta_path = "/.well-known/oauth-protected-resource"
        app = web.Application()
        app.router.add_get("/rpc", self.quiet)
        app.router.add_post("/rpc", self.reply)
        app.router.add_post("/redis", self.redis)
        for path in (self.meta_path, self.meta_path + "/rpc", "/rpc"):
            app.router.add_options(path, self.preflight)
        app.router.add_get(self.meta_path + "/rpc", self.metadata)
        app.router.add_get(self.meta_path, self.redirect)
        runner = web.AppRunner(app, handler_cancellation=True, shutdown_timeout=1)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        await web.TCPSite(runner, "127.0.0.1", 0).start()
        port = runner.addresses[0][1]
        admin, public = unused_port(), unused_port()
        while admin == public:
            public = unused_port()
        self.admin = f"http://127.0.0.1:{admin}"
        self.url = f"http://127.0.0.1:{public}/rpc"
        plan = {
            "name": "fixture",
            "runtime": "node",
            "transport": "http",
            "port": port,
            "path": "/rpc",
            "dashboard": {
                "rateLimit": 1,
                "gatewayPort": public,
                "adminPort": admin,
                "features": {
                    "rateLimits": True,
                    "toolControls": True,
                    "activity": True,
                    "publicDocs": True,
                },
            },
        }
        config = {
            "deploymentId": "test",
            "sessionId": "current",
            "admin": self.admin,
            "url": self.url,
            "redis": {"url": f"http://127.0.0.1:{port}/redis"},
        }
        (self.root / "deployment.json").write_text(json.dumps(plan))
        (self.root / "dashboard.json").write_text(json.dumps(config))
        self.client = ClientSession(
            connector=TCPConnector(limit=130),
            timeout=ClientTimeout(total=None, sock_connect=2),
        )
        self.addAsyncCleanup(self.client.close)

    async def quiet(self, request):
        out = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        self.active += 1
        try:
            await out.prepare(request)
            await asyncio.Event().wait()
        finally:
            self.active -= 1

    async def preflight(self, _request):
        return web.Response(status=204, headers={"Access-Control-Allow-Origin": "*"})

    async def redirect(self, _request):
        raise web.HTTPFound(self.meta_path + "/rpc")

    async def metadata(self, request):
        self.forwarded.append((request.path_qs, request.headers))
        return web.json_response(
            {
                "resource": getattr(self, "resource", self.url),
                "authorization_servers": ["https://issuer.example.invalid"],
            },
            headers={"Access-Control-Allow-Origin": "*", "Set-Cookie": "discard=1"},
        )

    async def reply(self, request):
        self.encodings.append(request.headers.get("Accept-Encoding", ""))
        msg = await request.json()
        if self.auth:
            if self.unavailable:
                self.unavailable -= 1
                return web.Response(status=503)
            self.forwarded.append((request.path_qs, request.headers))
            if request.headers.get("Authorization") not in (
                "Bearer test-first",
                "Bearer test-next",
            ):
                return web.Response(
                    status=401,
                    headers={
                        "WWW-Authenticate": 'Bearer resource_metadata="https://mcp.example.invalid/.well-known/oauth-protected-resource/rpc"'
                    },
                )
        result = {"tools": [{"name": "echo"}]} if msg["method"] == "tools/list" else {}
        return web.json_response({"jsonrpc": "2.0", "id": msg["id"], "result": result})

    async def redis(self, request):
        command = (await request.json())[0]
        self.commands.append(command)
        if not self.redis_online:
            return web.Response(status=503)
        self.assertNotIn("Authorization", request.headers)
        result = self.db.execute_command(*await request.json())
        return web.json_response(
            {"result": list(result) if isinstance(result, set) else result}
        )

    async def spawn(self, *args):
        return await asyncio.create_subprocess_exec(
            sys.executable,
            "-I",
            str(self.root / "gateway.py"),
            *args,
            stderr=asyncio.subprocess.PIPE,
        )

    async def stop(self, process):
        if process.returncode is None:
            process.terminate()
        await asyncio.wait_for(process.communicate(), 5)

    async def start(self, *args):
        # The fixture listener is already up. The child models the server's lifetime.
        process = await self.spawn(
            *(args or (sys.executable, "-c", "import time; time.sleep(60)"))
        )
        self.process = process
        self.addAsyncCleanup(self.stop, process)
        for _ in range(100):
            if process.returncode is not None:
                self.fail((await process.stderr.read()).decode())
            try:
                async with self.client.get(
                    self.admin + "/api/overview", timeout=2, headers=self.cookie
                ) as response:
                    if not self.redis_online:
                        self.assertEqual(response.status, 503)
                        return None
                    self.assertEqual(response.status, 200)
                    result = await response.json()
                    if result["status"] != "starting":
                        return result
                    await asyncio.sleep(0.05)
            except ClientError:
                await asyncio.sleep(0.05)
        self.fail("gateway did not start")

    async def rpc(self, method, **kwargs):
        msg = {"jsonrpc": "2.0", "id": 1, "method": method, "params": {"name": "echo"}}
        async with self.client.post(
            self.url, json=msg, timeout=4, **kwargs
        ) as response:
            return response.status, await response.json()

    async def test_crashed_server_restarts_and_recovers_requests(self):
        fixture = Path(__file__).parent / "fixtures" / "http" / "server.mjs"
        self.configure(auth="bearer", port=unused_port())
        marker = self.root / "crash"
        code = """
const fs = require("node:fs");
const marker = process.argv[1];
process.env.TEST_MARKER="fixture-only";
if (!fs.existsSync(marker))
  setInterval(() => { if (fs.existsSync(marker)) process.exit(42); }, 40);
import(process.argv[2]);
"""
        result = await self.start(
            "node", "-e", code, str(marker), fixture.resolve().as_uri()
        )
        self.assertEqual(result["status"], "running")
        self.assertEqual((await self.rpc("tools/list"))[0], 200)
        marker.touch()
        await self.wait_status("starting")
        self.assertEqual((await self.client.get(self.url)).status, 503)
        healthy = await self.wait_status("running")
        self.assertTrue(
            any("Restarting in" in event["message"] for event in healthy["events"])
        )
        self.assertEqual(
            (await self.rpc("tools/list"))[1]["result"]["tools"][0]["name"], "echo"
        )

    async def test_docs_can_be_private_from_the_first_boot(self):
        options = self.configure()["dashboard"]
        options["features"]["publicDocs"] = False
        self.configure(dashboard=options)
        await self.start()
        self.assertIn(
            'id="signin"', await (await self.client.get(self.admin + "/docs")).text()
        )
        self.assertEqual((await self.client.get(self.admin + "/api/docs")).status, 401)
        self.assertEqual(
            (
                await self.client.get(self.admin + "/api/docs", headers=self.cookie)
            ).status,
            200,
        )

    async def test_repeated_failures_exhaust_restart_budget(self):
        supervisor = Runtime(
            self.root,
            [],
            json.loads((self.root / "deployment.json").read_text()),
            json.loads((self.root / "dashboard.json").read_text()),
            None,
            None,
        )

        async def fail(**kwargs):
            supervisor.state = "failed"

        with (
            patch("dashboard.runtime.RESTART_DELAYS", (0, 0, 0)),
            patch.object(
                supervisor, "restart", new=AsyncMock(side_effect=fail)
            ) as restart,
        ):
            await supervisor.recover()
            self.assertEqual(restart.await_count, 3)
            self.assertEqual(supervisor.state, "failed")
            await supervisor.close()

    async def test_quiet_subscriptions_release_connections_and_leave_room_for_rpc(self):
        await self.start()
        for _ in range(2):
            streams = await asyncio.wait_for(
                asyncio.gather(*(self.client.get(self.url) for _ in range(105))), 12
            )
            try:
                self.assertEqual(self.active, 105)
                self.assertEqual((await self.rpc("ping"))[0], 200)
            finally:
                for stream in streams:
                    stream.close()
            for _ in range(100):
                if not self.active:
                    break
                await asyncio.sleep(0.02)
            self.assertEqual(self.active, 0)
        self.assertEqual((await self.rpc("ping"))[0], 200)

    async def test_redis_outage_on_wake_recovers_without_losing_policy(
        self,
    ):
        for online in [False, True]:
            self.redis_online = online
            probe = await self.spawn("--check-redis")
            await asyncio.wait_for(probe.communicate(), 8)
            self.assertEqual(probe.returncode == 0, online)
        self.assertEqual(self.commands, ["EVAL", "EVAL"])
        self.commands.clear()
        self.redis_online = False
        overview = await self.start()
        self.assertIsNone(overview)
        self.assertEqual((await self.client.get(self.admin + "/")).status, 200)
        self.assertEqual((await self.rpc("ping"))[0], 200)
        self.assertEqual((await self.rpc("tools/list"))[0], 503)
        self.assertEqual((await self.rpc("tools/call"))[0], 503)
        self.redis_online = True
        self.assertEqual(
            (
                await self.rpc(
                    "tools/list", headers={"Accept-Encoding": "br, unsupported-test"}
                )
            )[0],
            200,
        )
        self.assertNotIn("unsupported-test", self.encodings[-1])
        self.assertEqual((await self.rpc("tools/call"))[0], 200)
        self.assertFalse((self.root / "dashboard.db").exists())

    def require_auth(self):
        path = self.root / "deployment.json"
        path.write_text(json.dumps(dict(json.loads(path.read_text()), auth="server")))
        config = self.root / "dashboard.json"
        config.write_text(
            json.dumps(
                {
                    "admin": self.admin,
                    "url": "https://mcp.example.invalid/rpc",
                    "deploymentId": "fixture",
                    "sessionId": "current",
                    "redis": json.loads(config.read_text())["redis"],
                }
            )
        )

    async def test_gateway_oauth_restarts_without_contacting_the_issuer(self):
        path = self.root / "deployment.json"
        oauth = {"provider": "clerk", "issuer": "https://offline.invalid"}
        path.write_text(
            json.dumps(dict(json.loads(path.read_text()), auth="oauth", oauth=oauth))
        )
        for _ in range(2):
            overview = await self.start()
            self.assertFalse(overview["serverAuth"])
            self.assertEqual(overview["oauth"], oauth)
            async with self.client.post(self.url) as response:
                self.assertEqual(response.status, 401)
                self.assertIn(
                    self.meta_path + "/rpc", response.headers["WWW-Authenticate"]
                )
            async with self.client.get(
                self.url.removesuffix("/rpc") + self.meta_path + "/rpc"
            ) as response:
                self.assertEqual(
                    (await response.json())["authorization_servers"], [oauth["issuer"]]
                )
            async with self.client.get(
                self.admin + "/api/docs", headers=self.cookie
            ) as response:
                doc = await response.json()
                self.assertEqual(doc["auth"], "oauth")
                self.assertEqual(doc["oauth"], {"provider": "clerk"})
            public = await self.client.get(self.admin + "/api/docs")
            self.assertEqual(public.status, 200)
            self.assertEqual(await public.json(), doc)
            self.assertNotIn(oauth["issuer"], str(doc))
            await self.stop(self.process)

    async def test_server_auth_refuses_to_expose_an_anonymous_server(self):
        self.require_auth()
        overview = await self.start()
        self.assertEqual(overview["status"], "failed")
        self.assertEqual((await self.client.get(self.url)).status, 503)
        self.assertIsNone(self.process.returncode)
        self.assertIn(
            b"expected a 401 Bearer challenge",
            await asyncio.wait_for(self.process.stderr.readline(), 2),
        )

    async def test_oauth_metadata_and_authenticated_tools_are_separate(self):
        self.require_auth()
        self.auth = True
        self.assertTrue((await self.start())["serverAuth"])
        root = self.url.removesuffix("/rpc")
        metadata = root + self.meta_path + "/rpc"
        spoof = {
            "x-forwarded-host": "wrong.invalid",
            "forwarded": "host=wrong.invalid",
            "X-Forwarded-Proto": "http",
            "Authorization": "Bearer test-first",
            "Cookie": "session=local",
        }
        r = await self.client.get(metadata + "?unused=1", headers=spoof)
        self.assertEqual(r.status, 200)
        self.assertEqual(r.headers["Access-Control-Allow-Origin"], "*")
        self.assertNotIn("Set-Cookie", r.headers)
        path, seen = self.forwarded[-1]
        self.assertEqual(path, self.meta_path + "/rpc")
        self.assertEqual(seen["X-Forwarded-Host"], "mcp.example.invalid")
        self.assertEqual(seen["X-Forwarded-Proto"], "https")
        for field in ("Authorization", "Cookie", "Forwarded"):
            self.assertNotIn(field, seen)
        for url in [self.url, metadata]:
            self.assertEqual((await self.client.options(url)).status, 204)
        self.assertEqual((await self.client.get(root + self.meta_path)).status, 502)
        self.assertEqual((await self.client.post(metadata, json={})).status, 405)
        for path in ["/api/overview", "/token", "/other", self.meta_path + "/other"]:
            self.assertEqual((await self.client.get(root + path)).status, 404)

        challenge = await self.client.post(
            self.url, json={"jsonrpc": "2.0", "method": "initialize", "id": 1}
        )
        self.assertEqual(challenge.status, 401)
        self.assertIn("resource_metadata", challenge.headers["WWW-Authenticate"])
        self.assertEqual(
            (
                await self.client.post(
                    self.url,
                    json={
                        "jsonrpc": "2.0",
                        "method": "tools/call",
                        "id": 1,
                        "params": {"name": "echo"},
                    },
                )
            ).status,
            401,
        )
        self.assertEqual((await self.rpc("tools/list", headers=spoof))[0], 200)
        self.assertEqual(
            self.forwarded[-1][1]["X-Forwarded-Host"], "mcp.example.invalid"
        )
        self.assertNotIn("Forwarded", self.forwarded[-1][1])
        self.assertEqual(self.forwarded[-1][1]["Authorization"], "Bearer test-first")
        mutation = {**self.cookie, "Origin": self.admin, "X-MCP-Box": "dashboard"}
        policy = await self.client.post(
            self.admin + "/api/policy",
            json={"tool": "echo", "enabled": False},
            headers=mutation,
        )
        self.assertEqual(policy.status, 200)
        newer = {"Authorization": "Bearer test-next"}
        self.assertEqual(
            (await self.rpc("tools/list", headers=newer))[1]["result"]["tools"], []
        )
        self.assertEqual((await self.rpc("tools/call", headers=newer))[0], 403)
        self.assertEqual(
            (
                await self.client.post(
                    self.admin + "/api/refresh", json={}, headers=mutation
                )
            ).status,
            403,
        )
        overview = await (
            await self.client.get(self.admin + "/api/overview", headers=self.cookie)
        ).text()
        self.assertNotIn("Bearer test-", overview)
        self.assertNotIn("session=local", overview)

    async def test_server_auth_retries_a_temporary_startup_error(self):
        self.require_auth()
        self.auth = True
        self.unavailable = 2
        self.assertTrue((await self.start())["serverAuth"])
        self.assertEqual(self.unavailable, 0)

    def configure(self, **changes):
        path = self.root / "deployment.json"
        plan = json.loads(path.read_text())
        plan.update(changes)
        path.write_text(json.dumps(plan))
        return plan

    async def settings(self, **changes):
        url = self.admin + "/api/settings"
        if changes:
            return await self.client.post(
                url,
                json=changes,
                headers={**self.cookie, "Origin": self.admin, "X-MCP-Box": "dashboard"},
            )
        async with self.client.get(url, headers=self.cookie) as response:
            self.assertEqual(response.status, 200)
            return await response.json()

    async def wait_status(self, expected):
        for _ in range(130):
            current = await self.settings()
            if current["state"] == expected:
                return current
            await asyncio.sleep(0.05)
        self.fail(str(current))

    async def test_restored_box_retains_policy_and_members_but_rotates_all_links_and_sessions(
        self,
    ):
        path = self.root / "dashboard.json"
        config = json.loads(path.read_text())
        config.update(id="replacement", deploymentId="test", sessionId="new")
        path.write_text(json.dumps(config))
        self.configure(
            auth="bearer", pending=["TEST_MARKER", "OPTIONAL"], port=unused_port()
        )
        command = (
            "node",
            str((Path(__file__).parent / "fixtures" / "http" / "server.mjs").resolve()),
        )
        prefix = "mcp-box:{test}:"
        self.db.hset(prefix + "policy", "tool:echo", "[false,3]")
        self.db.hset(prefix + "members", "Sam", "grant")
        self.db.hset(prefix + "deployment", "session", "new")
        old, new = prefix + "auth:old:", prefix + "auth:new:"
        for kind in ("link", "session", "invite"):
            self.db.set(old + kind + ":" + digest("y" * 43), "Sam|grant")
        self.db.set(new + "session:" + digest("x" * 43), "owner@example.com|owner")
        verify = await self.spawn("--check-restore")
        await verify.communicate()
        self.assertEqual(verify.returncode, 0)
        info = await self.start(*command)
        self.assertEqual(info["status"], "needs-configuration")
        self.assertEqual((await self.client.get(self.url)).status, 503)
        team = await self.client.get(self.admin + "/api/team", headers=self.cookie)
        self.assertEqual((await team.json())["members"][0]["label"], "Sam")
        resp = await self.client.get(
            self.admin + "/api/docs", headers={"Cookie": COOKIE + "=" + "y" * 43}
        )
        self.assertEqual(resp.status, 200)
        self.assertNotIn("isOwner", await resp.json())
        denied = await self.client.get(
            self.admin + "/api/overview", headers={"Cookie": COOKIE + "=" + "y" * 43}
        )
        self.assertEqual(denied.status, 401)
        for invite in [True, False]:
            resp = await self.client.post(
                self.admin + "/api/verify",
                headers={"Origin": self.admin, "X-MCP-Box": "dashboard"},
                json={"token": "y" * 43, "invite": invite},
            )
            self.assertEqual(resp.status, 401)
        self.db.set(new + "link:" + digest("z" * 43), "owner@example.com|owner")
        resp = await self.client.post(
            self.admin + "/api/verify",
            headers={"Origin": self.admin, "X-MCP-Box": "dashboard"},
            json={"token": "z" * 43},
        )
        self.assertEqual(resp.status, 200)
        initial = await self.settings()
        self.assertEqual(initial["missing"], ["TEST_MARKER", "OPTIONAL"])
        self.db.hset(prefix + "deployment", "session", "stale")
        update = {
            "revision": initial["revision"],
            "changes": {"TEST_MARKER": "fixture-only", "OPTIONAL": None},
        }
        self.assertEqual((await self.settings(**update)).status, 503)
        self.assertFalse((self.root / "environment.json").exists())
        self.db.hset(prefix + "deployment", "session", "new")
        self.assertEqual((await self.settings(**update)).status, 200)
        current = await self.wait_status("running")
        self.assertEqual(current["required"], [])
        self.assertEqual(
            json.loads(self.db.hget(prefix + "deployment", "runtime")),
            {"envKeys": ["TEST_MARKER"], "oauth": None},
        )
        self.assertEqual((await self.rpc("tools/call"))[0], 403)
        await self.stop(self.process)
        self.assertEqual((await self.start(*command))["status"], "running")
        self.assertEqual((await self.rpc("tools/call"))[0], 403)

    async def test_restore_never_reinitializes_missing_or_malformed_policy(self):
        for policy in (None, "bogus"):
            key = "mcp-box:{test}:policy"
            self.db.delete(key)
            if policy:
                self.db.hset(key, "server", policy)
            verify = await self.spawn("--check-restore")
            await verify.communicate()
            self.assertNotEqual(verify.returncode, 0)
            self.assertEqual(self.db.hget(key, "server"), policy)

    async def test_setup_is_owner_only_and_keys_are_write_only(self):
        self.configure(auth="bearer", required=["UPSTASH_EMAIL", "UPSTASH_API_KEY"])
        self.assertEqual((await self.start())["status"], "needs-configuration")
        self.assertEqual((await self.client.get(self.url)).status, 503)
        first = await self.settings()
        self.assertEqual(first["missing"], ["UPSTASH_EMAIL", "UPSTASH_API_KEY"])
        prefix = "mcp-box:{test}:"
        self.db.hset(prefix + "members", "teammate", "grant")
        self.db.set(
            prefix + "auth:current:session:" + digest("y" * 43), "teammate|grant"
        )
        for route in ["/api/features", "/api/settings"]:
            self.assertEqual((await self.client.get(self.admin + route)).status, 401)
            member = {"Cookie": COOKIE + "=" + "y" * 43}
            self.assertEqual(
                (await self.client.get(self.admin + route, headers=member)).status, 403
            )
            member.update({"Origin": self.admin, "X-MCP-Box": "dashboard"})
            self.assertEqual(
                (
                    await self.client.post(self.admin + route, json={}, headers=member)
                ).status,
                403,
            )
            self.assertEqual(
                (
                    await self.client.post(
                        self.admin + route, json={}, headers=self.cookie
                    )
                ).status,
                403,
            )
        revision = first["revision"]
        for bad in (
            {"changes": {"UPSTASH_BOX_API_KEY": "x"}},
            {"changes": {"PORT": "33"}},
            {"changes": {"PATH": "x"}},
            {"changes": {"bad-key": "x"}},
            {"changes": {"ENV_VAR": 123}},
            {"changes": {"MCP_BOX_ORIGIN": "x"}},
            {"changes": {"UPSTASH_REDIS_REST_TOKEN": "x"}},
            {"changes": {"KEY": "a\0b"}},
            {"features": {}},
        ):
            self.assertEqual(
                (await self.settings(revision=revision, **bad)).status, 400
            )
        response = await self.settings(
            revision=revision,
            changes={
                "UPSTASH_EMAIL": "private@invalid.test",
                "UPSTASH_API_KEY": "dedicated-secret-test",
            },
        )
        self.assertEqual(response.status, 200)
        self.assertNotIn("private@invalid", await response.text())
        self.assertEqual((await self.settings(revision=revision)).status, 409)
        # This test listener omits MCP capabilities. Saved values survive a failed scan.
        state = await self.wait_status("discovery-failed")
        self.assertEqual(state["missing"], [])
        self.assertEqual(state["keys"], ["UPSTASH_API_KEY", "UPSTASH_EMAIL"])
        self.assertNotIn("dedicated-secret-test", json.dumps(state))
        for key in self.db.keys("*"):
            self.assertNotIn("dedicated-secret-test", str(self.db.dump(key)))
        self.assertEqual((self.root / "environment.json").stat().st_mode & 0o777, 0o600)
        self.assertEqual(
            (
                await self.settings(
                    revision=state["revision"], changes={"UPSTASH_API_KEY": None}
                )
            ).status,
            200,
        )
        state = await self.wait_status("needs-configuration")
        self.assertNotIn(
            "dedicated-secret-test", (self.root / "environment.json").read_text()
        )
        self.assertEqual(state["missing"], ["UPSTASH_API_KEY"])
        self.assertEqual((await self.client.get(self.url)).status, 503)

    async def test_real_http_restart_bad_config_recovers_scans_and_wakes(self):
        fixture = Path(__file__).parent / "fixtures" / "http" / "server.mjs"
        self.configure(auth="bearer", port=unused_port(), required=["TEST_MARKER"])
        command = ("node", str(fixture.resolve()))
        self.assertEqual((await self.start(*command))["status"], "needs-configuration")
        first = await self.settings()
        response = await self.settings(
            revision=first["revision"], changes={"TEST_MARKER": "wrong"}
        )
        self.assertEqual(response.status, 200)
        bad = await self.wait_status("failed")
        self.assertEqual((await self.client.get(self.url)).status, 503)
        response = await self.settings(
            revision=bad["revision"],
            changes={
                "TEST_MARKER": "fixture-only",
                "RESEND_API_KEY": "dedicated-service-key",
                "LABEL": "$(touch never-run)\n'quoted'",
            },
        )
        self.assertEqual(response.status, 200)
        healthy = await self.wait_status("running")
        self.assertTrue(
            any(e["message"] == "Tool catalog refreshed" for e in healthy["events"])
        )
        self.assertEqual(
            (await self.rpc("tools/list"))[1]["result"]["tools"][0]["name"], "echo"
        )
        self.assertEqual(
            (await self.settings(revision=healthy["revision"])).status, 200
        )
        await self.wait_status("running")
        await self.stop(self.process)
        woke = await self.start(*command)
        self.assertEqual(woke["status"], "running")
        self.assertEqual([tool["name"] for tool in woke["tools"]], ["echo"])
        self.assertEqual((await self.rpc("ping"))[0], 200)

    async def test_dormant_provider_preview_cannot_access_mcp_and_invalid_changes_are_rejected(
        self,
    ):
        self.configure(auth="bearer")
        path = self.root / "dashboard.json"
        config = json.loads(path.read_text())
        port = unused_port()
        config["alternate"] = {"origin": "https://other.invalid", "port": port}
        path.write_text(json.dumps(config))
        await self.start()
        url = f"http://127.0.0.1:{port}/rpc"
        self.assertEqual((await self.client.post(url, json={})).status, 404)
        settings = await self.settings()
        for issuer in (
            "http://unsafe.test",
            "https://db.upstash.io",
            "https://127.0.0.1",
            "https://other.invalid/path",
        ):
            self.assertEqual(
                (
                    await self.settings(
                        revision=settings["revision"],
                        oauth={"provider": "workos", "issuer": issuer},
                    )
                ).status,
                400,
            )
        self.assertEqual((await self.rpc("ping"))[0], 200)
        await self.stop(self.process)
        self.configure(
            auth="oauth",
            oauth={"issuer": "https://offline.invalid", "provider": "clerk"},
        )
        await self.start()
        self.assertEqual((await self.client.get(self.url)).status, 404)
        self.assertEqual((await self.client.post(url, json={})).status, 401)
        current = await self.settings()
        self.assertEqual(
            (await self.settings(revision=current["revision"], oauth=None)).status, 200
        )
        await self.wait_status("discovery-failed")
        self.assertEqual((await self.client.post(url, json={})).status, 404)
        self.assertEqual((await self.rpc("ping"))[0], 200)

    async def test_environment_is_literal_and_bound_to_the_active_origin(self):
        from dashboard.runtime import environment

        values = {
            "PORT": "123",
            "HOST": "elsewhere",
            "MCP_BOX_ORIGIN": "ignore",
            "PUBLIC_URL": "${MCP_BOX_ORIGIN}",
            "X": "${HOME}",
            "PARTIAL": "test-${MCP_BOX_ORIGIN}",
            "LITERAL": "$(echo 'ok')",
        }
        result = environment(
            values, {"transport": "http", "port": 3000}, "https://example.invalid/mcp"
        )
        self.assertEqual(result["PORT"], "3000")
        self.assertEqual(result["HOST"], "127.0.0.1")
        self.assertEqual(result["PUBLIC_URL"], "https://example.invalid")
        self.assertEqual(result["MCP_BOX_ORIGIN"], "https://example.invalid")
        for name in ["X", "PARTIAL", "LITERAL"]:
            self.assertEqual(result[name], values[name])

    async def test_settings_restart_discovers_again_instead_of_reusing_stale_pin(self):
        self.require_auth()
        self.auth = True
        self.resource = "https://mcp.example.invalid"
        self.configure(required=["SERVICE_KEY"])
        (self.root / "environment.json").write_text(
            json.dumps({"SERVICE_KEY": "fixture"})
        )
        self.assertEqual((await self.start())["status"], "running")
        cache = self.root / "oauth-routes.json"
        self.assertTrue(cache.exists())
        self.resource = "https://wrong.invalid"
        current = await self.settings()
        self.assertEqual(
            (await self.settings(revision=current["revision"])).status, 200
        )
        failed = await self.wait_status("failed")
        self.assertFalse(cache.exists())
        self.resource = "https://mcp.example.invalid"
        self.assertEqual((await self.settings(revision=failed["revision"])).status, 200)
        await self.wait_status("running")
        self.assertTrue(cache.exists())

    async def test_deferred_native_auth_requires_challenge_and_valid_metadata(self):
        self.require_auth()
        self.configure(required=["SERVICE_KEY"])
        self.auth = True
        initial = await self.start()
        self.assertTrue(initial["serverAuth"])
        self.assertEqual(initial["status"], "needs-configuration")
        settings = await self.settings()
        self.resource = "https://wrong.invalid/rpc"
        self.assertEqual(
            (
                await self.settings(
                    revision=settings["revision"], changes={"SERVICE_KEY": "test-key"}
                )
            ).status,
            200,
        )
        refused = await self.wait_status("failed")
        self.assertEqual((await self.client.post(self.url, json={})).status, 503)
        self.resource = "https://mcp.example.invalid"
        self.assertEqual(
            (await self.settings(revision=refused["revision"])).status, 200
        )
        await self.wait_status("running")
        self.assertEqual(
            (
                await self.client.post(
                    self.url, json={"method": "initialize", "jsonrpc": "2.0", "id": 1}
                )
            ).status,
            401,
        )
        self.assertEqual(
            (
                await self.rpc(
                    "tools/list", headers={"Authorization": "Bearer test-next"}
                )
            )[0],
            200,
        )
