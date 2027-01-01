import { rmSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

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

/** Link dependency folders at the root and next to every package.json (monorepo packages). Returns the links made. */
export async function linkDependencies(root: string, dir: string, files: readonly string[], linkDirs: readonly string[]): Promise<string[]> {
  const packageDirs = new Set([".", ...files.filter((f) => f.endsWith("package.json")).map((f) => dirname(f))]);
  const links: string[] = [];
  for (const pkgDir of packageDirs) {
    for (const name of linkDirs) {
      const rel = pkgDir === "." ? name : `${pkgDir}/${name}`;
      const src = join(root, rel);
      if ((await exists(src)) && !(await exists(join(dir, rel)))) {
        await mkdir(dirname(join(dir, rel)), { recursive: true });
        await symlink(src, join(dir, rel), "junction");
        links.push(rel);
      }
    }
  }
  return links;
}

/**
 * A throwaway copy of the project. Source files are copied; dependency folders such as
 * `node_modules` are symlinked, so a workspace costs seconds, not a reinstall.
 */
export class Workspace {
  private constructor(
    readonly dir: string,
    private readonly root: string,
    private readonly files: readonly string[],
    private readonly links: readonly string[],
  ) {
    this.fileSet = new Set(files);
  }
  private readonly fileSet: Set<string>;

  static async create(root: string, files: readonly string[], linkDirs: readonly string[], parent: string): Promise<Workspace> {
    const dir = await mkdtemp(join(parent, "ws-"));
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
    return new Workspace(dir, root, files, await linkDependencies(root, dir, files, linkDirs));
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
    await rm(this.dir, { recursive: true, force: true });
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
