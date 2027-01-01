import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { AgentSdkRunner, ClaudeCliRunner, type AgentRunner } from "@tripline/agent";
import { generateMutants, isMutatableFile, parseUnifiedDiff, type LineRange, type Mutant } from "@tripline/mutate";
import { loadConfig, testFileFor, type TriplineConfig } from "./config.js";
import { TriplineError } from "./errors.js";
import { runCommand } from "./exec.js";
import { changedLines, listProjectFiles } from "./files.js";
import { matchesAny } from "./glob.js";
import { hardenFile, type AttemptRecord, type FileResult } from "./harden.js";
import { isDetected, runMutants, type MutantOutcome } from "./survey.js";
import { makeTempRoot, Workspace, WorkspacePool } from "./workspace.js";

export type RunEvent =
  | { type: "phase"; phase: "scan" | "baseline" | "survey" | "harden" | "final-check" | "write"; message: string }
  | { type: "survey-progress"; done: number; total: number; outcome: MutantOutcome }
  | { type: "file-start"; file: string; survivors: number }
  | { type: "attempt"; file: string; record: AttemptRecord; totalSurvivors: number }
  | { type: "file-done"; result: FileResult };

export interface Scope {
  /** Only files under these paths (files or directories). */
  paths?: string[];
  /** Only lines changed since this git ref, plus uncommitted and untracked work. */
  since?: string;
}

export interface RunOptions {
  root: string;
  scope?: Scope;
  config?: Partial<TriplineConfig>;
  /** Override the agent (tests, demo, custom integrations). */
  runner?: AgentRunner;
  /** Stop after mutation testing; don't call any agent. */
  surveyOnly?: boolean;
  /** Report what would be written without touching the project. */
  dryRun?: boolean;
  /** Most mutants to test, after scoping. */
  maxMutants?: number;
  onEvent?: (e: RunEvent) => void;
}

export interface SurveyResult {
  mutants: number;
  killed: number;
  survived: number;
  timedOut: number;
  /** Mutants in scope that `maxMutants` left out. */
  skipped: number;
  outcomes: MutantOutcome[];
}

export interface RunReport {
  tool: "tripline";
  version: string;
  root: string;
  startedAt: string;
  durationMs: number;
  scope: Scope;
  runner: string;
  testCommand: string;
  testFileCommand: string;
  sourceFiles: number;
  survey: Omit<SurveyResult, "outcomes">;
  files: FileResult[];
  /** Test files tripline wrote (or would write, in a dry run). */
  written: string[];
  dryRun: boolean;
  finalCheck: { ran: boolean; passed: boolean; output?: string };
  totals: {
    mutants: number;
    detectedBefore: number;
    detectedAfter: number;
    scoreBefore: number;
    scoreAfter: number;
    newlyCaught: number;
    claimedEquivalent: number;
    costUsd: number;
    agentTurns: number;
    discardedWrites: number;
  };
  surviving: { id: string; file: string; line: number; mutator: string; original: string; replacement: string }[];
}

export const VERSION = "0.1.0";

export function makeRunner(config: TriplineConfig): AgentRunner {
  if (config.agent.runner === "agent-sdk") return new AgentSdkRunner();
  return new ClaudeCliRunner({ bin: config.agent.claudeBin, extraArgs: config.agent.extraArgs });
}

function inScope(file: string, paths: string[] | undefined): boolean {
  if (!paths || paths.length === 0) return true;
  return paths.some((p) => p === "" || file === p || file.startsWith(`${p}/`));
}

/** A path someone typed, relative to the project with forward slashes. Empty for the project itself. */
export function toRootPath(root: string, path: string): string {
  return relative(root, resolve(root, path)).split(sep).join("/");
}

function score(detected: number, total: number): number {
  return total === 0 ? 1 : detected / total;
}

