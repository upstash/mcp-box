import type { BoxData } from "@upstash/box";
import { load } from "./access.js";
import { nameOf } from "./boxes.js";
import { isDeleted } from "./control.js";
import { markRemoved, type projectReceipts } from "./recovery.js";
import { abort, answer, choose, printable, ui } from "./prompts.js";
import { validName } from "./plan.js";

type Target = {
  name: string;
  id: string;
  deploymentId: string;
  action: "redeploy" | "restore";
  hint: string;
};

// Only a saved folder link can select a deployment for an update.
export async function projectChoice(
  root: string,
  records: Awaited<ReturnType<typeof projectReceipts>>,
  rows: BoxData[],
) {
  if (!records.length) return;
  const targets: Target[] = [];
  let keepAlive = false;
  for (const receipt of records) {
    const { name, deploymentId, project } = receipt;
    validName(name);
    const matching = rows.filter((row) => nameOf(row) === name);
    if (!matching.length) {
      if (await isDeleted(project.boxId, "oauth"))
        targets.push({
          name,
          deploymentId,
          id: project.boxId,
          action: "restore",
          hint: "Deleted · new Box and URLs",
        });
      continue;
    }
    if (matching.length !== 1) continue;
    const { id, keep_alive } = matching[0];
    if (project.boxId !== id) continue;
    if (keep_alive) {
      keepAlive = true;
      continue;
    }
    const saved = await load(id).catch(() => undefined);
    if (
      saved?.source !== "local" ||
      saved.dashboard.deploymentId !== deploymentId ||
      saved.dashboard.name !== name ||
      saved.dashboard.upstashAuth !== "oauth"
    )
      continue;
    targets.push({
      name,
      deploymentId,
      id,
      action: "redeploy",
      hint: "Dashboard " + new URL(saved.dashboard.url).host,
    });
  }
  if (!targets.length) {
    if (keepAlive)
      throw Error(
        "Keep-alive servers cannot be updated in place. Use --name <new-name> for a separate deployment.",
      );
    throw Error(
      "No linked deployment could be verified for this folder. Check npx @upstash/mcp-box list or use npx @upstash/mcp-box deploy --name <new-name> for a separate server.",
    );
  }
  targets.sort(
    (a, b) =>
      a.action.localeCompare(b.action) ||
      a.name.localeCompare(b.name, "en", { numeric: true }),
  );
  const describe = (target: Target) =>
    target.action === "restore"
      ? "Restore " + target.name
      : "Redeploy " + target.name;
  let selected = targets[0];
  // Don't silently pick a different server if one of several links is stale.
  if (records.length > 1) {
    const choice = await choose(
      "Choose a deployment for " + printable(root),
      targets.map((t) => ({
        label: describe(t),
        value: t.deploymentId,
        hint: t.hint,
      })),
    );
    const match = targets.find((t) => t.deploymentId === choice);
    if (!match) throw abort;
    selected = match;
  }
  if (selected.action === "restore") {
    const decision = await choose(selected.name + " was removed.", [
      {
        label: "Restore saved settings",
        value: "restore",
        hint: "Reuse Redis with a new Box and URLs",
      },
      {
        label: "Start fresh",
        value: "fresh",
        hint: "New Box, Redis and URLs",
      },
    ]);
    if (decision === "fresh") {
      await markRemoved(selected.deploymentId, selected.id);
      return;
    }
    if (decision !== "restore") throw abort;
    ui.log.warn(
      "Restore reuses Redis and creates a billable Box with new URLs. Re-enter runtime settings after restore.",
    );
    if (
      !(await answer(
        ui.confirm({
          message: describe(selected) + "?",
          initialValue: false,
        }),
      ))
    )
      throw abort;
  }
  if (selected.action === "redeploy")
    ui.log.info(
      "Keeping URLs, Redis and settings. Local .env changes are skipped. The server will restart briefly.",
    );
  ui.outro(
    (selected.action === "restore" ? "Restoring " : "Redeploying ") +
      selected.name,
  );
  return { target: selected, root };
}
