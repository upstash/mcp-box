#!/usr/bin/env node
import { version } from "./version.js";
import { Command, CommanderError, Option } from "commander";
import { Box } from "@upstash/box";
import { followLogs } from "./logs.js";
import { connectClaude, discover, forget } from "./access.js";
import { boxKeyGuide, clean, redisCredentialsGuide } from "./diagnostics.js";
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
import { plan, type Options } from "./plan.js";

const args = process.argv.slice(2);
const sep = args.indexOf("--");
const passthrough = sep < 0 ? [] : args.splice(sep).slice(1);
const json = args.includes("--json");
let interrupted: number | undefined;
const report = (s: string) => {
  if (!json) console.error(clean(s));
};
function output(data: unknown, text?: string) {
  if (json) {
    console.log(JSON.stringify(data));
    return;
  }
  if (text !== undefined) console.log(clean(text));
  else
    for (const [k, v] of Object.entries(data as object)) {
      if (v !== undefined)
        console.log(
          clean(
            k.padEnd(16) +
              (typeof v === "object" ? JSON.stringify(v) : String(v)),
          ),
        );
    }
}
const cli = new Command("mcp-box")
  .description("Run MCP servers in your own Upstash Box.")
  .version(version)
  .option("--json", "write machine-readable output")
  .showHelpAfterError(false)
  .configureOutput({
    writeErr: (s) => {
      if (!json) process.stderr.write(clean(s));
    },
  })
  .exitOverride();

cli
  .command("deploy [source]")
  .description(
    "Deploy the current directory (default), a GitHub repository, another directory, a stdio config or -- <command> [args...]",
  )
  .option("--name <name>", "deployment name")
  .option("--ref <commit>", "branch, tag or commit for GitHub")
  .option("--subdir <path>", "server directory in the source tree")
  .option("--config <file>", "read a Claude-style JSON config")
  .option("--server <name>", "stdio entry in --config")
  .option("--env-file <file>", "pass dotenv values to the remote server")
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
  .option("--port <number>", "Box port (default 3000)")
  .option("--path <path>", "native HTTP endpoint (default /mcp)")
  .option(
    "--browser",
    "provision a browser-enabled Box without changing server arguments",
  )
  .option("--keep-alive", "use an always-on Box with hourly billing")
  .option(
    "--dashboard",
    "enable a password-protected tool dashboard in this Box",
  )
  .option(
    "--rate-limit <calls>",
    "initial dashboard limit in tool calls per minute",
  )
  .option("--dashboard-redis", "store dashboard rate counters in Upstash Redis")
  .option(
    "--server-auth",
    "use native HTTP server authentication instead of a Box token and require a Bearer challenge",
  )
  .option(
    "--allow-route <path>",
    "expose one exact login path with --server-auth --dashboard (repeatable)",
    (path: string, routes: string[] = []) => [...routes, path],
  )
  .option("--public", "disable Box URL authentication")
  .option("--dry-run", "resolve deployment without creating a Box")
  .addHelpText(
    "after",
    `
Examples:
  mcp-box deploy --dry-run
  mcp-box deploy --dashboard
  mcp-box deploy --dashboard --server-auth --env-file ./runtime.env
  mcp-box deploy --dashboard --server-auth --allow-route /login --allow-route /consent
  mcp-box deploy https://github.com/modelcontextprotocol/servers --subdir src/everything
  mcp-box deploy ./my-server --name demo
  mcp-box deploy --config mcp.json --server memory
  mcp-box deploy -- npx -y @modelcontextprotocol/server-memory
  mcp-box deploy -- uvx mcp-server-time

Credentials (skip for --dry-run)
  UPSTASH_BOX_API_KEY
    ${boxKeyGuide}
  UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (only for --dashboard-redis)
    ${redisCredentialsGuide}`,
  )
  .action(async (source: string | undefined, opts: Options) => {
    if (sep >= 0 && !passthrough.length)
      throw Error("Missing executable after --");
    const input =
      source === undefined && sep < 0 && opts.config === undefined
        ? "."
        : source;
    await withTemp(async (temp) => {
      const p = await plan(input, passthrough, opts, temp);
      if (opts.dryRun) {
        output(p.summary);
        return;
      }
      for (const warning of p.summary.warnings ?? [])
        report("Warning: " + warning);
      if (opts.serverAuth)
        report(
          "The MCP server must authenticate requests. The Box URL will have no additional bearer token.",
        );
      if (opts.public)
        report(
          "Box URL authentication is disabled. Anyone with this URL can reach the server.",
        );
      const controller = new AbortController();
      const cancel = (signal: NodeJS.Signals) => {
        interrupted ??= signal === "SIGINT" ? 130 : 143;
        controller.abort(Error(`Deployment interrupted by ${signal}.`));
      };
      process.on("SIGINT", cancel);
      process.on("SIGTERM", cancel);
      try {
        const result = await deploy(p, temp, report, controller.signal);
        output(
          json && p.summary.warnings
            ? { ...result, warnings: p.summary.warnings }
            : result,
        );
        if (p.summary.dashboard)
          report(
            `Dashboard login: mcp-box dashboard ${result.name} --credentials`,
          );
        if (result.status === "needs-authentication")
          report("Sign in through your MCP client and list tools there.");
        report(`Connect with: mcp-box connect ${result.name} --client claude`);
      } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
      }
    });
  });
