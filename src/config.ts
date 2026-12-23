import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { Command } from "commander";
import { z } from "zod";
import { namedDashboard } from "./dashboard-discovery.js";
import { lookup } from "./boxes.js";
import { withDashboardSession } from "./dashboard-login.js";
import { ActionRequired } from "./diagnostics.js";
import { safeEnv } from "./plan.js";
import { fields, printable } from "./presentation.js";
import { providerOptions, providerSchema } from "./provider.js";
import { dashboardChoices } from "./recovery.js";
import { credentialDirectory, optionalFile } from "./source.js";

interface Options {
  rateLimit?: string;
  tool?: string;
  enableTool?: string;
  disableTool?: string;
  feature?: string;
  refresh?: boolean;
  usage?: boolean;
  envFile?: string;
  unsetEnv?: string;
  restart?: boolean;
  oauth?: "clerk" | "workos" | "off";
  issuer?: string;
  oauthOrg?: string;
  team?: boolean;
  invite?: string;
  renewInvite?: string;
  removeMember?: string;
}

export function configCommand(cli: Command) {
  const command = cli
    .command("config [name]")
    .description("Read or change dashboard settings without redeploying")
    .optionsGroup("Tools and activity")
    .option("--rate-limit <calls>", "calls per minute, 0 clears the limit")
    .option("--tool <name>", "apply --rate-limit to one tool")
    .option("--enable-tool <name>", "allow this tool")
    .option("--disable-tool <name>", "block this tool")
    .option(
      "--feature <key=on|off>",
      "rateLimits, toolControls, publicDocs or activity",
    )
    .option("--usage", "show the last 24 hourly buckets and recent calls")
    .option("--refresh", "refresh tool discovery")
    .optionsGroup("Settings (restart the MCP server)")
    .option(
      "--env-file <path>",
      "merge runtime variables from a private env file",
    )
    .option("--unset-env <key>", "remove one runtime variable")
    .option("--restart", "restart without changing settings")
    .option("--oauth <provider>", "clerk, workos or off (return to bearer)")
    .option("--issuer <url>", "OAuth issuer for Clerk or WorkOS")
    .option("--oauth-org <id>", "restrict OAuth to this organization")
    .optionsGroup("Dashboard team")
    .option("--team", "show team access or local invitations")
    .option("--invite <label>", "save a private invite link locally")
    .option(
      "--renew-invite <label>",
      "replace access and save a new link locally",
    )
    .option("--remove-member <label>", "revoke dashboard access")
    .addHelpText(
      "after",
      "\nA name selects the signed-in account’s deployment. Omit it to use the linked project.\nUse one operation at a time. Verify with config [name] --json on the same target.\nReads can wake the Box.",
    );
  // Commander normally keeps only the last repeated option. Reject partial edits.
  const seen = new Set<string>();
  for (const flag of command.options) {
    command.on("option:" + flag.name(), () => {
      if (seen.has(flag.name()))
        throw Error("Use " + flag.long + " only once per command.");
      seen.add(flag.name());
    });
  }
  return command;
}

async function select(name?: string) {
  if (name !== undefined) return namedDashboard(name);
  // Never fall back to an unrelated deployment for a write.
  const matches = await dashboardChoices(process.cwd(), true);
  if (matches.length !== 1)
    throw new ActionRequired(
      matches.length
        ? "Multiple deployments are linked here. Specify a name."
        : "No deployment linked here. Specify the deployment name.",
      {
        status: "needs-selection",
        action: "npx @upstash/mcp-box config <name> --json",
        deployments: matches.map(({ login }) => login.name),
      },
    );
  return matches[0];
}

const counter = z.number().int().nonnegative();
const tool = z
  .object({
    name: z.string(),
    enabled: z.union([z.literal(1), z.literal(0)]).transform(Boolean),
    rpm: counter,
  })
  .transform(({ name, enabled, rpm }) => ({ name, enabled, rateLimit: rpm }));
