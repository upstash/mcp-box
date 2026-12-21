import { z } from "zod";
import type { Options } from "./plan.js";

export const providers = ["clerk", "workos"] as const;
// Only operator-supplied origins are trusted. Never use a URL from a client,
// token or upstream MCP server to select a signing key.
export const issuerSchema = z
  .string()
  .max(262)
  .regex(
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/?$/i,
  )
  .refine(
    (value) =>
      !/\.(?:localhost|local|internal|upstash\.io|resend\.com)\/?$/i.test(
        value,
      ),
  )
  .transform((value) => new URL(value).origin);
export const orgSchema = z.string().regex(/^org_[a-zA-Z0-9_-]{1,128}$/);
export const providerSchema = z.object({
  provider: z.enum(providers),
  issuer: issuerSchema,
  organization: orgSchema.optional(),
});
export type Provider = z.infer<typeof providerSchema>;

export function providerOptions(opts: Options): Provider | undefined {
  if (opts.oauth === undefined) {
    if (opts.issuer !== undefined || opts.oauthOrg !== undefined)
      throw Error(
        "--issuer and --oauth-org require --oauth clerk or --oauth workos",
      );
    return;
  }
  if (opts.public || opts.serverAuth)
    throw Error("--oauth cannot be combined with --public or --server-auth");
  const result = providerSchema.safeParse({
    provider: opts.oauth,
    issuer: opts.issuer,
    organization: opts.oauthOrg,
  });
  if (!result.success)
    throw Error(
      "Use --oauth clerk or --oauth workos with --issuer https://your-provider-domain and optionally --oauth-org org_...",
    );
  return result.data;
}

export function registration(config: Provider, url: string) {
  const common = `Use JWT access tokens with the full MCP URL as the audience. ${config.organization ? "Only tokens with org_id " + config.organization + " are accepted." : "All users authorized by this issuer for the URL can call enabled tools."}`;
  return config.provider === "clerk"
    ? [
        `Use the Clerk app linked to ${config.issuer}. Add --instance prod to both commands for production.`,
        `clerk agents mcp configure '${url}'`,
        `clerk agents mcp check '${url}'`,
        ...(config.organization
          ? [
              "Enable Organizations and grant the user:org:read scope for organization selection.",
            ]
          : []),
        common,
        "https://clerk.com/docs/guides/ai/mcp/register-with-cli",
      ]
    : [
        `In WorkOS Connect → Configuration for ${config.issuer}, add this Resource Indicator exactly as shown`,
        url,
        "Enable Client ID Metadata Documents or Dynamic Client Registration for your MCP client.",
        common,
        "https://workos.com/docs/authkit/mcp",
      ];
}
