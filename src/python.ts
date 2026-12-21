import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { optionalFile } from "./source.js";

const entries = ["server.py", "main.py"] as const;
type Entry = (typeof entries)[number];

// Inspect conventional files only. Never import Python or run project code locally.
async function hint(dir: string, name: string) {
  const path = join(dir, name);
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || info.size > 256 * 1024) return;
  return optionalFile(path);
}

const importsMcp = /^[ \t]*(?:from|import)\s+(?:mcp|fastmcp)\b/m;

export async function looksLikePythonMcp(dir: string, hasProject: boolean) {
  const requirements = await hint(dir, "requirements.txt");
  if (!hasProject && requirements === undefined) return false;
  if (/^[ \t]*(?:mcp|fastmcp)\b/im.test(requirements ?? "")) return true;
  for (const file of entries)
    if (importsMcp.test((await hint(dir, file)) ?? "")) return true;
  return false;
}

// Only trust an unambiguous, literal run call as a transport hint. A custom
// command, multiple modes or a computed transport needs an explicit choice.
async function pythonListener(dir: string, file: Entry) {
  const source = await hint(dir, file);
  if (!source || !importsMcp.test(source)) return;
  const code = source.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|#[^\n]*/g, "");
  const servers = [
    ...code.matchAll(
      /^[ \t]*(\w+)\s*=\s*(?:FastMCP|MCPServer)\s*\(([^)]{0,1024})\)/gm,
    ),
  ];
  if (servers.length !== 1) return;
  const calls = [
    ...code.matchAll(/^[ \t]*(\w+)\.run\s*\(([^)]{0,1024})\)/gm),
  ].filter((call) => call[1] === servers[0][1]);
  if (calls.length !== 1) return;
  const args = calls[0][2].trim();
  if (!args || /\btransport\s*=\s*["']stdio["']/.test(args))
    return { transport: "stdio" as const };
  if (!/\btransport\s*=\s*["'](?:streamable-http|http)["']/.test(args)) return;
  const settings = /\bport\s*=/.test(args) ? args : servers[0][2];
  const port = /\bport\s*=/.test(settings)
    ? settings.match(/\bport\s*=\s*(\d+)\s*(?:,|$)/)?.[1]
    : "8000";
  return { transport: "http" as const, port };
}

export async function pythonRecipe(
  dir: string,
  included?: (name: string) => boolean,
) {
  const has = async (file: string) =>
    included
      ? included(file)
      : (await lstat(join(dir, file)).catch(() => undefined))?.isFile();
  const py = (await has("pyproject.toml"))
    ? await optionalFile(join(dir, "pyproject.toml"))
    : undefined;
  const requirements = await has("requirements.txt");
  if (py === undefined && !requirements) return;
  const script = py
    ?.split(/^\[project\.scripts\]\s*$/m)[1]
    ?.split(/^\[/m)[0]
    ?.match(/^\s*["']?([\w.-]+)["']?\s*=/m)?.[1];
  // A tool-only pyproject (e.g. Ruff settings) can accompany requirements.txt.
  const project =
    py !== undefined &&
    (script || /^[ \t]*\[project\]/m.test(py) || !requirements);
  const candidates: Entry[] = [];
  for (const file of entries) if (await has(file)) candidates.push(file);
  const entry = !script && candidates.length === 1 ? candidates[0] : undefined;
  const build = project
    ? "uv sync --no-dev"
    : "uv venv .venv && uv pip install --python .venv/bin/python -r requirements.txt";
  const python = project
    ? ["uv", "run", "--no-sync", "python"]
    : [".venv/bin/python"];
  const command = script
    ? ["uv", "run", "--no-sync", script]
    : entry
      ? [...python, entry]
      : undefined;
  const listener = entry ? await pythonListener(dir, entry) : undefined;
  return {
    build,
    command,
    entry,
    listener,
    ambiguous: !script && candidates.length > 1,
  };
}