const features = z.object({
  rateLimits: z.boolean(),
  toolControls: z.boolean(),
  publicDocs: z.boolean(),
  activity: z.boolean(),
});
const overview = z.object({
  name: z.string(),
  isOwner: z.boolean(),
  teamRole: z.enum(["owner", "admin", "dev"]).nullish(),
  policyReady: z.boolean(),
  status: z.string(),
  auth: z.string(),
  oauth: providerSchema.nullish(),
  features,
  limit: counter,
  tools: z.array(tool),
  otherTools: z.array(tool),
  inactiveTools: z.array(tool),
  lastDiscovery: counter.nullable(),
  discoveryFailure: z.object({ reason: z.string() }).nullable(),
});
const settings = z.object({
  keys: z.array(z.string()),
  required: z.array(z.string()),
  missing: z.array(z.string()),
  revision: z.string(),
  state: z.string(),
  reserved: z.array(z.string()),
  oauthUrl: z.string().nullish(),
});
const activity = z.object({
  name: z.string(),
  outcome: z.string(),
  elapsed: counter,
});
const usage = z.object({
  usage: z.array(activity.extend({ hour: counter, calls: counter })),
  events: z.array(activity.extend({ ts: counter })),
});
const members = z.object({
  members: z.array(z.object({ label: z.string(), active: z.boolean() })),
});

// Do not echo raw dashboard responses, errors, request bodies or credentials.
function read<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success)
    throw Error(
      "Unexpected dashboard response. Check the server version and settings.",
    );
  return parsed.data;
}

function dashboardAPI(origin: string, cookie: string) {
  return async (path: string, body?: object): Promise<unknown> => {
    const response = await fetch(origin + "/api/" + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(45000),
      headers: {
        Cookie: cookie,
        Origin: origin,
        "X-MCP-Box": "dashboard",
        "Content-Type": "application/json",
      },
      body: body && JSON.stringify(body),
    }).catch(() => {
      throw Error(
        body
          ? "Dashboard request interrupted. Check the current state before retrying."
          : "Could not reach the deployment dashboard.",
      );
    });
    if (!response.ok) {
      await response.body?.cancel();
      const hints: Record<number, string> = {
        400: "Check the requested setting.",
        401: "Dashboard session expired. Check your Upstash login.",
        403: "Check your dashboard role and enabled features.",
        404: "Check the tool or member name and dashboard version.",
        409:
          path === "features"
            ? "Clear active limits before hiding rate limits."
            : path === "team/invite"
              ? "This label already exists or the team is full."
              : "A change or restart is in progress. Read config again before retrying.",
        429: "Too many invitations. Try again later.",
        502: "Check the MCP server or OAuth provider.",
        503: "Check the server and dashboard Redis connection.",
      };
      throw Error(
        "Dashboard request failed (HTTP " +
          response.status +
          "). " +
          (hints[response.status] ?? "Check the dashboard."),
      );
    }
    return response.json().catch(() => {
      throw Error("Invalid dashboard response. Check config before retrying.");
    });
  };
}

async function operation(o: Options) {
  const actions = Object.keys(o).filter(
    (k) => !["tool", "issuer", "oauthOrg"].includes(k),
  );
  if (actions.length > 1) throw Error("Use one config operation at a time.");
  if (Object.values(o).includes(""))
    throw Error("Config values cannot be empty.");
  if (o.tool !== undefined && o.rateLimit === undefined)
    throw Error("--tool requires --rate-limit.");
  if (o.oauth === "off" && (o.issuer || o.oauthOrg))
    throw Error("Omit --issuer and --oauth-org with --oauth off.");
  const oauth =
    o.oauth === "off"
      ? null
      : providerOptions({
          oauth: o.oauth,
          issuer: o.issuer,
          oauthOrg: o.oauthOrg,
        });
  if (o.rateLimit !== undefined) {
    if (!/^(0|[1-9][0-9]{0,5})$/.test(o.rateLimit))
      throw Error("--rate-limit must be 0–999999 calls per minute.");
    return { policy: { tool: o.tool ?? null, limit: Number(o.rateLimit) } };
  }
  const name = o.enableTool ?? o.disableTool;
  if (name) return { policy: { tool: name, enabled: !!o.enableTool } };
  if (o.feature) {
    const pair =
      /^(rateLimits|toolControls|activity|publicDocs)=(on|off)$/.exec(
        o.feature,
      );
    if (!pair)
      throw Error(
        "Use --feature rateLimits=on, toolControls=off, activity=on or publicDocs=off.",
      );
    return {
      feature: {
        key: pair[1] as keyof z.infer<typeof features>,
        enabled: pair[2] === "on",
      },
    };
  }
  const label = o.invite ?? o.renewInvite ?? o.removeMember;
  if (
    label &&
    (label.trim() !== label ||
      /[\p{C}|\p{Zl}\p{Zp}]/u.test(label) ||
      [...label].length > 64)
  )
    throw Error(
      "Use a printable label of 1–64 characters without | or surrounding spaces.",
    );
  if (o.envFile) {
    const raw = await optionalFile(o.envFile);
    if (raw === undefined) throw Error("Environment file not found.");
    const changes = safeEnv(
      parseEnv(raw) as Record<string, string>,
      "env-file",
    );
    if (!Object.keys(changes).length)
      throw Error("No variables found in --env-file.");
    return { runtime: { changes } };
  }
  if (o.unsetEnv) {
    if (!/^[a-zA-Z_]\w{0,127}$/.test(o.unsetEnv))
      throw Error("Invalid environment variable name.");
    return { runtime: { changes: { [o.unsetEnv]: null } } };
  }
  if (oauth !== undefined) return { runtime: { oauth } };
  if (o.restart) return { runtime: {} };
  return {};
}
type API = ReturnType<typeof dashboardAPI>;

