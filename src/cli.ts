#!/usr/bin/env node
import { version } from "./version.js";
import { providers, registration } from "./provider.js";
import {
  prepareRegistration,
  type RegistrationOptions,
} from "./registration.js";
import { Command, CommanderError, Option } from "commander";
import { getBox } from "./control.js";
import { configCommand, configure } from "./config.js";
import {
  hasOAuthSession,
  login,
  LoginRequired,
  logout,
  whoami,
  openBrowser,
} from "./login.js";
import { cleanupProviderTools } from "./provider-cli.js";
import { claimWorkOS, savedWorkOS } from "./workos.js";
import { followLogs, withDeploymentProgress, type Report } from "./logs.js";
import {
  accent,
  accessLabel,
  deploymentSummary,
  failureMessage,
  fields,
  printable,
  review,
} from "./presentation.js";
import { dashboardLink } from "./dashboard-login.js";
import {
  accountDashboards,
  discoverDashboard,
  namedDashboard,
} from "./dashboard-discovery.js";
import {
  connectClaude,
  discover,
  forget,
  load,
  dashboardByName,
} from "./access.js";
import {
  ActionRequired,
  boxKeyGuide,
  clean,
  logFilter,
  redisCredentialsGuide,
} from "./diagnostics.js";
import {
  check,
  dashboardAccess,
  deploy,
  info,
  list,
  lookup,
  nameOf,
  resolveEndpoint,
  tail,
} from "./boxes.js";
import { withTemp } from "./source.js";
import { previewUpdate, redeploy, type UpdateTarget } from "./redeploy.js";
import {
  dashboardChoices,
  markRemoved,
  prepareRestore,
  type Restore,
  type RestoreOptions,
} from "./recovery.js";
import { discoverWithLogin } from "./tool-login.js";
import { type Options, type Plan } from "./plan.js";
import { deploymentResult, scriptedDeployment } from "./scripted.js";

const args = process.argv.slice(2);
const sep = args.indexOf("--");
const passthrough = sep < 0 ? [] : args.splice(sep).slice(1);
const json = args.includes("--json");
const workosClients =
  "For new clients, enable Client ID Metadata Documents or Dynamic Client Registration in WorkOS Connect → Configuration, or use a pre-registered OAuth client.";
let interrupted: number | undefined;
const report = (s: string) => {
  if (!json) console.error(clean(s));
};
function connectionPrompt({
  name,
  url,
  auth,
  id,
}: {
  name: string;
  url: string;
  auth: string;
  id: string;
}) {
  const access =
    auth === "bearer"
      ? `Use the saved Box URL token from ${process.env.MCP_BOX_HOME ? "$MCP_BOX_HOME" : "~/.mcp-box"}/${id}.json for Bearer authentication. Keep it out of chat, logs and project files.`
      : auth === "public"
        ? "No authentication is required."
        : "Guide me through OAuth sign-in.";
  return `Add "${name}" as a Streamable HTTP MCP server at ${url} in this client. ${access} Then list its tools without calling them.`;
}
function output(data: unknown, text?: string) {
  if (json) {
    console.log(JSON.stringify(data));
    return;
  }
  if (text !== undefined) console.log(clean(text));
  else {
    const rows: [string, string][] = [];
    function add(obj: object, prefix = "") {
      for (const [key, value] of Object.entries(obj)) {
        if (value === undefined || value === null) continue;
        const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
        const label = prefix + words[0].toUpperCase() + words.slice(1);
        if (Array.isArray(value)) {
          for (const item of value) rows.push([label, String(item)]);
        } else if (typeof value === "object") add(value, label + " / ");
        else
          rows.push([
            label,
            typeof value === "boolean" ? (value ? "Yes" : "No") : String(value),
          ]);
      }
    }
    add(data as object);
    console.log(clean(fields(rows)));
  }
}
const cli = new Command("mcp-box")
  .description(
    "Run npx @upstash/mcp-box in your project to deploy or update it.",
  )
  .version(version)
  .option("--json", "write machine-readable output")
  .showHelpAfterError(false)
  .configureOutput({
    writeErr: (s) => {
      if (!json) process.stderr.write(clean(s));
    },
  })
  .exitOverride();

cli.commandsGroup("Project");
const deployCommand = cli.command("deploy [source]");
cli.commandsGroup("Account");
cli
  .command("login")
  .description("Sign in to Upstash in your browser")
  .option("--no-browser", "Print the sign-in URL instead of opening a browser")
  .action(async (opts: { browser: boolean }) => {
    const result = await login(
      opts.browser ? undefined : (url) => console.error(url),
    );
    output(
      process.env.UPSTASH_BOX_API_KEY
        ? {
            ...result,
            warning:
              "The wizard and saved OAuth deployments use this login. Unset UPSTASH_BOX_API_KEY to use it for list and new scripted deployments.",
          }
        : result,
    );
  });
