import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { listProjectFiles } from "./files.js";

const exec = promisify(execFile);

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Tool state and test-run artifacts that are not project code. */
const IGNORED_ARTIFACTS = [".claude/", ".tripline/", "coverage/", ".vitest/", ".nyc_output/", "node_modules/"];
const isArtifact = (rel: string) => IGNORED_ARTIFACTS.some((prefix) => rel.startsWith(prefix) || rel.includes(`/${prefix}`));

/** Every file path in a package's `exports` and `main`, leaving out types. */
function entryFiles(pkg: { main?: string; exports?: unknown }): string[] {
  const out: string[] = [];
  const walk = (value: unknown, key = "") => {
    if (typeof value === "string") out.push(value);
    else if (value && typeof value === "object" && key !== "types") for (const [k, v] of Object.entries(value)) if (k !== "types") walk(v, k);
  };
  walk(pkg.exports);
  if (!out.length) out.push(pkg.main ?? "index.js");
  return out.filter((f) => !f.includes("*")).map((f) => f.replace(/^\.\//, ""));
}

/**
 * Link one dependency folder. In a monorepo it holds links to the project's own packages, and
 * through those a test would load the real code instead of the mutant. They are pointed at the
 * copies, unless a package is used through build output, which isn't copied.
 */
async function linkFolder(root: string, dir: string, rel: string, copied: ReadonlySet<string>): Promise<void> {
  const own = new Map<string, string>();
  const names = await readdir(join(root, rel), { withFileTypes: true });
  for (const entry of [...names]) {
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      for (const inner of await readdir(join(root, rel, entry.name), { withFileTypes: true })) {
        inner.name = `${entry.name}/${inner.name}`;
        names.push(inner);
      }
    }
  }
  for (const entry of names) {
    if (!entry.isSymbolicLink()) continue;
    const target = relative(root, await realpath(join(root, rel, entry.name)).catch(() => root)).split(sep).join("/");
    if (!target || target.startsWith("..") || isAbsolute(target) || target.split("/").includes("node_modules")) continue;
    if (!copied.has(`${target}/package.json`)) continue;
    const files = await readFile(join(root, target, "package.json"), "utf8").then((text) => entryFiles(JSON.parse(text)), () => []);
    if (files.length && files.every((f) => copied.has(`${target}/${f}`))) own.set(entry.name, target);
  }
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  if (own.size === 0) return symlink(join(root, rel), join(dir, rel), "junction");

  const scopes = new Set([...own.keys()].filter((name) => name.includes("/")).map((name) => name.split("/")[0]));
  for (const { name } of names) {
    if (scopes.has(name) || (name.includes("/") && !scopes.has(name.split("/")[0]))) continue;
    const target = own.get(name);
    await mkdir(dirname(join(dir, rel, name)), { recursive: true });
    await symlink(target ? join(dir, target) : join(root, rel, name), join(dir, rel, name), "junction");
  }
}

/** Link dependency folders at the root and next to every package.json (monorepo packages). Returns the links made. */
export async function linkDependencies(root: string, dir: string, files: readonly string[], linkDirs: readonly string[]): Promise<string[]> {
  const packageDirs = new Set([".", ...files.filter((f) => f.endsWith("package.json")).map((f) => dirname(f))]);
  const copied = new Set(files);
  const realRoot = await realpath(root);
  const links: string[] = [];
  for (const pkgDir of packageDirs) {
    for (const name of linkDirs) {
      const rel = pkgDir === "." ? name : `${pkgDir}/${name}`;
      if ((await exists(join(root, rel))) && !(await exists(join(dir, rel)))) {
        if (name === "node_modules") await linkFolder(realRoot, dir, rel, copied);
        else {
          await mkdir(dirname(join(dir, rel)), { recursive: true });
          await symlink(join(root, rel), join(dir, rel), "junction");
        }
        links.push(rel);
      }
    }
  }
  return links;
}

/** The project's place in its git repository, with forward slashes. Empty at the top, or without git. */
export async function placeInRepo(root: string): Promise<string> {
  return exec("git", ["rev-parse", "--show-prefix"], { cwd: root }).then(({ stdout }) => stdout.trim().replace(/\/$/, ""), () => "");
}

/**
 * Run inside one package of a monorepo, a project still needs what lies above it: the
 * dependencies installed at the top, and files such as a shared tsconfig. `base` stands for the
 * top of the repository.
 */
export async function addAbove(root: string, place: string, base: string): Promise<void> {
  const parts = place ? place.split("/") : [];
  for (let depth = 0; depth < parts.length; depth++) {
    const real = join(root, ...parts.slice(depth).map(() => ".."));
    const copy = join(base, ...parts.slice(0, depth));
    await mkdir(copy, { recursive: true });
    for (const file of await listProjectFiles(real)) {
      if (file.includes("/") || (await exists(join(copy, file))) || !(await stat(join(real, file)).catch(() => undefined))?.isFile()) continue;
      await copyFile(join(real, file), join(copy, file));
    }
    if ((await exists(join(real, "node_modules"))) && !(await exists(join(copy, "node_modules")))) {
      await symlink(join(real, "node_modules"), join(copy, "node_modules"), "junction");
    }
  }
}

/**
 * A throwaway copy of the project. Source files are copied; dependency folders such as
 * `node_modules` are symlinked, so a workspace costs seconds, not a reinstall.
 */
export class Workspace {
  private constructor(
    readonly dir: string,
    /** What to remove in the end. `dir` is somewhere inside it. */
    private readonly base: string,
    private readonly root: string,
    private readonly files: readonly string[],
    private readonly links: readonly string[],
  ) {
    this.fileSet = new Set(files);
  }
  private readonly fileSet: Set<string>;

  static async create(root: string, files: readonly string[], linkDirs: readonly string[], parent: string): Promise<Workspace> {
    const base = await mkdtemp(join(parent, "ws-"));
    const place = await placeInRepo(root);
    const dir = join(base, place);
    await addAbove(root, place, base);
    for (const f of files) {
      const dest = join(dir, f);
      const source = join(root, f);
      const isLink = (await lstat(source)).isSymbolicLink();
      const target = await stat(source).catch(() => undefined);
      if (!isLink && target?.isDirectory()) continue; // a submodule
      await mkdir(dirname(dest), { recursive: true });
      // A link to a file is copied as a file: a mutant written through the link would land in the real project.
      if (isLink && !target?.isFile()) await symlink(await readlink(source), dest);
      else await copyFile(source, dest);
    }
    return new Workspace(dir, base, root, files, await linkDependencies(root, dir, files, linkDirs));
  }

  path(rel: string): string {
    return join(this.dir, rel);
  }

  async read(rel: string): Promise<string> {
    return readFile(this.path(rel), "utf8");
  }

  async write(rel: string, content: string | Uint8Array): Promise<void> {
    await mkdir(dirname(this.path(rel)), { recursive: true });
    await writeFile(this.path(rel), content);
  }

  /** Put a file back the way it is in the real project, or remove it if the project doesn't have it. */
  async restore(rel: string): Promise<void> {
    if (this.fileSet.has(rel)) {
      await mkdir(dirname(this.path(rel)), { recursive: true });
      await copyFile(join(this.root, rel), this.path(rel));
    } else {
      await rm(this.path(rel), { force: true });
    }
  }

  /** Every project file in the workspace with a signature that changes on any write. */
  async snapshot(): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const skip = new Set(this.links);
    const walk = async (abs: string) => {
      for (const entry of await readdir(abs, { withFileTypes: true })) {
        const full = join(abs, entry.name);
        const rel = relative(this.dir, full).split(sep).join("/");
        if (skip.has(rel) || entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (entry.name !== ".git") await walk(full);
        } else if (entry.isFile() && !isArtifact(rel)) {
          const s = await stat(full);
          files.set(rel, `${s.mtimeMs}:${s.ctimeMs}:${s.size}`);
        }
      }
    };
    await walk(this.dir);
    return files;
  }

  /**
   * Files created, changed or deleted since `before` was taken, ignoring linked dependency
   * folders and tool state. Used to catch an agent writing where it shouldn't.
   */
  async changedFrom(before: Map<string, string>): Promise<string[]> {
    const after = await this.snapshot();
    const changed = new Set<string>();
    for (const [rel, sig] of after) if (before.get(rel) !== sig) changed.add(rel);
    for (const rel of before.keys()) if (!after.has(rel)) changed.add(rel);
    return [...changed].sort();
  }

  /** Files changed since `since` (epoch ms), plus files added or removed relative to the project. */
  async changedSince(since: number): Promise<string[]> {
    const now = await this.snapshot();
    const changed = new Set<string>();
    for (const [rel, sig] of now) {
      const [mtime = 0, ctime = 0] = sig.split(":").map(Number);
      if (mtime >= since || ctime >= since || !this.fileSet.has(rel)) changed.add(rel);
    }
    for (const f of this.files) if (!now.has(f) && !isArtifact(f)) changed.add(f);
    return [...changed].sort();
  }

  async dispose(): Promise<void> {
    for (const l of this.links) await unlink(this.path(l)).catch(() => undefined);
    await rm(this.base, { recursive: true, force: true });
  }
}

/** A fixed set of workspaces handed out one job at a time. */
export class WorkspacePool {
  private readonly idle: Workspace[] = [];
  private readonly waiting: ((ws: Workspace) => void)[] = [];
  private constructor(readonly all: Workspace[]) {
    this.idle.push(...all);
  }

  static async create(size: number, make: () => Promise<Workspace>): Promise<WorkspacePool> {
    const all: Workspace[] = [];
    for (let i = 0; i < size; i++) all.push(await make());
    return new WorkspacePool(all);
  }

  async use<T>(fn: (ws: Workspace) => Promise<T>): Promise<T> {
    const ws = this.idle.pop() ?? (await new Promise<Workspace>((r) => this.waiting.push(r)));
    try {
      return await fn(ws);
    } finally {
      const next = this.waiting.shift();
      if (next) next(ws);
      else this.idle.push(ws);
    }
  }

  async dispose(): Promise<void> {
    await Promise.all(this.all.map((w) => w.dispose()));
  }
}

// Runs remove their own folder. This is for the ones that are stopped halfway.
const tempRoots = new Set<string>();
process.on("exit", () => tempRoots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

export async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tripline-"));
  tempRoots.add(dir);
  return dir;
}
