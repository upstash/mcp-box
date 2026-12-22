import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { pythonRecipe } from "./python.js";
import { optionalFile } from "./source.js";

const packageHints = z.object({
  transport: z.object({ type: z.string() }).optional(),
  environmentVariables: z
    .array(
      z.object({
        name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/),
        isRequired: z.boolean().optional(),
      }),
    )
    .optional(),
});
async function declaredPackage(dir?: string) {
  if (!dir) return;
  const manifest = await optionalFile(join(dir, "server.json"));
  if (!manifest) return;
  let packages;
  try {
    packages = JSON.parse(manifest)?.packages;
  } catch {
    return;
  }
  if (!Array.isArray(packages) || packages.length !== 1) return;
  return packageHints.safeParse(packages[0]).data;
}

// Static detection only. Never import or run the project.
// The gateway must still verify the challenge and discovery metadata at boot.
async function entryHints(dir: string) {
  if (!(await lstat(join(dir, "package.json")).catch(() => undefined))) {
    const py = await pythonRecipe(dir);
    if (py) return { serverAuth: false, transport: py.listener?.transport };
  }
  let stdio = false;
  let http = false;
  for (const root of [dir, join(dir, "src")]) {
    if (!(await lstat(root).catch(() => undefined))?.isDirectory()) continue;
    for (const name of ["index", "server", "app"]) {
      for (const ext of ["ts", "js", "mjs"]) {
        const path = join(root, name + "." + ext);
        const info = await lstat(path).catch(() => undefined);
        if (!info?.isFile() || info.size > 256 * 1024) continue;
        const source = await optionalFile(path).catch(() => undefined);
        if (!source) continue;
        const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
        stdio ||= /\b(?:new\s+StdioServerTransport|serveStdio)\s*\(/.test(code);
        http ||=
          /\b(?:new\s+(?:WebStandard)?StreamableHTTPServerTransport|createMcpHandler)\s*\(/.test(
            code,
          );
        if (
          (/\bwithMcpAuth\s*\([^)]{0,500}\{[^}]{0,1000}\brequired\s*:\s*true\b/.test(
            code,
          ) &&
            /["'\x60]\/\.well-known\/oauth-protected-resource(?:\/|["'\x60])/.test(
              code,
            )) ||
          (/\brequireBearerAuth\s*\(/.test(code) &&
            /\bmcpAuth(?:Metadata)?Router\s*\(/.test(code))
        )
          return { serverAuth: true, transport: "http" };
      }
    }
  }
  // Servers that support both still need the developer to select a launch mode.
  return {
    serverAuth: false,
    transport: stdio === http ? undefined : stdio ? "stdio" : "http",
  };
}
export async function serverHints(dir?: string) {
  const pkg = await declaredPackage(dir);
  const type = pkg?.transport?.type;
  const transport =
    type === "stdio"
      ? "stdio"
      : type === "streamable-http"
        ? "http"
        : undefined;
  const required = (pkg?.environmentVariables ?? [])
    .filter((item) => item.isRequired)
    .map((item) => item.name);
  const entry = dir && type !== "stdio" ? await entryHints(dir) : undefined;
  const serverAuth = entry?.serverAuth ?? false;
  return {
    transport: serverAuth
      ? "http"
      : (transport ?? (type ? undefined : entry?.transport)),
    required,
    serverAuth,
  };
}
