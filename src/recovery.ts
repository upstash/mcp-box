import { createHash, randomBytes } from "node:crypto";
import { readFile, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { load, savedDashboards, writeRecord } from "./access.js";
import { requireDeleted } from "./control.js";
import {
  command,
  deploymentOwner,
  originalDatabase,
  ownerId,
  type DashboardLogin,
} from "./dashboard-login.js";
import {
  plan,
  requiresEnvFile,
  validName,
  type Options,
  type Plan,
} from "./plan.js";
import { providerSchema } from "./provider.js";
import { credentialDirectory, optionalFile } from "./source.js";

const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");
export const newDeploymentId = () => "dep_" + randomBytes(16).toString("hex");
const deploymentId = z.string().regex(/^dep_[a-f0-9]{32}$/);
const environmentNames = z.array(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/));
const settings = z.object({
  version: z.literal(1),
  name: z.string(),
  source: z.enum(["local", "config", "command"]),
  subdir: z.string().optional(),
  customStart: z.boolean(),
  customBuild: z.boolean(),
  runtime: z.enum(["node", "python", "golang", "ruby", "rust"]),
  transport: z.enum(["stdio", "http"]),
  size: z.enum(["small", "medium", "large"]),
  keepAlive: z.boolean(),
  browser: z.boolean(),
  port: z.number().int().positive().max(65535),
  path: z.string(),
  auth: z.enum(["public", "server", "oauth", "bearer"]),
  oauth: providerSchema.optional(),
  switchable: z.boolean(),
  allowRoute: z.array(z.string()).optional(),
  features: z.object({
    rateLimits: z.boolean(),
    toolControls: z.boolean(),
    activity: z.boolean(),
    publicDocs: z.boolean(),
  }),
  required: environmentNames,
});

// Keep credentials, local paths, command lines and build scripts out of Redis.
// The local receipt pins the immutable recipe, even when the Box is deleted.
function recipe(p: Plan, auth: string) {
  const s = p.summary;
  return settings.parse({
    version: 1,
    name: s.name,
    source: s.source,
    subdir: s.subdir,
    customStart: p.customStart,
    customBuild: p.customBuild,
    runtime: s.runtime,
    transport: s.transport,
    size: s.size,
    keepAlive: s.keepAlive,
    browser: s.browser,
    port: s.port,
    path: s.path,
    auth: p.switchable ? "bearer" : auth,
    oauth: p.switchable ? undefined : s.oauth,
    switchable: p.switchable,
    allowRoute: s.dashboard.allowRoutes,
    features: s.dashboard.features,
    required: p.required,
  });
}
const receiptSchema = z.object({
  name: z.string(),
  deploymentId,
  upstashAuth: z.enum(["oauth", "box-api-key"]),
  redisUrl: z.string().url(),
  redisId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,100}$/)
    .optional(),
  hash: z.string(),
  excludedFiles: z.array(z.string()),
  principal: z.string(),
  project: z
    .object({
      root: z.string(),
      boxId: z.string(),
      removed: z.boolean().optional(),
    })
    .optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
type LinkedReceipt = Receipt & { project: NonNullable<Receipt["project"]> };
const directory = () => join(credentialDirectory(), "recovery");
const filename = (id: string) =>
  join(directory(), deploymentId.parse(id) + ".json");
const binding = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  url: z.string().url(),
  createdAt: z.number(),
  sessionId: z.string().regex(/^[a-f0-9]{32}$/),
});
const runtime = z.object({
  envKeys: environmentNames,
  oauth: providerSchema.nullable(),
});
type Redis = Awaited<ReturnType<typeof originalDatabase>>;
export type Restore = {
  previous: DashboardLogin;
  id: string;
  receipt: Receipt;
  raw: [string, string, string];
  pending: string[];
};

function identity(auth: DashboardLogin["upstashAuth"], principal: string) {
  if (auth === "oauth") return principal;
  const key = process.env.UPSTASH_BOX_API_KEY;
  if (!key) throw Error("Restore requires the original Box API key.");
  // Automation has no account identity endpoint. Pin its original credential
  // locally so a different account's 404 cannot authorize a second writer.
  return digest(JSON.stringify([key, process.env.UPSTASH_BOX_BASE_URL ?? ""]));
}

