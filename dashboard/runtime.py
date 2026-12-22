"""Own the child and the MCP listener independently of dashboard sessions."""

import asyncio
import json
import os
import re
import secrets
import signal
import sys
import tempfile
import time
from collections import deque
from urllib.parse import urlsplit

from aiohttp import ClientError, web

if __package__:
    from .oauth_routes import route_cache
else:
    from oauth_routes import route_cache

RESERVED = {
    "PATH",
    "UPSTASH_BOX_API_KEY",
    "MCP_PROXY_AUTH_TOKEN",
    "UPSTASH_REDIS_REST_TOKEN",
    "UPSTASH_REDIS_REST_URL",
    "WORKOS_API_KEY",
    "CLERK_SECRET_KEY",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "PYTHONPATH",
    "PYTHONHOME",
    "BASH_ENV",
    "ENV",
    "NODE_OPTIONS",
}
NAME = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]{0,127}")
RESTART_DELAYS = (1, 2, 4, 8, 16)
STABLE_SECONDS = 60


def write_private(path, data):
    # Replacing the file also removes deleted credentials from the next wake.
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as file:
        try:
            json.dump(data, file)
            file.flush()
            os.fsync(file.fileno())
            os.replace(file.name, path)
        finally:
            if os.path.exists(file.name):
                os.unlink(file.name)


def environment(values, plan, url):
    parsed = urlsplit(url)
    origin = f"{parsed.scheme}://{parsed.netloc}"
    result = os.environ.copy()
    for key, value in values.items():
        result[key] = origin if value == "${MCP_BOX_ORIGIN}" else value
    result["MCP_BOX_ORIGIN"] = origin
    if plan["transport"] == "http":
        result.update(HOST="127.0.0.1", PORT=str(plan["port"]))
    return result


def patch_values(current, changes, plan):
    if not isinstance(changes, dict):
        raise web.HTTPBadRequest()
    result = current.copy()
    for key, value in changes.items():
        if not NAME.fullmatch(key):
            raise web.HTTPBadRequest()
        if value is None:
            if key in RESERVED and key in plan.get("required", []):
                raise web.HTTPBadRequest()
            result.pop(key, None)
            continue
        if (
            key in RESERVED
            or key.startswith("MCP_BOX_")
            or (plan["transport"] == "http" and key in ("HOST", "PORT"))
            or (key == "UPSTASH_API_KEY" and plan["auth"] == "public")
        ):
            raise web.HTTPBadRequest()
        if not isinstance(value, str) or "\x00" in value or len(value.encode()) > 65536:
            raise web.HTTPBadRequest()
        result[key] = value
    if len(result) > 512 or len(json.dumps(result)) > 256 * 1024:
        raise web.HTTPBadRequest()
    return result


def select_url(plan, config):
    alternate = config.get("alternate")
    if alternate and plan.get("auth") == "oauth":
        config["url"] = alternate["origin"] + plan["path"]