async function team(api: API, origin: string, o: Options) {
  const label = o.invite ?? o.renewInvite;
  if (label) {
    const { url } = read(
      z.object({ url: z.string() }),
      await api("team/invite", { label, renew: !!o.renewInvite }),
    );
    const prefix = origin + "/login#invite=";
    if (
      !url.startsWith(prefix) ||
      !/^[\w-]{43}$/.test(url.slice(prefix.length))
    )
      throw Error("Invalid invitation response. Check Team before retrying.");
    const file = join(credentialDirectory(), "invite-" + randomUUID() + ".txt");
    try {
      await writeFile(file, url + "\n", { flag: "wx", mode: 0o600 });
    } catch {
      throw Error(
        "Invitation issued but could not save the link. Renew it from Team.",
      );
    }
    return {
      data: { label, inviteFile: file },
      text:
        "Private invitation saved to " +
        file +
        "\nShare securely and delete the file after use.",
    };
  }
  if (o.removeMember) await api("team/remove", { label: o.removeMember });
  const data = read(members, await api("team"));
  if (o.removeMember && data.members.some((m) => m.label === o.removeMember))
    throw Error("Could not verify member removal. Check Team.");
  return {
    data,
    text:
      data.members
        .map((m) => (m.active ? "Joined   " : "Invited  ") + m.label)
        .join("\n") || "No team members.",
  };
}

function activityReport(raw: unknown, enabled: boolean) {
  const data = read(usage, raw);
  const totals = { calls: 0, blocked: 0, errors: 0 };
  for (const row of data.usage) {
    totals.calls += row.calls;
    if (row.outcome === "limited" || row.outcome === "disabled")
      totals.blocked += row.calls;
    if (row.outcome === "error") totals.errors += row.calls;
  }
  return {
    data: { enabled, ...totals, ...data },
    text: enabled
      ? fields([
          ["Calls (24 hourly buckets)", totals.calls],
          ["Blocked", totals.blocked],
          ["Errors", totals.errors],
          ...data.events
            .slice(0, 10)
            .map(
              (e) =>
                [
                  new Date(e.ts * 1000).toISOString(),
                  e.name + " · " + e.outcome + " · " + e.elapsed + " ms",
                ] as [string, string],
            ),
        ])
      : "Activity collection is off.",
  };
}

function environment(s: z.infer<typeof settings>) {
  return { keys: s.keys, required: s.required, missing: s.missing };
}

async function runtime(api: API, change: object) {
  const current = read(settings, await api("settings"));
  if ("oauth" in change && !current.oauthUrl)
    throw Error(
      "This deployment cannot switch between gateway OAuth and bearer access.",
    );
  if ("changes" in change) {
    const keys = Object.keys(change.changes as object);
    const reserved = keys.find((k) => current.reserved.includes(k));
    if (reserved) throw Error("Reserved environment variable: " + reserved);
  }
  const next = read(
    settings,
    await api("settings", { revision: current.revision, ...change }),
  );
  if (next.revision === current.revision)
    throw Error("Could not verify the settings update. Check config.");
  return {
    data: { status: next.state, environment: environment(next) },
    text: fields([
      ["Server", next.state],
      ["Environment", next.keys.join(", ") || "None"],
      ["Missing", next.missing.join(", ") || undefined],
    ]),
  };
}

