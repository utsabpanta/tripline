import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { TriplineConfig } from "./config.js";
import { runCommand } from "./exec.js";
import type { NodeTestLine } from "./node-reporter.js";

export interface TestResult {
  /** Relative to the project root, with forward slashes. */
  file: string;
  /** Suite names, then the test's own title. */
  path: string[];
  /** 0 for the first test with this path in its file, 1 for the next. */
  nth: number;
  status: "pass" | "fail" | "skip";
  message?: string;
  /** Has subtests, which are listed by themselves. */
  parent?: boolean;
}

export interface TestRun {
  results: TestResult[];
  /** Files that failed as a whole, when loading or in a hook, with the error. */
  broken: Map<string, string>;
  /** Files that were asked for and never reported back. */
  missing: string[];
  timedOut: boolean;
}

/**
 * Runs test files and says how each single test went. An exit code is enough to know that a
 * mutant was caught. To know which test caught it, tripline has to read the runner's own report.
 */
export interface TestRunner {
  name: "node" | "vitest";
  run(dir: string, files: readonly string[], timeoutMs: number): Promise<TestRun>;
}

const quote = (s: string) => {
  if (/^[\w./:@=-]+$/.test(s)) return s;
  return process.platform === "win32" ? `"${s.replaceAll('"', '""')}"` : `'${s.replaceAll("'", "'\\''")}'`;
};
/** Flags tripline sets itself can't be passed twice. */
const withoutReporters = (flags: string) => flags.replaceAll("{file}", "").replace(/\s--(test-reporter(-destination)?|reporter|outputFile)(=|\s+)\S+/g, "");

