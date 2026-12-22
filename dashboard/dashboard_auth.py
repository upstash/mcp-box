"""One-time links for CLI owners and dashboard members. Redis holds only token hashes."""

import asyncio
import hashlib
import re
import secrets
from pathlib import Path

from aiohttp import ClientError, web

OWNER = web.RequestKey("dashboard_owner", bool)
PAGES = ("/", "/activity", "/settings", "/team", "/docs")
COOKIE = "__Host-mcpbox"
SESSION_TTL = 86400
INVITE_TTL = 86400
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def secret():
    return secrets.token_urlsafe(32)


async def payload(request):
    try:
        body = await request.json()
    except (ValueError, UnicodeError):
        raise web.HTTPBadRequest() from None
    if not isinstance(body, dict):
        raise web.HTTPBadRequest()
    return body


def field(body, key):
    value = body.get(key)
    if not isinstance(value, str):
        raise web.HTTPBadRequest()
    if key == "label":
        value = value.strip()
        if not (1 <= len(value) <= 64) or not value.isprintable() or "|" in value:
            raise web.HTTPBadRequest()
    return value


# Each invite gets a new membership ID. An old link/session cannot become
# valid again when an owner reuses the same human-readable label.
INVITE = """
if not redis.call('HGET', KEYS[1], 'owner') then return 'offline' end
local exists = redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1
if ARGV[4] == 'renew' then
  if not exists then return 'missing' end
elseif exists then return 'duplicate'
elseif redis.call('HLEN', KEYS[2]) >= 100 then return 'full' end
if tonumber(redis.call('GET', KEYS[3]) or 0) >= 60 then return 'limited' end
if redis.call('INCR', KEYS[3]) == 1 then redis.call('EXPIRE', KEYS[3], 3600) end
if not redis.call('SET', KEYS[4], ARGV[1] .. '|' .. ARGV[2], 'EX', ARGV[3], 'NX') then return 'offline' end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('SREM', KEYS[5], ARGV[1])
return 'ok'
"""

# Only the authenticated CLI can issue an owner link. The browser supplies
# just a random token. Its associated role always comes from Redis.
VERIFY = """
local record = redis.call('GET', KEYS[1])
if not record then return 0 end
local subject, grant = string.match(record, '^([^|]+)|(.+)$')
local owner = redis.call('HGET', KEYS[2], 'owner')
if not owner or not subject then return 0 end
if grant == 'owner' then
  if subject ~= owner then return 0 end
elseif redis.call('HGET', KEYS[3], subject) ~= grant then return 0 end
if ARGV[1] == 'consume' then
  redis.call('DEL', KEYS[1])
  if not redis.call('SET', KEYS[4], record, 'EX', ARGV[2], 'NX') then return 0 end
  if grant ~= 'owner' then redis.call('SADD', KEYS[5], subject) end
end
if grant == 'owner' then return 2 end
return 1
"""

REMOVE = """
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('SREM', KEYS[2], ARGV[1])
return 1
"""


