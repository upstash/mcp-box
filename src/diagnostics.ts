import { stripVTControlCharacters, toUSVString } from "node:util";

// Stable recovery hints for callers that cannot answer terminal prompts.
export class ActionRequired extends Error {
  constructor(
    message: string,
    readonly details: {
      status:
        | "needs-selection"
        | "needs-configuration"
        | "needs-source"
        | "needs-restore";
      fresh?: string;
      action: string;
      deployments?: string[];
      missing?: string[];
    },
  ) {
    super(message);
  }
}

export const boxKeyGuide =
  "https://upstash.com/docs/box/overall/quickstart#1-get-your-api-key";
export const redisCredentialsGuide =
  "https://upstash.com/docs/redis/features/restapi#get-started";

const protectedValues = new Set<string>();
export function protect(...values: string[]) {
  for (const value of values) if (value) protectedValues.add(value);
}

// Deployment metadata (including URLs and IDs) must not be rewritten using
// arbitrary server configuration values. Only apply those to untrusted text.
function maskValues(
  env: Record<string, string>,
  token?: string,
  encoded = false,
) {
  const secrets = new Set([
    ...protectedValues,
    process.env.UPSTASH_REDIS_REST_TOKEN,
    process.env.RESEND_API_KEY,
    process.env.UPSTASH_BOX_API_KEY,
    process.env.UPSTASH_API_KEY,
    process.env.MCP_BOX_TOKEN,
    process.env.WORKOS_API_KEY,
    process.env.CLERK_SECRET_KEY,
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
  if (encoded) {
    for (const s of [...secrets]) {
      if (!s) continue;
      const url = encodeURIComponent(toUSVString(s));
      secrets.add(url);
      secrets.add(url.replaceAll("%20", "+"));
      secrets.add(JSON.stringify(s).slice(1, -1));
      for (const part of s.split(/\r?\n/)) {
        if (part.length >= 4) secrets.add(part);
      }
    }
  }
  // Replace longer values first when credentials share a prefix.
  const values = [...secrets]
    .filter((s): s is string => !!s)
    .sort((a, b) => b.length - a.length);
  return (text: string) => {
    for (const s of values) text = text.replaceAll(s, "[redacted]");
    return text;
  };
}

export function clean(
  text: string,
  env: Record<string, string> = {},
  token?: string,
) {
  return cleanPatterns(maskValues(env, token)(text));
}

function cleanPatterns(text: string) {
  return text
    .replace(/(#(?:invite|dashboard|docs)=)[\w-]{43}/gi, "$1[redacted]")
    .replace(/(Bearer[ \t]+)[^\s"']+/gi, "$1[redacted]")
    .replace(
      /((?<![\w-])[\w-]{0,80}(?:password|secret|api[_-]?key|token)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    )
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

// Apply broader patterns only to process output. Deployment URLs, help text
// and tool schemas can legitimately contain words such as "authorization".
export function cleanLog(
  text: string,
  env: Record<string, string> = {},
  token?: string,
) {
  return logFilter(env, token)(text);
}

// Keep one instance for a stream. A key can span several batches from tail.
export function logFilter(env: Record<string, string> = {}, token?: string) {
  const mask = maskValues(env, token, true);
  let privateKey = false,
    possibleKey = false;
  function hideKey(line: string) {
    if (possibleKey && line.trim()) {
      possibleKey = false;
      privateKey =
        /(?:^|\s)[A-Za-z0-9+/]{24,}={0,2}\s*$|Proc-Type:|DEK-Info:/.test(line);
    }
    if (line.includes("-----BEGIN ") && line.includes("PRIVATE KEY-----")) {
      // A diagnostic may mention a header. Confirm a following PEM body
      // before entering multiline redaction for prose-prefixed markers.
      const prefix = line.slice(0, line.indexOf("-----BEGIN ")).trimEnd();
      if (!privateKey && prefix && !/[:=]\s*["']?$/.test(prefix)) {
        possibleKey = !line.includes("-----END ");
        return "[redacted]";
      }
      privateKey = true;
    }
    if (!privateKey) return line;
    if (/-----END .*PRIVATE KEY-----/.test(line)) privateKey = false;
    return "[redacted]";
  }
  return (text: string) => {
    const plain = stripVTControlCharacters(text);
    const safe =
      possibleKey || privateKey || plain.includes("PRIVATE KEY-----")
        ? plain.split("\n").map(hideKey).join("\n")
        : plain;
    const sanitized = mask(safe)
      .replace(
        /(\b(?:authorization|(?:set-)?cookie)\b["']?[ \t]*[:=][ \t]*["']?(?:(?:bearer|basic)[ \t]+)?)[^\r\n]*/gi,
        "$1[redacted]",
      )
      .replace(/(\bBasic[ \t]+)[^\s"']+/gi, "$1[redacted]")
      .replace(/(\b[a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
      .replace(
        /((?<![\w-])[\w-]{0,80}(?:password|passwd|secret|api[_-]?key|token|signature)\b["']?[ \t]*[:=][ \t]*)(?:"(?:[^"\\\r\n]|\\.)*(?:"|$)|'(?:[^'\\\r\n]|\\.)*(?:'|$)|[^\s&,;]+)/gim,
        "$1[redacted]",
      );
    return cleanPatterns(sanitized);
  };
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
  const log = cleanLog(raw, env, token).trimEnd();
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
