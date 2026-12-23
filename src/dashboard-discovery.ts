import type { BoxData } from "@upstash/box";
import { z } from "zod";
import { load, savedDashboards } from "./access.js";
import { list, lookup, nameOf } from "./boxes.js";
import { getBox } from "./control.js";
import { deploymentIdentity, type DashboardLogin } from "./dashboard-login.js";
import { hasOAuthSession } from "./login.js";
import { state, validName } from "./plan.js";

const manifest = z.object({
  deploymentId: z.string().regex(/^dep_[a-f0-9]{32}$/),
  sessionId: z.string().regex(/^[a-f0-9]{32}$/),
  admin: z.string(),
  redisId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  redis: z.object({ url: z.string() }),
});

// List metadata only. Reading a Box file can wake the server, so defer it
// until a single deployment has been selected.
export async function accountDashboards(name?: string) {
  if (name !== undefined) validName(name);
  await deploymentIdentity("oauth");
  const choices = (await list("oauth")).filter(
    (row) => !name || nameOf(row) === name,
  );
  if (!choices.length)
    throw Error(
      "No matching MCP Box deployment. Use npx @upstash/mcp-box login to choose another account or team.",
    );
  if (name && choices.length !== 1)
    throw Error(
      "Multiple Boxes have that deployment name. Check the Upstash Console.",
    );
  return choices;
}

// A name is unique only within an account. A saved login takes precedence
// over a shell API key, including when it needs to be refreshed. Never retry
// a failed account lookup against a different set of credentials.
export async function namedDashboard(name: string, docs = false) {
  validName(name);
  if (!(await hasOAuthSession())) {
    const local = (await savedDashboards()).filter(
      (c) => c.login.name === name,
    );
    const keyed = local.filter((c) => c.login.upstashAuth === "box-api-key");
    if (keyed.length && process.env.UPSTASH_BOX_API_KEY) {
      const row = await lookup(name, "box-api-key");
      const saved = keyed.find((c) => c.id === row.id);
      if (!saved) throw Error("The saved deployment does not match this Box.");
      return saved;
    }
    // Public docs can still open from a unique local record while signed out.
    if (docs && local.length === 1) return local[0];
  }
  const [row] = await accountDashboards(name);
  return discoverDashboard(row);
}

// Only a routing hint comes from the selected Box. The URL must be one of
// its dashboard previews. Issuing access independently verifies the Redis
// endpoint through Upstash and the account binding in that database.
export async function discoverDashboard(row: BoxData) {
  const name = validName(nameOf(row));
  // Reuse credentials only after the account has selected this exact Box.
  const local = (await load(row.id))?.dashboard;
  if (local?.name === name) return { id: row.id, login: local };
  const box = await getBox(row.id, "oauth");
  if (box.id !== row.id) throw Error("The selected Box changed.");
  const raw = await box.files.read(state + "/dashboard.json");
  let metadata: unknown;
  try {
    metadata = JSON.parse(raw);
  } catch {
    // Do not echo malformed contents from a remote Box in CLI diagnostics.
    throw Error("Invalid MCP Box dashboard discovery record.");
  }
  const parsed = manifest.safeParse(metadata);
  if (!parsed.success)
    throw Error(
      "This deployment has no account discovery record. Open it from the deployment computer or create a new OAuth deployment.",
    );
  const config = parsed.data;
  const previews = (await box.listPublicURLs()).publicURLs.filter(
    (u) =>
      (u.port === 39781 || u.port === 39782) &&
      !u.basic_auth &&
      !u.bearer_token &&
      u.url.startsWith("https://") &&
      new URL(u.url).origin === config.admin,
  );
  if (previews.length !== 1 || !Number.isSafeInteger(previews[0].created_at))
    throw Error("Could not verify the selected Box's dashboard URL.");
  const login: DashboardLogin = {
    name,
    url: config.admin,
    createdAt: previews[0].created_at,
    auth: "cli",
    upstashAuth: "oauth",
    redisUrl: config.redis.url,
    redisId: config.redisId,
    deploymentId: config.deploymentId,
    sessionId: config.sessionId,
  };
  // Do not create a local project link, recovery receipt or MCP bearer token.
  return { id: row.id, login };
}