cli
  .command("whoami")
  .description("Show the active Upstash account")
  .action(async () => output(await whoami()));
cli
  .command("logout")
  .description("Sign out and revoke the saved session")
  .action(async () => output(await logout()));

cli.commandsGroup("MCP access");
const workos = cli.command("workos").description("Manage WorkOS sandboxes");
workos
  .command("list")
  .description("List saved WorkOS environments without credentials")
  .action(async () => {
    const data = await savedWorkOS();
    output(
      data,
      data
        .map((row) =>
          [
            row.clientId,
            row.issuer,
            row.claimable ? "unclaimed" : "claimed",
          ].join("\t"),
        )
        .join("\n") || "No saved WorkOS environments.",
    );
  });
async function claim(clientId: string, browser = true) {
  report(
    "Sign in or create a WorkOS account to claim the sandbox. Waiting for confirmation…",
  );
  const claimed = await claimWorkOS(clientId, (url) => {
    if (browser) openBrowser(url);
    else
      console.error(
        "Open this private link to claim your WorkOS environment\n" + url,
      );
  });
  output(
    { clientId, claimed },
    claimed
      ? "WorkOS environment claimed. Check Connect → Configuration for MCP client registration."
      : "Claim still pending. Retry with npx @upstash/mcp-box workos claim " +
          clientId,
  );
  if (!claimed) process.exitCode = 1;
}
workos
  .command("claim <client-id>")
  .description("Claim a saved WorkOS sandbox in your browser")
  .option("--no-browser", "Print the private link instead of opening it")
  .action(async (clientId: string, opts: { browser: boolean }) => {
    if (json && !opts.browser)
      throw Error(
        "Use workos claim --no-browser without --json to display a private link.",
      );
    await claim(clientId, opts.browser);
  });

function registrationFlags(command: Command) {
  return command
    .optionsGroup("Clerk registration")
    .option(
      "--clerk-app <id>",
      "target this Clerk application instead of the project link",
    )
    .option(
      "--clerk-instance <instance>",
      "Clerk instance (dev, prod or instance ID)",
    )
    .option(
      "--allow-clerk-settings",
      "allow Clerk to enable audience claims and client ID metadata for the entire instance",
    );
}

