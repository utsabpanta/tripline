import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Mutant } from "@tripline/mutate";
import { loadConfig, type TriplineConfig } from "./config.js";
import { TriplineError } from "./errors.js";
import { runCommand, withFile } from "./exec.js";
import { listProjectFiles } from "./files.js";
import { toRootPath, type SavedSurvey } from "./run.js";
import { isDetected, runMutants } from "./survey.js";
import { makeTempRoot, Workspace, WorkspacePool } from "./workspace.js";

export interface VerifyResult {
  testFile: string;
  passedRuns: number;
  stability: number;
  failureOutput?: string;
  killed: Mutant[];
  alive: Mutant[];
}

/**
 * Check a test file someone (or some agent) wrote against the survivors from the last
 * `tripline survey`: it must pass on unmodified code every time, and each survivor it fails
 * under counts as caught. This is what the Claude Code plugin calls in interactive sessions.
 */
export async function verifyTestFile(
  root: string,
  testFile: string,
  options: { source?: string; config?: Partial<TriplineConfig> } = {},
): Promise<VerifyResult> {
  const config = await loadConfig(root, options.config);
  testFile = toRootPath(root, testFile);
  const content = await readFile(join(root, testFile), "utf8").catch(() => {
    throw new TriplineError(`There's no test file ${testFile} in ${root}.`);
  });
  let saved: SavedSurvey;
  try {
    saved = JSON.parse(await readFile(join(root, ".tripline", "survey.json"), "utf8")) as SavedSurvey;
  } catch {
    throw new TriplineError("No survey found. Run `tripline survey` first.");
  }
  const wanted = options.source && toRootPath(root, options.source);
  const survivors = saved.survivors.filter((m) => !wanted || m.file === wanted);
  const sources = new Map<string, string>();
  for (const m of survivors) {
    if (sources.has(m.file)) continue;
    const text = await readFile(join(root, m.file), "utf8").catch(() => undefined);
    if (text === undefined || createHash("sha1").update(text).digest("hex") !== m.sourceHash) {
      throw new TriplineError(`${m.file} changed since the last survey. Run \`tripline survey\` again.`);
    }
    sources.set(m.file, text);
  }
  const files = (await listProjectFiles(root)).filter((f) => f !== testFile);
  const tmp = await makeTempRoot();
  const pool = await WorkspacePool.create(config.concurrency, () => Workspace.create(root, files, config.linkDirs, tmp));
  try {
    await Promise.all(pool.all.map((ws) => ws.write(testFile, content)));
    const command = withFile(config.testFileCommand, testFile);
    const timeout = config.testTimeoutMs ?? 60_000;
    let passedRuns = 0;
    let failureOutput: string | undefined;
    await pool.use(async (ws) => {
      for (let i = 0; i < config.stability; i++) {
        const r = await runCommand(command, ws.dir, timeout);
        if (r.exitCode === 0 && !r.timedOut) passedRuns++;
        else {
          failureOutput ??= r.output.trim().split("\n").slice(-40).join("\n");
          if (passedRuns === 0) break;
        }
      }
    });
    if (passedRuns !== config.stability) {
      return { testFile, passedRuns, stability: config.stability, failureOutput, killed: [], alive: survivors };
    }
    const outcomes = await runMutants(survivors, sources, pool, () => command, timeout);
    return {
      testFile,
      passedRuns,
      stability: config.stability,
      killed: outcomes.filter((o) => isDetected(o.status)).map((o) => o.mutant),
      alive: outcomes.filter((o) => !isDetected(o.status)).map((o) => o.mutant),
    };
  } finally {
    await pool.dispose();
    await rm(tmp, { recursive: true, force: true });
  }
}
