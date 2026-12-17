#!/usr/bin/env node
import { Command, CommanderError, Option } from "commander";
import { Box } from "@upstash/box";
import { setTimeout as delay } from "node:timers/promises";
import { connectClaude, discover, forget } from "./access.js";
import {
  check,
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
const silentSecrets = new Set(
  [process.env.UPSTASH_BOX_API_KEY, process.env.MCP_BOX_TOKEN].filter(
    (s): s is string => !!s,
  ),
);
function clean(value: string) {
  for (const s of silentSecrets) value = value.replaceAll(s, "[redacted]");
  return value
    .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}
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
  .version("0.1.0")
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
    "Deploy a GitHub repository, directory, stdio config or -- <command> [args...]",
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
  .option("--browser", "provision Chromium")
  .option("--keep-alive", "use an always-on Box with hourly billing")
  .option("--public", "disable Box URL authentication")
  .option("--dry-run", "resolve deployment without creating a Box")
  .addHelpText(
    "after",
    `
Examples:
  mcp-box deploy https://github.com/microsoft/playwright-mcp
  mcp-box deploy ./my-server --name demo
  mcp-box deploy --config mcp.json --server memory
  mcp-box deploy -- npx -y @modelcontextprotocol/server-memory
  mcp-box deploy -- uvx mcp-server-time`,
  )
  .action(async (source: string | undefined, opts: Options) => {
    await withTemp(async (temp) => {
      const p = await plan(source, passthrough, opts, temp);
      if (opts.dryRun) {
        output(p.summary);
        return;
      }
      for (const value of Object.values(p.env))
        if (value) silentSecrets.add(value);
      if (opts.public)
        report(
          "Box URL authentication is disabled. Anyone with this URL can reach the server.",
        );
      const result = await deploy(p, temp, report);
      output(result);
      report(`Connect with: mcp-box connect ${result.name} --client claude`);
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
    const { url, auth, source, commit, subdir } = await resolveEndpoint(
      row,
      box,
      false,
    );
    output({
      ...info(row),
      url,
      auth,
      source,
      commit,
      subdir,
      transport: row.labels?.find((l) => l === "http" || l === "stdio"),
    });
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
    const result = await discover(
      await resolveEndpoint(row, await Box.get(row.id)),
    );
    if (opts.describe) {
      const tool = result.tools.find((t) => t.name === opts.describe);
      if (!tool) throw Error("Unknown tool: " + opts.describe);
      output(tool, JSON.stringify(tool, null, 2));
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
  .option("--follow", "poll for new log entries")
  .action(async (name: string, opts: { lines: string; follow?: boolean }) => {
    const count = Number(opts.lines);
    if (!Number.isInteger(count) || count < 1 || count > 1000)
      throw Error("--lines must be 1–1000");
    const row = await lookup(name),
      box = await Box.get(row.id);
    let previous: string[] = [];
    do {
      const log = await tail(box, count);
      const current = log.trimEnd().split("\n");
      let n = Math.min(current.length, previous.length);
      while (
        n > 0 &&
        previous.slice(-n).join("\n") !== current.slice(0, n).join("\n")
      )
        n--;
      const lines = current.slice(n).map(clean);
      if (lines.length) output({ lines }, lines.join("\n"));
      previous = current;
      if (opts.follow) await delay(2000);
    } while (opts.follow);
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
