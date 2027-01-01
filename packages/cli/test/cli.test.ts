import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type CheckReport } from "@tripline/core";
import { describe, expect, it, vi } from "vitest";
import { checkExitCode, checkSummary } from "../src/check-format.js";
import { initAction } from "../src/commands.js";
import { checkDemo, copyDemo, demoRunner } from "../src/demo.js";
import { summary } from "../src/format.js";

// Plain text: strip colors from the summary.
// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("demo", () => {
  it("hardens the checkout example from 36% to every mutant but the three equivalent ones", async () => {
    const root = await copyDemo();
    const report = await run({ root, runner: demoRunner() });
    expect(checkDemo(report)).toEqual([]);
    const text = plain(summary(report));
    expect(text).toContain("Mutation score 36% → 93%");
    expect(text).toContain("src/pricing.tripline.test.ts");
    expect(text).toContain("equivalent, says the agent");
    expect(await readFile(join(root, "src/pricing.ts"), "utf8")).not.toContain("amount > FREE_SHIPPING_THRESHOLD");
  }, 120_000);
});

describe("check summary", () => {
  const base: CheckReport = { base: "abc", findings: [], earned: [], undecided: [], updated: [], uncaught: [], newTests: 0, changedTestFiles: 1, mutants: { tried: 9, skipped: 0, timedOut: 0 } };
  const test = (name: string, line?: number) => ({ file: "src/a.test.ts", name, line });

  it("tells the agent what to do, and keeps a person's decisions apart", () => {
    const report: CheckReport = {
      ...base,
      newTests: 1,
      findings: [
        { for: "agent", kind: "already-covered", test: test("2 days", 30), by: [test("by the day", 7)] },
        { for: "person", kind: "expectation-changed", test: test("overnight", 15), message: "2 !== 1", removed: false },
      ],
    };
    const text = plain(checkSummary(report));
    expect(text).toContain("1 test problem to fix");
    expect(text).toContain('put that case in "by the day" (src/a.test.ts:7)');
    expect(text.indexOf("For a person to decide")).toBeGreaterThan(text.indexOf("2 days"));
    expect(text).toContain("2 !== 1");
  });

  it("gives CI a different exit code for each", () => {
    const person = { for: "person", kind: "not-judged", test: test("x"), removed: false } as const;
    const agent = { for: "agent", kind: "proves-nothing", test: test("y"), passedBefore: true } as const;
    expect(checkExitCode(base)).toBe(0);
    expect(checkExitCode({ ...base, findings: [person] })).toBe(3);
    expect(checkExitCode({ ...base, findings: [person, agent] })).toBe(1);
  });

  it("never calls a change good when it judged nothing or couldn't finish", () => {
    expect(plain(checkSummary({ ...base, changedTestFiles: 0 }))).toContain("No tests changed");
    const partial = plain(checkSummary({ ...base, newTests: 1, undecided: [{ test: test("x"), because: "mutants-skipped" }], mutants: { tried: 9, skipped: 4, timedOut: 0 } }));
    expect(partial).not.toContain("earn their place");
    expect(partial).toContain("Only 9 of 13 mutants were tried");
  });
});

describe("init", () => {
  it("writes a config from the detected runner and ignores .tripline once", async () => {
    const root = await mkdtemp(join(tmpdir(), "tripline-init-"));
    await writeFile(join(root, "package.json"), JSON.stringify({ devDependencies: { vitest: "^5" } }));
    await writeFile(join(root, ".gitignore"), "node_modules");
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await initAction({ cwd: root });
      await initAction({ cwd: root });
    } finally {
      out.mockRestore();
    }
    const config = JSON.parse(await readFile(join(root, "tripline.config.json"), "utf8"));
    expect(config.testFileCommand).toBe("npx vitest run {file}");
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe("node_modules\n.tripline/\n");
  });
});
