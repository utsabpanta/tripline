import { execFile } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { TriplineError } from "./errors.js";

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
  if (!existsSync(root)) throw new TriplineError(`There's no folder ${root}.`);
  if (await isGitRepo(root)) {
    const { stdout } = await exec("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, maxBuffer: 256 * 1024 * 1024 });
    return stdout
      .split("\0")
      .filter(Boolean)
      .filter((f) => !f.split("/").some((part) => part === ".tripline" || part === "node_modules"))
      // git still lists a tracked file that was deleted and not committed yet.
      .filter((f) => lstatSync(join(root, f), { throwIfNoEntry: false }))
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
  if (!(await isGitRepo(root))) throw new TriplineError("--since needs a git repository.");
  await exec("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`], { cwd: root }).catch(() => {
    throw new TriplineError(`git doesn't know "${base}", so there's nothing to compare with. Fetch it first, or name another branch with --since.`);
  });
  let ref = base;
  try {
    const { stdout } = await exec("git", ["merge-base", base, "HEAD"], { cwd: root });
    ref = stdout.trim() || base;
  } catch {
    // base may not share history with HEAD (or HEAD may not exist yet); diff against it directly
  }
  const { stdout: tracked } = await exec("git", [
    // The person's own git settings can change how a diff names its files.
    ...["-c", "core.quotePath=false", "diff", "--src-prefix=a/", "--dst-prefix=b/"],
    ...["--relative", "--unified=0", "--no-color", "--no-ext-diff", ref, "--"],
  ], {
    cwd: root,
    maxBuffer: 256 * 1024 * 1024,
  });
  const { stdout: untracked } = await exec("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: root });
  let synthetic = "";
  for (const f of untracked.split("\0").filter(Boolean)) {
    synthetic += `diff --git a/${f} b/${f}\n+++ b/${f}\n@@ -0,0 +1,1000000 @@\n`;
  }
  return tracked + synthetic;
}