class DashboardAuth:
    def __init__(self, store, origin):
        self.store = store
        state = store.state
        self.state = state
        self.origin = origin
        self.prefix = state.prefix
        self.auth_prefix = state.auth_prefix
        self.owner = self.prefix + "owner"
        self.members = self.prefix + "members"
        self.active = self.prefix + "active"

    async def execute(self, *args):
        try:
            return await self.state.execute(*args)
        except (
            asyncio.TimeoutError,
            ClientError,
            ValueError,
            KeyError,
            TypeError,
            OverflowError,
        ):
            raise web.HTTPServiceUnavailable() from None

    def session_key(self, request):
        token = request.cookies.get(COOKIE, "")
        return (
            self.auth_prefix + "session:" + digest(token)
            if TOKEN.fullmatch(token)
            else None
        )

    async def role(self, request):
        key = self.session_key(request)
        if not key:
            return 0
        return await self.execute(
            "EVAL", VERIFY, 3, key, self.owner, self.members, "check"
        )

    @web.middleware
    async def guard(self, request, handler):
        if request.method == "POST" and (
            request.headers.get("Origin") != self.origin
            or request.headers.get("X-MCP-Box") != "dashboard"
            or request.content_type != "application/json"
        ):
            raise web.HTTPForbidden()
        path = request.path
        if path == "/api/docs" and request.method in ("GET", "HEAD"):
            return await handler(request)
        if (
            path in PAGES
            or path.startswith("/api/")
            and path not in ("/api/verify", "/api/logout")
        ):
            if path == "/docs":
                # Sessions keep dashboard navigation. Anonymous visitors get
                # the standalone reference only when docs are public.
                try:
                    role = await self.role(request)
                except web.HTTPServiceUnavailable:
                    role = 0
                if role not in (1, 2):
                    # During first deployment the shell is checked before policy
                    # initialization. The catalog API always requires a valid policy.
                    await self.store.restore()
                    if self.store.features["publicDocs"]:
                        return web.FileResponse(Path(__file__).with_name("docs.html"))
            else:
                role = await self.role(request)
            if role not in (1, 2):
                if path in PAGES:
                    return web.FileResponse(Path(__file__).with_name("signin.html"))
                raise web.HTTPUnauthorized()
            if path in ("/team", "/settings") and role != 2:
                return web.Response(status=302, headers={"Location": "/"})
            request[OWNER] = role == 2
            if (
                path.startswith(("/api/team", "/api/settings", "/api/features"))
                and role != 2
            ):
                raise web.HTTPForbidden()
        return await handler(request)

    async def invite(self, request):
        body = await payload(request)
        label = field(body, "label")
        token = secret()
        result = await self.execute(
            "EVAL",
            INVITE,
            5,
            self.owner,
            self.members,
            self.prefix + "invite-limit",
            self.auth_prefix + "invite:" + digest(token),
            self.active,
            label,
            secret(),
            INVITE_TTL,
            "renew" if body.get("renew") is True else "new",
        )
        if result == "missing":
            raise web.HTTPNotFound()
        if result in ("full", "duplicate", "limited"):
            return web.json_response(
                {"error": result}, status=429 if result == "limited" else 409
            )
        if result != "ok":
            raise web.HTTPServiceUnavailable()
        return web.json_response({"url": self.origin + "/login#invite=" + token})

    async def verify(self, request):
        body = await payload(request)
        token = field(body, "token")
        namespace = "invite:" if body.get("invite") is True else "link:"
        if not TOKEN.fullmatch(token):
            raise web.HTTPUnauthorized()
        session = secret()
        role = await self.execute(
            "EVAL",
            VERIFY,
            5,
            self.auth_prefix + namespace + digest(token),
            self.owner,
            self.members,
            self.auth_prefix + "session:" + digest(session),
            self.active,
            "consume",
            SESSION_TTL,
        )
        if role not in (1, 2):
            raise web.HTTPUnauthorized()
        response = web.json_response({"ok": True})
        response.set_cookie(
            COOKIE,
            session,
            path="/",
            max_age=SESSION_TTL,
            secure=True,
            httponly=True,
            samesite="Lax",
        )
        return response

    async def logout(self, request):
        key = self.session_key(request)
        if key:
            await self.execute("DEL", key)
        response = web.json_response({"ok": True})
        response.set_cookie(
            COOKIE, "", path="/", max_age=0, secure=True, httponly=True, samesite="Lax"
        )
        return response

    async def team(self, request):
        members = await self.execute("HKEYS", self.members)
        active = set(await self.execute("SMEMBERS", self.active))
        return web.json_response(
            {
                "members": [
                    {"label": label, "active": label in active}
                    for label in sorted(members)
                ]
            }
        )

    async def remove(self, request):
        label = field(await payload(request), "label")
        await self.execute("EVAL", REMOVE, 2, self.members, self.active, label)
        return web.json_response({"ok": True})

    def register(self, app):
        app.router.add_post("/api/verify", self.verify)
        app.router.add_post("/api/logout", self.logout)
        app.router.add_get("/api/team", self.team)
        app.router.add_post("/api/team/invite", self.invite)
        app.router.add_post("/api/team/remove", self.remove)
