"""Persist the latest docs catalog, policy and hourly totals. One writer per Box."""

import asyncio
import json
import time

from aiohttp import ClientError, ClientTimeout


# Box injects Authorization for this host outside the runtime. Never forward
# request headers, cookies or redirects to the Redis REST endpoint.
async def command(client, config, args):
    async with client.post(
        config["url"], json=args, allow_redirects=False, timeout=ClientTimeout(total=4)
    ) as response:
        if response.status != 200:
            raise ValueError("Redis unavailable")
        return (await response.json())["result"]


FAILURES = (
    asyncio.TimeoutError,
    ClientError,
    ValueError,
    KeyError,
    TypeError,
    OverflowError,
)

# All keys for one deployment share a Redis hash tag. The policy hash must
# already exist on wake. Losing it must never silently enable disabled tools.
INITIALIZE = """
if redis.call('HEXISTS', KEYS[1], 'server') == 1 then return 0 end
for i=3,#ARGV do
  redis.call('HSET', KEYS[1], 'tool:' .. ARGV[i], '[false,0]')
end
redis.call('HSET', KEYS[1], 'server', ARGV[1])
-- Uncommitted deploys must not strand a database after a CLI crash.
if ARGV[2] ~= '' then redis.call('EXPIRE', KEYS[1], 1800) end
return 1
"""
UPDATE = """
if redis.call('HEXISTS', KEYS[1], 'server') == 0 then return -1 end
return redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
"""
RECORD = """
redis.call('HINCRBY', KEYS[1], ARGV[1], 1)
redis.call('HINCRBY', KEYS[1], ARGV[2], ARGV[3])
redis.call('EXPIRE', KEYS[1], 86400)
return 1
"""
TOTALS = """
local result = {}
for i=1,#KEYS do result[i] = redis.call('HGETALL', KEYS[i]) end
return result
"""


def pairs(items):
    if isinstance(items, dict):
        return items.items()
    if not isinstance(items, list) or len(items) % 2:
        raise ValueError("Invalid dashboard state")
    return zip(items[::2], items[1::2], strict=True)


class RedisState:
    def __init__(self, client, config):
        self.client = client
        self.redis = config["redis"]
        self.prefix = "mcp-box:{" + config.get("deploymentId", config["id"]) + "}:"
        self.session = config.get("sessionId")
        self.auth_prefix = self.prefix + (
            "auth:" + self.session + ":" if self.session else ""
        )
        self.policy = self.prefix + "policy"

    async def execute(self, *args):
        return await command(self.client, self.redis, list(args))

    async def initialize(self, limit, disabled=()):
        if await self.execute(
            "EVAL",
            INITIALIZE,
            1,
            self.policy,
            json.dumps([True, limit]),
            self.session or "",
            *disabled,
        ) not in (0, 1):
            raise ValueError("Redis write check failed")

    async def read_policy(self):
        raw = dict(pairs(await self.execute("HGETALL", self.policy)))
        if "server" not in raw:
            raise ValueError("Missing dashboard policy")
        catalog = raw.pop("catalog", None)
        policy = {key: json.loads(value) for key, value in raw.items()}
        if catalog is not None:
            try:
                policy["catalog"] = json.loads(catalog)
            except (TypeError, ValueError, RecursionError):
                # Malformed docs are recoverable. Never relax policy validation.
                policy["catalog"] = None
        return policy

    async def update(self, key, value):
        if key == "catalog" and self.session:
            # A replacement may discover different tools before verification
            # finishes. Promote its scan only when the CLI commits the handoff.
            if await self.execute(
                "EVAL",
                """
                if redis.call('HEXISTS',KEYS[1],'server') == 0 then return -1 end
                if redis.call('HGET',KEYS[2],'session') == ARGV[1] then
                  return redis.call('HSET',KEYS[1],'catalog',ARGV[2])
                end
                redis.call('SET',KEYS[3],ARGV[2],'EX',1800)
                return 1
                """,
                3,
                self.policy,
                self.prefix + "deployment",
                self.prefix + "scan:" + self.session,
                self.session,
                json.dumps(value, separators=(",", ":")),
            ) not in (0, 1):
                raise ValueError("Dashboard catalog unavailable")
            return
        if await self.execute(
            "EVAL",
            UPDATE,
            1,
            self.policy,
            key,
            json.dumps(value, separators=(",", ":")),
        ) not in (0, 1):
            raise ValueError("Redis policy unavailable")

    async def save_runtime(self, plan, values):
        if not self.session:
            return
        # A replacement rotates the session namespace. Reject late writes by a
        # previous gateway. Variable values and commands never enter this record.
        keys = {
            key
            for key, value in values.items()
            if value.strip()
            and key != "MCP_BOX_ORIGIN"
            and not (plan["transport"] == "http" and key in ("HOST", "PORT"))
        }
        keys.update(plan.get("pending", []))
        raw = json.dumps({"envKeys": sorted(keys), "oauth": plan.get("oauth")})
        if (
            await self.execute(
                "EVAL",
                """
            if redis.call('HGET',KEYS[1],'session') ~= ARGV[1] or
              redis.call('EXISTS',KEYS[2]) ~= 0 then return 0 end
            redis.call('HSET',KEYS[1],'runtime',ARGV[2])
            return 1
            """,
                2,
                self.prefix + "deployment",
                self.prefix + "redeploy",
                self.session,
                raw,
            )
            != 1
        ):
            raise ValueError("Deployment binding changed")

    async def record(self, name, outcome, elapsed, hour):
        field = json.dumps([name, outcome])
        await self.execute(
            "EVAL",
            RECORD,
            1,
            self.prefix + "usage:" + str(hour),
            "n" + field,
            "t" + field,
            elapsed,
        )

    async def usage(self):
        hour = int(time.time()) // 3600
        hours = range(hour - 23, hour + 1)
        keys = [self.prefix + "usage:" + str(h) for h in hours]
        result = await self.execute("EVAL", TOTALS, len(keys), *keys)
        rows = []
        for h, values in zip(hours, result, strict=True):
            counters = dict(pairs(values))
            for field, value in counters.items():
                if field.startswith("n"):
                    name, outcome = json.loads(field[1:])
                    rows.append(
                        (h, name, outcome, int(value), int(counters["t" + field[1:]]))
                    )
        return rows