async function receiptFiles() {
  const files = await readdir(directory()).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  return files.filter((file) => /^dep_[a-f0-9]{32}\.json$/.test(file));
}

async function readReceipt(file: string) {
  const raw = await optionalFile(join(directory(), file));
  if (!raw) return;
  const entry = receiptSchema.parse(JSON.parse(raw));
  if (file === entry.deploymentId + ".json") return entry;
}

// The folder is private CLI state. Never include it in the Redis recipe or source.
export async function rememberProject(
  root: string,
  id: string,
  login: DashboardLogin,
) {
  const key = deploymentId.parse(login.deploymentId);
  const entry = await readReceipt(key + ".json");
  if (
    !entry ||
    entry.name !== login.name ||
    entry.upstashAuth !== login.upstashAuth
  )
    throw Error("Missing local project record.");
  const project = { root: await realpath(root), boxId: id };
  if (entry.project?.root === project.root && entry.project.boxId === id)
    return;
  await writeRecord(directory(), filename(key), { ...entry, project });
}

export async function markRemoved(deploymentId: string, id: string) {
  const entry = await readReceipt(deploymentId + ".json");
  if (entry?.project?.boxId !== id) return;
  entry.project.removed = true;
  await writeRecord(directory(), filename(deploymentId), entry);
}

async function folderRecords(root: string) {
  const physical = await realpath(root);
  const records: LinkedReceipt[] = [];
  for (const file of await receiptFiles()) {
    // A damaged record must never be used to select an update target.
    const entry = await readReceipt(file).catch(() => undefined);
    if (entry?.project?.root === physical)
      records.push({ ...entry, project: entry.project });
  }
  // Keep recovery receipts, but prefer a live link after starting fresh.
  return records.filter(
    (r) =>
      !r.project.removed ||
      !records.some(
        (other) =>
          other.principal === r.principal &&
          other.upstashAuth === r.upstashAuth &&
          !other.project.removed,
      ),
  );
}

export async function projectReceipts(root: string, principal: string) {
  return (await folderRecords(root))
    .filter(
      (entry) => entry.upstashAuth === "oauth" && entry.principal === principal,
    )
    .map(({ project, name, deploymentId }) => ({
      project,
      name,
      deploymentId,
    }));
}

// A script cannot confirm a guessed match. Only use exact links and keep
// previews offline. Verify the original credentials again on a live update.
export async function linkedProjects(root: string) {
  const links = [];
  for (const entry of await folderRecords(root)) {
    const { name, deploymentId, upstashAuth, project } = entry;
    links.push({
      name: validName(name),
      id: project.boxId,
      removed: project.removed,
      deploymentId,
      upstashAuth,
      async verifyOwner() {
        const principal = await deploymentOwner(upstashAuth);
        if (identity(upstashAuth, principal) !== entry.principal)
          throw Error(
            "Use the account and credentials that created this deployment.",
          );
      },
    });
  }
  return links;
}

// Narrow the local picker by folder before any account or network request.
// Issuing an owner link still verifies the selected Box, principal and Redis.
export async function dashboardChoices(root: string, linkedOnly = false) {
  const all = await savedDashboards();
  const physical = await realpath(root);
  const linked = [];
  for (const { id, login } of all) {
    const record = await readReceipt(login.deploymentId + ".json").catch(
      () => undefined,
    );
    if (
      record?.project?.boxId === id &&
      record.project.root === physical &&
      !record.project.removed &&
      record.name === login.name &&
      record.upstashAuth === login.upstashAuth
    )
      linked.push({ id, login });
  }
  return (linkedOnly || linked.length ? linked : all).sort((a, b) =>
    a.login.name.localeCompare(b.login.name),
  );
}

