import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import {
  ALL_MUTATORS,
  applyMutant,
  describeMutant,
  findTest,
  generateMutants,
  hasDisabledCode,
  importedNames,
  isMutatableFile,
  parseUnifiedDiff,
  relativeImports,
  type Mutant,
} from "@tripline/mutate";
import { loadConfig, type TriplineConfig } from "./config.js";
import { TriplineError } from "./errors.js";
import { changedLines, isGitRepo, listProjectFiles } from "./files.js";
import { matchesAny } from "./glob.js";
import { findRenamed, judgeNewTests, lostBy, type Caught } from "./judge.js";
import { testRunnerFor, type TestResult, type TestRun, type TestRunner } from "./test-runner.js";
import { addAbove, linkDependencies, makeTempRoot, Workspace } from "./workspace.js";

const exec = promisify(execFile);

export type CheckEvent = { type: "phase"; phase: "baseline" | "survey"; message: string } | { type: "survey-progress"; done: number; total: number };

export interface CheckOptions {
  root: string;
  /** What the work branched from. Defaults to `origin/main`, or `main` without a remote. */
  since?: string;
  config?: Partial<TriplineConfig>;
  /** Most mutants to try, those on changed lines first. Defaults to 200. */
  maxMutants?: number;
  onEvent?: (e: CheckEvent) => void;
}

export interface TestRef {
  file: string;
  /** Suite names and title, joined with " > ". */
  name: string;
  line?: number;
}

/** `for` says who can settle it. An agent can fix a useless test. Only a person knows what was wanted. */
export type CheckFinding =
  | { for: "agent"; kind: "failing"; test: TestRef; message: string }
  | { for: "agent"; kind: "proves-nothing"; test: TestRef; passedBefore: boolean }
  | { for: "agent"; kind: "already-covered" | "repeats"; test: TestRef; by: TestRef[] }
  | { for: "agent"; kind: "weakened"; test: TestRef; removed: boolean; missed: string[] }
  | { for: "person"; kind: "expectation-changed"; test: TestRef; message: string; removed: boolean }
  | { for: "person"; kind: "old-tests-cannot-run"; test: TestRef; message: string }
  | { for: "person"; kind: "not-judged"; test: TestRef; removed: boolean }
  | { for: "person"; kind: "asked-to-keep"; test: TestRef; reason: string };

export interface EarnedTest {
  test: TestRef;
  /** How many mutants only this test catches, and one of them. No example when it is the change being undone. */
  count: number;
  example?: string;
  /** An existing test that already catches at least half of the same mutants. */
  near?: TestRef;
}

/**
 * A new test that caught nothing of its own, where that isn't enough to call it useless: some
 * mutants weren't tried, some hung or broke the file, or the test may be one row of a table.
 */
export interface UndecidedTest {
  test: TestRef;
  because: "mutants-skipped" | "mutants-unclear" | "named-at-run-time";
}

export interface CheckReport {
  /** The commit the change is compared with. */
  base: string;
  findings: CheckFinding[];
  /** New tests worth having. */
  earned: EarnedTest[];
  undecided: UndecidedTest[];
  /** Existing tests that were changed, fail without the change and pass with it. */
  updated: TestRef[];
  /** Mutants on changed lines that no test importing that code caught. */
  uncaught: string[];
  newTests: number;
  /** Test files in the change, new, edited or deleted. */
  changedTestFiles: number;
  mutants: { tried: number; skipped: number; timedOut: number };
}

const UNDONE = "the change undone";
type TestId = Pick<TestResult, "file" | "path" | "nth">;
const key = (t: TestId) => `${t.file}\0${t.path.join(" > ")}\0${t.nth}`;
const title = (t: TestId) => `${t.path.join(" > ")}\0${t.nth}`;

/** `a.test.ts` → `a.tripline-before.test.ts`, which the same runner settings still match. */
function copyName(file: string): string {
  const ext = extname(file);
  const named = file.replace(/([._-])((?:test|spec)\.[^./]+)$/, "$1tripline-before.$2");
  return named === file ? `${file.slice(0, -ext.length)}.tripline-before${ext}` : named;
}

/** Where Vitest and Node keep a test file's snapshots. */
const snapshotsOf = (file: string) => [join(dirname(file), "__snapshots__", `${basename(file)}.snap`), `${file}.snapshot`];

