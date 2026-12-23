"""Local gateway and admin protocol tests. No Box or Redis account required."""

import asyncio
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import jwt
from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer
from cryptography.hazmat.primitives.asymmetric import rsa
from fakeredis import FakeRedis

from dashboard.dashboard_auth import COOKIE, digest
from dashboard.gateway import Gateway, Store, admin_app, check_private_mcp
from dashboard.provider_auth import ProviderAuth
from dashboard.redis_state import RedisState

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
    "deploymentId": "box-test",
    "sessionId": "current",
}
FEATURES = {
    "rateLimits": True,
    "toolControls": True,
    "activity": True,
    "publicDocs": True,
}
TOOLS = [{"name": "echo", "description": "<untrusted>"}, {"name": "calc"}]
HEADERS = {"Origin": CONFIG["admin"], "X-MCP-Box": "dashboard"}


class Controls(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / "test.db"
        self.config = CONFIG.copy()
        self.client = ClientSession()
        self.addAsyncCleanup(self.client.close)
        self.online = True
        self.redis = await self.enable_redis()
        self.state = RedisState(self.client, self.config)
        await self.state.initialize(0)
        self.redis.hset(self.state.prefix + "deployment", "session", self.state.session)
        self.store = Store(self.state, FEATURES)
        self.addCleanup(self.store.db.close)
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
        self.upstream_url = server.make_url("/rpc")
        self.gateway.url = str(self.upstream_url)
        app = web.Application()
        app.router.add_route("*", "/rpc", self.gateway.handle)
        self.mcp = await self.connect(app)
        self.admin = await self.connect(
            admin_app(self.store, dict(PLAN, port=server.port), self.config)
        )
        self.owner = digest("local-owner")
        self.redis.hset(
            self.state.prefix + "owner",
            mapping={"owner": self.owner},
        )
        self.admin_session = "a" * 43
        self.redis.set(
            self.state.auth_prefix + "session:" + digest(self.admin_session),
            self.owner + "|owner",
            ex=3600,
        )
        self.admin.session.headers["Cookie"] = COOKIE + "=" + self.admin_session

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

    async def provider_server(self, provider, org=None):
        self.signer = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.key_id = "current"
        self.fetches = 0
        self.key_outage = False
        self.issuer = "https://login.example.invalid"
        options = {"provider": provider, "issuer": self.issuer, "organization": org}
        plan = {**PLAN, "auth": "oauth", "oauth": options}
        self.gateway = Gateway(self.store, self.client, plan, self.config)
        self.gateway.url = str(self.upstream_url)
        self.provider = self.gateway.provider
        path = "/.well-known/jwks.json" if provider == "clerk" else "/oauth2/jwks"
        self.assertEqual(self.provider.jwks_url, self.issuer + path)

        async def keys(request):
            self.fetches += 1
            self.assertNotIn("Authorization", request.headers)
            self.assertNotIn("Cookie", request.headers)
            if self.key_outage:
                return web.Response(status=503)
            jwk = json.loads(
                jwt.algorithms.RSAAlgorithm.to_jwk(self.signer.public_key())
            )
            return web.json_response(
                {"keys": [{**jwk, "alg": "RS256", "kid": self.key_id, "use": "sig"}]}
            )

        issuer = web.Application()
        issuer.router.add_get(path, keys)
        fake = await self.connect(issuer)
        self.provider.jwks_url = str(fake.make_url(path))
        app = web.Application()
        await self.gateway.check_auth()
        self.gateway.routes(app)
        self.mcp = await self.connect(app)

    def access(self, typ="at+jwt", kid=None, signer=None, **overrides):
        claims = {
            "sub": "user_private",
            "client_id": "client_test",
            "sid": "consent",
            "iss": self.issuer,
            "aud": CONFIG["url"],
            "iat": int(time.time()),
            "exp": int(time.time()) + 120,
            **overrides,
        }
        token = jwt.encode(
            {k: v for k, v in claims.items() if v is not None},
            signer or self.signer,
            algorithm="RS256",
            headers={"kid": kid or self.key_id, "typ": typ},
        )
        return {"Authorization": "Bearer " + token}

    async def test_provider_discovery_and_anonymous_requests_never_touch_mcp_or_redis(
        self,
    ):
        self.online = False
        for provider in ["clerk", "workos"]:
            await self.provider_server(provider)
            self.assertEqual(self.fetches, 0)
            for verb in ("GET", "POST", "DELETE"):
                reply = await self.mcp.request(verb, "/rpc?access_token=ignored")
                self.assertEqual(reply.status, 401)
                self.assertIn(
                    'resource_metadata="https://mcp.invalid/.well-known/oauth-protected-resource/rpc"',
                    reply.headers["WWW-Authenticate"],
                )
            for suffix in ("", "/rpc"):
                path = "/.well-known/oauth-protected-resource" + suffix
                doc = await (
                    await self.mcp.get(
                        path + "?ignored=1",
                        headers={"Authorization": "ignored", "Host": "spoof.invalid"},
                    )
                ).json()
                self.assertEqual(
                    doc,
                    {
                        "resource": CONFIG["url"],
                        "authorization_servers": [self.issuer],
                        "bearer_methods_supported": ["header"],
                    },
                )
                self.assertEqual((await self.mcp.options(path)).status, 204)
            self.assertEqual((await self.mcp.options("/rpc")).status, 204)
            self.assertEqual((await self.mcp.get("/authorize")).status, 404)
            self.assertEqual(self.fetches, 0)
        self.assertFalse(self.log)
        self.assertFalse(self.store.ready)

    async def test_provider_tokens_require_signature_issuer_resource_expiry_and_user(
        self,
    ):
        await self.provider_server("clerk", "org_target")
        self.assertTrue(await self.store.restore())
        await self.change(limit=1)
        good = self.access(org_id="org_target", aud=[CONFIG["url"]])
        for bad in [
            {"Authorization": "Bearer invalid"},
            [("Authorization", good["Authorization"])] * 2,
            self.access(
                signer=rsa.generate_private_key(public_exponent=65537, key_size=2048)
            ),
            self.access(typ="JWT"),
            self.access(typ=None),
            self.access(iss="https://other.invalid"),
            self.access(aud="https://mcp.invalid"),
            self.access(aud=None),
            self.access(exp=1),
            self.access(exp=None),
            self.access(iat=int(time.time()) + 90),
            self.access(sub=""),
            self.access(sub=None),
            self.access(kid="unknown"),
            self.access(sub_profile="ai_agent"),
        ]:
            response = await self.rpc("echo", bad)
            self.assertEqual(response.status, 401)
            self.assertIn('error="invalid_token"', response.headers["WWW-Authenticate"])
        for claims in [{}, {"org_id": "org_other"}]:
            self.assertEqual(
                (await self.rpc("echo", self.access(**claims))).status, 403
            )
        self.assertFalse(self.log)
        self.assertEqual(
            (
                await self.rpc(
                    "echo",
                    {
                        **good,
                        "Cookie": "private=1",
                        "X-Api-Key": "bad",
                        "X-Forwarded-Host": "other.invalid",
                    },
                )
            ).status,
            200,
        )
        self.assertEqual((await self.rpc("echo", good)).status, 429)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.fetches, 1)
        for header in ("Authorization", "Cookie", "X-Api-Key", "X-Forwarded-Host"):
            self.assertNotIn(header, self.log[0][1])
        self.assertNotIn("user_private", str(list(self.store.db.iterdump())))

    async def test_workos_sessions_follow_user_and_client_across_token_refresh(self):
        await self.provider_server("workos")
        for bad in [
            self.access(sid=None),
            self.access(client_id=None),
            self.access(sub_profile="ai_agent"),
            self.access(typ="JWT"),
        ]:
            self.assertEqual((await self.rpc("echo", bad)).status, 401)
        reply = await self.mcp.post(
            "/rpc",
            json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            headers=self.access(typ=None),
        )
        self.assertEqual(reply.status, 200)
        session = {"Mcp-Session-Id": reply.headers["Mcp-Session-Id"]}
        for other in (self.access(sub="user_other"), self.access(client_id="other")):
            self.assertEqual((await self.rpc("echo", {**session, **other})).status, 404)
        refreshed = {**session, **self.access(jti="refreshed")}
        self.assertEqual((await self.rpc(headers=refreshed)).status, 200)
        await self.change("calc", enabled=False)
        self.assertEqual((await self.rpc("calc", refreshed)).status, 403)
        self.assertEqual((await self.rpc("echo", refreshed)).status, 200)
        self.assertEqual((await self.mcp.delete("/rpc", headers=refreshed)).status, 204)
        self.assertEqual((await self.rpc("echo", refreshed)).status, 404)
        self.assertEqual(len(self.calls), 1)

    async def test_provider_keys_rotate_cache_and_recover_after_outage(self):
        await self.provider_server("workos")
        first = self.access()
        replies = await asyncio.gather(*(self.rpc(headers=first) for _ in range(8)))
        self.assertTrue(all(r.status == 200 for r in replies))
        self.assertEqual(self.fetches, 1)
        self.key_id = "new-key"
        self.signer = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        current = self.access()
        self.provider.retry_at = 0
        self.assertEqual((await self.rpc(headers=current)).status, 200)
        self.assertEqual((await self.rpc(headers=first)).status, 401)
        self.assertEqual(self.fetches, 2)
        self.key_outage = True
        self.provider.expires = self.provider.retry_at = 0
        for _ in range(3):
            self.assertEqual((await self.rpc(headers=current)).status, 503)
        self.assertEqual(self.fetches, 3)
        self.key_outage = False
        self.provider.retry_at = 0
        self.assertEqual((await self.rpc(headers=current)).status, 200)

    async def test_private_deploy_check_validates_provider_and_seeds_catalog(self):
        options = {"provider": "clerk", "issuer": "https://issuer.invalid"}
        plan = dict(PLAN, auth="oauth", oauth=options, port=self.upstream_url.port)
        config = dict(self.config, version="test")
        auth = ProviderAuth(self.client, options, config["url"])
        doc = {
            "issuer": auth.issuer,
            "jwks_uri": auth.jwks_url,
            "authorization_endpoint": auth.issuer + "/authorize",
            "token_endpoint": auth.issuer + "/token",
        }
        auth.download = AsyncMock(
            return_value={**doc, "jwks_uri": "https://other.invalid"}
        )
        with self.assertRaises(ValueError):
            await auth.check()
        self.assertEqual(auth.download.await_count, 1)
        auth.download = AsyncMock(return_value=doc)
        auth.signing_keys = AsyncMock()
        self.assertFalse(await auth.check())
        auth.signing_keys.assert_awaited_once()
        for field, value in (
            ("registration_endpoint", auth.issuer + "/register"),
            ("client_id_metadata_document_supported", True),
        ):
            auth.download = AsyncMock(return_value={**doc, field: value})
            self.assertTrue(await auth.check())
        with (
            patch("dashboard.gateway.provider_auth", return_value=auth),
            patch("builtins.print") as count,
        ):
            await check_private_mcp(self.client, plan, config)
            self.assertEqual(
                json.loads(count.call_args.args[0]),
                {"tools": 2, "clientRegistration": True},
            )
            restored = await self.reopen()
            self.assertEqual(
                [
                    (tool["name"], tool["description"])
                    for tool in restored.overview()["tools"]
                ],
                [("calc", ""), ("echo", "<untrusted>")],
            )
            self.assertFalse(self.calls)
            self.pages[None] = 401
            with self.assertRaisesRegex(SystemExit, "--server-auth"):
                await check_private_mcp(self.client, plan, config)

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
        fake = FakeRedis(decode_responses=True)
        self.addCleanup(fake.close)

        async def rest(request):
            self.assertNotIn("Authorization", request.headers)
            if not self.online:
                return web.Response(status=401)
            command = await request.json()
            self.assertNotIn("private", json.dumps(command))
            value = fake.execute_command(*command)
            return web.json_response(
                {"result": list(value) if isinstance(value, set) else value}
            )

        app = web.Application()
        app.router.add_post("/", rest)
        redis = await self.connect(app)
        self.config["redis"] = {"url": str(redis.make_url("/"))}
        return fake

    async def test_failed_deploy_cleanup_is_scoped_and_protects_committed_data(self):
        rollback = (
            Path(__file__).resolve().parents[1] / "redis" / "rollback.lua"
        ).read_text()
        pending = RedisState(
            self.client, dict(self.config, deploymentId="fresh", sessionId="new")
        )
        prefix = pending.prefix
        keys = [prefix + k for k in ("deployment", "owner", "policy", "scan:new")]
        await pending.initialize(9)
        await pending.update("catalog", {"tools": ["example"]})
        self.assertGreater(self.redis.ttl(pending.policy), 0)
        self.redis.set(prefix + "owner", "other")
        self.assertEqual(self.redis.eval(rollback, 4, *keys), 0)
        self.redis.delete(prefix + "owner")
        self.assertEqual(self.redis.eval(rollback, 4, *keys), 1)
        self.assertFalse(self.redis.exists(*keys))
        self.assertTrue(self.redis.exists(self.state.policy))

    async def test_atomic_restore_promotes_only_the_verified_catalog(self):
        commit = (
            Path(__file__).resolve().parents[1] / "redis" / "commit.lua"
        ).read_text()
        first = RedisState(
            self.client, dict(self.config, deploymentId="stable", sessionId="first")
        )
        await first.initialize(9, ["sensitive"])
        prefix = first.prefix

        def bind(session, lease="", prior="", runtime=""):
            keys = [
                prefix + k
                for k in [
                    "deployment",
                    "owner",
                    "policy",
                    "redeploy",
                    "scan:" + session,
                ]
            ]
            args = [
                lease,
                prior,
                "p",
                "first",
                runtime,
                "p",
                session,
                "{}",
                session,
                "owner-" + session,
                "team-" + session,
            ]
            return self.redis.eval(commit, 5, *keys, *args)

        await first.update("catalog", {"tools": ["original"]})
        self.assertEqual(bind("first"), 1)
        self.assertEqual(self.redis.hget(prefix + "owner", "team"), "team-first")
        self.assertEqual(self.redis.ttl(first.policy), -1)
        self.assertEqual(bind("first"), 0)
        await first.save_runtime(
            dict(PLAN, oauth={"issuer": "https://issuer.example.invalid"}),
            {"TOKEN": "never-persist-this"},
        )
        raw = self.redis.hget(prefix + "deployment", "runtime")
        self.assertNotIn("never-persist-this", raw)
        self.assertIn("https://issuer.example.invalid", raw)
        other = RedisState(
            self.client,
            dict(self.config, id="new", deploymentId="stable", sessionId="second"),
        )
        await other.update("catalog", {"tools": ["new"]})
        self.redis.set(prefix + "redeploy", "held")
        self.assertEqual(bind("second", "held", "bad", raw), 0)
        self.assertEqual(bind("second", "lost", "owner-first", raw), 0)
        self.assertEqual(bind("second", "held", "owner-first", "stale"), 0)
        self.assertEqual(
            (await other.read_policy())["catalog"], {"tools": ["original"]}
        )
        self.assertEqual(bind("second", "held", "owner-first", raw), 1)
        self.assertEqual(self.redis.hget(prefix + "owner", "team"), "team-second")
        self.assertEqual((await other.read_policy())["catalog"], {"tools": ["new"]})
        await other.update("catalog", {"tools": ["latest"]})
        await first.update("catalog", {"tools": ["stale"]})
        state = await other.read_policy()
        self.assertEqual(state["catalog"], {"tools": ["latest"]})
        self.assertEqual(state["tool:sensitive"], [False, 0])
        self.assertEqual(state["server"], [True, 9])

    async def test_unlimited_calls_use_warm_policy_and_do_not_wait_for_tracking(self):
        await self.rpc()
        await self.change("echo", enabled=False)
        hold = asyncio.Event()

        async def slow_metrics(*args):
            await hold.wait()

        with (
            patch.object(self.state, "record", side_effect=slow_metrics),
            patch.object(
                self.state,
                "execute",
                side_effect=AssertionError("unexpected rate check"),
            ),
        ):
            try:
                self.assertEqual(
                    (await asyncio.wait_for(self.rpc("calc"), 1)).status, 200
                )
                self.assertEqual(
                    (await asyncio.wait_for(self.rpc("echo"), 1)).status, 403
                )
                self.assertEqual(len(self.store.writes), 2)
            finally:
                hold.set()
                await self.store.drain()
        self.online = False
        self.assertEqual((await self.rpc("calc")).status, 200)
        self.assertEqual((await self.rpc("echo")).status, 403)
        await self.store.drain()
        self.store.ready = False
        self.assertEqual((await self.rpc("calc")).status, 503)

    async def test_redis_rest_script_enforces_both_limits_and_fails_closed(self):
        fake = self.redis
        await self.rpc()
        await self.change("calc", limit=1)
        await self.change(limit=2)
        with patch("dashboard.gateway.time.time", return_value=1777777777):
            statuses = [
                (await self.rpc(tool)).status
                for tool in ["calc", "calc", "echo", "echo"]
            ]
            self.assertEqual(statuses, [200, 429, 200, 429])
            key = fake.keys("*:limit:*")[0]
            self.assertTrue(key.startswith("mcp-box:{box-test}:limit:"))
            self.assertGreater(fake.ttl(key), 0)
        self.online = False
        self.assertEqual((await self.rpc("echo")).status, 503)
        self.assertEqual(len(self.calls), 2)

    async def test_settings_and_bounded_activity_survive_reopen(self):
        await self.rpc()
        await self.change("echo", enabled=False, limit=5)
        await self.change(limit=100)
        for i in range(150):
            await self.store.record("echo", "disabled", i)
        reopened = Store(self.state, FEATURES)
        self.assertTrue(await reopened.restore())
        self.addCleanup(reopened.db.close)
        self.assertFalse(reopened.tool("echo")["enabled"])
        self.assertEqual(reopened.tool("echo")["rpm"], 5)
        self.assertEqual(reopened.tool("")["rpm"], 100)
        self.assertEqual(len(self.store.overview()["events"]), 100)
        self.assertEqual(reopened.overview()["events"], [])
        self.assertFalse(self.db.exists())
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

    async def reopen(self):
        store = Store(self.state, FEATURES)
        self.addCleanup(store.db.close)
        self.assertTrue(await store.restore())
        return store

    async def test_invalid_catalog_keeps_policy_until_refresh_replaces_it(self):
        await self.state.update("catalog", [123, ["echo", "calc"]])
        await self.state.update("tool:echo", [False, 25])
        response = await self.admin.get("/api/docs")
        data = await response.json()
        self.assertEqual(data["catalogWarning"], "unavailable")
        self.assertEqual(data["tools"], [])
        self.assertEqual((await self.refresh()).status, 200)
        reopened = await self.reopen()
        self.assertIsNone(reopened.overview()["catalogWarning"])
        self.assertEqual(reopened.tool("echo")["description"], "<untrusted>")
        self.assertFalse(reopened.tool("echo")["enabled"])
        self.assertEqual(reopened.tool("echo")["rpm"], 25)

    async def test_damaged_snapshot_cannot_change_policy_or_publish_partial_docs(self):
        await self.state.update("tool:echo", [False, 3])
        for invalid in [
            "bad JSON",
            json.dumps({"version": 2, "seen": 123, "tools": [["partial", "", []]] * 2}),
            json.dumps({"version": 2, "seen": 123, "tools": [["bad-\ud800", "", []]]}),
            json.dumps(
                {
                    "version": 2,
                    "seen": 123,
                    "tools": [
                        ["partial", "valid", []],
                        [
                            "echo",
                            "other",
                            [
                                {
                                    "name": "key",
                                    "type": "string",
                                    "required": True,
                                    "default": "secret",
                                }
                            ],
                        ],
                    ],
                }
            ),
            json.dumps({"version": 3, "seen": 0, "tools": []}),
        ]:
            self.redis.hset(self.state.policy, "catalog", invalid)
            reopened = await self.reopen()
            self.assertEqual(reopened.overview()["catalogWarning"], "unavailable")
            self.assertFalse(reopened.tool("echo")["enabled"])
            self.assertEqual(reopened.overview()["tools"], [])
            self.assertIsNone(reopened.tool("partial"))
        await self.page()
        self.assertIsNone((await self.reopen()).overview()["catalogWarning"])

    async def test_redis_catalog_outage_keeps_previous_list_and_warns(self):
        await self.page()
        self.pages[None] = {"tools": [{"name": "new", "description": "Ready"}]}
        with patch.object(self.state, "update", side_effect=ValueError):
            await self.page()
        self.assertEqual(self.names(), ["new"])
        self.assertEqual(self.store.overview()["catalogWarning"], "unsaved")
        reopened = await self.reopen()
        self.assertEqual(reopened.tool("echo")["description"], "<untrusted>")
        self.assertIsNone(reopened.tool("new"))
        await self.page()
        self.assertIsNone(self.store.overview()["catalogWarning"])
        self.assertEqual((await self.reopen()).tool("new")["description"], "Ready")

    async def test_slow_client_cannot_replace_newer_descriptions(self):
        self.pages[None] = {
            "tools": [{"name": "echo", "description": "older"}],
            "nextCursor": "second",
        }
        older = await self.page(Authorization="Bearer guest")
        self.pages[None] = {"tools": [{"name": "echo", "description": "newer"}]}
        await self.page(Authorization="Bearer staff")
        self.pages["second"] = {"tools": [{"name": "guest-only"}]}
        await self.page(older["nextCursor"], Authorization="Bearer guest")
        self.assertEqual(self.store.tool("echo")["description"], "newer")
        reopened = await self.reopen()
        self.assertEqual(reopened.tool("echo")["description"], "newer")
        self.assertIsNone(reopened.tool("guest-only"))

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
        reopened = await self.reopen()
        self.assertEqual(reopened.overview()["tools"], self.store.overview()["tools"])
        self.pages = {None: {"tools": []}}
        await self.page()
        self.assertEqual(self.names(), [])
        self.assertEqual((await self.reopen()).overview()["tools"], [])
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
            self.assertEqual((await self.reopen()).overview()["tools"], before["tools"])

    async def test_sse_error_finishes_rpc_and_survives_until_next_success(self):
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
        self.assertEqual(
            self.store.overview()["discoveryFailure"]["reason"], "discovery"
        )
        self.pages[None] = {"tools": []}
        await self.page()
        self.assertIsNone(self.store.overview()["discoveryFailure"])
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
        reopened = Store(self.state, FEATURES)
        self.addCleanup(reopened.db.close)
        self.assertTrue(await reopened.restore())
        self.assertFalse(reopened.tool("echo")["enabled"])
        self.assertEqual(reopened.overview()["otherTools"], [])
        self.assertNotIn("secret", str(self.redis.hgetall(self.state.policy)))
        for row in self.store.db.execute("SELECT scope FROM catalogs"):
            self.assertNotIn(row[0], str(self.redis.hgetall(self.state.policy)))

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
            dict(
                HEADERS,
                Authorization="Basic admin-secret",
                Cookie=self.admin.session.headers["Cookie"] + "; test=secret",
            )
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

    async def test_dashboard_features_are_enforced_by_the_gateway(self):
        self.store.features = {
            "toolControls": False,
            "activity": False,
            "rateLimits": False,
            "publicDocs": True,
        }
        await self.rpc()
        for fields in [{"tool": "echo", "enabled": False}, {"tool": None, "limit": 5}]:
            reply = await self.admin.post("/api/policy", json=fields, headers=HEADERS)
            self.assertEqual(reply.status, 403)
        self.assertEqual((await self.rpc("echo")).status, 200)
        data = await (await self.admin.get("/api/overview")).json()
        self.assertEqual(data["features"], self.store.features)
        self.assertEqual(data["usage"], [])
        self.assertEqual(data["events"], [])
        self.assertFalse(self.redis.keys("*:limit:*") + self.redis.keys("*:usage:*"))

    async def test_initial_disables_survive_restarts_without_profile_or_payload_data(
        self,
    ):
        self.redis.flushall()
        await self.state.initialize(5, ["echo"])
        await self.state.initialize(15)
        self.assertEqual((await self.rpc("echo")).status, 403)
        self.assertEqual(
            (await self.page(Authorization="Bearer personal", Cookie="cookie"))[
                "tools"
            ],
            [TOOLS[1]],
        )
        data = str(self.redis.hgetall(self.state.policy))
        for text in ("personal", "cookie", "private"):
            self.assertNotIn(text, data)
        reopened = Store(self.state, FEATURES)
        self.addCleanup(reopened.db.close)
        self.assertTrue(await reopened.restore())
        self.assertEqual(reopened.overview()["limit"], 5)
        self.assertFalse(reopened.tool("echo")["enabled"])
        self.assertEqual(reopened.overview()["events"], [])

    async def test_redis_policy_loss_never_resets_access(self):
        await self.rpc()
        await self.change("echo", enabled=False)
        with patch.object(self.state, "update", side_effect=ValueError):
            response = await self.admin.post(
                "/api/policy", json={"tool": "echo", "enabled": True}, headers=HEADERS
            )
            self.assertEqual(response.status, 503)
        self.online = False
        self.assertEqual((await self.rpc("echo")).status, 503)
        self.online = True
        self.assertEqual((await self.rpc("echo")).status, 403)
        await self.change(limit=1)
        self.redis.delete(self.state.policy)
        self.assertEqual((await self.rpc("calc")).status, 503)
        self.assertEqual((await self.rpc()).status, 503)
        self.assertFalse(self.calls)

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

    async def test_auth_rejections_refund_redis_counters(self):
        await self.check_auth_quota(self.redis)

    async def test_dashboard_signin_one_use_expiration_and_logout(self):
        self.admin.session.headers.clear()
        for path in ["/", "/login", "/team", "/settings", "/activity"]:
            page = await self.admin.get(path)
            self.assertEqual(page.status, 200)
            self.assertIn('id="signin"', await page.text())
            self.assertEqual(page.headers.get("Referrer-Policy"), "no-referrer")
        docs = await self.admin.get("/docs")
        self.assertEqual(docs.status, 200)
        html = await docs.text()
        self.assertIn("data-public-docs", html)
        for admin_only in [
            'id="signin"',
            'id="settings-tab"',
            "/dashboard.js",
            'id="team-open"',
        ]:
            self.assertNotIn(admin_only, html)
        self.assertFalse(docs.cookies)
        self.assertIn("no-store", docs.headers["Cache-Control"])
        self.assertEqual((await self.admin.get("/api/docs")).status, 200)
        for path in ["/api/overview", "/api/settings", "/api/team"]:
            self.assertEqual((await self.admin.get(path)).status, 401)
        for path in [
            "/api/team/invite",
            "/api/team/remove",
            "/api/policy",
            "/api/refresh",
            "/api/features",
            "/api/settings",
            "/api/docs",
        ]:
            self.assertEqual(
                (await self.admin.post(path, json={}, headers=HEADERS)).status, 401
            )
        self.assertEqual(
            (await self.admin.post("/api/login", headers=HEADERS, json={})).status, 401
        )
        token = "b" * 43
        key = self.state.auth_prefix + "link:" + digest(token)
        self.redis.set(key, self.owner + "|owner", ex=60)
        self.assertEqual(
            (await self.admin.post("/api/verify", json={"token": token})).status, 403
        )
        self.assertEqual((await self.verify(token, True)).status, 401)
        self.redis.expire(key, 0)
        self.assertEqual((await self.verify(token)).status, 401)
        self.redis.set(key, self.owner + "|owner", ex=60)
        both = await asyncio.gather(self.verify(token), self.verify(token))
        self.assertEqual(sorted(r.status for r in both), [200, 401])
        session = next(r for r in both if r.status == 200).cookies[COOKIE]
        self.assertTrue(session["httponly"] and session["secure"])
        self.assertEqual(session["samesite"], "Lax")
        self.assertEqual(session["path"], "/")
        self.assertNotIn(session.value, str(self.redis.keys()))
        self.admin.session.headers["Cookie"] = COOKIE + "=" + session.value
        self.assertTrue(
            (await (await self.admin.get("/api/overview")).json())["isOwner"]
        )
        self.assertEqual(
            (await self.admin.post("/api/logout", headers=HEADERS, json={})).status, 200
        )
        self.assertEqual((await self.admin.get("/api/overview")).status, 401)

    async def verify(self, token, invite=False):
        return await self.admin.post(
            "/api/verify", headers=HEADERS, json={"token": token, "invite": invite}
        )

    async def test_renewing_access_replaces_old_sessions_and_pending_links(self):
        async def issue(renew):
            response = await self.admin.post(
                "/api/team/invite",
                headers=HEADERS,
                json={"label": "Alex", "renew": renew},
            )
            self.assertEqual(response.status, 200)
            return (await response.json())["url"].split("=")[-1]

        first = await self.verify(await issue(False), True)
        pending = await issue(True)
        current = await issue(True)
        self.assertEqual((await self.verify(pending, True)).status, 401)
        self.admin.session.headers["Cookie"] = (
            COOKIE + "=" + first.cookies[COOKIE].value
        )
        self.assertEqual((await self.admin.get("/api/overview")).status, 401)
        self.assertEqual((await self.verify(current, True)).status, 200)

    async def test_owner_invites_and_removal_invalidates_links_and_sessions(self):
        owner = self.admin.session.headers["Cookie"]

        async def team(action, label="Alex"):
            return await self.admin.post(
                "/api/team/" + action, headers=HEADERS, json={"label": label}
            )

        for label in ["", "a|owner", "a" * 65]:
            self.assertEqual((await team("invite", label)).status, 400)
        for route in ["/team", "/settings", "/activity", "/docs"]:
            page = await self.admin.get(route)
            self.assertEqual(page.status, 200)
            html = await page.text()
            self.assertIn(f'data-route="{route}"', html)
            self.assertNotIn("data-member", html)
            self.assertIn('id="team-open"', html)
        issued = await team("invite")
        self.assertEqual(issued.status, 200)
        self.assertEqual(issued.headers["Cache-Control"], "no-store")
        url = (await issued.json())["url"]
        self.assertTrue(url.startswith(CONFIG["admin"] + "/login#invite="))
        token = url.split("=")[-1]
        key = self.state.auth_prefix + "invite:" + digest(token)
        self.assertTrue(0 < self.redis.ttl(key) <= 86400)
        self.assertNotIn(token, str(self.redis.keys()))
        self.assertEqual((await team("invite")).status, 409)
        self.assertEqual(
            (await (await self.admin.get("/api/team")).json())["members"],
            [{"label": "Alex", "active": False}],
        )
        self.assertEqual((await self.verify(token)).status, 401)
        accepted = await self.verify(token, True)
        self.assertEqual(accepted.status, 200)
        self.assertEqual((await self.verify(token, True)).status, 401)
        cookie = COOKIE + "=" + accepted.cookies[COOKIE].value
        self.assertTrue(
            (await (await self.admin.get("/api/team")).json())["members"][0]["active"]
        )
        self.admin.session.headers["Cookie"] = cookie
        shell = await self.admin.get("/docs")
        self.assertIn('data-route="/docs" data-member', await shell.text())
        self.assertEqual(shell.headers["Cache-Control"], "no-store")
        self.assertFalse(
            (await (await self.admin.get("/api/overview")).json())["isOwner"]
        )
        self.assertEqual((await self.admin.get("/api/docs")).status, 200)
        for route in ["/team", "/settings"]:
            denied = await self.admin.get(route, allow_redirects=False)
            self.assertEqual(denied.status, 302)
            self.assertEqual(denied.headers["Location"], "/")
        self.assertEqual((await self.admin.get("/api/team")).status, 403)
        self.assertEqual((await team("invite")).status, 403)
        self.assertEqual((await team("remove")).status, 403)
        self.admin.session.headers["Cookie"] = owner
        self.assertEqual((await team("remove")).status, 200)
        old = (await (await team("invite")).json())["url"].split("=")[-1]
        self.assertEqual((await team("remove")).status, 200)
        self.assertEqual((await team("invite")).status, 200)
        self.admin.session.headers["Cookie"] = cookie
        self.assertEqual((await self.admin.get("/api/overview")).status, 401)
        self.assertEqual((await self.verify(old, True)).status, 401)

    async def test_login_and_session_fail_closed_on_redis_outage(self):
        self.online = False
        for path in ["/api/docs", "/api/overview", "/api/team", "/"]:
            self.assertEqual((await self.admin.get(path)).status, 503)
        self.assertEqual((await self.verify("b" * 43)).status, 503)
        self.online = True
        self.redis.delete(self.state.prefix + "owner")
        self.assertEqual((await self.admin.get("/api/overview")).status, 401)

    async def test_docs_show_only_enabled_tools_and_safe_input_metadata(self):
        self.pages = {
            None: {
                "tools": [
                    {
                        "name": "echo",
                        "description": "Echo text",
                        "inputSchema": {
                            "type": "object",
                            "properties": {
                                "text": {
                                    "type": "string",
                                    "default": "never-save",
                                    "examples": ["never-save"],
                                },
                                "days": {
                                    "anyOf": [{"type": "integer"}, {"type": "null"}],
                                    "description": "Forecast days",
                                },
                                "options": {
                                    "type": "object",
                                    "properties": {"secret": {"default": "never-save"}},
                                },
                            },
                            "required": ["text"],
                        },
                    },
                    {"name": "calc", "description": "Disabled"},
                ]
            }
        }
        await self.rpc()
        await self.change("calc", enabled=False)
        await self.change("echo", limit=7)
        self.admin.session.headers.clear()
        response = await self.admin.get("/api/docs")
        self.assertEqual(response.status, 200)
        data = await response.json()
        self.assertEqual(
            data["tools"],
            [
                {
                    "name": "echo",
                    "description": "Echo text",
                    "limit": 7,
                    "inputs": [
                        {"name": "text", "type": "string", "required": True},
                        {
                            "name": "days",
                            "type": "integer",
                            "required": False,
                            "description": "Forecast days",
                        },
                        {"name": "options", "type": "object", "required": False},
                    ],
                }
            ],
        )
        self.assertEqual(
            set(data),
            {
                "name",
                "url",
                "auth",
                "oauth",
                "tools",
                "status",
                "lastDiscovery",
                "snapshot",
                "catalogWarning",
                "limit",
            },
        )
        self.assertNotIn("never-save", str(data))
        self.assertNotIn("never-save", str(self.redis.hgetall(self.state.policy)))
        self.assertIn("Echo text", str(self.redis.hgetall(self.state.policy)))
        reopened = await self.reopen()
        admin = await self.connect(admin_app(reopened, PLAN, self.config))
        restored = await (await admin.get("/api/docs")).json()
        self.assertTrue(restored["snapshot"])
        self.assertIsNone(restored["catalogWarning"])
        self.assertEqual(restored["tools"], data["tools"])
        self.assertEqual(reopened.tool("calc")["description"], "Disabled")
        self.assertEqual([method for method, _ in self.log], ["tools/list"])

    async def test_incomplete_feature_state_never_defaults_to_public_docs(self):
        incomplete = FEATURES.copy()
        del incomplete["publicDocs"]
        with self.assertRaises(ValueError):
            Store(self.state, incomplete)
        await self.state.update("features", incomplete)
        self.assertEqual((await self.admin.get("/api/docs")).status, 503)
        self.assertFalse(self.store.ready)

    async def test_owner_can_make_docs_private_across_wakes_and_other_edits(
        self,
    ):
        await self.rpc()
        features = {"publicDocs": False}
        self.assertEqual(
            (
                await self.admin.post("/api/features", json=features, headers=HEADERS)
            ).status,
            200,
        )
        features = {"activity": False}
        self.assertEqual(
            (
                await self.admin.post("/api/features", json=features, headers=HEADERS)
            ).status,
            200,
        )
        self.assertEqual((await self.admin.get("/api/docs")).status, 200)
        reopened = Store(self.state, FEATURES)
        self.addCleanup(reopened.db.close)
        admin = await self.connect(admin_app(reopened, PLAN, self.config))
        self.assertIn('id="signin"', await (await admin.get("/docs")).text())
        self.assertEqual((await admin.get("/api/docs")).status, 401)

    async def test_owner_feature_preferences_survive_reload_and_preserve_protections(
        self,
    ):
        await self.rpc()
        await self.store.change({"tool": "echo", "enabled": False, "limit": 2})
        features = {"rateLimits": False, "toolControls": False, "activity": False}

        async def save():
            return await self.admin.post(
                "/api/features", json=features, headers=HEADERS
            )

        self.assertEqual((await save()).status, 409)
        await self.store.change({"tool": "echo", "limit": 0})
        self.assertEqual((await save()).status, 200)
        self.assertIn("data-no-activity", await (await self.admin.get("/")).text())
        reopened = Store(self.state, FEATURES)
        self.addCleanup(reopened.db.close)
        admin = await self.connect(admin_app(reopened, PLAN, self.config))
        admin.session.headers["Cookie"] = self.admin.session.headers["Cookie"]
        self.assertIn("data-no-activity", await (await admin.get("/docs")).text())
        self.assertEqual(reopened.features, {**features, "publicDocs": True})
        self.assertEqual((await self.rpc("echo")).status, 403)
        self.assertEqual(self.store.overview()["events"], [])
        features["activity"] = 1
        self.assertEqual((await save()).status, 400)
        features.update(rateLimits=True, toolControls=True, activity=True)
        self.assertEqual((await save()).status, 200)
        self.assertTrue(self.store.features["activity"])