function summarize(data: z.infer<typeof overview>) {
  const { tools, otherTools, inactiveTools } = data;
  return {
    status: data.status,
    teamRole: data.teamRole ?? undefined,
    auth: data.auth,
    oauth: data.oauth,
    features: data.features,
    rateLimit: data.limit,
    lastDiscovery: data.lastDiscovery,
    discoveryError: data.discoveryFailure?.reason,
    tools: [
      ...tools.map((t) => ({ ...t, source: "latest" })),
      ...otherTools.map((t) => ({ ...t, source: "other" })),
      ...inactiveTools.map((t) => ({ ...t, source: "inactive" })),
    ],
  };
}
function describe(
  name: string,
  data: ReturnType<typeof summarize>,
  env: ReturnType<typeof environment>,
) {
  return fields([
    ["Deployment", name + " · " + data.status],
    ["Access", data.oauth?.provider ?? data.auth],
    ["Rate limit", data.rateLimit ? data.rateLimit + "/min" : "Unlimited"],
    [
      "Features",
      Object.entries(data.features)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(", ") || "None",
    ],
    ["Environment", env.keys.join(", ") || "None"],
    ["Missing", env.missing.join(", ") || undefined],
    ["Discovery error", data.discoveryError],
    ...data.tools.map(
      (t) =>
        [
          printable(t.name),
          [
            t.enabled ? "Enabled" : "Disabled",
            t.rateLimit ? t.rateLimit + "/min" : null,
            t.source === "latest" ? null : t.source,
          ]
            .filter(Boolean)
            .join(" · "),
        ] as [string, string],
    ),
  ]);
}

export async function configure(name: string | undefined, opts: Options) {
  const op = await operation(opts);
  const { id, login } = await select(name);
  const row = await lookup(login.name, login.upstashAuth);
  if (row.id !== id)
    throw Error("The saved deployment does not match this Box.");
  const result = await withDashboardSession(id, login, async (cookie) => {
    const api = dashboardAPI(login.url, cookie);
    const check = (raw: unknown) => {
      const view = read(overview, raw);
      if (!view.isOwner && view.teamRole !== "dev")
        throw Error("This session cannot manage the deployment.");
      if (view.name !== login.name)
        throw Error("Unexpected dashboard deployment.");
      if (!view.policyReady)
        throw Error(
          "Dashboard policy unavailable. Check the Redis connection.",
        );
      return summarize(view);
    };
    const raw = await api("overview");
    let data = check(raw);
    if (opts.usage) return activityReport(raw, data.features.activity);
    if (opts.team || opts.invite || opts.renewInvite || opts.removeMember) {
      if (data.teamRole) {
        const url = "https://console.upstash.com/account/members";
        if (!opts.team)
          throw Error(
            "Manage this team in the Upstash Console at " + url + ".",
          );
        return {
          data: { managedBy: "upstash", teamRole: data.teamRole, url },
          text:
            "Upstash team · " +
            data.teamRole +
            "\nManage members in the Upstash Console at " +
            url,
        };
      }
      return team(api, login.url, opts);
    }
    if (op.runtime) return runtime(api, op.runtime);
    if (opts.refresh) {
      if (data.auth === "server")
        throw Error(
          "Refresh tools with an authenticated MCP client or use tools <name> --login.",
        );
      await api("refresh", {});
      data = check(await api("overview"));
    }
    const state = read(settings, await api("settings"));
    const env = environment(state);
    if (op.policy) {
      const change = op.policy;
      const find = () => data.tools.find((t) => t.name === change.tool);
      if (change.tool !== null && !find())
        throw Error(
          "Unknown tool. Check the tool names with config" +
            (name ? " " + name : "") +
            " --json.",
        );
      const key = "limit" in change ? "rateLimits" : "toolControls";
      if (!data.features[key])
        throw Error("Enable this control first with --feature " + key + "=on.");
      data = check(await api("policy", change));
      const current = change.tool === null ? data : find();
      if (
        !current ||
        ("limit" in change
          ? current.rateLimit !== change.limit
          : !("enabled" in current) || current.enabled !== change.enabled)
      )
        throw Error(
          "Could not verify the tool policy. Read config before retrying.",
        );
    }
    if (op.feature) {
      const { key, enabled } = op.feature;
      data = check(await api("features", { [key]: enabled }));
      if (data.features[key] !== enabled)
        throw Error("Could not verify the feature change.");
    }
    return {
      data: {
        ...data,
        canSwitchOAuth: data.teamRole !== "dev" && !!state.oauthUrl,
        environment: env,
      },
      text: describe(login.name, data, env),
    };
  });
  return { data: { name: login.name, ...result.data }, text: result.text };
}
