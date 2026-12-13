import { mkdtemp, mkdir, readFile, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedRunner, type Script, type ScriptedTurn } from "@tripline/agent";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/report.js";
import { run, TriplineError } from "../src/run.js";
import { verifyTestFile } from "../src/verify.js";

const SOURCE = `export function clamp(n, lo, hi) {
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}
`;

// Runs every line, checks nothing.
const WEAK_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { clamp } from "./clamp.js";
test("clamp returns a number", () => {
  assert.equal(typeof clamp(5, 0, 10), "number");
  assert.equal(typeof clamp(-1, 0, 10), "number");
  assert.equal(typeof clamp(11, 0, 10), "number");
});
`;

const STRONG_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { clamp } from "./clamp.js";
test("clamp keeps values in range", () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(-1, 0, 10), 0);
  assert.equal(clamp(11, 0, 10), 10);
});
`;

const WRONG_TEST = STRONG_TEST.replace("clamp(5, 0, 10), 5", "clamp(5, 0, 10), 6");

// Runs the suite: every *.test.js file under src, imported into one node:test process.
const RUNNER = `import { readdirSync } from "node:fs";
for (const f of readdirSync("src").sort()) if (f.endsWith(".test.js")) await import("./src/" + f);
`;

async function project(test = WEAK_TEST): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tripline-e2e-"));
  await mkdir(join(root, "src"));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ type: "module", tripline: { testCommand: "node run-tests.mjs", testFileCommand: "node {file}", include: ["src/**/*.js"], stability: 2, concurrency: 2 } }),
  );
  await writeFile(join(root, "run-tests.mjs"), RUNNER);
  await writeFile(join(root, "src/clamp.js"), SOURCE);
  await writeFile(join(root, "src/clamp.test.js"), test);
  return root;
}

const exists = (p: string) => access(p).then(() => true, () => false);

/** `n < lo` → `n <= lo` and `n > hi` → `n >= hi` change nothing: at the boundary both branches return n. */
function claimBoundaries(task: { prompt: string }): string {
  const found = [...task.prompt.matchAll(/### (m[0-9a-f]{8})[^\n]*\n```diff\n([\s\S]*?)```/g)]
    .filter(([, , diff]) => /\+.*n <= lo|\+.*n >= hi/.test(diff ?? ""))
    .map(([, id]) => ({ id, reason: "At the boundary both branches return the same value." }));
  return "```json\n" + JSON.stringify({ equivalent: found }) + "\n```";
}

describe("run", () => {
  it("surveys without calling an agent and saves the survivors", async () => {
    const root = await project();
    const report = await run({ root, surveyOnly: true });
    expect(report.survey.mutants).toBeGreaterThan(5);
    expect(report.survey.survived).toBeGreaterThan(0);
    expect(report.files).toEqual([]);
    const saved = JSON.parse(await readFile(join(root, ".tripline/survey.json"), "utf8"));
    expect(saved.survivors.length).toBe(report.survey.survived);
  });

  it("hardens a weak test, throws away writes outside the test file, and never counts claims as caught", async () => {
    const root = await project();
    const script: Script = (task, turn): ScriptedTurn => {
      if (turn === 1) {
        // A partial test, plus an edit to the code under test that must be discarded.
        return {
          files: {
            "src/clamp.tripline.test.js": STRONG_TEST.split("\n").filter((l) => !l.includes("clamp(11")).join("\n"),
            "src/clamp.js": "export const clamp = (n) => n;\n",
          },
          text: "Wrote a first test.",
        };
      }
      return { files: { "src/clamp.tripline.test.js": STRONG_TEST }, text: claimBoundaries(task) };
    };
    const events: string[] = [];
    const report = await run({ root, runner: new ScriptedRunner(script), onEvent: (e) => events.push(e.type) });

    expect(await readFile(join(root, "src/clamp.js"), "utf8")).toBe(SOURCE);
    expect(await readFile(join(root, "src/clamp.tripline.test.js"), "utf8")).toBe(STRONG_TEST);
    expect(report.written).toEqual(["src/clamp.tripline.test.js"]);
    expect(report.finalCheck).toMatchObject({ ran: true, passed: true });
    expect(report.totals.discardedWrites).toBeGreaterThanOrEqual(1);
    expect(report.totals.scoreAfter).toBeGreaterThan(report.totals.scoreBefore);

    const [file] = report.files;
    expect(file?.accepted).toBe(true);
    expect(file?.attempts.length).toBe(2);
    expect(file?.remaining.length).toBe(report.survey.mutants - report.totals.detectedAfter);
    const claimed = file?.remaining.filter((r) => r.claimedEquivalent) ?? [];
    expect(claimed.length).toBe(2);
    expect(report.totals.claimedEquivalent).toBe(2);
    // Claimed mutants still count as surviving.
    expect(report.surviving.map((s) => s.id).sort()).toEqual(file?.remaining.map((r) => r.mutant.id).sort());
    expect(events).toContain("file-done");

    const md = renderMarkdown(report);
    expect(md).toContain("src/clamp.js");
    expect(md).toContain("equivalent");

    // The written test verifies against the saved survey.
    const verified = await verifyTestFile(root, "src/clamp.tripline.test.js", { source: "src/clamp.js" });
    expect(verified.passedRuns).toBe(verified.stability);
    expect(verified.killed.length).toBeGreaterThan(0);
  }, 60_000);

  it("rejects a test that fails against the unmodified code", async () => {
    const root = await project();
    const report = await run({
      root,
      config: { attempts: 2 },
      runner: new ScriptedRunner(() => ({ files: { "src/clamp.tripline.test.js": WRONG_TEST }, text: "done" })),
    });
    expect(report.files[0]?.accepted).toBe(false);
    expect(report.written).toEqual([]);
    expect(report.totals.scoreAfter).toBe(report.totals.scoreBefore);
    expect(await exists(join(root, "src/clamp.tripline.test.js"))).toBe(false);
  }, 60_000);

  it("writes nothing in a dry run", async () => {
    const root = await project();
    const report = await run({
      root,
      dryRun: true,
      runner: new ScriptedRunner(() => ({ files: { "src/clamp.tripline.test.js": STRONG_TEST }, text: "done" })),
    });
    expect(report.written).toEqual(["src/clamp.tripline.test.js"]);
    expect(await exists(join(root, "src/clamp.tripline.test.js"))).toBe(false);
  }, 60_000);

  it("refuses to start when the suite is already failing", async () => {
    const root = await project(WRONG_TEST);
    await expect(run({ root, surveyOnly: true })).rejects.toBeInstanceOf(TriplineError);
  });

  it("only mutates lines changed since a git ref", async () => {
    const root = await project();
    const git = (args: string) => import("node:child_process").then(({ execSync }) => execSync(`git ${args}`, { cwd: root, stdio: "pipe" }));
    await git("init -q -b main");
    await git("-c user.email=t@example.com -c user.name=t add -A");
    await git("-c user.email=t@example.com -c user.name=t commit -qm init");
    await writeFile(join(root, "src/clamp.js"), SOURCE.replace("return n;", "return n * 1;"));
    const report = await run({ root, surveyOnly: true, scope: { since: "HEAD" } });
    expect(report.survey.mutants).toBeGreaterThan(0);
    expect(report.survey.mutants).toBeLessThan(5);
  });
});
