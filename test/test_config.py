"""Run the compiled CLI against the actual dashboard, with no external services."""

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestServer
from fakeredis import FakeRedis

from dashboard.dashboard_auth import digest
from dashboard.gateway import Gateway, Store, admin_app
from dashboard.redis_state import RedisState
from dashboard.runtime import Runtime

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "dist/cli.js"


@unittest.skipUnless(CLI.exists(), "Build the Node CLI to run dashboard integration")
class ConfigCLI(unittest.IsolatedAsyncioTestCase):
    async def start(self, app):
        server = TestServer(app)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        return str(server.make_url("/"))

    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.project = self.root / "project"
        self.project.mkdir()
        self.home = self.root / "home"
        (self.home / "recovery").mkdir(parents=True)
        self.redis = FakeRedis(decode_responses=True)
        self.addCleanup(self.redis.close)
        self.client = ClientSession()
        self.addAsyncCleanup(self.client.close)
        self.writes = []
        self.redirect = False

        async def rest(request):
            cmd = await request.json()
            value = self.redis.execute_command(*cmd)
            return web.json_response(
                {"result": list(value) if isinstance(value, set) else value}
            )

        redis_app = web.Application()
        redis_app.router.add_post("/", rest)
        redis_url = await self.start(redis_app)
        dep, session = "dep_" + "1" * 32, "a" * 32
        config = {
            "id": "box_demo",
            "deploymentId": dep,
            "sessionId": session,
            "admin": "https://admin.invalid",
            "url": "https://mcp.invalid/mcp",
            "redis": {"url": redis_url},
            "alternate": {"origin": "https://oauth.invalid"},
        }
        state = self.state = RedisState(self.client, config)
        await state.initialize(0)
        self.redis.hset(state.prefix + "deployment", "session", session)
        owner = digest(
            json.dumps(
                [
                    config["id"],
                    config["admin"],
                    123,
                    "box-api-key",
                    dep,
                    session,
                    "automation",
                ],
                separators=(",", ":"),
            )
        )
        self.redis.hset(state.prefix + "owner", "owner", owner)
        self.store = Store(
            state,
            {
                "rateLimits": True,
                "toolControls": True,
                "activity": True,
                "publicDocs": True,
            },
        )
        self.addCleanup(self.store.db.close)
        await self.store.restore()
        self.store.db.execute("INSERT INTO tools(name) VALUES('get_forecast')")
        plan = {
            "name": "demo",
            "auth": "bearer",
            "runtime": "node",
            "transport": "stdio",
            "path": "/mcp",
            "required": ["SERVICE_TOKEN"],
        }

        def factory(*args):
            return SimpleNamespace(provider=SimpleNamespace(check=AsyncMock()))

        self.runtime = Runtime(self.root, [], plan, config, factory, None)
        self.runtime.restart = AsyncMock()
        self.runtime.state = "running"

        @web.middleware
        async def observe(request, handler):
            if request.method == "POST":
                self.writes.append(request.path)
            if self.redirect:
                raise web.HTTPFound("/never")
            return await handler(request)

        admin = admin_app(self.store, plan, config, self.runtime)
        admin.middlewares.insert(0, observe)
        self.env = {
            "PATH": os.environ["PATH"],
            "MCP_BOX_HOME": str(self.home),
            "UPSTASH_BOX_API_KEY": "box-fixture",
            "UPSTASH_REDIS_REST_URL": "https://fixture.upstash.io",
            "UPSTASH_REDIS_REST_TOKEN": "redis-fixture",
            "TEST_REDIS": redis_url,
            "TEST_DASHBOARD": await self.start(admin),
        }
        login = {
            "url": config["admin"],
            "createdAt": 123,
            "name": "demo",
            "auth": "cli",
            "upstashAuth": "box-api-key",
            "redisUrl": self.env["UPSTASH_REDIS_REST_URL"],
            "deploymentId": dep,
            "sessionId": session,
        }
        (self.home / "box_demo.json").write_text(
            json.dumps(
                {
                    "origin": "https://mcp.invalid",
                    "path": "/mcp",
                    "createdAt": 123,
                    "dashboard": login,
                }
            )
        )
        (self.home / "recovery" / (dep + ".json")).write_text(
            json.dumps(
                dict(
                    login,
                    hash="hash",
                    excludedFiles=[],
                    principal=owner,
                    project={"root": str(self.project), "boxId": "box_demo"},
                )
            )
        )

    async def cli(self, *args, error=False, folder=None):
        p = await asyncio.create_subprocess_exec(
            "node",
            "--import",
            str(ROOT / "test/fixtures/config.mjs"),
            str(CLI),
            "config",
            *args,
            "--json",
            cwd=folder or self.project,
            env=self.env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        out, err = await asyncio.wait_for(p.communicate(), 15)
        self.assertEqual(self.redis.keys(self.state.auth_prefix + "session:*"), [])
        self.assertNotRegex(
            (out + err).decode(),
            r"secret-value|__Host-mcpbox|#invite=|redis-fixture|box-fixture",
        )
        self.assertEqual(p.returncode, 1 if error else 0, err or out)
        self.assertFalse(out if error else err)
        return json.loads(err if error else out)

    async def test_cli_controls_and_analytics(self):
        view = await self.cli()
        self.assertEqual(view["name"], "demo")
        self.assertTrue(view["canSwitchOAuth"])
        self.assertEqual(view["environment"]["missing"], ["SERVICE_TOKEN"])
        self.assertEqual(view["rateLimit"], 0)
        self.assertFalse(self.writes)
        self.assertEqual((await self.cli("--rate-limit", "100"))["rateLimit"], 100)
        await self.cli("demo", "--tool", "get_forecast", "--rate-limit", "10")
        disabled = await self.cli("--disable-tool", "get_forecast")
        self.assertFalse(disabled["tools"][0]["enabled"])
        self.assertEqual(self.store.visible([{"name": "get_forecast"}]), [])
        self.assertEqual((await self.cli())["tools"][0]["rateLimit"], 10)
        await self.cli("--enable-tool", "get_forecast")
        self.assertEqual(self.store.tool("get_forecast")["enabled"], 1)
        await self.cli("--feature", "publicDocs=off")
        self.assertFalse(self.store.features["publicDocs"])
        await self.cli("--feature", "rateLimits=off", error=True)
        await self.cli("--rate-limit", "0")
        await self.cli("--tool", "get_forecast", "--rate-limit", "0")
        await self.cli("--feature", "rateLimits=off")
        await self.cli("--rate-limit", "1", error=True)
        self.assertFalse(self.store.features["publicDocs"])
        await self.store.record("get_forecast", "disabled", 0)
        summary = await self.cli("--usage")
        self.assertEqual((summary["calls"], summary["blocked"]), (1, 1))
        self.assertFalse(self.runtime.restart.called)

    async def test_cli_policy_is_enforced_on_real_mcp_requests(self):
        calls = []

        async def upstream(request):
            self.assertNotIn("Cookie", request.headers)
            msg = await request.json()
            if msg["method"] == "initialize":
                result = {
                    "capabilities": {"tools": {}},
                    "protocolVersion": "2025-11-25",
                }
            elif msg["method"] == "notifications/initialized":
                return web.Response(status=202)
            elif msg["method"] == "tools/list":
                result = {
                    "tools": [{"name": "forecast", "inputSchema": {"type": "object"}}]
                }
            else:
                calls.append(msg["params"]["name"])
                result = {"content": []}
            return web.json_response(
                {"jsonrpc": "2.0", "id": msg["id"], "result": result}
            )

        server = web.Application()
        server.router.add_post("/mcp", upstream)
        upstream_server = TestServer(server)
        await upstream_server.start_server()
        self.addAsyncCleanup(upstream_server.close)
        self.runtime.plan["port"] = upstream_server.port
        gateway = Gateway(
            self.store, self.client, self.runtime.plan, self.runtime.config
        )
        public = web.Application()
        gateway.routes(public)
        url = await self.start(public) + "mcp"

        async def call():
            payload = {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "forecast", "arguments": {}},
            }
            async with self.client.post(url, json=payload) as response:
                return response.status

        data = await self.cli("--refresh")
        self.assertIn(
            "forecast", [t["name"] for t in data["tools"] if t["source"] == "latest"]
        )
        self.assertFalse(calls)
        await self.cli("--disable-tool", "forecast")
        self.assertEqual(await call(), 403)
        self.assertFalse(calls)
        await self.cli("--enable-tool", "forecast")
        await self.cli("--tool", "forecast", "--rate-limit", "1")
        results = await asyncio.gather(call(), call(), call())
        self.assertIn(200, results)
        self.assertIn(429, results)
        self.assertEqual(len(calls), results.count(200))
        await self.cli("--tool", "forecast", "--rate-limit", "0")
        self.assertEqual(await call(), 200)
        await self.store.drain()

    async def test_cli_runtime_and_team(self):
        (self.project / ".env").write_text("SERVICE_TOKEN=secret-value\n")
        result = await self.cli("--env-file", ".env")
        self.assertEqual(result["environment"]["missing"], [])
        self.assertEqual(self.runtime.values["SERVICE_TOKEN"], "secret-value")
        self.runtime.restart.assert_awaited_once()
        self.runtime.state = "running"
        await self.cli("--unset-env", "SERVICE_TOKEN")
        self.assertEqual(self.runtime.values, {})
        self.runtime.state = "running"
        await self.cli("--oauth", "clerk", "--issuer", "https://login.example.com")
        self.assertEqual((await self.cli())["oauth"]["provider"], "clerk")
        self.runtime.state = "running"
        await self.cli(
            "--oauth",
            "workos",
            "--issuer",
            "https://login.example.com",
            "--oauth-org",
            "org_demo",
        )
        self.assertEqual((await self.cli())["oauth"]["organization"], "org_demo")
        self.runtime.state = "running"
        await self.cli("--oauth", "off")
        self.assertEqual(self.runtime.plan["auth"], "bearer")
        invite = await self.cli("--invite", "Alex")
        path = Path(invite["inviteFile"])
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertTrue(
            path.read_text().startswith("https://admin.invalid/login#invite=")
        )
        self.assertEqual(
            (await self.cli("--team"))["members"], [{"label": "Alex", "active": False}]
        )
        renewal = await self.cli("--renew-invite", "Alex")
        self.assertNotEqual(path.read_text(), Path(renewal["inviteFile"]).read_text())
        self.assertEqual((await self.cli("--remove-member", "Alex"))["members"], [])
        self.runtime.state = "running"
        self.assertEqual((await self.cli("--restart"))["status"], "starting")
        await self.cli("--restart", error=True)

    async def test_cli_change_preserves_a_concurrent_docs_restriction(self):
        submit = self.store.set_features

        async def race(changes):
            self.assertEqual(changes, {"activity": False})
            await submit({"publicDocs": False})
            await submit(changes)

        self.store.set_features = race
        result = await self.cli("--feature", "activity=off")
        self.assertFalse(result["features"]["activity"])
        self.assertFalse(result["features"]["publicDocs"])

    async def test_cli_rejects_wrong_target_and_untrusted_sessions(self):
        response = await self.cli("--rate-limit", "25", folder=self.root, error=True)
        self.assertEqual(response["status"], "needs-selection")
        await self.cli("--disable-tool", "unknown", error=True)
        self.redirect = True
        await self.cli("demo", "--rate-limit", "25", error=True)
        self.redirect = False
        self.redis.hset(self.state.prefix + "owner", "owner", "another-owner")
        response = await self.cli("--rate-limit", "25", error=True)
        self.assertIn("access denied", response["error"])
        self.assertFalse(self.writes)
        self.assertEqual(self.store.tool("")["rpm"], 0)