async function findReceipt(name: string, selected?: string) {
  validName(name);
  if (selected && !deploymentId.safeParse(selected).success)
    throw Error("Invalid deployment ID.");
  const matches: Receipt[] = [];
  for (const file of await receiptFiles()) {
    if (selected && file !== selected + ".json") continue;
    const entry = await readReceipt(file);
    if (entry?.name === name) matches.push(entry);
  }
  if (!matches.length)
    throw Error(
      "No recovery record for " +
        name +
        ". Use the original MCP_BOX_HOME. Deployments created before restore support cannot be restored.",
    );
  if (matches.length !== 1)
    throw Error(
      "Multiple deployments have this name. Select --deployment-id from " +
        matches.map((m) => m.deploymentId).join(", ") +
        ".",
    );
  return matches[0];
}

export type RestoreOptions = Pick<
  Options,
  "config" | "server" | "envFile" | "start" | "build"
> & { deploymentId?: string };
export async function prepareRestore(
  name: string,
  input: string | undefined,
  cmd: string[],
  opts: RestoreOptions,
) {
  const receipt = await findReceipt(name, opts.deploymentId);
  const principal = await deploymentOwner(receipt.upstashAuth);
  if (identity(receipt.upstashAuth, principal) !== receipt.principal)
    throw Error(
      "Restore requires the original deployment owner and team or the original automation key.",
    );
  const redis = await originalDatabase(receipt);
  const prefix = "mcp-box:{" + receipt.deploymentId + "}:";
  const raw = await command(redis, [
    "HMGET",
    prefix + "deployment",
    "plan",
    "box",
    "runtime",
  ]);
  if (
    !Array.isArray(raw) ||
    raw.length !== 3 ||
    raw.some((v) => typeof v !== "string") ||
    digest(raw[0]) !== receipt.hash
  )
    throw Error(
      "Missing or changed recovery configuration. Check the original Redis database.",
    );
  let previous, spec, current;
  try {
    previous = binding.parse(JSON.parse(raw[1]));
    spec = settings.parse(JSON.parse(raw[0]));
    current = runtime.parse(JSON.parse(raw[2]));
  } catch {
    throw Error(
      "Invalid deployment recovery configuration. Refusing to restore.",
    );
  }
  const { id, ...preview } = previous;
  const login: DashboardLogin = {
    ...preview,
    auth: "cli",
    name,
    upstashAuth: receipt.upstashAuth,
    redisId: receipt.redisId,
    redisUrl: receipt.redisUrl,
    deploymentId: receipt.deploymentId,
  };
  if (
    spec.name !== name ||
    (await command(redis, ["HGET", prefix + "owner", "owner"])) !==
      ownerId(id, login, principal)
  )
    throw Error(
      "The deployment owner or last Box binding could not be verified.",
    );
  if ((await command(redis, ["HEXISTS", prefix + "policy", "server"])) !== 1)
    throw Error(
      "Missing dashboard policy. Refusing to reset tool permissions.",
    );
  await requireDeleted(id, receipt.upstashAuth);
  const old = await load(id);
  if (old && old.dashboard.deploymentId !== receipt.deploymentId)
    throw Error("The previous Box ID belongs to another local deployment.");
  if (spec.source === "config" && (!opts.config || !opts.server))
    throw Error("Supply the original --config <file> and --server <entry>.");
  if (spec.source === "command" && !cmd.length)
    throw Error("Supply the original command after --.");
  if (spec.customBuild && opts.build === undefined)
    throw Error(
      "Supply the original --build command. Commands are never saved in Redis.",
    );
  if (spec.customStart && !opts.start)
    throw Error(
      "Supply the original --start command. Commands are never saved in Redis.",
    );
  if (
    (opts.start && !spec.customStart) ||
    (opts.build !== undefined && !spec.customBuild)
  )
    throw Error(
      "This deployment used automatic build or start detection. Omit the extra command override.",
    );
  if (
    !spec.switchable &&
    JSON.stringify(current.oauth) !== JSON.stringify(spec.oauth ?? null)
  )
    throw Error("The OAuth configuration has changed unexpectedly.");
  const provider = current.oauth;
  const p = await plan(spec.source === "local" ? (input ?? ".") : input, cmd, {
    name,
    config: opts.config,
    server: opts.server,
    envFile: opts.envFile,
    build: opts.build,
    start: opts.start,
    excludedFiles: receipt.excludedFiles,
    subdir: spec.subdir,
    runtime: spec.runtime,
    size: spec.size,
    browser: spec.browser,
    keepAlive: spec.keepAlive,
    transport: spec.transport,
    path: spec.path,
    port: String(spec.port),
    serverAuth: spec.auth === "server",
    public: spec.auth === "public",
    oauth: provider?.provider,
    issuer: provider?.issuer,
    oauthOrg: provider?.organization,
    allowRoute: spec.allowRoute,
    ...spec.features,
    redisDb: receipt.redisId,
    dashboardRedis: !receipt.redisId,
  });
  if (p.summary.source !== spec.source)
    throw Error("Restore requires the original source type.");
  p.upstashAuth = receipt.upstashAuth;
  p.switchable = spec.switchable;
  p.required = spec.required;
  const pending = current.envKeys.filter(
    (k) => !spec.required.includes(k) && !hasValue(p, k),
  );
  const missing = [...spec.required.filter((k) => !hasValue(p, k)), ...pending];
  if (
    missing.length &&
    (spec.auth === "public" || missing.some(requiresEnvFile))
  )
    throw Error(
      "Supply missing settings with --env-file before restoring: " +
        missing.join(", "),
    );
  return {
    p,
    recovery: {
      previous: login,
      id,
      receipt,
      raw: raw as [string, string, string],
      pending,
    } satisfies Restore,
  };
}

