"""Exercise the shipped supervisor and its real HTTP listeners without a Box."""

import asyncio
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from aiohttp import ClientError, ClientSession, ClientTimeout, TCPConnector, web
from aiohttp.test_utils import unused_port


class Supervisor(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for asset in ["gateway.py", "discovery.py", "oauth_routes.py", "index.html"]:
            shutil.copyfile(
                Path(__file__).resolve().parents[1] / "dashboard" / asset,
                self.root / asset,
            )
        self.active = 0
        self.redis_online = False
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
            "dashboard": {"rateLimit": 1, "gatewayPort": public, "adminPort": admin},
        }
        config = {
            "id": "test",
            "admin": self.admin,
            "url": self.url,
            "redis": {"url": f"http://127.0.0.1:{port}/redis", "token": "fake"},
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
                "resource": self.url,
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
        return web.json_response({"result": "PONG" if command == "PING" else 1})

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

    async def start(self):
        # The fixture listener is already up. The child models the server's lifetime.
        process = await self.spawn(sys.executable, "-c", "import time; time.sleep(60)")
        self.addAsyncCleanup(self.stop, process)
        for _ in range(100):
            if process.returncode is not None:
                self.fail((await process.stderr.read()).decode())
            try:
                async with self.client.get(
                    self.admin + "/api/overview", timeout=2
                ) as response:
                    self.assertEqual(response.status, 200)
                    return await response.json()
            except ClientError:
                await asyncio.sleep(0.05)
        self.fail("gateway did not start")

    async def rpc(self, method, **kwargs):
        msg = {"jsonrpc": "2.0", "id": 1, "method": method, "params": {"name": "echo"}}
        async with self.client.post(
            self.url, json=msg, timeout=4, **kwargs
        ) as response:
            return response.status, await response.json()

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

    async def test_deploy_checks_redis_but_restart_and_discovery_do_not_require_it(
        self,
    ):
        for online in [False, True]:
            self.redis_online = online
            probe = await self.spawn("--check-redis")
            await asyncio.wait_for(probe.communicate(), 8)
            self.assertEqual(probe.returncode == 0, online)
        self.assertEqual(self.commands, ["PING", "PING"])
        self.commands.clear()
        self.redis_online = False
        self.assertTrue((await self.start())["redis"])
        self.assertEqual(
            (
                await self.rpc(
                    "tools/list", headers={"Accept-Encoding": "br, unsupported-test"}
                )
            )[0],
            200,
        )
        self.assertNotIn("unsupported-test", self.encodings[-1])
        self.assertEqual(self.commands, [])
        self.assertEqual((await self.rpc("tools/call"))[0], 503)
        self.redis_online = True
        self.assertEqual((await self.rpc("tools/call"))[0], 200)
        self.assertEqual(self.commands, ["EVAL", "EVAL"])

    def require_auth(self):
        path = self.root / "deployment.json"
        path.write_text(json.dumps(dict(json.loads(path.read_text()), auth="server")))
        config = self.root / "dashboard.json"
        config.write_text(
            json.dumps(
                {
                    "admin": self.admin,
                    "url": "https://mcp.example.invalid/rpc",
                    "id": "fixture",
                }
            )
        )

    async def test_server_auth_refuses_to_expose_an_anonymous_server(self):
        self.require_auth()
        process = await self.spawn(sys.executable, "-c", "import time;time.sleep(10)")
        self.addAsyncCleanup(self.stop, process)
        _, err = await asyncio.wait_for(process.communicate(), 5)
        self.assertNotEqual(process.returncode, 0)
        self.assertIn(b"expected a 401 Bearer challenge", err)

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
        mutation = {"Origin": self.admin, "X-MCP-Box": "dashboard"}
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
        overview = await (await self.client.get(self.admin + "/api/overview")).text()
        self.assertNotIn("Bearer test-", overview)
        self.assertNotIn("session=local", overview)

    async def test_server_auth_retries_a_temporary_startup_error(self):
        self.require_auth()
        self.auth = True
        self.unavailable = 2
        self.assertTrue((await self.start())["serverAuth"])
        self.assertEqual(self.unavailable, 0)