cli.commandsGroup("Project");
registrationFlags(
  deployCommand
    .description("Deploy or update a local MCP server")
    .optionsGroup("Project")
    .option("--name <name>", "create a separate named deployment")
    .option("--subdir <path>", "server directory in the source tree")
    .option("--config <file>", "read a Claude-style JSON config")
    .option("--server <name>", "stdio entry in --config")
    .option(
      "--env-file <file>",
      "use this file for server settings (automation skips .env by default)",
    )
    .option("--no-env", "skip the project’s .env in the wizard")
    .option("--no-open", "keep the dashboard closed after deployment")
    .option("--build <command>", "replace automatic install and build commands")
    .option("--start <command>", "replace the inferred launch command")
    .addOption(
      new Option("--runtime <runtime>", "Box runtime").choices([
        "node",
        "python",
        "golang",
        "ruby",
        "rust",
      ]),
    )
    .addOption(
      new Option(
        "--transport <type>",
        "use stdio gateway or native HTTP",
      ).choices(["auto", "stdio", "http"]),
    )
    .addOption(
      new Option("--size <size>", "Box size").choices([
        "small",
        "medium",
        "large",
      ]),
    )
    .option(
      "--port <number>",
      "override the detected HTTP port (fallback 3000)",
    )
    .option("--path <path>", "native HTTP endpoint (default /mcp)")
    .option(
      "--browser",
      "provision a browser-enabled Box without changing server arguments",
    )
    .option("--keep-alive", "use an always-on Box with hourly billing")
    .optionsGroup("Dashboard and Redis")
    .option("--no-public-docs", "require dashboard sign-in for tool docs")
    .option("--no-rate-limits", "omit dashboard rate limits")
    .option("--no-tool-controls", "omit dashboard tool switches")
    .option(
      "--no-activity",
      "disable collection of activity and latency metrics",
    )
    .option(
      "--disable-tool <name>",
      "start with this tool disabled (repeatable)",
      (name: string, names: string[]) => [...names, name],
      [],
    )
    .option(
      "--rate-limit <calls>",
      "initial dashboard limit in tool calls per minute",
    )
    .option(
      "--redis-db <id>",
      "use a dedicated Redis database from the signed-in account",
    )
    .option(
      "--create-redis",
      "create dedicated Redis in us-east-1 (default with login, may incur charges)",
    )
    .option(
      "--dashboard-redis",
      "use an empty, dedicated database from the Redis REST environment variables",
    )
    .optionsGroup("MCP access")
    .option("--server-auth", "use the HTTP server's own OAuth")
    .option(
      "--allow-route <path>",
      "expose one exact login path with --server-auth (repeatable)",
      (path: string, routes: string[] = []) => [...routes, path],
    )
    .addOption(
      new Option(
        "--oauth <provider>",
        "require an OAuth login at the MCP gateway",
      ).choices(providers),
    )
    .option(
      "--issuer <url>",
      "HTTPS origin of your Clerk instance or WorkOS AuthKit domain",
    )
    .option("--oauth-org <id>", "require this org_id in OAuth access tokens")
    .option(
      "--register",
      "register the generated MCP URL using local Clerk or WorkOS access",
    )
    .option("--public", "disable Box URL authentication")
    .optionsGroup("Preview")
    .option("--dry-run", "preview without creating resources"),
)
  .addHelpText(
    "after",
    `
In a terminal, deploy opens the same wizard as the bare command.
Use --json for scripts. Redirected input or output also skips prompts.

Examples
  npx @upstash/mcp-box deploy ./server
  npx @upstash/mcp-box deploy --dry-run --json     Preview locally without signing in
  npx @upstash/mcp-box deploy --json               Deploy or update this folder
  npx @upstash/mcp-box deploy --name staging       Create a separate server
  npx @upstash/mcp-box deploy --env-file ./runtime.env
  npx @upstash/mcp-box deploy --config mcp.json --server memory
  npx @upstash/mcp-box deploy -- npx -y @modelcontextprotocol/server-memory

The wizard signs you into Upstash and creates a Box and dedicated Redis database.
Both can incur charges. Use --redis-db <id> for an empty database with eviction off.
Run the same command without setup flags to update code and keep URLs and settings.
Only deploy trusted code. It can access the dashboard database.

  For automation set UPSTASH_BOX_API_KEY
    ${boxKeyGuide}
  UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (only for --dashboard-redis)
    ${redisCredentialsGuide}`,
  )
  .action(
    async (
      source: string | undefined,
      { env, open, ...opts }: Options & { env?: boolean; open?: boolean },
    ) => {
      if (sep >= 0 && !passthrough.length)
        throw Error("Missing executable after --");
      if (env === false && opts.envFile !== undefined)
        throw Error("Choose either --no-env or --env-file.");
      if (terminal()) return interactive(source, { ...opts, env }, open);
      const input =
        source === undefined && sep < 0 && opts.config === undefined
          ? "."
          : source;
      const p = await scriptedDeployment(input, passthrough, opts);
      if ("target" in p) {
        const { target, root } = p;
        if (opts.dryRun) {
          output(await previewUpdate(target.name, root, target));
          return;
        }
        return updateProject(target.name, root, target);
      }
      await execute(p, opts);
    },
  );

