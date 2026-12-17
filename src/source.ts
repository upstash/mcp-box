import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip } from "node:zlib";
import ignore from "ignore";
import { pack } from "tar-stream";

export async function optionalFile(file: string) {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink())
      throw Error(
        `Symlinked file ${file} is unsupported. Use a regular file inside the project.`,
      );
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

// Git resolves ancestor rules, nested negations and worktree excludes. Keep
// ignoring tracked files that match ignore rules, as a source upload can
// include local changes to a previously committed file.
async function gitSelection(root: string, warnings: string[]) {
  for (let dir = root; ; dir = dirname(dir)) {
    try {
      await lstat(join(dir, ".git"));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (dir === dirname(dir)) return;
    }
  }
  const paths = async (mode: "--others" | "--ignored") => {
    const { stdout } = await git(
      "git",
      ["ls-files", "-z", "--cached", mode, "--exclude-standard", "--", "."],
      { cwd: root, maxBuffer: 16 * 1024 * 1024 },
    );
    return stdout.split("\0").filter(Boolean);
  };
  try {
    const { stdout } = await git(
      "git",
      ["ls-files", "-z", "--stage", "--", "."],
      {
        cwd: root,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    for (const entry of stdout.split("\0")) {
      if (entry.startsWith("160000 "))
        warnings.push(
          `Skipped Git submodule ${entry.slice(entry.indexOf("\t") + 1)}. Deploy its directory separately or include its files as regular source files.`,
        );
    }
    const selected = new Set(await paths("--others"));
    for (const path of await paths("--ignored")) selected.delete(path);
    const directories = new Set<string>();
    for (const path of selected) {
      for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1))
        directories.add(path.slice(0, i + 1));
    }
    return (path: string) => selected.has(path) || directories.has(path);
  } catch (error) {
    throw Error(
      "Could not check Git ignore rules. Verify Git is installed and the working tree is readable before uploading.",
      { cause: error },
    );
  }
}

// Use package sources, never the developer's Git credentials or installed dependencies.
const excluded =
  /^(?:\.git|node_modules|__pycache__|\.venv|\.ssh|\.aws|\.gnupg|\.npmrc|\.pypirc|\.netrc|\.?mcp\.json|\.claude(?:\.json)?|\.mcp-box|\.env(?:\..*)?|\.DS_Store|id_rsa|id_ed25519|.*\.(?:pem|p12|key|pfx))$/i;
export async function sourceFiles(src: Source, skip: string[]) {
  const root = src.root;
  const warnings: string[] = [];
  const selected = src.github ? undefined : await gitSelection(root, warnings);
  const rules = ignore().add(
    (await optionalFile(join(root, ".mcpboxignore"))) ?? "",
  );
  const files: string[] = [];
  let bytes = 0;
  async function visit(dir: string, parents: ((path: string) => boolean)[]) {
    const filters = [...parents];
    if (!src.github) {
      const patterns = await optionalFile(join(root, dir, ".gitignore"));
      if (!selected && patterns) {
        const local = ignore().add(patterns);
        filters.push((file) => local.ignores(file.slice(dir.length)));
      }
    }
    for (const entry of await readdir(join(root, dir), {
      withFileTypes: true,
    })) {
      const path = dir + entry.name,
        filename = join(root, path);
      if (entry.name === ".npmrc")
        warnings.push(
          `Skipped ${path} because it may contain credentials. Supply required build settings explicitly.`,
        );
      if (
        excluded.test(entry.name) ||
        entry.isSymbolicLink() ||
        skip.includes(filename)
      )
        continue;
      const target = path + (entry.isDirectory() ? "/" : "");
      if (
        (selected && !selected(target)) ||
        rules.ignores(target) ||
        filters.some((f) => f(target))
      )
        continue;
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
  return { files, bytes, warnings };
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
