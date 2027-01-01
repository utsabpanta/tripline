import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  check,
  detectTestCommands,
  isGitRepo,
  listProjectFiles,
  loadConfig,
  makeRunner,
  renderMarkdown,
  run,
  runCommand,
  TriplineError,
  verifyTestFile,
  type RunReport,
  type RunnerName,
  type TriplineConfig,
} from "@tripline/core";
import pc from "picocolors";
import { checkExitCode, checkSummary } from "./check-format.js";
import { checkDemo, copyDemo, demoRunner } from "./demo.js";
import { progressPrinter, summary } from "./format.js";

const exec = promisify(execFile);

export interface RunFlags {
  since?: string;
  dryRun?: boolean;
  runner?: RunnerName;
  model?: string;
  attempts?: string;
  stability?: string;
  concurrency?: string;
  agents?: string;
  maxMutants?: string;
  json?: boolean;
  minScore?: string;
  cwd?: string;
}

const int = (v: string | undefined, name: string): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new TriplineError(`--${name} must be a whole number from 1, got "${v}"`);
  return n;
};

function overrides(flags: RunFlags): Partial<TriplineConfig> {
  return {
    attempts: int(flags.attempts, "attempts"),
    stability: int(flags.stability, "stability"),
    concurrency: int(flags.concurrency, "concurrency"),
    agents: int(flags.agents, "agents"),
    agent: { runner: flags.runner, model: flags.model } as TriplineConfig["agent"],
  };
}

async function saveReport(root: string, report: RunReport): Promise<string> {
  const dir = join(root, ".tripline");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(dir, "report.md"), renderMarkdown(report));
  const rel = relative(process.cwd(), join(dir, "report.md"));
  return rel && !rel.startsWith("..") ? rel : join(dir, "report.md");
}

function percent(minScore: string): number {
  const min = Number(minScore);
  if (!minScore.trim() || !(min >= 0 && min <= 100)) throw new TriplineError(`--min-score must be a percentage from 0 to 100, got "${minScore}"`);
  return min;
}

/** Exit code for CI: 1 if the final check failed or the score is under `--min-score`. */
function exitCode(report: RunReport, minScore: string | undefined): number {
  if (report.finalCheck.ran && !report.finalCheck.passed) return 1;
  if (minScore !== undefined) {
    const min = percent(minScore);
    if (report.totals.mutants > 0 && report.totals.scoreAfter * 100 < min) {
      process.stderr.write(pc.red(`\nMutation score ${Math.round(report.totals.scoreAfter * 100)}% is under --min-score ${min}%.\n`));
      return 1;
    }
  }
  return 0;
}

async function execute(paths: string[], flags: RunFlags, surveyOnly: boolean): Promise<number> {
  const root = resolve(flags.cwd ?? ".");
  if (flags.minScore !== undefined) percent(flags.minScore);
  const printer = progressPrinter();
  const report = await run({
    root,
    scope: { paths: paths.length ? paths : undefined, since: flags.since },
    config: overrides(flags),
    surveyOnly,
    dryRun: flags.dryRun,
    maxMutants: int(flags.maxMutants, "max-mutants"),
    onEvent: flags.json ? undefined : (e) => printer.event(e),
  });
  printer.done();
  const reportPath = await saveReport(root, report);
  if (flags.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${summary(report, reportPath)}\n`);
  return exitCode(report, flags.minScore);
}

export const runCommandAction = (paths: string[], flags: RunFlags) => execute(paths, flags, false);
export const surveyCommandAction = (paths: string[], flags: RunFlags) => execute(paths, flags, true);

export async function checkCommandAction(flags: Pick<RunFlags, "since" | "maxMutants" | "concurrency" | "cwd" | "json">): Promise<number> {
  const printer = progressPrinter();
  const report = await check({
    root: resolve(flags.cwd ?? "."),
    since: flags.since,
    config: overrides(flags),
    maxMutants: int(flags.maxMutants, "max-mutants"),
    onEvent: flags.json ? undefined : (e) => printer.event(e),
  });
  printer.done();
  process.stdout.write(`${flags.json ? JSON.stringify(report, null, 2) : checkSummary(report)}\n`);
  return checkExitCode(report);
}

export async function verifyCommandAction(testFile: string, flags: { source?: string; cwd?: string; json?: boolean }): Promise<number> {
  const root = resolve(flags.cwd ?? ".");
  const result = await verifyTestFile(root, testFile, { source: flags.source });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const lines: string[] = [];
    if (result.passedRuns < result.stability) {
      lines.push(pc.red(`✗ ${testFile} passed ${result.passedRuns} of ${result.stability} runs against the unmodified code. It must pass every time.`));
      if (result.failureOutput) lines.push(pc.dim(result.failureOutput));
    } else {
      lines.push(pc.green(`✓ ${testFile} passes on the unmodified code (${result.stability} runs)`));
      lines.push(`  catches ${result.killed.length} of ${result.killed.length + result.alive.length} surviving mutants`);
      for (const m of result.alive) lines.push(`  ${pc.yellow("still survives")} ${m.id}  ${m.file}:${m.line}  ${m.original} → ${m.replacement}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  }
  return result.passedRuns < result.stability ? 1 : 0;
}

