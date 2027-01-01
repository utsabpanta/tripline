import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScriptedRunner, type Script, type ScriptedTurn } from "@tripline/agent";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/report.js";
import { TriplineError } from "../src/errors.js";
import { run } from "../src/run.js";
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

  it("keeps what an earlier tripline test already catches", async () => {
    const root = await project();
    const lower = STRONG_TEST.split("\n").filter((l) => !l.includes("clamp(11")).join("\n");
    const upper = STRONG_TEST.split("\n").filter((l) => !l.includes("clamp(-1")).join("\n");
    await writeFile(join(root, "src/clamp.tripline.test.js"), lower);
    const prompts: string[] = [];
    const script: Script = (task, turn) => {
      prompts.push(task.prompt);
      // First it replaces the old tests with new ones, which would lose what they caught.
      return { files: { "src/clamp.tripline.test.js": turn === 1 ? upper : STRONG_TEST }, text: claimBoundaries(task) };
    };
    const report = await run({ root, runner: new ScriptedRunner(script) });
    expect(prompts[0]).toContain("Keep every test that is already in it.");
    expect(prompts[1]).toContain("used to catch these changes");
    expect(await readFile(join(root, "src/clamp.tripline.test.js"), "utf8")).toBe(STRONG_TEST);
    expect(report.totals.detectedAfter).toBeGreaterThan(report.totals.detectedBefore);

    await writeFile(join(root, "src/clamp.tripline.test.js"), lower);
    const stubborn = await run({ root, config: { attempts: 1 }, runner: new ScriptedRunner(() => ({ files: { "src/clamp.tripline.test.js": upper }, text: "done" })) });
    expect(stubborn.files[0]?.rejectedBecause).toMatch(/dropped something/);
    expect(await readFile(join(root, "src/clamp.tripline.test.js"), "utf8")).toBe(lower);
  }, 60_000);

  it("tells the agent which changes are new to it", async () => {
    const root = await project();
    const prompts: string[] = [];
    const script: Script = (task) => {
      prompts.push(task.prompt);
      return { files: { "src/clamp.tripline.test.js": WEAK_TEST }, text: "done" };
    };
    await run({ root, config: { attempts: 2, maxMutantsPerPrompt: 2 }, runner: new ScriptedRunner(script) });
    const seen = /### (m[0-9a-f]{8})/.exec(prompts[0] ?? "")?.[1];
    expect(prompts[1]).toMatch(new RegExp(`Your tests still pass with these changes:[^]*${seen}`));
    expect(prompts[1]).not.toContain("You haven't seen them before");
    prompts.length = 0;
    // The first two are settled, so the next ones follow.
    const claimAll: Script = async (task, turn) => ({ ...(await script(task, turn)), text: JSON.stringify({ equivalent: [...task.prompt.matchAll(/### (m[0-9a-f]{8})/g)].map(([, id]) => ({ id, reason: "x" })) }) });
    await run({ root, config: { attempts: 2, maxMutantsPerPrompt: 2 }, runner: new ScriptedRunner(claimAll) });
    expect(prompts[1]).toContain("You haven't seen them before");
  }, 60_000);

  it("won't let the tests for two files overwrite each other", async () => {
    const root = await project();
    await mkdir(join(root, "src/b"));
    await writeFile(join(root, "src/b/clamp.js"), SOURCE);
    const runner = new ScriptedRunner(() => ({ files: {}, text: "" }));
    await expect(run({ root, config: { testFilePattern: "test/{name}.test{ext}" }, runner })).rejects.toThrow(/would both go to test\/clamp.test.js/);
  }, 60_000);

  it("runs the whole way through a Claude Code command line", async () => {
    const root = await project();
    const bin = join(await mkdtemp(join(tmpdir(), "tripline-claude-")), "claude.mjs");
    // Stands in for `claude -p`: reads the prompt, writes the file it is allowed to, and continues the same session.
    await writeFile(
      bin,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
let prompt = "";
for await (const d of process.stdin) prompt += d;
const args = process.argv.slice(2);
const file = args.find((a) => a.startsWith("Write(./")).slice(8, -1);
const again = args[args.indexOf("--resume") + 1] === "s-1";
writeFileSync(file, again ? ${JSON.stringify(STRONG_TEST)} : ${JSON.stringify(WRONG_TEST)});
const result = again && !prompt.includes("fail against the unmodified code") ? "no feedback" : '{"equivalent": []}';
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result, session_id: "s-1", num_turns: 2, total_cost_usd: 0.01 }));
`,
    );
    await chmod(bin, 0o755);
    const report = await run({ root, config: { attempts: 2, agent: { runner: "claude-cli", timeoutMs: 20_000, claudeBin: bin } } });
    expect(report.runner).toBe("claude-cli");
    expect(report.files[0]?.attempts.map((a) => a.passedRuns)).toEqual([0, 2]);
    expect(report.written).toEqual(["src/clamp.tripline.test.js"]);
    expect(report.totals).toMatchObject({ agentTurns: 4, costUsd: 0.02 });
  }, 60_000);

  it("says what is wrong with the scope instead of passing with nothing tested", async () => {
    const root = await project();
    await expect(run({ root, surveyOnly: true, scope: { paths: ["scr"] } })).rejects.toThrow(/nothing to test at "scr"/);
    await expect(run({ root: join(root, "nope"), surveyOnly: true })).rejects.toThrow(/no folder/);
    await expect(run({ root, surveyOnly: true, scope: { since: "main" } })).rejects.toThrow(/needs a git repository/);
    await expect(verifyTestFile(root, "src/nope.test.js")).rejects.toThrow(/no test file/);
    const some = await run({ root, surveyOnly: true, maxMutants: 2, scope: { paths: [join(root, "src/clamp.js")] } });
    expect(some.survey.mutants).toBe(2);
    expect(some.survey.skipped).toBeGreaterThan(0);
  }, 60_000);

  it("finds changed lines whatever the person's git settings, names and deleted files", async () => {
    const root = await project();
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: root, stdio: "pipe" });
    await writeFile(join(root, "src/größe.js"), SOURCE);
    await writeFile(join(root, "src/old.js"), SOURCE);
    git("init", "-q", "-b", "main");
    git("config", "diff.mnemonicPrefix", "true");
    git("add", "-A");
    git("commit", "-qm", "init");
    await expect(run({ root, surveyOnly: true, scope: { since: "nope" } })).rejects.toThrow(/git doesn't know "nope"/);
    await writeFile(join(root, "src/größe.js"), SOURCE.replace("return n;", "return n * 1;"));
    await rm(join(root, "src/old.js"));
    const report = await run({ root, surveyOnly: true, scope: { since: "HEAD" } });
    expect([...new Set(report.surviving.map((m) => m.file))]).toEqual(["src/größe.js"]);
  }, 60_000);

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