class Runtime:
    def __init__(self, root, command, plan, config, factory, serve):
        self.root, self.command = root, command
        self.plan, self.config = plan, config
        self.factory, self.serve = factory, serve
        self.original = config["url"]
        self.alternate = config.get("alternate")
        self.file = root / "environment.json"
        self.values = json.loads(self.file.read_text()) if self.file.exists() else {}
        self.revision = secrets.token_hex(12)
        self.events = deque(maxlen=50)
        self.state = "starting"
        self.runners = []
        self.child = self.task = self.watcher = None
        self.retries = 0
        self.closing = False
        self.refresh = None
        self.save_runtime = None
        self.lock = asyncio.Lock()
        config["serverAuth"] = plan.get("auth") == "server"
        select_url(plan, config)

    def required(self):
        return self.plan.get("required", []) + self.plan.get("pending", [])

    def missing(self):
        return [key for key in self.required() if not self.values.get(key, "").strip()]

    def log(self, message):
        self.events.appendleft({"time": int(time.time()), "message": message})

    def describe(self):
        return {
            "keys": sorted(self.values),
            "required": self.required(),
            "pending": self.plan.get("pending", []),
            "reserved": sorted(
                RESERVED
                | ({"HOST", "PORT"} if self.plan["transport"] == "http" else set())
                | ({"UPSTASH_API_KEY"} if self.plan.get("auth") == "public" else set())
            ),
            "missing": self.missing(),
            "revision": self.revision,
            "state": self.status(),
            "events": list(self.events),
            "bearerUrl": self.original if self.alternate else None,
            "oauthUrl": self.alternate["origin"] + self.plan["path"]
            if self.alternate
            else None,
        }

    def status(self):
        if self.state == "running" and self.lock.locked():
            return "starting"
        if self.state == "running" and (self.root / "discovery-failed").exists():
            return "discovery-failed"
        return self.state

    async def provider_plan(self, provider):
        if not self.alternate or self.plan.get("auth") not in ("bearer", "oauth"):
            raise web.HTTPForbidden()
        if provider is None:
            return dict(self.plan, auth="bearer", oauth=None)
        if not isinstance(provider, dict) or set(provider) - {
            "provider",
            "issuer",
            "organization",
        }:
            raise web.HTTPBadRequest()
        issuer = provider.get("issuer")
        if (
            provider.get("provider") not in ("clerk", "workos")
            or not isinstance(issuer, str)
            or len(issuer) > 262
            or not re.fullmatch(
                r"https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}",
                issuer,
            )
            or issuer.endswith(
                (".localhost", ".local", ".internal", ".upstash.io", ".resend.com")
            )
            or (
                "organization" in provider
                and (
                    not isinstance(provider["organization"], str)
                    or not re.fullmatch(
                        r"org_[a-zA-Z0-9_-]{1,128}", provider["organization"]
                    )
                )
            )
        ):
            raise web.HTTPBadRequest()
        candidate = dict(self.plan, auth="oauth", oauth=provider)
        config = dict(self.config)
        select_url(candidate, config)
        try:
            await self.factory(candidate, config).provider.check()
        except (
            ClientError,
            asyncio.TimeoutError,
            ValueError,
            TypeError,
            KeyError,
            OverflowError,
            RecursionError,
        ):
            raise web.HTTPBadGateway() from None
        return candidate

    async def apply(self, body):
        # Reject stale forms and concurrent restarts before accepting a write.
        if (
            self.state == "starting"
            or self.lock.locked()
            or body.get("revision") != self.revision
        ):
            raise web.HTTPConflict()
        if set(body) not in (
            {"revision", "changes"},
            {"revision", "oauth"},
            {"revision"},
        ):
            raise web.HTTPBadRequest()
        async with self.lock:
            plan, values = self.plan, self.values
            if "oauth" in body:
                plan = await self.provider_plan(body["oauth"])
            elif "changes" in body:
                try:
                    values = patch_values(self.values, body["changes"], self.plan)
                except UnicodeError:
                    raise web.HTTPBadRequest() from None
                # A restored optional setting only blocks the first startup.
                # Its owner can also explicitly remove it from the form.
                pending = [
                    key
                    for key in plan.get("pending", [])
                    if not values.get(key, "").strip()
                    and body["changes"].get(key, "") is not None
                ]
                if pending != plan.get("pending", []):
                    plan = dict(plan, pending=pending)
            if plan is not self.plan or values is not self.values:
                if self.save_runtime:
                    try:
                        await self.save_runtime(plan, values)
                    except (
                        asyncio.TimeoutError,
                        ClientError,
                        KeyError,
                        TypeError,
                        ValueError,
                        OverflowError,
                    ):
                        raise web.HTTPServiceUnavailable() from None
                if values is not self.values:
                    write_private(self.file, values)
                if plan is not self.plan:
                    write_private(self.root / "deployment.json", plan)
                self.plan.update(plan)
                self.values = values
                self.config["url"] = self.original
                select_url(self.plan, self.config)
            self.revision = secrets.token_hex(12)
            self.state = "starting"
            self.task = asyncio.create_task(self.restart())

    async def stop_child(self):
        if self.watcher:
            self.watcher.cancel()
            await asyncio.gather(self.watcher, return_exceptions=True)
            self.watcher = None
        if self.child:
            try:
                os.killpg(self.child.pid, signal.SIGTERM)
                await asyncio.wait_for(self.child.wait(), 3)
            except (ProcessLookupError, asyncio.TimeoutError):
                pass
            # A proxy or package manager may exit before its descendants.
            try:
                os.killpg(self.child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await self.child.wait()
            self.child = None

    async def close(self):
        self.closing = True
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        await self.cleanup()

    async def cleanup(self):
        while self.runners:
            await self.runners[-1].cleanup()
            self.runners.pop()
        await self.stop_child()

    async def monitor(self, child, started):
        await child.wait()
        if self.closing or self.child is not child or self.state != "running":
            return
        self.watcher = None
        if time.monotonic() - started >= STABLE_SECONDS:
            self.retries = 0
        self.state = "starting"
        self.task = asyncio.create_task(self.recover())

    async def recover(self):
        # Keep dashboard access and the existing listener's 503 response during
        # backoff. A child that starts and dies immediately uses the same budget.
        while self.retries < len(RESTART_DELAYS):
            delay = RESTART_DELAYS[self.retries]
            self.retries += 1
            self.state = "starting"
            self.log(
                f"Server stopped unexpectedly. Restarting in {delay}s ({self.retries}/{len(RESTART_DELAYS)})."
            )
            await asyncio.sleep(delay)
            if self.closing:
                return
            await self.restart(initial=True, recovery=True)
            if self.state != "failed":
                return
        self.state = "failed"
        self.log("Automatic retries exhausted. Check the logs and restart in Settings.")
        await self.stop_child()

    async def prepare(self):
        self.log("Starting MCP server")
        self.child = await asyncio.create_subprocess_exec(
            *self.command,
            start_new_session=True,
            env=environment(self.values, self.plan, self.config["url"]),
        )
        for _ in range(450):
            if self.child.returncode is not None:
                raise RuntimeError("MCP server exited during startup")
            try:
                _, writer = await asyncio.open_connection(
                    "127.0.0.1", self.plan["port"]
                )
                writer.close()
                await writer.wait_closed()
                break
            except OSError:
                await asyncio.sleep(0.2)
        else:
            raise RuntimeError("MCP server did not listen on its configured port")
        gateway = self.factory(self.plan, self.config)
        await gateway.check_auth()
        app = web.Application(
            client_max_size=16 * 1024 * 1024, middlewares=[self.available]
        )
        gateway.routes(app)
        return app

    @web.middleware
    async def available(self, request, handler):
        if (
            self.state != "running"
            or not self.child
            or self.child.returncode is not None
        ):
            raise web.HTTPServiceUnavailable()
        return await handler(request)

    async def restart(self, initial=False, recovery=False):
        async with self.lock:
            if not recovery:
                self.retries = 0
            self.state = "starting"
            await self.cleanup()
            app = None
            if self.missing():
                self.state = "needs-configuration"
                self.log("Waiting for required environment variables")
            else:
                try:
                    if not initial and self.plan.get("auth") == "server":
                        # Only an explicit Settings restart should invalidate a
                        # pin. A normal Box wake reuses the validated routes.
                        route_cache(self.root).unlink(missing_ok=True)
                    app = await self.prepare()
                except (
                    RuntimeError,
                    OSError,
                    ValueError,
                    TypeError,
                    ClientError,
                    KeyError,
                    OverflowError,
                    RecursionError,
                    asyncio.TimeoutError,
                ) as exc:
                    # Never include child output or exception details in the web log.
                    print(f"MCP startup failed: {exc}", file=sys.stderr, flush=True)
                    self.state = "failed"
                    self.log(
                        "MCP startup failed. Check environment variables and server logs."
                    )
                    await self.stop_child()
            primary = self.plan["dashboard"]["gatewayPort"]
            selected = primary
            ports = [primary]
            if self.alternate:
                ports.insert(0, self.alternate["port"])
                if self.plan["auth"] == "oauth":
                    selected = self.alternate["port"]
            for port in ports:
                # Never route traffic on the inactive preview, even after a crash.
                listener = app if port == selected else web.Application()
                if listener is None:
                    listener = web.Application(middlewares=[self.available])
                try:
                    self.runners.append(await self.serve(listener, port))
                except OSError:
                    self.state = "failed"
                    self.log(
                        "Could not start the gateway listener. Check the server ports."
                    )
                    await self.cleanup()
                    return
            if app is None:
                return
            self.state = "running"
            self.log("MCP server started")
            started = time.monotonic()
            if not initial and not self.config.get("serverAuth") and self.refresh:
                try:
                    await self.refresh()
                    self.log("Tool catalog refreshed")
                except web.HTTPException:
                    (self.root / "discovery-failed").touch()
                    self.log("Tool discovery failed. Check the server and try Refresh.")
            self.watcher = asyncio.create_task(self.monitor(self.child, started))