/** Find existing tests that mention the source file, to show the agent the house style. */
async function relatedTests(root: string, files: readonly string[], source: string): Promise<string[]> {
  const base = source.slice(source.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
  const candidates = files.filter((f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f) && !f.includes(".tripline."));
  const hits: string[] = [];
  for (const f of candidates) {
    if (hits.length >= 3) break;
    const text = await readFile(join(root, f), "utf8").catch(() => "");
    if (new RegExp(`['"/]${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\.[cm]?[jt]sx?)?['"]`).test(text)) hits.push(f);
  }
  return hits;
}

/**
 * Run tripline end to end: scope the project, mutation-test it, harden each file whose
 * mutants survive, check the whole suite still passes, and write the accepted tests.
 */
export async function run(options: RunOptions): Promise<RunReport> {
  const started = Date.now();
  const emit = options.onEvent ?? (() => undefined);
  const root = options.root;
  const config = await loadConfig(root, options.config);
  const scope = options.scope ?? {};

  emit({ type: "phase", phase: "scan", message: "Finding source files and generating mutants" });
  const files = await listProjectFiles(root);
  const paths = scope.paths?.map((p) => toRootPath(root, p));
  for (const p of paths ?? []) {
    if (p && !files.some((f) => f === p || f.startsWith(`${p}/`))) throw new TriplineError(`There's nothing to test at "${p}" in ${root}.`);
  }
  let changed: Map<string, LineRange[]> | undefined;
  if (scope.since) changed = parseUnifiedDiff(await changedLines(root, scope.since));

  const sourceFiles = files.filter(
    (f) =>
      isMutatableFile(f) &&
      matchesAny(f, config.include) &&
      !matchesAny(f, config.exclude) &&
      !f.includes(".tripline.") &&
      inScope(f, paths) &&
      (!changed || changed.has(f)),
  );
  const sources = new Map<string, string>();
  let mutants: Mutant[] = [];
  for (const f of sourceFiles) {
    const text = await readFile(join(root, f), "utf8");
    sources.set(f, text);
    mutants.push(...generateMutants(f, text, { lines: changed?.get(f), mutators: config.mutators }));
  }
  const inAll = mutants.length;
  if (options.maxMutants !== undefined) mutants = mutants.slice(0, options.maxMutants);

  const tmpRoot = await makeTempRoot();
  const pool = await WorkspacePool.create(config.concurrency, () => Workspace.create(root, files, config.linkDirs, tmpRoot));
  const agentWorkspaces: Workspace[] = [];

  try {
    emit({ type: "phase", phase: "baseline", message: `Running the suite once unmodified: ${config.testCommand}` });
    const baseline = await pool.use((ws) => runCommand(config.testCommand, ws.dir, config.testTimeoutMs ?? 10 * 60_000));
    if (baseline.exitCode !== 0 || baseline.timedOut) {
      throw new TriplineError(
        `The test suite fails before tripline changes anything, so mutation results would mean nothing.\nCommand: ${config.testCommand}\n\n${baseline.output.trim().split("\n").slice(-30).join("\n")}`,
      );
    }
    const testTimeoutMs = config.testTimeoutMs ?? Math.max(10_000, baseline.durationMs * 3 + 5_000);

    emit({ type: "phase", phase: "survey", message: `Mutation testing ${mutants.length} mutants in ${sources.size} file${sources.size === 1 ? "" : "s"}` });
    const outcomes = await runMutants(mutants, sources, pool, () => config.testCommand, testTimeoutMs, (done, total, outcome) =>
      emit({ type: "survey-progress", done, total, outcome }),
    );
    const survivors = outcomes.filter((o) => !isDetected(o.status)).map((o) => o.mutant);
    const survey: SurveyResult = {
      mutants: outcomes.length,
      killed: outcomes.filter((o) => o.status === "killed").length,
      survived: survivors.length,
      timedOut: outcomes.filter((o) => o.status === "timeout").length,
      skipped: inAll - outcomes.length,
      outcomes,
    };
    await saveSurvey(root, survey, sources);

    const results: FileResult[] = [];
    if (!options.surveyOnly && survivors.length > 0) {
      const runner = options.runner ?? makeRunner(config);
      emit({ type: "phase", phase: "harden", message: `Asking ${runner.name} for tests that catch ${survivors.length} surviving mutants` });
      const byFile = new Map<string, Mutant[]>();
      for (const m of survivors) byFile.set(m.file, [...(byFile.get(m.file) ?? []), m]);
      const queue = [...byFile.entries()];
      const takenBy = new Map<string, string>();
      for (const file of byFile.keys()) {
        const testFile = testFileFor(file, config.testFilePattern);
        const other = takenBy.get(testFile);
        if (other) throw new TriplineError(`The tests for ${other} and ${file} would both go to ${testFile}. Use {dir}, {name} and {ext} in testFilePattern to keep them apart.`);
        takenBy.set(testFile, file);
      }
      const workers = Math.max(1, Math.min(config.agents, queue.length));
      for (let i = 0; i < workers; i++) agentWorkspaces.push(await Workspace.create(root, files, config.linkDirs, tmpRoot));

      await Promise.all(
        agentWorkspaces.map(async (agentWorkspace) => {
          for (let next = queue.shift(); next; next = queue.shift()) {
            const [file, fileSurvivors] = next;
            const testFile = testFileFor(file, config.testFilePattern);
            emit({ type: "file-start", file, survivors: fileSurvivors.length });
            const result = await hardenFile(
              {
                config,
                runner,
                agentWorkspace,
                verifyPool: pool,
                testTimeoutMs,
                onAttempt: (f, record, totalSurvivors) => emit({ type: "attempt", file: f, record, totalSurvivors }),
              },
              {
                sourceFile: file,
                source: sources.get(file) as string,
                testFile,
                testFileExists: files.includes(testFile),
                existingTests: await relatedTests(root, files, file),
                testFileCommand: config.testFileCommand,
              },
              fileSurvivors,
              outcomes.filter((o) => o.mutant.file === file && isDetected(o.status)).map((o) => o.mutant),
            );
            // The next file in this workspace starts from a clean copy of the project.
            await agentWorkspace.restore(testFile);
            results.push(result);
            emit({ type: "file-done", result });
          }
        }),
      );
      results.sort((a, b) => a.sourceFile.localeCompare(b.sourceFile));
    }

    const accepted = results.filter((r) => r.accepted && r.testContent !== undefined);
    const finalCheck: RunReport["finalCheck"] = { ran: false, passed: true };
    if (accepted.length > 0) {
      emit({ type: "phase", phase: "final-check", message: "Running the whole suite with the new tests" });
      const check = await pool.use(async (ws) => {
        for (const r of accepted) await ws.write(r.testFile, r.testContent as string);
        try {
          return await runCommand(config.testCommand, ws.dir, Math.max(testTimeoutMs, baseline.durationMs * 5 + 30_000));
        } finally {
          for (const r of accepted) await ws.restore(r.testFile);
        }
      });
      finalCheck.ran = true;
      finalCheck.passed = check.exitCode === 0 && !check.timedOut;
      if (!finalCheck.passed) finalCheck.output = check.output.trim().split("\n").slice(-40).join("\n");
    }

    const written: string[] = [];
    if (finalCheck.passed && accepted.length > 0) {
      emit({ type: "phase", phase: "write", message: options.dryRun ? "Dry run: nothing written" : "Writing accepted tests" });
      for (const r of accepted) {
        if (!options.dryRun) {
          await mkdir(dirname(join(root, r.testFile)), { recursive: true });
          await writeFile(join(root, r.testFile), r.testContent as string);
        }
        written.push(r.testFile);
      }
    }

    const newlyCaught = finalCheck.passed ? accepted.reduce((n, r) => n + r.killed.length, 0) : 0;
    const detectedBefore = survey.killed + survey.timedOut;
    const caughtIds = new Set(finalCheck.passed ? accepted.flatMap((r) => r.killed.map((m) => m.id)) : []);
    const report: RunReport = {
      tool: "tripline",
      version: VERSION,
      root,
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      scope,
      runner: options.surveyOnly ? "none" : (options.runner ?? makeRunner(config)).name,
      testCommand: config.testCommand,
      testFileCommand: config.testFileCommand,
      sourceFiles: sources.size,
      survey: { mutants: survey.mutants, killed: survey.killed, survived: survey.survived, timedOut: survey.timedOut, skipped: survey.skipped },
      files: results,
      written,
      dryRun: !!options.dryRun,
      finalCheck,
      totals: {
        mutants: survey.mutants,
        detectedBefore,
        detectedAfter: detectedBefore + newlyCaught,
        scoreBefore: score(detectedBefore, survey.mutants),
        scoreAfter: score(detectedBefore + newlyCaught, survey.mutants),
        newlyCaught,
        claimedEquivalent: results.reduce((n, r) => n + r.remaining.filter((x) => x.claimedEquivalent !== undefined).length, 0),
        costUsd: results.reduce((n, r) => n + r.attempts.reduce((m, a) => m + (a.costUsd ?? 0), 0), 0),
        agentTurns: results.reduce((n, r) => n + r.attempts.reduce((m, a) => m + (a.turns ?? 0), 0), 0),
        discardedWrites: results.reduce((n, r) => n + r.attempts.reduce((m, a) => m + a.discarded.length, 0), 0),
      },
      surviving: survivors
        .filter((m) => !caughtIds.has(m.id))
        .map((m) => ({ id: m.id, file: m.file, line: m.line, mutator: m.mutator, original: m.original, replacement: m.replacement })),
    };
    return report;
  } finally {
    await pool.dispose();
    await Promise.all(agentWorkspaces.map((w) => w.dispose()));
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

export interface SavedSurvey {
  version: string;
  createdAt: string;
  survivors: (Mutant & { sourceHash: string })[];
}

async function saveSurvey(root: string, survey: SurveyResult, sources: ReadonlyMap<string, string>): Promise<void> {
  const hash = (s: string) => createHash("sha1").update(s).digest("hex");
  const saved: SavedSurvey = {
    version: VERSION,
    createdAt: new Date().toISOString(),
    survivors: survey.outcomes
      .filter((o) => !isDetected(o.status))
      .map((o) => ({ ...o.mutant, sourceHash: hash(sources.get(o.mutant.file) ?? "") })),
  };
  await mkdir(join(root, ".tripline"), { recursive: true });
  await writeFile(join(root, ".tripline", "survey.json"), `${JSON.stringify(saved, null, 2)}\n`);
}