cli
  .command("list")
  .description("List managed deployments without waking them")
  .action(async () => {
    const rows = (await list()).map(info);
    output(
      rows,
      rows.length
        ? rows
            .map((r) => [r.name, r.status, r.runtime, r.id].join("\t"))
            .join("\n")
        : "No deployments found.",
    );
  });

cli
  .command("inspect <name>")
  .description("Show deployment status, costs and public endpoint")
  .action(async (name: string) => {
    const row = await lookup(name);
    const box = await Box.get(row.id);
    const { url, auth, source, commit, subdir, dashboardUrl } =
      await resolveEndpoint(row, box, false);
    output({
      ...info(row),
      dashboardUrl,
      url,
      auth,
      source,
      commit,
      subdir,
      transport: row.labels?.includes("custom-path")
        ? "http"
        : row.labels?.find((l) => l === "http" || l === "stdio"),
    });
  });
cli
  .command("dashboard <name>")
  .description("Print the protected dashboard URL")
  .option(
    "--credentials",
    "also reveal the locally saved dashboard username and password",
  )
  .action(async (name: string, opts: { credentials?: boolean }) => {
    const row = await lookup(name);
    const access = await dashboardAccess(
      row,
      await Box.get(row.id),
      !!opts.credentials,
    );
    if (opts.credentials) output(access);
    else output({ url: access.url }, access.url);
  });
cli
  .command("url <name>")
  .description("Print the endpoint without its credential")
  .action(async (name: string) => {
    const row = await lookup(name);
    const { url } = await resolveEndpoint(row, await Box.get(row.id), false);
    output({ url }, url);
  });

cli
  .command("tools <name>")
  .description("List available MCP tools")
  .option("--describe <tool>", "show a tool and its schema")
  .action(async (name: string, opts: { describe?: string }) => {
    const row = await lookup(name);
    const endpoint = await resolveEndpoint(row, await Box.get(row.id));
    if (endpoint.auth === "server")
      throw Error(
        "Sign in and list tools in your MCP client. The CLI does not store client credentials.",
      );
    const result = await discover(endpoint);
    if (opts.describe) {
      const tool = result.tools.find((t) => t.name === opts.describe);
      if (!tool) throw Error("Unknown tool: " + opts.describe);
      // Redacting formatted JSON as log text corrupts schema fields such as "token".
      console.log(JSON.stringify(tool, null, json ? undefined : 2));
    } else output(result.tools, result.tools.map((t) => t.name).join("\n"));
  });
cli
  .command("test <name>")
  .description("Initialize MCP and verify tool discovery")
  .option("--sleep", "pause the Box first and let this request wake it")
  .action(async (name: string, opts: { sleep?: boolean }) => {
    const row = await lookup(name),
      box = await Box.get(row.id);
    output(
      await check(row, box, await resolveEndpoint(row, box), !!opts.sleep),
    );
  });
cli
  .command("connect <name>")
  .description("Register an HTTP endpoint with Claude Code")
  .addOption(
    new Option("--client <client>").choices(["claude"]).default("claude"),
  )
  .addOption(
    new Option("--scope <scope>").choices(["local", "user"]).default("local"),
  )
  .option("--as <alias>", "client-side MCP server name")
  .action(
    async (name: string, opts: { scope: "user" | "local"; as?: string }) => {
      const row = await lookup(name);
      const alias = opts.as ?? name;
      if (!/^[a-zA-Z0-9][\w-]*$/.test(alias))
        throw Error("Invalid client alias");
      output(
        connectClaude(
          alias,
          await resolveEndpoint(row, await Box.get(row.id)),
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
      const row = await lookup(name),
        box = await Box.get(row.id);
      if (op === "pause" && row.keep_alive)
        throw Error("Cannot pause a keep-alive Box");
      if ((op === "resume") === (row.status === "paused")) await box[op]();
      output({ name, status: (await box.getStatus()).status });
    });
}
cli
  .command("remove <name>")
  .description("Permanently delete the managed Box and its files")
  .requiredOption("--yes", "confirm deletion")
  .action(async (name: string) => {
    const row = await lookup(name);
    await (await Box.get(row.id)).delete();
    await forget(row.id);
    output({ name: nameOf(row), removed: true });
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
    const row = await lookup(name),
      box = await Box.get(row.id);
    const print = (batch: string[]) => {
      const lines = batch.map((line) => clean(line));
      if (lines.length) output({ lines }, lines.join("\n"));
    };
    if (opts.follow) return followLogs(box, count, print);
    const log = await tail(box, count);
    if (log) print(log.replace(/\n$/, "").split(/\r?\n/));
  });

try {
  if (sep !== -1 && !args.includes("deploy"))
    throw Error("Only deploy accepts -- <command>");
  if (!args.length) cli.outputHelp();
  else await cli.parseAsync(args, { from: "user" });
} catch (e) {
  const usage = e instanceof CommanderError;
  if (usage && e.exitCode === 0) process.exitCode = 0;
  else {
    const message = clean(e instanceof Error ? e.message : String(e));
    if (json) console.error(JSON.stringify({ error: message }));
    else if (!usage) console.error("Error: " + message);
    process.exitCode = usage ? 2 : 1;
  }
}
// The SDK may still be polling. Exit only after rollback and temp cleanup.
if (interrupted) process.exit(interrupted);
