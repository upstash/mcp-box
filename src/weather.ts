import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// A fresh Git repository or an empty folder opened in Finder is still empty.
export async function emptyFolder(dir: string) {
  const files = await readdir(dir);
  return files.every((name) => name === ".git" || name === ".DS_Store");
}

export async function createWeather(dir: string) {
  const files = await Promise.all(
    ["server.js", "README.md", "package.json"].map(async (name) => ({
      name,
      content: await readFile(
        new URL("../examples/weather/" + name, import.meta.url),
        "utf8",
      ),
    })),
  );
  // The user may have added files while the menu was open. Never overwrite them.
  if (!(await emptyFolder(dir)))
    throw Error(
      "This folder is no longer empty. Choose an empty folder for the weather sample.",
    );
  for (const { name, content } of [
    { name: ".gitignore", content: "node_modules/\n.env*\n" },
    ...files,
  ])
    await writeFile(join(dir, name), content, { flag: "wx" });
}