export async function doctorAction(flags: { live?: boolean; cwd?: string }): Promise<number> {
  const root = resolve(flags.cwd ?? ".");
  let failed = false;
  const ok = (s: string) => process.stdout.write(`${pc.green("✓")} ${s}\n`);
  const bad = (s: string, hint?: string) => {
    failed = true;
    process.stdout.write(`${pc.red("✗")} ${s}\n${hint ? `  ${pc.dim(hint)}\n` : ""}`);
  };

  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 18)) ok(`Node ${process.versions.node}`);
  else bad(`Node ${process.versions.node}`, "tripline needs Node 22.18 or newer.");

  if (await isGitRepo(root)) ok("git repository (needed for --since)");
  else process.stdout.write(`${pc.yellow("·")} not a git repository; --since won't work, everything else will\n`);

  const config = await loadConfig(root);
  const bin = config.agent.claudeBin ?? "claude";
  try {
    const { stdout } = await exec(bin, ["--version"], { timeout: 20_000 });
    ok(`Claude Code ${stdout.trim()}`);
  } catch {
    process.stdout.write(`${pc.yellow("·")} Claude Code not found (${bin}). You only need it for tripline run\n`);
  }

  process.stdout.write(`${pc.dim(`  running ${config.testCommand} ...`)}\n`);
  const tests = await runCommand(config.testCommand, root, config.testTimeoutMs ?? 10 * 60_000);
  if (tests.exitCode === 0 && !tests.timedOut) ok(`test suite passes (${(tests.durationMs / 1000).toFixed(1)}s): ${config.testCommand}`);
  else bad(`test suite does not pass: ${config.testCommand}`, "Set testCommand in tripline.config.json, or fix the failing tests first.");

  if (flags.live) {
    const runner = makeRunner(config);
    const result = await runner.run({
      prompt: "Reply with the single word OK. Do not use any tools.",
      cwd: root,
      allowedWrites: [],
      allowedCommands: [],
      maxTurns: 1,
      timeoutMs: 120_000,
    });
    if (result.ok) ok(`${runner.name} answered with your current Claude Code login${result.costUsd ? ` (~$${result.costUsd.toFixed(4)} API-equivalent)` : ""}`);
    else bad(`${runner.name} call failed: ${result.error ?? "unknown error"}`, "Run `claude` once interactively to check you are signed in.");
  }
  return failed ? 1 : 0;
}

export async function initAction(flags: { cwd?: string }): Promise<number> {
  const root = resolve(flags.cwd ?? ".");
  const configPath = join(root, "tripline.config.json");
  let pkg: Parameters<typeof detectTestCommands>[0] = null;
  try {
    pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  } catch {
    // no package.json
  }
  try {
    await readFile(configPath);
    process.stdout.write(`${pc.yellow("·")} tripline.config.json already exists\n`);
  } catch {
    const detected = detectTestCommands(pkg);
    const hasSrc = (await listProjectFiles(root)).some((f) => f.startsWith("src/"));
    const config = { ...detected, ...(hasSrc ? { include: ["src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"] } : {}) };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    process.stdout.write(`${pc.green("✓")} wrote tripline.config.json (tests: ${detected.testCommand})\n`);
  }
  const ignorePath = join(root, ".gitignore");
  let ignore = "";
  try {
    ignore = await readFile(ignorePath, "utf8");
  } catch {
    // none yet
  }
  if (!/^\.tripline\/?$/m.test(ignore)) {
    await writeFile(ignorePath, `${ignore}${ignore && !ignore.endsWith("\n") ? "\n" : ""}.tripline/\n`);
    process.stdout.write(`${pc.green("✓")} added .tripline/ to .gitignore\n`);
  }
  process.stdout.write(`\nNext: ${pc.bold("tripline doctor")}, then ${pc.bold("tripline survey")} to see what your tests miss.\n`);
  return 0;
}

export async function demoAction(flags: { live?: boolean; check?: boolean; json?: boolean }): Promise<number> {
  const root = await copyDemo();
  const printer = progressPrinter();
  if (!flags.json) {
    process.stderr.write(
      `${pc.bold("tripline demo")}  ${pc.dim(`a copy of examples/checkout in ${root}`)}\n` +
        pc.dim(
          flags.live
            ? "Using your Claude Code login to write the tests.\n\n"
            : "Offline: a scripted agent plays Claude's part. Mutation testing and every check are real. Add --live to use Claude Code.\n\n",
        ),
    );
  }
  const report = await run({
    root,
    runner: flags.live ? undefined : demoRunner(),
    onEvent: flags.json ? undefined : (e) => printer.event(e),
  });
  printer.done();
  const reportPath = await saveReport(root, report);
  if (flags.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    process.stdout.write(`${summary(report, reportPath)}\n`);
    const written = report.written[0];
    if (written) process.stdout.write(pc.dim(`New test: ${join(root, written)}\n`));
  }
  if (flags.check && !flags.live) {
    const problems = checkDemo(report);
    if (problems.length) {
      process.stderr.write(`${pc.red("demo check failed:")}\n${problems.map((p) => `  - ${p}`).join("\n")}\n`);
      return 1;
    }
    process.stderr.write(`${pc.green("demo check passed")}\n`);
  }
  return 0;
}

