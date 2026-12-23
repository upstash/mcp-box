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

    async def cli(self, *args, error=False, folder=None, command="config"):
        before = self.redis.keys(self.state.auth_prefix + "session:*")
        p = await asyncio.create_subprocess_exec(
            "node",
            "--import",
            str(ROOT / "test/fixtures/config.mjs"),
            str(CLI),
            command,
            *args,
            "--json",
            cwd=folder or self.project,
            env=self.env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        out, err = await asyncio.wait_for(p.communicate(), 15)
        self.assertEqual(self.redis.keys(self.state.auth_prefix + "session:*"), before)
        self.assertNotRegex(
            (out + err).decode(),
            r"secret-value|__Host-mcpbox|#invite=|redis-fixture|box-fixture|account-fixture|refresh-fixture",
        )
        self.assertEqual(p.returncode, 1 if error else 0, err or out)
        self.assertFalse(out if error else err)
        return json.loads(err if error else out)

    def second_computer(self, team=True):
        # Only a fresh OAuth login, with no project link, credentials or recovery record.
        self.home = self.root / "laptop"
        self.home.mkdir()
        self.env["MCP_BOX_HOME"] = str(self.home)
        for key in ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"]:
            self.env.pop(key)
        (self.home / ".upstash-login.json").write_text(
            json.dumps(
                {
                    "client": "laptop",
                    "access": "account-fixture",
                    "refresh": "refresh-fixture",
                    "expires": 4102444800000,
                }
            )
        )
        account = (
            {"email": "other@example.com", "team_id": "team1", "team_role": "dev"}
            if team
            else {"email": "owner@example.com"}
        )
        self.env["TEST_ACCOUNT"] = json.dumps(account)

        def hashed(*values):
            return digest(json.dumps(values, separators=(",", ":")))

        principal = (
            hashed("upstash-team", "team1")
            if team
            else hashed("owner@example.com", "personal")
        )
        self.redis.hset(
            self.state.prefix + "owner",
            "team" if team else "owner",
            hashed(
                "box_demo",
                "https://admin.invalid",
                123,
                "oauth",
                "dep_" + "1" * 32,
                "a" * 32,
                principal,
            ),
        )

    async def test_second_computer_personal_access_and_discovery(self):
        self.second_computer(team=False)
        result = await self.cli("--link", command="dashboard")
        self.assertTrue(
            result["url"].startswith("https://admin.invalid/login#dashboard=")
        )
        self.assertEqual(result["expiresIn"], 60)
        self.assertEqual(
            (await self.cli("demo", command="docs"))["url"],
            "https://admin.invalid/docs",
        )
        self.assertEqual(
            (await self.cli("demo", "--no-open", command="dashboard"))["url"],
            "https://admin.invalid",
        )
        self.assertEqual(
            (await self.cli("demo", "--rate-limit", "31"))["rateLimit"], 31
        )
        self.assertEqual([p.name for p in self.home.iterdir()], [".upstash-login.json"])
        self.env["TEST_MODE"] = "multiple"
        selection = await self.cli(command="dashboard", error=True)
        self.assertEqual(selection["status"], "needs-selection")
        self.assertEqual(selection["deployments"], ["demo", "other"])
        self.env["TEST_ACCOUNT"] = json.dumps({"email": "another@example.com"})
        self.assertIn(
            "access denied",
            (await self.cli("demo", "--link", command="dashboard", error=True))[
                "error"
            ],
        )

    async def test_same_name_uses_signed_in_team_without_relinking_personal_project(
        self,
    ):
        personal = json.loads((self.home / "box_demo.json").read_text())
        login = personal["dashboard"]
        login.update(
            upstashAuth="oauth",
            deploymentId="dep_" + "2" * 32,
            redisId="db-personal",
            url="https://personal.invalid",
        )
        self.second_computer()
        local = self.home / "box_personal.json"
        local.write_text(json.dumps(personal))
        recovery = self.home / "recovery"
        recovery.mkdir()
        receipt = recovery / (login["deploymentId"] + ".json")
        receipt.write_text(
            json.dumps(
                dict(
                    login,
                    hash="hash",
                    principal="personal-owner",
                    excludedFiles=[],
                    project={"root": str(self.project), "boxId": "box_personal"},
                )
            )
        )
        before = {path: path.read_bytes() for path in (local, receipt)}

        # A folder link is an explicit Box identity, never a reason to switch a write.
        err = await self.cli("--rate-limit", "95", error=True)
        self.assertIn("does not match", err["error"])
        self.assertFalse(self.writes)
        self.assertEqual(
            (await self.cli(command="docs"))["url"], "https://personal.invalid/docs"
        )
        # A name, however, belongs to the signed-in team.
        self.assertEqual(
            (await self.cli("demo", command="docs"))["url"],
            "https://admin.invalid/docs",
        )
        self.assertEqual(
            (await self.cli(command="docs", folder=self.root))["url"],
            "https://admin.invalid/docs",
        )
        link = await self.cli("demo", "--link", command="dashboard")
        self.assertTrue(
            link["url"].startswith("https://admin.invalid/login#dashboard=")
        )
        view = await self.cli("demo", "--rate-limit", "33")
        self.assertEqual(view["teamRole"], "dev")
        self.assertEqual(self.store.tool("")["rpm"], 33)
        self.assertEqual(self.writes, ["/api/policy"])
        self.assertFalse((self.home / "box_demo.json").exists())
        self.assertEqual(before, {path: path.read_bytes() for path in before})

    async def test_named_dashboard_fails_closed_on_ambiguous_missing_or_revoked_account(
        self,
    ):
        saved = (self.home / "box_demo.json").read_text()
        self.second_computer()
        # An exported key and matching local API-key record must never rescue
        # a failed OAuth lookup, even if the other account has a working Box.
        (self.home / "box_demo.json").write_text(saved)
        self.env.update(
            UPSTASH_REDIS_REST_URL="https://fixture.upstash.io",
            UPSTASH_REDIS_REST_TOKEN="redis-fixture",
        )
        for mode, reason in [
            ("duplicate", "Multiple Boxes"),
            ("empty", "No matching"),
            ("removed", "access denied"),
        ]:
            self.env["TEST_MODE"] = mode
            for cmd, args in [
                ("dashboard", ["--link"]),
                ("docs", []),
                ("config", ["--rate-limit", "99"]),
            ]:
                response = await self.cli("demo", *args, command=cmd, error=True)
                self.assertIn(reason, response["error"])
        self.assertFalse(self.writes)
        self.assertEqual(self.store.tool("")["rpm"], 0)
        self.assertFalse(self.redis.keys(self.state.auth_prefix + "link:*"))

    async def test_team_login_permissions_and_revocation_from_a_second_computer(self):
        self.second_computer()
        self.assertFalse((await self.cli("demo"))["canSwitchOAuth"])
        access = await self.cli("demo", "--team")
        self.assertEqual(access["managedBy"], "upstash")
        self.assertEqual(access["teamRole"], "dev")
        self.assertEqual(
            (await self.cli("demo", "--rate-limit", "17"))["rateLimit"], 17
        )
        await self.cli("demo", "--disable-tool", "get_forecast")
        self.assertIn(
            "403",
            (await self.cli("demo", "--feature", "publicDocs=off", error=True))[
                "error"
            ],
        )
        self.assertIn(
            "403",
            (
                await self.cli(
                    "demo",
                    "--oauth",
                    "clerk",
                    "--issuer",
                    "https://auth.example.com",
                    error=True,
                )
            )["error"],
        )
        self.assertIn(
            "Console", (await self.cli("demo", "--invite", "Alex", error=True))["error"]
        )
        result = await self.cli("--link", command="dashboard")
        token = result["url"].split("#dashboard=")[1]
        url = self.env["TEST_DASHBOARD"]
        headers = {"Origin": "https://admin.invalid", "X-MCP-Box": "dashboard"}

        async def redeem():
            return await self.client.post(
                url + "api/verify",
                headers=headers,
                json={"token": token, "role": "owner"},
            )

        response = await redeem()
        self.assertEqual(response.status, 200)
        self.assertEqual((await redeem()).status, 401)
        cookie = response.cookies["__Host-mcpbox"]
        self.assertEqual(int(cookie["max-age"]), 900)
        key = self.state.auth_prefix + "session:" + digest(cookie.value)
        self.assertTrue(0 < self.redis.ttl(key) <= 900)
        headers["Cookie"] = "__Host-mcpbox=" + cookie.value
        overview = await (
            await self.client.get(url + "api/overview", headers=headers)
        ).json()
        self.assertEqual(overview["teamRole"], "dev")
        self.assertEqual(overview["teamName"], "Acme | Engineering")
        self.assertNotIn("private@example.com", self.redis.get(key))
        self.assertNotIn("Other account", self.redis.get(key))
        self.assertNotIn(
            "teamName", await (await self.client.get(url + "api/docs")).json()
        )
        self.assertFalse(overview["isOwner"])
        self.assertEqual(
            (await self.client.get(url + "api/team", headers=headers)).status, 403
        )
        self.assertEqual(
            (await self.client.get(url + "api/settings", headers=headers)).status, 200
        )
        self.assertEqual(
            (
                await self.client.post(
                    url + "api/features", json={"publicDocs": False}, headers=headers
                )
            ).status,
            403,
        )
        self.assertEqual(
            (
                await self.client.post(
                    url + "api/settings", json={"oauth": None}, headers=headers
                )
            ).status,
            403,
        )
        self.assertEqual(
            (
                await self.client.post(
                    url + "api/team/invite", json={"label": "test"}, headers=headers
                )
            ).status,
            403,
        )
        old_page = await self.client.get(
            url + "team", headers=headers, allow_redirects=False
        )
        self.assertEqual(old_page.status, 302)
        self.assertEqual(old_page.headers["Location"], "/settings")
        shell = await (await self.client.get(url + "settings", headers=headers)).text()
        self.assertIn('data-team-role="dev"', shell)
        self.assertNotIn("Acme | Engineering", shell)
        self.env["TEST_MODE"] = "removed"
        await self.cli("--link", command="dashboard", error=True)
        self.redis.delete(key)
        self.assertEqual(
            (await self.client.get(url + "api/overview", headers=headers)).status, 401
        )
        self.env.pop("TEST_MODE")
        for role in ["admin", "owner"]:
            self.env["TEST_ACCOUNT"] = json.dumps(
                {"email": "admin@example.com", "team_id": "team1", "team_role": role}
            )
            self.assertEqual((await self.cli("demo", "--team"))["teamRole"], role)
            self.assertFalse(
                (await self.cli("demo", "--feature", "publicDocs=off"))["features"][
                    "publicDocs"
                ]
            )
            await self.cli("demo", "--invite", "Bob", error=True)
        self.assertFalse(self.redis.exists(self.state.prefix + "members"))

    async def test_team_sign_in_with_manual_redis_uses_the_upstash_role(self):
        record = json.loads((self.home / "box_demo.json").read_text())
        record["dashboard"]["upstashAuth"] = "oauth"
        self.assertNotIn("redisId", record["dashboard"])
        self.second_computer()
        (self.home / "box_demo.json").write_text(json.dumps(record))
        self.env.update(
            UPSTASH_REDIS_REST_URL="https://fixture.upstash.io",
            UPSTASH_REDIS_REST_TOKEN="redis-fixture",
        )
        self.assertEqual((await self.cli("demo", "--team"))["teamRole"], "dev")
        await self.cli("demo", "--invite", "Alex", error=True)
        self.assertFalse(self.redis.exists(self.state.prefix + "members"))

    async def test_team_name_is_optional_for_login(self):
        self.second_computer()
        self.env["TEST_MODE"] = "names-unavailable"
        result = await self.cli("--link", command="dashboard")
        url = self.env["TEST_DASHBOARD"]
        headers = {"Origin": "https://admin.invalid", "X-MCP-Box": "dashboard"}
        response = await self.client.post(
            url + "api/verify",
            headers=headers,
            json={"token": result["url"].split("#dashboard=")[1]},
        )
        self.assertEqual(response.status, 200)
        headers["Cookie"] = "__Host-mcpbox=" + response.cookies["__Host-mcpbox"].value
        overview = await (
            await self.client.get(url + "api/overview", headers=headers)
        ).json()
        self.assertEqual(overview["teamRole"], "dev")
        self.assertFalse(overview["teamName"])

    async def test_team_discovery_rejects_unverified_access_and_misrouted_links(self):
        self.second_computer()
        valid = json.loads(self.env["TEST_ACCOUNT"])
        for overrides in [
            {"team_id": "other"},
            {"team_role": "finance"},
            {"team_role": "readonly"},
            {"team_role": "unknown"},
            {"team_role": None},
            {"read_only": True},
            {"blocked": True},
        ]:
            self.env["TEST_ACCOUNT"] = json.dumps(dict(valid, **overrides))
            await self.cli("demo", "--link", command="dashboard", error=True)
        self.env["TEST_ACCOUNT"] = json.dumps(valid)
        for mode in [
            "wrong-host",
            "wrong-db",
            "changed",
            "rotated",
            "manual",
            "malformed",
        ]:
            self.env["TEST_MODE"] = mode
            error = await self.cli("demo", "--link", command="dashboard", error=True)
            self.assertNotIn("private-data", str(error))
        self.assertFalse(self.redis.keys(self.state.auth_prefix + "link:*"))
        self.assertFalse(self.writes)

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
