import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip } from "node:zlib";
import ignore from "ignore";
import { pack } from "tar-stream";

export async function optionalFile(file: string) {
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw Error(`Expected a regular file at ${file}`);
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export interface Source {
  root: string;
  dir: string;
  subdir: string;
  name: string;
  github?: string;
  commit?: string;
}

const git = promisify(execFile);
export async function checkout(
  source: string,
  temp: string,
  subdir = ".",
  ref?: string,
): Promise<Source> {
  const remote = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\/?$/.exec(source);
  let root = resolve(source),
    commit: string | undefined;
  if (remote) {
    root = join(temp, "checkout");
    await mkdir(root);
    const options = {
      cwd: root,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
      },
    };
    const run = (...args: string[]) =>
      git("git", ["-c", "core.hooksPath=/dev/null", ...args], options);
    if (ref && !/^[\w][\w./-]*$/.test(ref)) throw Error("Invalid Git ref");
    try {
      await run("init", "--quiet");
      await run(
        "fetch",
        "--quiet",
        "--depth=1",
        "--no-tags",
        source,
        ref || "HEAD",
      );
      await run("checkout", "--quiet", "--detach", "FETCH_HEAD");
      commit = (await run("rev-parse", "HEAD")).stdout.trim();
    } catch {
      throw Error(
        "Git checkout failed. Check the GitHub URL, --ref, local Git installation and non-interactive credentials.",
      );
    }
  } else {
    if (ref) throw Error("--ref requires a GitHub URL");
    if (source.includes("://"))
      throw Error("Expected a GitHub repository URL or a local directory");
    if (!(await lstat(root)).isDirectory())
      throw Error("Source must be a directory");
  }
  const dir = resolve(root, subdir);
  if (dir !== root && !dir.startsWith(root + sep))
    throw Error("--subdir must stay within the source");
  const rel = relative(root, dir);
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (!(await lstat(current)).isDirectory())
      throw Error("Invalid or symlinked --subdir");
  }
  return {
    root,
    dir,
    subdir: rel.split(sep).join("/") || ".",
    name: remote ? basename(remote[1], ".git") : basename(root),
    github: remote ? source : undefined,
    commit,
  };
}

export async function withTemp<T>(task: (tmp: string) => Promise<T>) {
  const tmp = await mkdtemp(join(tmpdir(), "mcp-box-"));
  try {
    return await task(tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// Use package sources, never the developer's Git credentials or installed dependencies.
const excluded =
  /^(?:\.git|node_modules|__pycache__|\.venv|\.ssh|\.aws|\.gnupg|\.npmrc|\.pypirc|\.netrc|\.?mcp\.json|\.claude(?:\.json)?|\.mcp-box|\.env(?:\..*)?|\.DS_Store|id_rsa|id_ed25519|.*\.(?:pem|p12|key|pfx))$/i;
export async function sourceFiles(src: Source, skip: string[]) {
  const root = src.root;
  const rules = ignore().add(
    (await optionalFile(join(root, ".mcpboxignore"))) ?? "",
  );
  const files: string[] = [];
  let bytes = 0;
  async function visit(dir: string, parents: ((path: string) => boolean)[]) {
    const local = ignore().add(
      src.github
        ? ""
        : ((await optionalFile(join(root, dir, ".gitignore"))) ?? ""),
    );
    const filters = [
      ...parents,
      (file: string) => local.ignores(file.slice(dir.length)),
    ];
    for (const entry of await readdir(join(root, dir), {
      withFileTypes: true,
    })) {
      const path = dir + entry.name,
        filename = join(root, path);
      if (
        excluded.test(entry.name) ||
        entry.isSymbolicLink() ||
        skip.includes(filename)
      )
        continue;
      const target = path + (entry.isDirectory() ? "/" : "");
      if (rules.ignores(target) || filters.some((f) => f(target))) continue;
      if (entry.isDirectory()) await visit(target, filters);
      if (!entry.isFile()) continue;
      const info = await lstat(filename);
      bytes += info.size;
      if (bytes > 100 * 1024 * 1024 || files.length >= 20_000)
        throw Error(
          "Source exceeds 100 MiB or 20,000 files. Exclude files with .mcpboxignore.",
        );
      files.push(path);
    }
  }
  await visit("", []);
  if (!files.length) throw Error("No source files to upload");
  return { files, bytes };
}

export async function archive(
  root: string,
  files: string[],
  destination: string,
) {
  const stream = pack();
  const output = pipeline(
    stream,
    createGzip(),
    createWriteStream(destination, { mode: 0o600 }),
  );
  try {
    for (const name of files) {
      const file = join(root, name);
      const info = await lstat(file);
      if (!info.isFile()) throw Error(`Source changed while packing ${name}`);
      const body = await readFile(file);
      await new Promise<void>((ok, fail) =>
        stream.entry({ name, mode: info.mode & 0o777 }, body, (e) =>
          e ? fail(e) : ok(),
        ),
      );
    }
    stream.finalize();
    await output;
  } catch (e) {
    stream.destroy();
    await output.catch(() => {});
    throw e;
  }
}