function hasValue(p: Plan, key: string) {
  return Object.hasOwn(p.env, key) && !!p.env[key].trim();
}

export async function commitDeployment(
  redis: Redis,
  p: Plan,
  auth: string,
  id: string,
  login: DashboardLogin,
  principal: string,
  restore?: Restore,
  lease?: string,
  team?: string,
) {
  const key = deploymentId.parse(login.deploymentId);
  const prefix = "mcp-box:{" + key + "}:";
  const next = binding.parse({ id, ...login });
  const box = JSON.stringify(next);
  const spec = restore?.raw[0] ?? JSON.stringify(recipe(p, auth));
  const envKeys = [
    ...new Set([
      ...Object.keys(p.env).filter(
        (k) =>
          hasValue(p, k) &&
          k !== "MCP_BOX_ORIGIN" &&
          !(p.summary.transport === "http" && ["HOST", "PORT"].includes(k)),
      ),
      ...(restore?.pending ?? []),
    ]),
  ];
  const values = JSON.stringify(
    runtime.parse({ envKeys, oauth: p.summary.oauth ?? null }),
  );
  const record: Receipt = {
    name: login.name,
    project: restore?.receipt.project,
    deploymentId: key,
    upstashAuth: login.upstashAuth,
    redisId: login.redisId,
    redisUrl: login.redisUrl,
    hash: digest(spec),
    principal: identity(login.upstashAuth, principal),
    excludedFiles: [
      ...new Set([
        ...(p.excludedFiles ?? []),
        ...(p.excludedEnv ? [p.excludedEnv] : []),
      ]),
    ],
  };
  if (restore && (!lease || record.principal !== restore.receipt.principal))
    throw Error("Invalid restore owner or lock.");
  const commit = await readFile(
    new URL("../redis/commit.lua", import.meta.url),
    "utf8",
  );
  await writeRecord(directory(), filename(key), record);
  const args = [
    "EVAL",
    commit,
    5,
    prefix + "deployment",
    prefix + "owner",
    prefix + "policy",
    prefix + "redeploy",
    prefix + "scan:" + next.sessionId,
    lease ?? "",
    restore ? ownerId(restore.id, restore.previous, principal) : "",
    ...(restore?.raw ?? ["", "", ""]),
    spec,
    box,
    values,
    next.sessionId,
    ownerId(id, login, principal),
    team ? ownerId(id, login, team) : "",
  ];
  let result;
  try {
    result = await command(redis, args);
  } catch (error) {
    // A timeout may mean the atomic write succeeded but its reply was lost.
    if ((await command(redis, ["HGET", prefix + "deployment", "box"])) !== box)
      throw error;
    result = 1;
  }
  if (result !== 1) {
    if (!restore) await rm(filename(key), { force: true });
    throw Error(
      "Deployment state changed or the restore lock expired. Refusing to replace it.",
    );
  }
}
