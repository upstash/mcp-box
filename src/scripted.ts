import { load } from "./access.js";
import { ActionRequired } from "./diagnostics.js";
import { upstashAuth } from "./login.js";
import { plan, type Options } from "./plan.js";
import { linkedProjects } from "./recovery.js";
import { localSource } from "./source.js";

// Commander supplies these defaults even when no setup flags were passed.
export function hasSetupOptions(opts: Options) {
  return Object.entries(opts).some(([key, value]) => {
    if (key === "dryRun" || value === undefined) return false;
    if (key === "disableTool" && !value.length) return false;
    if (
      ["activity", "rateLimits", "toolControls", "publicDocs"].includes(key) &&
      value === true
    )
      return false;
    return true;
  });
}

export async function scriptedDeployment(
  input: string | undefined,
  command: string[],
  opts: Options,
) {
  // Explicit names, commands and config entries retain create-only semantics.
  // Never guess an update target from a directory basename or a remote name.
  if (input && !command.length && !opts.config && opts.name === undefined) {
    const { root } = await localSource(input);
    const links = await linkedProjects(root);
    if (links.length) {
      const only = links.length === 1 && links[0];
      if (only && (only.removed || !(await load(only.id)))) {
        const action = `npx @upstash/mcp-box restore ${only.name} --deployment-id ${only.deploymentId} --json`;
        const fresh = "npx @upstash/mcp-box deploy --name <new-name> --json";
        throw new ActionRequired(
          `The linked deployment was removed or its credentials are missing. Restore after verifying deletion with ${action}, or start fresh with ${fresh}.`,
          { status: "needs-restore", action, fresh, deployments: [only.name] },
        );
      }
      if (links.length > 1 || hasSetupOptions(opts)) {
        const deployments = links.map((link) => link.name).sort();
        throw new ActionRequired(
          `Linked deployments: ${deployments.join(", ")}. Use npx @upstash/mcp-box config <name> --json to check settings, redeploy <name> for code, or --name <new-name> for a separate deployment.`,
          {
            status: "needs-selection",
            deployments,
            action: hasSetupOptions(opts)
              ? "npx @upstash/mcp-box config <name> --json"
              : "npx @upstash/mcp-box redeploy <name>",
          },
        );
      }
      const target = links[0];
      if (!opts.dryRun) await target.verifyOwner();
      return { target, root };
    }
  }

  const createRedis =
    opts.createRedis ||
    (upstashAuth() === "oauth" &&
      !opts.dashboardRedis &&
      opts.redisDb === undefined &&
      !process.env.MCP_BOX_REDIS_DB);
  const p = await plan(input, command, {
    ...opts,
    createRedis,
    detectProject: true,
  });
  if (!opts.dryRun && p.upstashAuth === "box-api-key" && !opts.dashboardRedis)
    throw new ActionRequired(
      "With UPSTASH_BOX_API_KEY, use --dashboard-redis and dedicated Redis REST credentials. For automatic Redis creation, unset the Box key and use npx @upstash/mcp-box login.",
      { status: "needs-configuration", action: "--dashboard-redis" },
    );
  return p;
}

export function deploymentResult<
  T extends { name: string; status: string; auth: string; retry?: string },
>(result: T) {
  if (result.status === "needs-registration")
    return { ...result, action: result.retry };
  if (result.status === "needs-configuration")
    return {
      ...result,
      action: `npx @upstash/mcp-box dashboard ${result.name}`,
    };
  if (result.status === "needs-authentication" && result.auth === "server")
    return {
      ...result,
      action: `npx @upstash/mcp-box tools ${result.name} --login`,
    };
  return result;
}
