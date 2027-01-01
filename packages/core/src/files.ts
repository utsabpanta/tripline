import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const ALWAYS_SKIP = new Set(["node_modules", ".git", ".tripline", ".nx", "dist", "coverage", ".turbo", ".next"]);

export async function isGitRepo(root: string): Promise<boolean> {
  try {
    const { stdout } = await exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root });
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

/** Every file in the project as git sees it (tracked plus untracked-but-not-ignored), or by walking the tree. */
export async function listProjectFiles(root: string): Promise<string[]> {
  if (await isGitRepo(root)) {
    const { stdout } = await exec("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, maxBuffer: 256 * 1024 * 1024 });
    return stdout
      .split("\0")
      .filter(Boolean)
      .filter((f) => !f.split("/").some((part) => part === ".tripline" || part === "node_modules"))
      .sort();
  }
  const out: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (ALWAYS_SKIP.has(entry.name)) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (entry.isFile()) out.push(relative(root, abs).split(sep).join("/"));
    }
  };
  await walk(root);
  return out.sort();
}

/** Lines changed since `base` (merge-base with HEAD), including uncommitted and untracked work. */
export async function changedLines(root: string, base: string): Promise<string> {
  let ref = base;
  try {
    const { stdout } = await exec("git", ["merge-base", base, "HEAD"], { cwd: root });
    ref = stdout.trim() || base;
  } catch {
    // base may not share history with HEAD (or HEAD may not exist yet); diff against it directly
  }
  const { stdout: tracked } = await exec("git", ["diff", "--relative", "--unified=0", "--no-color", "--no-ext-diff", ref, "--"], {
    cwd: root,
    maxBuffer: 256 * 1024 * 1024,
  });
  const { stdout: untracked } = await exec("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: root });
  let synthetic = "";
  for (const f of untracked.split("\0").filter(Boolean)) {
    synthetic += `+++ b/${f}\n@@ -0,0 +1,1000000 @@\n`;
  }
  return tracked + synthetic;
}
