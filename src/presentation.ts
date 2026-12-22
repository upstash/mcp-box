import { stripVTControlCharacters } from "node:util";
import type { Plan } from "./plan.js";
import { clean } from "./diagnostics.js";

export const printable = (value: string) =>
  stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

export function accent(
  value: string,
  code: number,
  stream: Pick<NodeJS.WriteStream, "isTTY"> = process.stdout,
) {
  return stream.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb"
    ? `\x1b[${code}m${value}\x1b[0m`
    : value;
}

type Field = [string, string | number | undefined];
export function fields(rows: Field[], columns = Infinity) {
  const present = rows.filter(([, value]) => value !== undefined);
  const width = Math.max(...present.map(([key]) => key.length));
  const indent = " ".repeat(width + 2);
  return present
    .map(([key, value]) => {
      const label = key.padEnd(width) + "  ";
      const text = printable(String(value));
      if (label.length + text.length <= columns) return label + text;
      const lines = [];
      let line = "";
      for (const word of text.split(" ")) {
        if (line && indent.length + line.length + word.length + 1 > columns) {
          lines.push(line);
          line = "";
        }
        line += (line ? " " : "") + word;
      }
      return label + [...lines, line].join("\n" + indent);
    })
    .join("\n");
}

export function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function accessLabel(auth: string) {
  switch (auth) {
    case "public":
      return "Public · anyone with the URL";
    case "server":
      return "Server OAuth";
    case "oauth":
      return "Gateway OAuth";
    case "bearer":
      return "Private · Box token";
    default:
      return auth;
  }
}

// Review only allowlisted fields. Start commands and config values may contain secrets.
export function review(
  plan: Plan,
  autoEnv = false,
  pending?: "clerk" | "workos",
) {
  const { summary: s } = plan;
  const { features, rateLimit, disabled, redisSource, allowRoutes } =
    s.dashboard;
  const selected = [
    features.rateLimits && "Rate limits",
    features.toolControls && "Tool switches",
    features.activity && "Activity",
  ]
    .filter(Boolean)
    .join(", ");
  const runtime = s.runtime === "node" ? "Node.js" : s.runtime;
  const manager = [s.packageManager, s.packageManagerVersion]
    .filter(Boolean)
    .join(" ");
  const provider = pending ?? s.oauth?.provider;
  const redis =
    redisSource === "create"
      ? "New dedicated database in us-east-1"
      : redisSource === "environment"
        ? "Redis REST environment variables"
        : (plan.redisDb ?? "Choose a dedicated database");
  return fields(
    [
      ["Name", s.name],
      [
        "Source",
        s.source === "local"
          ? `${s.fileCount} ${s.fileCount === 1 ? "file" : "files"} · ${fileSize(s.bytes)}`
          : s.source === "config"
            ? "Local MCP config"
            : "Command",
      ],
      ["Directory", s.subdir !== "." ? s.subdir : undefined],
      ["Entry point", s.entrypoint],
      [
        "Box",
        [
          runtime,
          manager,
          s.size,
          s.browser && "browser",
          s.keepAlive && "always on",
        ]
          .filter(Boolean)
          .join(" · "),
      ],
      [
        "Server",
        s.transport === "http"
          ? `HTTP · port ${s.port} · ${s.path}`
          : "stdio → Streamable HTTP",
      ],
      [
        "MCP access",
        provider
          ? provider === "clerk"
            ? "Clerk OAuth"
            : "WorkOS OAuth"
          : accessLabel(s.auth),
      ],
      ["Issuer", s.oauth?.issuer],
      ["Organization", s.oauth?.organization],
      ["Registration", pending ? "automatic" : s.registration],
      ["Clerk app", s.clerkApp],
      ["Instance", s.clerkInstance],
      ["Login routes", allowRoutes?.join(", ")],
      [
        autoEnv ? "Send from .env" : "Environment",
        s.envKeys.length ? s.envKeys.join(", ") : undefined,
      ],
      ["Dashboard", selected || "Tool inventory only"],
      ["Rate limit", rateLimit ? `${rateLimit} calls/min` : undefined],
      ["Disabled tools", disabled.length ? disabled.join(", ") : undefined],
      [
        "Access",
        features.publicDocs === false
          ? "Private dashboard and tool docs"
          : "Private dashboard · Public tool docs",
      ],
      ["Redis", redis],
    ],
    (process.stdout.columns || Infinity) - 10,
  );
}

export function deploymentSummary(result: {
  name: string;
  id: string;
  redisId?: string;
  auth: string;
  status: string;
  redeployed?: boolean;
  restored?: boolean;
  deploymentId?: string;
  missing?: string[];
  tools?: number;
  registration?: string;
  server?: { name?: string; version?: string };
  url: string;
  dashboardUrl: string;
  docsUrl: string;
}) {
  const configure = result.status === "needs-configuration";
  const pending = configure || result.status === "needs-registration";
  const heading = configure
    ? "Dashboard ready · MCP setup required"
    : pending
      ? "Deployed · registration required"
      : result.redeployed
        ? "Redeployed"
        : result.restored
          ? "Restored"
          : "Deployed";
  const details = fields([
    [
      "Server",
      result.server &&
        clean(
          [result.server.name, result.server.version].filter(Boolean).join(" "),
        ),
    ],
    ["MCP access", accessLabel(result.auth)],
    [
      "Tools",
      configure
        ? "Open Settings in the dashboard to finish startup"
        : result.tools !== undefined
          ? `${result.tools} discovered`
          : result.auth === "server"
            ? `Sign in to load tools and docs with npx @upstash/mcp-box tools ${result.name} --login`
            : undefined,
    ],
    ["Registration", result.registration],
    ["Missing settings", result.missing?.join(", ") || undefined],
  ]);
  const links = fields([
    ["MCP server", result.url],
    ["Dashboard", result.dashboardUrl],
    ["Docs", result.docsUrl],
  ]);
  return `\n${accent(heading, pending ? 33 : 32)}  ${accent(result.name, 1)}\n\n${details}\n\n${links}\n`;
}

export function failureMessage(message: string) {
  const [first, ...more] = message.split("\n");
  const lines = [accent("Error", 31, process.stderr) + "  " + first];
  for (const line of more) {
    if (line === "Server log" || line === "Earlier startup output")
      lines.push("", accent(line, 1, process.stderr));
    else lines.push("  " + line);
  }
  return lines.join("\n");
}