/** A runner for the project, or undefined when its test command isn't one tripline can read results from. */
export function testRunnerFor(root: string, config: Pick<TriplineConfig, "testFileCommand">, temp: string): TestRunner | undefined {
  const command = config.testFileCommand.trim();
  // Two commands in one, or a pipe: there's no safe place to add a reporter.
  if (/[;&|<>`$]/.test(command)) return undefined;
  // Started from inside another test run, a runner would report to that one.
  const env = { NODE_TEST_CONTEXT: undefined, VITEST: undefined, VITEST_POOL_ID: undefined, VITEST_WORKER_ID: undefined };

  const execute = async (line: (out: string) => string, dir: string, timeoutMs: number) => {
    const folder = await mkdtemp(join(temp, "results-"));
    const out = join(folder, "results.json");
    const { output, timedOut } = await runCommand(line(quote(out)), dir, timeoutMs, env);
    const text = await readFile(out, "utf8").catch(() => undefined);
    await rm(folder, { recursive: true, force: true });
    if (!timedOut && text === undefined) throw new Error(`The tests gave no results. tripline ran ${command.replaceAll("{file}", "").trim()} with a reporter of its own, and it said:\n${output}`);
    return { text: text ?? "", output, timedOut };
  };
  const runner = (name: TestRunner["name"], line: (out: string, dir: string, files: readonly string[]) => string, read: (dir: string, text: string, output: string) => TestRun): TestRunner => ({
    name,
    async run(dir, files, timeoutMs): Promise<TestRun> {
      if (files.length === 0) return emptyRun();
      const { text, output, timedOut } = await execute((out) => line(out, dir, files), dir, timeoutMs);
      if (timedOut) return { ...emptyRun(), timedOut };
      const run = read(dir, text, output);
      const asked = new Set(files);
      // Node names the file a test is written in, which can be a helper shared by several test files.
      // Running those one at a time shows which of them each test belongs to.
      if (name === "node" && run.results.some((t) => !asked.has(t.file))) {
        if (files.length > 1) {
          const all = emptyRun();
          for (const f of files) {
            const one = await this.run(dir, [f], timeoutMs);
            all.results.push(...one.results);
            one.broken.forEach((message, file) => all.broken.set(file, message));
            all.missing.push(...one.missing);
            all.timedOut ||= one.timedOut;
          }
          return all;
        }
        run.results = run.results.map((t) => ({ ...t, file: files[0] as string }));
      }
      run.missing = files.filter((f) => !run.broken.has(f) && !run.results.some((t) => t.file === f));
      // Vitest takes file names as filters, and can match more than was asked for.
      // A title can hold the path of the throwaway copy, which is different every time.
      run.results = numbered(run.results.filter((t) => asked.has(t.file)).map((t) => ({ ...t, path: t.path.map((p) => p.replaceAll(dir, ".")) })));
      return run;
    },
  });

  const vitest = /^(?:(?:npx|yarn|bunx)\s+|pnpm\s+(?:exec\s+)?|npm\s+exec\s+(?:--\s+)?)?vitest\b(?:\s+run\b)?(.*)$/.exec(command);
  if (vitest) {
    const bin = join(dirname(createRequire(join(root, "package.json")).resolve("vitest/package.json")), "vitest.mjs");
    const flags = withoutReporters(` ${vitest[1]}`);
    return runner(
      "vitest",
      (out, dir, files) => `${quote(process.execPath)} ${quote(bin)} run${flags} --reporter=json --outputFile=${out} ${files.map((f) => quote(join(dir, f))).join(" ")}`,
      readVitest,
    );
  }
  const node = /^node\b(.*\s--test\b.*)$/.exec(command);
  if (node) {
    const reporter = new URL(import.meta.url.endsWith(".ts") ? "./node-reporter.ts" : "./node-reporter.js", import.meta.url).href;
    // Node reads file names as globs, and `[id].test.js` is an ordinary name in some frameworks.
    const literal = (f: string) => quote(f.replace(/[[\]{}*?!()]/g, (c) => (c === "]" ? c : `[${c}]`)));
    const flags = withoutReporters(node[1] as string);
    return runner(
      "node",
      (out, _dir, files) => `${quote(process.execPath)}${flags} --test-reporter=${quote(reporter)} --test-reporter-destination=${out} ${files.map(literal).join(" ")}`,
      readNode,
    );
  }
  return undefined;
}

const emptyRun = (): TestRun => ({ results: [], broken: new Map(), missing: [], timedOut: false });

function numbered(results: TestResult[]): TestResult[] {
  const seen = new Map<string, number>();
  return results.map((t) => {
    const id = `${t.file}\0${t.path.join("\0")}`;
    const nth = seen.get(id) ?? 0;
    seen.set(id, nth + 1);
    return { ...t, nth };
  });
}

function readNode(dir: string, text: string, output: string): TestRun {
  const run = emptyRun();
  const empty = new Set<string>();
  for (const line of text.split("\n").filter(Boolean)) {
    const { file: from, path, status, message, parent } = JSON.parse(line) as NodeTestLine;
    const file = toRelative(dir, from);
    if (path.length === 1 && toRelative(dir, path[0] ?? "") === file) {
      // Node reports the file itself as a test when it won't load, or has no tests in it.
      if (status === "fail") run.broken.set(file, /^\s*(\w*Error\b.*)$/m.exec(output)?.[1] ?? message ?? "");
      else empty.add(file);
    } else if (status !== "inner-fail") {
      run.results.push({ file, path, nth: 0, status, message, parent });
    }
  }
  for (const file of empty) run.results.push({ file, path: ["(no tests)"], nth: 0, status: "skip" });
  return run;
}

interface VitestReport {
  testResults: {
    name: string;
    status: string;
    message?: string;
    assertionResults: { ancestorTitles: string[]; title: string; status: string; failureMessages?: string[] }[];
  }[];
}

function readVitest(dir: string, text: string): TestRun {
  const run = emptyRun();
  for (const suite of (JSON.parse(text) as VitestReport).testResults) {
    const file = toRelative(dir, suite.name);
    for (const t of suite.assertionResults) {
      const status = t.status === "passed" ? "pass" : t.status === "failed" ? "fail" : "skip";
      run.results.push({ file, path: [...t.ancestorTitles, t.title], nth: 0, status, message: status === "fail" ? t.failureMessages?.[0] : undefined });
    }
    if (suite.status === "failed" && !suite.assertionResults.some((t) => t.status === "failed")) run.broken.set(file, suite.message || "a hook failed, or the file did not load");
  }
  return run;
}

function toRelative(dir: string, file: string): string {
  const path = file.startsWith("file:") ? fileURLToPath(file) : resolve(dir, file);
  return relative(dir, path).split(sep).join("/");
}