async function cancellable(
  task: (controller: AbortController) => Promise<void>,
) {
  const controller = new AbortController();
  const cancel = (signal: NodeJS.Signals) => {
    interrupted ??= signal === "SIGINT" ? 130 : 143;
    controller.abort(Error(`Deployment interrupted by ${signal}.`));
  };
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    await task(controller);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
const progressTerminal =
  !process.env.CI &&
  process.env.TERM !== "dumb" &&
  !process.env.CLACK_ACCESSIBLE
    ? process.stderr
    : undefined;
cli
  .command("redeploy <name> [source]")
  .description("Update a named server in place")
  .addHelpText(
    "after",
    "\nRun in the original local project or pass its directory. Reuses the saved build and start commands, environment and dashboard. Restarts the Box briefly.",
  )
  .action((name: string, source?: string) =>
    updateProject(name, source ?? "."),
  );

async function updateProject(
  name: string,
  source: string,
  target?: UpdateTarget,
  open = false,
) {
  await cancellable(async ({ signal }) => {
    const run = (step: Report) => redeploy(name, source, step, signal, target);
    const result = json
      ? await run(report)
      : await withDeploymentProgress(report, run, {
          terminal: progressTerminal,
          incomplete: (result) => result.status === "needs-configuration",
        });
    if (json) output(deploymentResult(result));
    else {
      if (open) await offerToolLogin(result, signal);
      console.log(deploymentSummary(result));
      if (open && !signal.aborted) await openDashboard(result);
    }
  });
}

cli
  .command("restore <name> [source]")
  .description("Restore a deleted server with new URLs")
  .option(
    "--deployment-id <id>",
    "select a saved deployment when names overlap",
  )
  .option("--env-file <file>", "supply runtime values again, including secrets")
  .option("--config <file>", "original MCP config file")
  .option("--server <name>", "stdio entry in --config")
  .option("--start <command>", "repeat a custom startup command")
  .option("--build <command>", "repeat a custom build command")
  .addHelpText(
    "after",
    `
Use the original CLI state and project. Restore creates a new billable Box. It never reads .env automatically. Supply command deployments again after --.

  npx @upstash/mcp-box restore weather
  npx @upstash/mcp-box restore weather ./server --env-file ./runtime.env
  npx @upstash/mcp-box restore memory --config mcp.json --server memory
  npx @upstash/mcp-box restore time -- uvx mcp-server-time`,
  )
  .action(
    async (name: string, source: string | undefined, opts: RestoreOptions) => {
      if (sep >= 0 && !passthrough.length)
        throw Error("Missing executable after --");
      await restoreProject(name, source, passthrough, opts, false);
    },
  );
async function restoreProject(
  name: string,
  source: string | undefined,
  cmd: string[],
  opts: RestoreOptions,
  open: boolean,
) {
  report("Checking the recovery record, ownership and original Box");
  const { p, recovery } = await prepareRestore(name, source, cmd, opts);
  report(
    "Restoring into a new Box. Reconnect clients with the new URL and credentials.",
  );
  await execute(
    p,
    {
      interactive: open,
      public: p.summary.auth === "public",
      serverAuth: p.summary.auth === "server",
    },
    open,
    recovery,
  );
}
async function execute(
  p: Plan,
  opts: Options,
  open = false,
  recovery?: Restore,
) {
  await withTemp(async (temp) => {
    if (opts.dryRun) {
      if (json)
        output({ status: "preview", operation: "deploy", ...p.summary });
      else {
        console.log(accent("Deployment preview", 1) + "\n\n" + review(p));
        for (const warning of p.summary.warnings ?? [])
          report("Warning  " + warning);
        console.log("\nPreview only. No resources created.");
      }
      return;
    }
    if (!opts.interactive) {
      for (const warning of p.summary.warnings ?? [])
        report("Warning  " + warning);
      if (p.summary.auth === "server")
        report("The MCP server handles authentication.");
      if (opts.public)
        report(
          "Public access enabled. Anyone with the URL can reach this server.",
        );
    }
    await cancellable(async (controller) => {
      const run = async (step: Report) => {
        const oauth = p.summary.oauth;
        if (oauth && opts.register)
          step(`Checking local ${oauth.provider} registration access`);
        const register =
          oauth && opts.register
            ? await prepareRegistration(
                oauth,
                opts,
                controller.signal,
                p.source?.root,
              )
            : undefined;
        const deployed = await deploy(
          p,
          temp,
          step,
          controller.signal,
          recovery,
        );
        if (!register || !oauth) return deployed;
        // The Box is healthy and already locked. A provider write can succeed
        // even if its response is lost. Retry against this same URL.
        step(
          `Registering the verified MCP URL with ${oauth.provider}`,
          "Register",
        );
        try {
          const status = await register(deployed.url);
          const setup =
            "clientRegistration" in deployed &&
            deployed.clientRegistration === false
              ? [
                  "WorkOS registered the MCP URL. This issuer does not advertise automatic client registration.",
                  workosClients,
                ]
              : undefined;
          return { ...deployed, setup, registration: status };
        } catch (error) {
          const retry = [
            "npx @upstash/mcp-box register",
            deployed.name,
            ...(opts.clerkApp ? ["--clerk-app", opts.clerkApp] : []),
            ...(opts.clerkInstance
              ? ["--clerk-instance", opts.clerkInstance]
              : []),
            ...(opts.allowClerkSettings ? ["--allow-clerk-settings"] : []),
          ].join(" ");
          const detail = clean(
            error instanceof Error ? error.message : "Provider check failed",
          );
          process.exitCode = 1;
          return {
            ...deployed,
            status: "needs-registration",
            registration: "failed",
            error: detail,
            retry,
            setup: [
              "The protected Box is still deployed. Registration is unconfirmed.",
              detail,
              `Retry with ${retry}`,
            ],
          };
        }
      };
      const result = json
        ? await run(report)
        : await withDeploymentProgress(report, run, {
            terminal: progressTerminal,
            incomplete: (result) =>
              ["needs-registration", "needs-configuration"].includes(
                result.status,
              ),
          });
      if (open && opts.interactive && !json)
        await offerToolLogin(result, controller.signal);
      if (json)
        output(
          deploymentResult(
            p.summary.warnings
              ? { ...result, warnings: p.summary.warnings }
              : result,
          ),
        );
      else {
        console.log(deploymentSummary(result));
        if ("setup" in result && Array.isArray(result.setup))
          for (const step of result.setup) report(step);
        if (!open) report("Open dashboard  npx @upstash/mcp-box dashboard");
      }
      if (open && !json && !controller.signal.aborted)
        await openDashboard(result);
      if (
        !open &&
        !json &&
        !controller.signal.aborted &&
        !["needs-registration", "needs-configuration"].includes(result.status)
      )
        console.log(
          "\n" +
            accent("Paste into Claude Code, Codex or another MCP client", 1) +
            `\n\n${connectionPrompt(result)}\n`,
        );
    });
  });
}
async function offerToolLogin(
  result: { auth: string; status: string; url: string; tools?: number },
  signal: AbortSignal,
) {
  if (
    result.auth === "server" &&
    result.status === "needs-authentication" &&
    !signal.aborted
  ) {
    const { ui } = await import("./prompts.js");
    ui.log.info(
      `Sign in only if you trust ${result.url}. This lists tools without calling them.`,
    );
    const answer = await ui.confirm({
      message: "Sign in to load tools and docs?",
      initialValue: true,
    });
    if (answer === true) {
      try {
        const catalog = await discoverWithLogin(
          result.url,
          visitMCP(true),
          undefined,
          signal,
        );
        Object.assign(result, { tools: catalog.tools.length });
      } catch (error) {
        report(
          "Deployed. Tool discovery is pending. " +
            (error instanceof Error ? error.message : "Retry MCP sign-in."),
        );
      }
    }
  }
}
async function openDashboard(result: { id: string; name: string }) {
  try {
    const saved = (await load(result.id))?.dashboard;
    if (!saved) throw Error("Missing local dashboard record.");
    const url = await dashboardLink(result.id, saved);
    showDashboardLink(result.name, url, false);
  } catch (error) {
    report(
      `Deployed, but the dashboard didn't open. ${error instanceof Error ? error.message + " " : ""}Retry with npx @upstash/mcp-box dashboard.`,
    );
  }
}
const terminal = () => process.stdin.isTTY && process.stdout.isTTY && !json;
async function interactive(
  path: string | undefined,
  options: Options & { env?: boolean },
  open = true,
) {
  const { wizard } = await import("./wizard.js");
  const { offerClaim } = await import("./provider-wizard.js");
  const selection = await wizard(path, options.dryRun, options, passthrough);
  if (selection) {
    if (selection.target) {
      const { target, root } = selection;
      if (options.dryRun) {
        output(await previewUpdate(target.name, root, target));
        return;
      }
      if (target.action === "redeploy")
        return updateProject(target.name, root, target, open);
      return restoreProject(
        target.name,
        root,
        [],
        { deploymentId: target.deploymentId },
        open,
      );
    }
    await execute(selection.p, selection.opts, open);
    if (selection.weather && !process.exitCode)
      report(
        "After connecting, ask “Will I need an umbrella in Istanbul tomorrow?”",
      );
    if (selection.claimId && !process.exitCode && (await offerClaim()))
      await claim(selection.claimId);
  }
}
cli.commandsGroup("Project");
configCommand(cli).action(async (name, options) => {
  const result = await configure(name, options);
  output(result.data, result.text);
});
cli
  .command("list")
  .description("List deployments without waking them")
  .action(async () => {
    const rows = (await list()).map(info);
    if (!json && process.stdout.isTTY && rows.length) {
      const names = rows.map((row) => printable(row.name));
      const width = Math.max(4, ...names.map((name) => name.length));
      const showId = process.stdout.columns >= width + 48;
      const row = (name: string, status: string, runtime: string, id: string) =>
        [
          name.padEnd(width),
          status.padEnd(10),
          runtime.padEnd(8),
          showId ? id : "",
        ]
          .join("  ")
          .trimEnd();
      console.log(accent(row("Name", "Status", "Runtime", "Box ID"), 1));
      rows.forEach((r, i) =>
        console.log(
          printable(clean(row(names[i], r.status, r.runtime ?? "—", r.id))),
        ),
      );
      return;
    }
    output(
      rows,
      rows.length
        ? rows
            .map((r) => [r.name, r.status, r.runtime, r.id].join("\t"))
            .join("\n")
        : "No deployments yet. Run npx @upstash/mcp-box from your MCP project to get started.",
    );
  });

async function target(name: string) {
  const saved = await dashboardByName(name);
  const mode = saved?.login.upstashAuth;
  const row = await lookup(name, mode);
  if (saved && saved.id !== row.id)
    throw Error("The saved deployment does not match this Box.");
  return { saved, row, mode };
}

registrationFlags(cli.command("register <name>"))
  .helpGroup("MCP access")
  .description("Register with Clerk or WorkOS")
  .action(async (name: string, opts: RegistrationOptions) => {
    const { row, mode } = await target(name);
    const box = await getBox(row.id, mode);
    const endpoint = await resolveEndpoint(row, box);
    if (endpoint.auth !== "oauth" || !endpoint.oauth)
      throw Error("Registration requires a gateway OAuth deployment.");
    report("Verifying the MCP challenge, issuer and resource URL");
    await check(row, box, endpoint, false);
    const register = await prepareRegistration(endpoint.oauth, opts);
    const status = await register(endpoint.url);
    const setup =
      endpoint.oauth.provider === "workos" ? [workosClients] : undefined;
    output({
      name,
      url: endpoint.url,
      provider: endpoint.oauth.provider,
      registration: status,
      setup,
      status: "needs-authentication",
    });
    report("Sign in through your MCP client and list tools there.");
  });
cli
  .command("inspect <name>")
  .description("Show deployment status, costs and URLs")
  .action(async (name: string) => {
    const { row, mode } = await target(name);
    const box = await getBox(row.id, mode);
    const {
      url,
      auth,
      oauth,
      source,
      subdir,
      dashboardUrl,
      docsUrl,
      deploymentId,
    } = await resolveEndpoint(row, box, false);
    const deployment = {
      ...info(row),
      deploymentId,
      dashboardUrl,
      docsUrl,
      url,
      auth,
      oauth,
      setup: oauth ? registration(oauth, url) : undefined,
      source,
      subdir,
      transport: row.labels?.includes("custom-path")
        ? "http"
        : row.labels?.find((l) => l === "http" || l === "stdio"),
    };
    output(json ? deployment : { ...deployment, auth: accessLabel(auth) });
  });
function showDashboardLink(name: string, link: string, print: boolean) {
  if (print) {
    // Only an explicit --link may expose the one-time secret on stdout.
    console.log(json ? JSON.stringify({ url: link, expiresIn: 60 }) : link);
    return;
  }
  report(`Opening dashboard in your browser…`);
  openBrowser(link, () =>
    report(
      `Browser unavailable. Run npx @upstash/mcp-box dashboard ${name} --link for a private sign-in link.`,
    ),
  );
}

async function pickDashboard(
  choices: { id: string; name: string; hint?: string }[],
) {
  if (choices.length === 1) return choices[0].id;
  if (!terminal())
    throw new ActionRequired(
      "Multiple deployments found. Specify a deployment name.",
      {
        status: "needs-selection",
        action: "Specify a deployment name.",
        deployments: choices.map((c) => c.name),
      },
    );
  const { ui } = await import("./prompts.js");
  const id = await ui.select({
    message: "Choose a deployment",
    options: choices.map(({ id, name, hint }) => ({
      value: id,
      label: printable(name),
      hint,
    })),
  });
  if (!ui.isCancel(id)) return id;
}

async function selectDashboard(name: string | undefined, docs: boolean) {
  if (name !== undefined) return namedDashboard(name, docs);

  // An implicit project selection stays pinned to the linked Box.
  const linked = await dashboardChoices(process.cwd(), true);
  const local =
    linked.length || (await hasOAuthSession())
      ? linked
      : await dashboardChoices(process.cwd());
  if (
    local.length &&
    (linked.length ||
      docs ||
      local.every((c) => c.login.upstashAuth === "box-api-key"))
  ) {
    const id = await pickDashboard(
      local.map((c) => ({
        id: c.id,
        name: c.login.name,
        hint: new URL(c.login.url).host,
      })),
    );
    const saved = local.find((c) => c.id === id);
    if (!saved) return;
    if (!docs) {
      const row = await lookup(saved.login.name, saved.login.upstashAuth);
      if (row.id !== saved.id)
        throw Error("The saved deployment does not match this Box.");
    }
    return saved;
  }
  const rows = await accountDashboards();
  const id = await pickDashboard(
    rows.map((r) => ({ id: r.id, name: nameOf(r), hint: r.status })),
  );
  const row = rows.find((r) => r.id === id);
  if (row) return discoverDashboard(row);
}

for (const view of ["dashboard", "docs"] as const) {
  const docs = view === "docs";
  cli
    .command(view + " [name]")
    .description(docs ? "Open tool docs" : "Open the private dashboard")
    .addHelpText(
      "after",
      "\nA name selects the signed-in account’s deployment. Omit it to use the linked project.",
    )
    .addOption(
      new Option(
        "--link",
        "print a private sign-in link valid for 60 seconds",
      ).hideHelp(docs),
    )
    .option("--no-open", "print only the permanent URL")
    .action(
      async (
        name: string | undefined,
        opts: { link?: boolean; open: boolean },
      ) => {
        if (opts.link && !opts.open) throw Error("Use --link by itself.");
        const open = opts.open && terminal() && !opts.link;
        const saved = await selectDashboard(name, docs).catch(async (error) => {
          if (!open || !(error instanceof LoginRequired)) throw error;
          await login();
          return selectDashboard(name, docs);
        });
        if (!saved) return;
        const { id, login: record } = saved;
        if (docs) {
          // The docs page enforces its own visibility. Never issue a login link here.
          const base = new URL(record.url);
          if (base.protocol !== "https:" || base.origin !== record.url)
            throw Error("Invalid saved documentation URL.");
          const url = base.origin + "/docs";
          output({ url }, url);
          if (open) openBrowser(url);
          return;
        }
        if (opts.link || open) {
          const link = await dashboardLink(id, record);
          showDashboardLink(record.name, link, !!opts.link);
          return;
        }
        const box = await getBox(id, record.upstashAuth);
        const result = await dashboardAccess(record, box);
        output(result, result.url);
      },
    );
}
cli
  .command("token <name>")
  .helpGroup("MCP access")
  .description("Print the MCP bearer token (sensitive)")
  .action(async (name: string) => {
    if (json) throw Error("Omit --json to explicitly print the private token.");
    const { saved, row, mode } = await target(name);
    const token = saved && (await load(row.id))?.token;
    if (!token)
      throw Error(
        "No saved bearer token. Use the original deployment machine. Public and OAuth servers do not need a Box token.",
      );
    const endpoint = await resolveEndpoint(
      row,
      await getBox(row.id, mode),
      false,
    );
    if (endpoint.auth !== "bearer" || endpoint.dashboardUrl !== saved.login.url)
      throw Error("This deployment is no longer using the saved bearer token.");
    process.stdout.write(token + "\n");
  });
cli
  .command("url <name>")
  .description("Print the endpoint without its credential")
  .action(async (name: string) => {
    const { row, mode } = await target(name);
    const { url } = await resolveEndpoint(
      row,
      await getBox(row.id, mode),
      false,
    );
    output({ url }, url);
  });

function visitMCP(browser: boolean) {
  return (url: string) => {
    const manual = () =>
      console.error("Open this link to sign in to the MCP server\n" + url);
    if (!browser) return manual();
    report("Waiting for MCP sign-in in your browser…");
    openBrowser(url, manual);
  };
}
cli
  .command("tools <name>")
  .helpGroup("MCP access")
  .description("List available MCP tools")
  .option("--describe <tool>", "show a tool and its schema")
  .option(
    "--login",
    "Sign in to the MCP server once and refresh tools and docs",
  )
  .option("--issuer <url>", "Trust this exact external issuer for --login")
  .option("--no-browser", "Print the MCP sign-in link for --login")
  .action(
    async (
      name: string,
      opts: {
        describe?: string;
        login?: boolean;
        issuer?: string;
        browser: boolean;
      },
    ) => {
      if (!opts.login && (opts.issuer !== undefined || !opts.browser))
        throw Error("--issuer and --no-browser require --login.");
      const { saved, row, mode } = await target(name);
      const endpoint = await resolveEndpoint(row, await getBox(row.id, mode));
      const gated = endpoint.auth === "server" || endpoint.auth === "oauth";
      if (gated && !opts.login)
        throw Error(
          `This server requires MCP sign-in. Run npx @upstash/mcp-box tools ${name} --login to load tools and docs.`,
        );
      if (opts.login && !gated)
        throw Error("This server does not require OAuth. Omit --login.");
      if (gated)
        report(
          `Sign in only if you trust ${endpoint.url}. The CLI lists tools without calling them.`,
        );
      const result = gated
        ? await discoverWithLogin(
            endpoint.url,
            visitMCP(opts.browser),
            opts.issuer ?? (saved ? endpoint.oauth?.issuer : undefined),
          )
        : await discover(endpoint);
      if (opts.describe) {
        const tool = result.tools.find((t) => t.name === opts.describe);
        if (!tool) throw Error("Unknown tool: " + opts.describe);
        // Redacting formatted JSON as log text corrupts schema fields such as "token".
        console.log(JSON.stringify(tool, null, json ? undefined : 2));
      } else output(result.tools, result.tools.map((t) => t.name).join("\n"));
    },
  );
cli
  .command("test <name>")
  .helpGroup("MCP access")
  .description("Check connectivity and tool discovery")
  .option("--sleep", "pause the Box first and let this request wake it")
  .action(async (name: string, opts: { sleep?: boolean }) => {
    const { row, mode } = await target(name),
      box = await getBox(row.id, mode);
    const result = await check(
      row,
      box,
      await resolveEndpoint(row, box),
      !!opts.sleep,
    );
    if (json) output(result);
    else {
      console.log(
        accent(
          result.status === "connected"
            ? "Connected"
            : "OAuth sign-in required",
          32,
        ) +
          "  " +
          name,
      );
      output(result);
      if (result.status === "needs-authentication")
        report("Sign in through your MCP client to check the available tools.");
    }
  });
cli
  .command("connect <name>")
  .helpGroup("MCP access")
  .description("Add the server to Claude Code")
  .addOption(
    new Option("--client <client>").choices(["claude"]).default("claude"),
  )
  .addOption(
    new Option("--scope <scope>").choices(["local", "user"]).default("local"),
  )
  .option("--as <alias>", "client-side MCP server name")
  .action(
    async (name: string, opts: { scope: "user" | "local"; as?: string }) => {
      const { row, mode } = await target(name);
      const alias = opts.as ?? name;
      if (!/^[a-zA-Z0-9][\w-]*$/.test(alias))
        throw Error("Invalid client alias");
      output(
        connectClaude(
          alias,
          await resolveEndpoint(row, await getBox(row.id, mode)),
          opts.scope,
        ),
      );
    },
  );

for (const op of ["pause", "resume"] as const) {
  cli
    .command(op + " <name>")
    .description(
      op === "pause" ? "Pause compute and keep files" : "Start a paused Box",
    )
    .action(async (name: string) => {
      const { row, mode } = await target(name),
        box = await getBox(row.id, mode);
      if (op === "pause" && row.keep_alive)
        throw Error("Cannot pause a keep-alive Box");
      if ((op === "resume") === (row.status === "paused")) await box[op]();
      output({ name, status: (await box.getStatus()).status });
    });
}
cli
  .command("remove <name>")
  .description("Permanently delete the Box and its files")
  .requiredOption("--yes", "confirm deletion")
  .action(async (name: string) => {
    const { saved, row, mode } = await target(name);
    await (await getBox(row.id, mode)).delete();
    const deploymentId = saved?.login.deploymentId;
    if (deploymentId)
      await markRemoved(deploymentId, row.id).catch(() =>
        report("Removed, but could not update the local project link."),
      );
    await forget(row.id);
    output({ name: nameOf(row), removed: true, deploymentId });
    if (deploymentId)
      report(
        "Retained Redis and the local recovery record. Rebuild from source with npx @upstash/mcp-box restore " +
          name,
      );
  });
cli
  .command("logs <name>")
  .description("Read the server log (may wake the Box)")
  .option("--lines <count>", "last 1–1000 lines", "80")
  .option("--follow", "stream new entries (may keep the Box awake)")
  .action(async (name: string, opts: { lines: string; follow?: boolean }) => {
    const count = Number(opts.lines);
    if (!Number.isInteger(count) || count < 1 || count > 1000)
      throw Error("--lines must be 1–1000");
    const { row, mode } = await target(name);
    const box = await getBox(row.id, mode);
    const filter = logFilter({}, (await load(row.id))?.token);
    const print = (batch: string[]) => {
      const lines = batch.map(filter);
      if (lines.length) output({ lines }, lines.join("\n"));
    };
    if (opts.follow) return followLogs(box, count, print);
    const log = await tail(box, count);
    if (log) print(log.replace(/\n$/, "").split(/\r?\n/));
  });

// Configure only the root help, after subcommands have inherited their options.
const fullHelp = args.length === 1 && args[0] === "--help-all";
if (!fullHelp) {
  const primary = [
    "deploy",
    "dashboard",
    "docs",
    "list",
    "logs",
    "remove",
    "login",
    "logout",
    "whoami",
    "tools",
    "test",
    "token",
  ];
  const standard = cli.createHelp();
  cli
    .configureHelp({
      visibleCommands: (root) =>
        primary.flatMap((name) =>
          root.commands.filter((cmd) => cmd.name() === name),
        ),
      subcommandTerm: (cmd) => {
        const term = standard.subcommandTerm(cmd).replace(" [options]", "");
        return cmd.name() === "remove" ? term + " --yes" : term;
      },
    })
    .addHelpText(
      "after",
      "\nSee all commands with npx @upstash/mcp-box --help-all",
    );
}

try {
  if (sep !== -1 && !args.includes("deploy") && !args.includes("restore"))
    throw Error("Only deploy and restore accept -- <command>");
  if (!args.length && terminal()) args.push("deploy");
  if (!args.length || fullHelp) cli.outputHelp();
  else await cli.parseAsync(args, { from: "user" });
} catch (e) {
  const usage = e instanceof CommanderError;
  if (usage && e.exitCode === 0) process.exitCode = 0;
  else {
    const message = clean(e instanceof Error ? e.message : String(e));
    if (json) {
      const details =
        e instanceof LoginRequired
          ? {
              status: "needs-login",
              action: "npx @upstash/mcp-box login",
            }
          : e instanceof ActionRequired
            ? e.details
            : undefined;
      console.error(JSON.stringify({ error: message, ...details }));
    } else if (!usage) console.error(failureMessage(message));
    process.exitCode = usage ? 2 : 1;
  }
}
await cleanupProviderTools();
// The SDK may still be polling. Exit only after rollback and temp cleanup.
if (interrupted) process.exit(interrupted);