/** The useful line of a failure: what was compared, without the stack. */
function brief(message = ""): string {
  const lines = message.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("at "));
  return (lines.find((l) => / !== | != /.test(l)) ?? lines.slice(0, 2).join(" ")).slice(0, 200);
}

/** Reorders a list so that any first part of it is spread over the whole. */
function spread<T>(items: readonly T[]): T[] {
  const order = new Set<number>();
  for (let step = 2 ** Math.ceil(Math.log2(Math.max(1, items.length))); step >= 1; step /= 2) {
    for (let i = 0; i < items.length; i += step) order.add(i);
  }
  return [...order].map((i) => items[i] as T);
}

/** Runs a job per item, one at a time in each workspace. After a failure nothing new starts, and it waits for what is running. */
async function inEach<T>(items: readonly T[], spaces: readonly Workspace[], job: (item: T, ws: Workspace) => Promise<void>): Promise<void> {
  const queue = [...items];
  const results = await Promise.allSettled(
    spaces.map(async (ws) => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        await job(item, ws).catch((err: unknown) => {
          queue.length = 0;
          throw err;
        });
      }
    }),
  );
  for (const r of results) if (r.status === "rejected") throw r.reason;
}

async function git(root: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const { stdout } = await exec("git", args, { cwd: root, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });
  return stdout;
}
const names = (out: string) => out.split("\0").filter(Boolean);

async function findBase(root: string, since: string | undefined): Promise<string> {
  if (!(await isGitRepo(root))) throw new TriplineError("check compares two versions of the tests, so it needs a git repository.");
  for (const ref of since ? [since] : ["origin/main", "main"]) {
    const base = await git(root, ["merge-base", ref, "HEAD"]).catch(() => undefined);
    if (base) return base.trim();
  }
  throw new TriplineError(since ? `git can't compare this branch with "${since}".` : "There's no origin/main or main to compare with. Name the branch with --since.");
}

/** The project as it was at a commit, with its links and file modes, through an index of its own. */
async function checkOut(root: string, commit: string, linkDirs: readonly string[], temp: string): Promise<string> {
  const top = await mkdtemp(join(temp, "before-"));
  const env = { GIT_INDEX_FILE: join(temp, "before.index") };
  const prefix = (await git(root, ["rev-parse", "--show-prefix"])).trim();
  const repo = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
  await git(repo, ["read-tree", commit], env);
  await git(repo, ["checkout-index", "--all", "--force", `--prefix=${top}/`], env);
  const dir = join(top, prefix);
  await addAbove(root, prefix.replace(/\/$/, ""), top);
  if (existsSync(dir)) await linkDependencies(root, dir, names(await git(root, ["ls-tree", "-r", "-z", "--name-only", commit])), linkDirs);
  return dir;
}

/** Which files a file reaches through relative imports, and whether it may also run code no mutant can go into. */
class Graph {
  private readonly direct = new Map<string, string[]>();
  private readonly opaque = new Set<string>();

  /** `hidden` says that about one file and the names it imports. */
  constructor(files: ReadonlyMap<string, string>, hidden: (file: string, text: string, names: readonly string[]) => boolean) {
    const known = new Set(files.keys());
    for (const [file, text] of files) {
      if (!isMutatableFile(file)) continue;
      this.direct.set(file, relativeImports(file, text, known));
      if (hidden(file, text, importedNames(text))) this.opaque.add(file);
    }
  }

  imports = (file: string): readonly string[] => this.direct.get(file) ?? [];

  /** The file itself and everything behind it, nearest first. */
  reach(file: string): Set<string> {
    const seen = new Set([file]);
    for (const f of seen) for (const next of this.imports(f)) seen.add(next);
    return seen;
  }

  isOpaque = (file: string) => [...this.reach(file)].some((f) => this.opaque.has(f));
}

/**
 * Judge the tests in a change. Old versions of changed tests run against the new code, to find
 * edited expectations. Then mutants go in one at a time, and each test is judged by what only it catches.
 */
