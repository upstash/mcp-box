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
