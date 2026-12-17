import { stripVTControlCharacters } from "node:util";

export const boxKeyGuide =
  "https://upstash.com/docs/box/overall/quickstart#1-get-your-api-key";
export const redisCredentialsGuide =
  "https://upstash.com/docs/redis/features/restapi#get-started";

// Deployment metadata (including URLs and IDs) must not be rewritten using
// arbitrary server configuration values. Only apply those to untrusted text.
export function clean(
  text: string,
  env: Record<string, string> = {},
  token?: string,
) {
  const secrets = new Set([
    process.env.UPSTASH_BOX_API_KEY,
    process.env.MCP_BOX_TOKEN,
    token,
  ]);
  for (const [key, value] of Object.entries(env)) {
    if (
      value.length >= 8 ||
      (value.length >= 4 &&
        /secret|pass|token|auth|key|credential|pin/i.test(key))
    )
      secrets.add(value);
  }
  // Replace longer values first when credentials share a prefix.
  const values = [...secrets]
    .filter((s): s is string => !!s)
    .sort((a, b) => b.length - a.length);
  for (const s of values) text = text.replaceAll(s, "[redacted]");
  return text
    .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
    .replace(
      /((?<![\w-])[\w-]{0,80}(?:password|secret|api[_-]?key|token)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    )
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

// A child can report the reason for exiting long before a proxy or supervisor
// finishes its own traceback. Keep the tail for context and avoid printing the
// whole boot sequence, which can contain sensitive configuration.
const failure =
  /\b(?:\w*(?:error|exception)|fatal|panic|failed|missing|no solution found|command not found|permission denied|cannot find)\b|\bnpm err!|^\s*× /i;

export function deploymentLog(
  raw: string,
  env: Record<string, string>,
  token?: string,
) {
  // Redact the complete input before selecting lines or shortening long ones.
  const log = clean(stripVTControlCharacters(raw), env, token).trimEnd();
  if (!log) return "";
  const tail = log.split("\n").slice(-20).join("\n").slice(-3000);
  const earlier = log.slice(0, -tail.length).trimEnd().split("\n");
  const first = earlier.findIndex((line) => failure.test(line));
  let excerpt = "";
  if (first >= 0) {
    const context = earlier.slice(first, first + 16);
    const nextTrace = context.findIndex((line) =>
      line.includes("Traceback (most recent call last)"),
    );
    if (nextTrace > 0) context.length = nextTrace;
    excerpt =
      "\nEarlier startup output\n" +
      context.join("\n").trimEnd().slice(0, 1200);
  }
  return excerpt + "\nServer log\n" + tail;
}