export async function check(options: CheckOptions): Promise<CheckReport> {
  const root = await realpath(options.root);
  const base = await findBase(root, options.since);
  const config = await loadConfig(root, options.config);
  const temp = await realpath(await makeTempRoot());
  try {
    const runner = testRunnerFor(root, config, temp);
    if (!runner) {
      throw new TriplineError(`check reads results test by test, which works for \`node --test\` and Vitest. This project runs a test file with: ${config.testFileCommand}`);
    }
    return await judge(root, base, config, runner, temp, options);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function judge(root: string, base: string, config: TriplineConfig, runner: TestRunner, temp: string, options: CheckOptions): Promise<CheckReport> {
  const emit = options.onEvent ?? (() => undefined);

  // The project now and then. Only code is read. The rest is copied as it is.
  const nowFiles = (await listProjectFiles(root)).filter((f) => existsSync(join(root, f)));
  const thenFiles = names(await git(root, ["ls-tree", "-r", "-z", "--name-only", base]));
  const beforeDir = await checkOut(root, base, config.linkDirs, temp);
  const read = async (dir: string, files: readonly string[]) => {
    const code = files.filter((f) => isMutatableFile(f) && existsSync(join(dir, f)) && statSync(join(dir, f)).isFile());
    return new Map(await Promise.all(code.map(async (f) => [f, await readFile(join(dir, f), "utf8")] as const)));
  };
  const now = await read(root, nowFiles);
  const then = await read(beforeDir, thenFiles);

  const isTest = (f: string, text = "") =>
    /[._-](test|spec)\.[^./]+$/.test(f) ||
    /(^|\/)__tests__\//.test(f) ||
    // Node also runs test/*.js and test-*.js by default. Those that are tests import its test module.
    (runner.name === "node" && /(^|\/)(tests?\/.*|test-[^/]*|test\.[^/]*)$/.test(f) && /["']node:test["']/.test(text));
  const isSource = (f: string) => isMutatableFile(f) && !isTest(f, now.get(f) ?? then.get(f)) && matchesAny(f, config.include) && !matchesAny(f, config.exclude);

  const existedThen = new Set(thenFiles);
  const touched = names(await git(root, ["diff", "--name-only", "--no-renames", "--relative", "-z", base, "--"]));
  const changed = new Set([...touched, ...nowFiles.filter((f) => !existedThen.has(f))]);
  const testsNow = [...now].filter(([f, text]) => isTest(f, text)).map(([f]) => f);
  const testsThen = [...then].filter(([f, text]) => isTest(f, text)).map(([f]) => f);
  const source = [...changed].filter(isSource);
  const changedTests = [...new Set([...testsNow, ...testsThen])].filter((f) => [f, ...snapshotsOf(f)].some((x) => changed.has(x)));

  const report: CheckReport = {
    base,
    findings: [],
    earned: [],
    undecided: [],
    updated: [],
    uncaught: [],
    newTests: 0,
    changedTestFiles: changedTests.length,
    mutants: { tried: 0, skipped: 0, timedOut: 0 },
  };
  if (source.length === 0 && changedTests.length === 0) return report;

  // Old versions of changed tests, with their snapshots, sit beside the new ones in every workspace.
  const copies = new Map(changedTests.filter((f) => then.has(f)).map((f) => [copyName(f), f] as const));
  const spaces: Workspace[] = [];
  for (let i = 0; i < config.concurrency; i++) {
    const ws = await Workspace.create(root, nowFiles, config.linkDirs, temp);
    spaces.push(ws);
    for (const [copy, original] of copies) {
      await ws.write(copy, then.get(original) as string);
      for (const [j, snapshot] of snapshotsOf(original).entries()) {
        if (existsSync(join(beforeDir, snapshot))) await ws.write(snapshotsOf(copy)[j] as string, await readFile(join(beforeDir, snapshot)));
      }
    }
  }
  const main = spaces[0] as Workspace;

  // --- The tests as they were, as they are, and the old ones on the new code.

  emit({ type: "phase", phase: "baseline", message: "Running the tests as they were and as they are" });
  const limit = config.testTimeoutMs ?? 10 * 60_000;
  const baseline = async (dir: string, files: readonly string[]) => {
    const run = await runner.run(dir, files, limit);
    if (run.timedOut) throw new TriplineError(`The tests didn't finish in ${Math.round(limit / 1000)}s.`);
    return run;
  };
  const old = await baseline(beforeDir, testsThen);
  const first = await baseline(main.dir, testsNow);
  const second = await baseline(main.dir, testsNow);
  if (testsThen.length && ![...old.results, ...second.results].some((t) => t.status === "pass")) {
    const why = [...second.broken, ...old.broken][0];
    throw new TriplineError(`No test passes, before the change or after it, so there's nothing to compare. tripline ran them with: ${config.testFileCommand}${why ? `\n${why[0]}: ${brief(why[1])}` : ""}`);
  }
  const onNew = await baseline(main.dir, [...copies.keys()]);

  // A mutant that hangs costs the whole time limit, so each set of files gets its own, from a run without mutants.
  const limits = new Map<string, Promise<number>>();
  const limitFor = (dir: string, files: readonly string[]): Promise<number> => {
    if (config.testTimeoutMs || !files.length) return Promise.resolve(limit);
    const id = files.join("\0");
    const measure = async () => {
      const started = Date.now();
      await runner.run(dir, files, limit);
      return (Date.now() - started) * 3 + 5000;
    };
    if (!limits.has(id)) limits.set(id, measure());
    return limits.get(id) as Promise<number>;
  };

  const ref = (t: TestId, text = now.get(t.file)): TestRef => {
    const line = text === undefined ? undefined : findTest(t.file, text, t.path.at(-1) ?? "", t.nth)?.line;
    return { file: t.file, name: t.path.join(" > "), line };
  };
  const wholeFile = (file: string): TestRef => ({ file, name: "the whole file" });
  const outcomes = (run: TestRun) => new Map(run.results.map((t) => [key(t), t.status] as const));
  const thenOutcome = outcomes(old);

  // Nothing that fails or flickers can be judged. What failed before isn't this change's problem, unless it touched that file.
  const mine = new Set(changedTests);
  const red = new Set<string>();
  for (const run of [first, second]) {
    for (const t of run.results) {
      if (t.status !== "fail" || red.has(key(t))) continue;
      red.add(key(t));
      if (mine.has(t.file) || thenOutcome.get(key(t)) !== "fail") report.findings.push({ for: "agent", kind: "failing", test: ref(t), message: brief(t.message) });
    }
  }
  for (const [file, message] of second.broken) {
    if (mine.has(file) || !old.broken.has(file)) report.findings.push({ for: "agent", kind: "failing", test: wholeFile(file), message: brief(message) });
  }
  for (const file of second.missing) {
    if (mine.has(file) || !old.missing.includes(file)) report.findings.push({ for: "agent", kind: "failing", test: wholeFile(file), message: "the test runner never ran it" });
  }
  const suite = second.results.filter((t) => t.status === "pass" && !red.has(key(t)) && !second.broken.has(t.file));
  const passesNow = new Set(suite.map(key));
  const titlesNow = new Set(suite.map(title));

  // A test that used to pass and fails on the new code is a promise the change breaks.
  interface OldVersion {
    result: TestResult;
    original: TestId;
    /** No test of that name in the file any more. */
    removed: boolean;
  }
  const oldVersions: OldVersion[] = onNew.results.flatMap((result) => {
    const original = { ...result, file: copies.get(result.file) as string };
    return thenOutcome.get(key(original)) === "pass" ? [{ result, original, removed: !passesNow.has(key(original)) }] : [];
  });
  const refOld = ({ original, removed }: OldVersion) => ref(original, removed ? then.get(original.file) : undefined);
  for (const v of oldVersions) {
    if (v.result.status === "fail") report.findings.push({ for: "person", kind: "expectation-changed", test: refOld(v), message: brief(v.result.message), removed: v.removed });
  }
  for (const [copy, file] of copies) {
    const message = onNew.broken.get(copy) ?? (onNew.missing.includes(copy) ? "the test runner never ran it" : undefined);
    if (message !== undefined && !old.broken.has(file)) report.findings.push({ for: "person", kind: "old-tests-cannot-run", test: wholeFile(file), message: brief(message) });
  }
  const stillPass = oldVersions.filter((v) => v.result.status === "pass");
  // Moved to another file under the same name is not gone.
  const gone = stillPass.filter((v) => v.removed && !titlesNow.has(title(v.original)));
  // If the code moved too, its old version can't even load, but the names still match.
  const movedTitles = new Set(
    [...oldVersions.filter((v) => v.removed).map((v) => v.original), ...old.results.filter((t) => t.status === "pass" && !now.has(t.file))].map(title),
  );
  const isNew = (t: TestResult) => !thenOutcome.has(key(t)) && !movedTitles.has(title(t));

  // --- Which code is behind the tests in this change?

  const texts = new Map([...now, ...[...copies].map(([copy, original]) => [copy, then.get(original) as string] as const)]);
  const packages = new Set<string>();
  for (const f of nowFiles.filter((f) => basename(f) === "package.json")) {
    const name = await readFile(join(root, f), "utf8").then((text) => (JSON.parse(text) as { name?: string }).name).catch(() => undefined);
    if (name) packages.add(name);
  }
  /** A package from outside the project. Any other name that isn't a path may be an alias for code inside it. */
  const isInstalled = (name: string) => {
    const pkg = name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/");
    if (packages.has(pkg)) return false;
    for (let dir = root; ; dir = dirname(dir)) {
      if (existsSync(join(dir, "node_modules", pkg))) return true;
      if (dir === dirname(dir)) return false;
    }
  };
  const graph = new Graph(texts, (file, text, imports) => {
    const isOwn = isTest(file, text) || copies.has(file) || /(^|\/)(tests?|__tests__|__mocks__|e2e|fixtures)\//.test(file);
    if (!isOwn && (!isSource(file) || hasDisabledCode(text))) return true;
    return imports.some((name) => {
      if (/^(node:)?(child_process|cluster|worker_threads)$/.test(name) || /\.(vue|svelte|astro|mdx|wasm)$/.test(name)) return true;
      return !name.startsWith(".") && !isBuiltin(name) && !isInstalled(name);
    });
  });
  const reach = new Map([...testsNow, ...copies.keys()].map((f) => [f, graph.reach(f)] as const));

  // Nearest to the change first, so that a limit cuts off the least likely mutants.
  const near: string[][] = [source.filter((f) => now.has(f)), [], []];
  for (const f of [...changedTests, ...copies.keys()]) {
    for (const behind of reach.get(f) ?? []) near[graph.imports(f).includes(behind) ? 1 : 2]?.push(behind);
  }
  const ranges = parseUnifiedDiff(await changedLines(root, base));
  const onChangedLine = (m: Mutant) => changed.has(m.file) && (ranges.get(m.file) ?? []).some((r) => m.line <= r.end && m.endLine >= r.start);
  const seenFiles = new Set<string>();
  const ranked = near.flatMap((files) => {
    const fresh = [...new Set(files)].filter((f) => isSource(f) && now.has(f) && !seenFiles.has(f)).sort();
    fresh.forEach((f) => seenFiles.add(f));
    const found = fresh.flatMap((f) => generateMutants(f, now.get(f) as string, { mutators: config.mutators ?? ALL_MUTATORS }));
    return [...found.filter(onChangedLine), ...spread(found.filter((m) => !onChangedLine(m)))];
  });
  const mutants = ranked.slice(0, options.maxMutants ?? 200);
  const skippedFiles = new Set(ranked.slice(mutants.length).map((m) => m.file));
  report.mutants = { tried: mutants.length, skipped: ranked.length - mutants.length, timedOut: 0 };
  const mutatedFiles = new Set(mutants.map((m) => m.file));
  const reachesMutants = (f: string) => [...(reach.get(f) ?? [])].some((x) => mutatedFiles.has(x));

  // --- Which test catches which mutant?

  const catches = new Map([...suite, ...stillPass.map((v) => v.result)].map((t) => [key(t), new Set<string>()] as const));
  /** Mutants that may or may not be caught by a test: it hung, or never got to run. */
  const unsure = new Map<string, Set<string>>();
  /** Mutants that kept a whole test file from loading, which says nothing about one test in it. */
  const unloaded = new Set<string>();
  const passedUndone = new Set<string>();
  /** Mutants the tests from before this change catch, though not by a plain failure. */
  const caughtBefore = new Set<string>();
  const existing = new Set(suite.filter((t) => !isNew(t)).map(key));
  const suiteIn = new Map<string, TestResult[]>();
  for (const t of suite) suiteIn.set(t.file, [...(suiteIn.get(t.file) ?? []), t]);

  const record = (id: string, run: TestRun, files: readonly string[]) => {
    const seen = outcomes(run);
    for (const t of files.flatMap((f) => suiteIn.get(f) ?? [])) {
      const status = seen.get(key(t));
      if (status === "fail") catches.get(key(t))?.add(id);
      else if (status === "pass" && !run.broken.has(t.file)) {
        if (id === UNDONE) passedUndone.add(key(t));
      } else {
        if (status === undefined && run.broken.has(t.file)) {
          // Without the change, a new file often can't import what it tests. That proves nothing either way.
          if (id === UNDONE) continue;
          unloaded.add(`${t.file}\0${id}`);
        }
        if (existing.has(key(t)) && !run.timedOut && id !== UNDONE) caughtBefore.add(id);
        unsure.set(key(t), (unsure.get(key(t)) ?? new Set()).add(id));
      }
    }
  };
  const loads = testsNow.filter((f) => suiteIn.has(f));
  // A changed test that imports no mutated code may still run it, through a command line say.
  const blind = new Set(changedTests.filter((f) => suiteIn.has(f) && !reachesMutants(f)));
  const copyFiles = [...copies.keys()].filter((f) => !onNew.broken.has(f));
  const goneIn = new Set(gone.map((v) => v.result.file));
  const withMutant = async (ws: Workspace, m: Mutant, files: readonly string[], run: (mutantLimit: number) => Promise<void>) => {
    const mutantLimit = await limitFor(ws.dir, files);
    await ws.write(m.file, applyMutant(now.get(m.file) as string, m));
    await run(mutantLimit);
    await ws.restore(m.file);
  };

  if (mutants.length) emit({ type: "phase", phase: "survey", message: `Trying ${mutants.length} mutant${mutants.length === 1 ? "" : "s"} to see which test catches which` });
  let done = 0;
  await inEach(mutants, spaces, (m, ws) => {
    const files = loads.filter((f) => blind.has(f) || reach.get(f)?.has(m.file));
    return withMutant(ws, m, files, async (mutantLimit) => {
      const run = await runner.run(ws.dir, files, mutantLimit);
      record(m.id, run, files);
      const caught = run.results.some((t) => t.status === "fail" && passesNow.has(key(t)));

      if (run.timedOut) {
        report.mutants.timedOut++;
        // Somebody noticed. If the tests from before this change also hang, it wasn't a new one.
        const before = [...files.filter((f) => !changedTests.includes(f)), ...copyFiles.filter((f) => reach.get(f)?.has(m.file))];
        const again = await runner.run(ws.dir, before, mutantLimit);
        if (again.timedOut || again.broken.size || again.results.some((t) => t.status === "fail" && (catches.has(key(t)) || passesNow.has(key(t))))) caughtBefore.add(m.id);
      } else {
        // Old versions only matter where the suite now misses something, or to recognize a renamed test.
        const ask = copyFiles.filter((f) => (!caught || goneIn.has(f)) && (reach.get(f)?.has(m.file) || !reachesMutants(f)));
        const before = await runner.run(ws.dir, ask, mutantLimit);
        for (const t of before.results) if (t.status === "fail") catches.get(key(t))?.add(m.id);
      }
      emit({ type: "survey-progress", done: ++done, total: mutants.length });
    });
  });

  // The whole change undone is one more mutant, and the one that matters most.
  if (source.length) {
    const mutantLimit = await limitFor(main.dir, loads);
    for (const f of source) await (then.has(f) ? main.write(f, then.get(f) as string) : rm(main.path(f), { force: true }));
    record(UNDONE, await runner.run(main.dir, loads, mutantLimit), loads);
    for (const f of source) await main.restore(f);
  }

  // --- What is each test worth?

  const named = new Map(suite.map((t) => [key(t), t] as const));
  const refTo = (id: string) => ref(named.get(id) as TestResult);
  const caughtBy = (t: TestId): Caught => ({ id: key(t), caught: catches.get(key(t)) ?? new Set() });
  const byId = new Map(mutants.map((m) => [m.id, m] as const));
  const describe = (ids: Iterable<string>) => [...ids].flatMap((id) => byId.get(id) ?? []).map((m) => describeMutant(now.get(m.file) as string, m));

  const renamed = findRenamed(suite.filter(isNew).map(caughtBy), gone.map((v) => caughtBy(v.result)));
  const added = suite.filter((t) => isNew(t) && !renamed.has(key(t)));
  const kept = suite.filter((t) => !isNew(t) || renamed.has(key(t)));
  report.newTests = added.length;
  const before = kept.map(caughtBy);
  const beforeCatches = new Set([...caughtBefore, ...before.flatMap((t) => [...t.caught])]);

  // A test with subtests is judged by them, unless it checks something itself.
  const verdicts = judgeNewTests(added.filter((t) => !t.parent || caughtBy(t).caught.size > 0).map(caughtBy), before);
  const earnedIn = new Set([...verdicts].filter(([, v]) => v.kind === "earned").map(([id]) => named.get(id)?.file));
  for (const [id, verdict] of verdicts) {
    const t = named.get(id) as TestResult;
    const test = refTo(id);
    if (verdict.kind === "earned") {
      const example = verdict.only.includes(UNDONE) ? undefined : describe(verdict.only)[0];
      report.earned.push({ test, count: verdict.only.length, example, near: verdict.near === undefined ? undefined : refTo(verdict.near) });
      continue;
    }
    // "It adds nothing" is only worth saying when everything that could show otherwise was tried.
    const written = findTest(t.file, now.get(t.file) as string, t.path.at(-1) ?? "", t.nth);
    const doubts = [...(unsure.get(id) ?? [])].filter((m) => !beforeCatches.has(m) && !(unloaded.has(`${t.file}\0${m}`) && earnedIn.has(t.file)));
    if (written?.keep) report.findings.push({ for: "person", kind: "asked-to-keep", test, reason: written.keep });
    else if (!reachesMutants(t.file) || graph.isOpaque(t.file)) report.findings.push({ for: "person", kind: "not-judged", test, removed: false });
    else if (!written) report.undecided.push({ test, because: "named-at-run-time" });
    else if ([...(reach.get(t.file) ?? [])].some((f) => skippedFiles.has(f))) report.undecided.push({ test, because: "mutants-skipped" });
    else if (doubts.length) report.undecided.push({ test, because: "mutants-unclear" });
    else if (verdict.kind === "proves-nothing") report.findings.push({ for: "agent", kind: "proves-nothing", test, passedBefore: passedUndone.has(id) });
    else report.findings.push({ for: "agent", kind: verdict.kind, test, by: verdict.by.slice(0, 3).map(refTo) });
  }

  // Mutants the old version of a test caught and nothing catches now. Tests that don't import the
  // code sat out the survey, so give them a chance before saying that a mutant got away.
  const suiteCatches = suite.map(caughtBy);
  const lost = new Map(stillPass.map((v) => [v, lostBy(caughtBy(v.result), suiteCatches).filter((id) => byId.has(id) && !caughtBefore.has(id))] as const));
  const suspects = [...new Set([...lost.values()].flat())].slice(0, 20).map((id) => byId.get(id) as Mutant);
  const escaped = new Set<string>();
  await inEach(suspects, spaces, (m, ws) => {
    const rest = loads.filter((f) => !blind.has(f) && !reach.get(f)?.has(m.file));
    return withMutant(ws, m, rest, async (mutantLimit) => {
      const run = await runner.run(ws.dir, rest, mutantLimit);
      if (!run.timedOut && !run.results.some((t) => t.status === "fail" && passesNow.has(key(t)))) escaped.add(m.id);
    });
  });
  for (const [v, ids] of lost) {
    const missed = describe(ids.filter((id) => escaped.has(id)));
    if (missed.length) report.findings.push({ for: "agent", kind: "weakened", test: refOld(v), removed: v.removed, missed });
  }
  // A deleted test that ran nothing tripline could mutate may have been the only one of its kind.
  for (const v of gone) {
    if (caughtBy(v.result).caught.size === 0 && (!reachesMutants(v.result.file) || graph.isOpaque(v.result.file))) {
      report.findings.push({ for: "person", kind: "not-judged", test: refOld(v), removed: true });
    }
  }

  const passedOnNew = new Set(stillPass.map((v) => key(v.original)));
  report.updated = kept.filter((t) => passedOnNew.has(key(t)) && caughtBy(t).caught.has(UNDONE) && !t.parent).map((t) => ref(t));
  const caught = new Set([...caughtBefore, ...suiteCatches.flatMap((t) => [...t.caught]), ...[...unsure.values()].flatMap((ids) => [...ids])]);
  report.uncaught = describe(mutants.filter((m) => onChangedLine(m) && !caught.has(m.id)).map((m) => m.id));
  return report;
}
