"""Exercise the public routing boundary using a loopback OAuth issuer."""

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from aiohttp import ClientConnectionError, ClientSession, DummyCookieJar, web
from aiohttp.test_utils import TestClient, TestServer

from dashboard.gateway import Gateway, Store
from dashboard.oauth_routes import OAUTH, OPENID, RESOURCE

ORIGIN = "https://box.example.invalid"
ISSUER = ORIGIN + "/mcp"


class OAuthRoutes(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.log = []
        self.fields = {
            "issuer": ISSUER,
            "authorization_endpoint": ORIGIN + "/authorize",
            "token_endpoint": ORIGIN + "/token",
            "jwks_uri": ORIGIN + "/keys",
            "registration_endpoint": "https://other.invalid/register",
            "introspection_endpoint": ORIGIN + "/introspect",
        }
        app = web.Application()
        app.router.add_route("*", "/{path:.*}", self.upstream)
        server = TestServer(app)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        client = ClientSession(cookie_jar=DummyCookieJar())
        self.addAsyncCleanup(client.close)
        store = Store(
            None,
            {
                "rateLimits": True,
                "toolControls": True,
                "activity": True,
                "publicDocs": True,
            },
        )
        self.addCleanup(store.db.close)
        plan = {
            "transport": "http",
            "auth": "server",
            "port": server.port,
            "path": "/mcp",
            "dashboard": {"allowRoutes": ["/login"]},
        }
        self.gateway = Gateway(store, client, plan, {"url": ISSUER})

    async def upstream(self, request):
        self.log.append((request.path_qs, request.headers, await request.read()))
        if request.path == "/mcp":
            return web.Response(status=401, headers={"WWW-Authenticate": "Bearer"})
        if request.path == RESOURCE:
            return web.json_response(
                {"resource": ORIGIN, "authorization_servers": [ISSUER]}
            )
        if request.path == "/mcp" + OPENID:
            return web.json_response(self.fields)
        if request.path == RESOURCE + "/mcp":
            return web.Response(status=405)
        if request.path.startswith("/.well-known/"):
            return web.Response(status=404)
        if request.path == "/authorize":
            return web.Response(
                status=302,
                headers=[
                    ("Location", "/login"),
                    ("Set-Cookie", "session=s; Secure; HttpOnly"),
                    ("Set-Cookie", "state=q; Secure"),
                    ("X-Private", "internal"),
                ],
            )
        return web.json_response({"ok": True})

    async def start(self):
        with patch("dashboard.gateway.ROOT", self.root):
            await self.gateway.check_auth()
        app = web.Application()
        self.gateway.routes(app)
        public = TestClient(TestServer(app))
        await public.start_server()
        self.addAsyncCleanup(public.close)
        return public

    async def test_openid_fallback_and_exact_routes(self):
        public = await self.start()
        self.assertEqual(
            [path for path, *_ in self.log],
            [
                "/mcp",
                RESOURCE + "/mcp",
                RESOURCE,
                OAUTH + "/mcp",
                OPENID + "/mcp",
                "/mcp" + OPENID,
            ],
        )
        headers = {
            "Authorization": "Bearer test",
            "Cookie": "client=a",
            "X-Forwarded-Host": "wrong.invalid",
        }
        meta = await public.get("/mcp" + OPENID + "?ignored=yes", headers=headers)
        self.assertEqual(await meta.json(), self.fields)
        path, sent, _ = self.log[-1]
        self.assertEqual(path, "/mcp" + OPENID)
        self.assertNotIn("Cookie", sent)
        self.assertNotIn("Authorization", sent)
        self.assertEqual(sent["X-Forwarded-Host"], "box.example.invalid")
        self.assertEqual((await public.get("/keys")).status, 200)
        self.assertEqual((await public.options("/token")).status, 200)
        before = len(self.log)
        for path in (
            "/register",
            "/introspect",
            "/login/more",
            "/admin",
            "/api/overview",
        ):
            self.assertEqual((await public.post(path, json={})).status, 404)
        self.assertEqual((await public.get("/token")).status, 405)
        self.assertEqual((await public.post("/keys", json={})).status, 405)
        self.assertEqual(
            (await public.post("/login", json={"method": "tools/call"})).status, 400
        )
        self.assertEqual((await public.post("/login", data="text")).status, 415)
        self.assertEqual(len(self.log), before)

    async def test_redirect_cookies_and_no_shared_login_session(self):
        public = await self.start()
        response = await public.get("/authorize?state=abc", allow_redirects=False)
        self.assertEqual(response.status, 302)
        self.assertEqual(response.headers["Location"], "/login")
        self.assertEqual(len(response.headers.getall("Set-Cookie")), 2)
        self.assertNotIn("X-Private", response.headers)
        self.assertEqual(self.log[-1][0], "/authorize?state=abc")
        response = await public.post(
            "/login", headers={"Cookie": "session=s"}, data={"code": "a+b"}
        )
        self.assertEqual(response.status, 200)
        self.assertEqual(self.log[-1][1]["Cookie"], "session=s")
        self.assertEqual(self.log[-1][2], b"code=a%2Bb")
        await public.post("/token", data={"code": "other"})
        self.assertNotIn("Cookie", self.log[-1][1])

    async def test_wake_rechecks_auth_and_keeps_original_route_set(self):
        await self.start()
        pinned = json.loads((self.root / "oauth-routes.json").read_text())
        self.assertEqual(set(pinned), {"routes", "metadata"})
        self.fields["authorization_endpoint"] = ORIGIN + "/new"
        self.log.clear()
        with (
            patch.object(
                self.gateway,
                "probe_auth",
                side_effect=[asyncio.TimeoutError(), ClientConnectionError(), None],
            ) as probe,
            patch("dashboard.gateway.asyncio.sleep", new_callable=AsyncMock),
        ):
            again = await self.start()
        self.assertEqual(probe.await_count, 3)
        self.assertEqual(self.log, [])
        self.assertEqual((await again.get("/new")).status, 404)
        self.assertEqual(
            (await again.get("/authorize", allow_redirects=False)).status, 302
        )

    async def test_new_release_discovers_new_paths_and_rollback_keeps_previous_pin(
        self,
    ):
        await self.start()
        release = self.root / "releases" / ("a" * 32)
        (release / "app").mkdir(parents=True)
        self.fields["token_endpoint"] = ORIGIN + "/new-token"
        with patch("pathlib.Path.cwd", return_value=release / "app"):
            new = await self.start()
        self.assertEqual((await new.post("/new-token", json={})).status, 200)
        self.assertEqual((await new.post("/token", json={})).status, 404)
        previous = await self.start()
        self.assertEqual((await previous.post("/token", json={})).status, 200)
        self.assertEqual((await previous.post("/new-token", json={})).status, 404)

    async def test_unusable_issuer_never_pins_a_partial_route_set(self):
        for key, value in [
            ("issuer", ORIGIN + "/other"),
            ("token_endpoint", ORIGIN + "/api/policy"),
            ("authorization_endpoint", ORIGIN + "/mcp"),
            ("authorization_endpoint", ORIGIN + "/%2f"),
            ("jwks_uri", ORIGIN + ":0/keys"),
        ]:
            with self.subTest(value=value), patch.dict(self.fields, {key: value}):
                with self.assertRaises(ValueError):
                    await self.start()
                self.assertFalse((self.root / "oauth-routes.json").exists())
