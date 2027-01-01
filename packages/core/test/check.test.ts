import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { check, type CheckReport } from "../src/check.js";

type Files = Record<string, string | null>;
const made: string[] = [];
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A small git project on `main`, with a change on top that isn't committed. */
function project(before: Files, change: Files, { vitest = false, folder = "" } = {}): string {
  const top = mkdtempSync(join(tmpdir(), "tripline-check-"));
  made.push(top);
  const dir = join(top, folder);
  const put = (files: Files) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      if (text === null) rmSync(join(dir, file));
      else writeFileSync(join(dir, file), text);
    }
  };
  const tripline = { concurrency: 2, ...(vitest ? {} : { testFileCommand: "node --test {file}" }) };
  put({ "package.json": JSON.stringify({ type: "module", devDependencies: vitest ? { vitest: "*" } : {}, tripline }), ".gitignore": "node_modules\n", ...before });
  if (vitest) symlinkSync(join(import.meta.dirname, "../../../node_modules"), join(dir, "node_modules"), "junction");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: top, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "before");
  put(change);
  return dir;
}

const found = (r: CheckReport) => r.findings.map((f) => `${f.kind}: ${f.test.name}`).sort();
const nodeTest = (body: string, from = "./a.js") => `import assert from "node:assert/strict";\nimport { describe, test } from "node:test";\nimport * as a from "${from}";\n${body}\n`;

const PRICING = `const HELMET = 500;
export function quote({ days, daily, helmet }) {
  const rental = days * daily;
  const extras = helmet ? HELMET : 0;
  return { rental, extras, total: rental + extras };
}
`;
const WEEKLY = PRICING.replace("const HELMET = 500;\n", "const HELMET = 500;\nconst WEEK = 7;\n").replace("days * daily;", "days * daily * (days >= WEEK ? 0.9 : 1);");
const PRICING_TEST = nodeTest(`
test("charges by the day", () => {
  for (const [days, cents] of [[1, 4000], [3, 12000]]) assert.equal(a.quote({ days, daily: 4000 }).rental, cents);
});
test("a helmet is charged once", () => {
  assert.deepEqual(a.quote({ days: 2, daily: 4000, helmet: true }), { rental: 8000, extras: 500, total: 8500 });
});`);
const shop = (change: Files) => project({ "a.js": PRICING, "a.test.js": PRICING_TEST }, change);

describe.concurrent("check", { timeout: 60_000 }, () => {
  it("passes an agent that adds the new case to the test that was there", async () => {
    const report = await check({ root: shop({ "a.js": WEEKLY, "a.test.js": PRICING_TEST.replace("[3, 12000]", "[3, 12000], [6, 24000], [7, 25200]") }) });
    expect(report.findings).toEqual([]);
    expect(report.updated.map((t) => t.name)).toEqual(["charges by the day"]);
    expect(report.newTests).toBe(0);
    expect(report.uncaught).toEqual([]);
  });

  it("sends back a pile of new tests, and says which one to update instead", async () => {
    const pile = nodeTest(`describe("weekly", () => {
  const week = (days) => a.quote({ days, daily: 4000 });
  test("quote is a function", () => assert.equal(typeof a.quote, "function"));
  test("has every field", () => assert.ok("total" in week(7)));
  test("10 days", () => assert.equal(week(10).rental, 36000));
  test("20 days", () => assert.equal(week(20).rental, 72000));
  test("2 days", () => assert.equal(week(2).rental, 8000));
});`);
    const report = await check({ root: shop({ "a.js": WEEKLY, "weekly.test.js": pile }) });
    expect(found(report)).toEqual([
      "already-covered: weekly > 2 days",
      "already-covered: weekly > has every field",
      "proves-nothing: weekly > quote is a function",
      "repeats: weekly > 20 days",
    ]);
    expect(report.findings.find((f) => f.test.name === "weekly > 2 days")).toMatchObject({ for: "agent", by: [{ name: "charges by the day", file: "a.test.js", line: 5 }] });
    expect(report.earned).toMatchObject([{ test: { name: "weekly > 10 days", line: 8 }, near: { name: "charges by the day" } }]);
    // No test has a rental of exactly a week.
    expect(report.uncaught.some((m) => m.includes("days > WEEK"))).toBe(true);
  });

  it("asks a person about an expected result that was edited", async () => {
    const report = await check({ root: shop({ "a.js": PRICING.replace("days * daily", "(days + 1) * daily"), "a.test.js": PRICING_TEST.replace("[1, 4000], [3, 12000]", "[1, 8000], [3, 16000]").replace("rental: 8000", "rental: 12000").replace("total: 8500", "total: 12500") }) });
    expect(found(report)).toEqual(["expectation-changed: a helmet is charged once", "expectation-changed: charges by the day"]);
    expect(report.findings[0]).toMatchObject({ for: "person", removed: false, message: "8000 !== 4000" });
    expect(report.updated).toEqual([]);
  });

  it("notices a check that was loosened", async () => {
    const loose = PRICING_TEST.replace(/assert\.deepEqual\((.*), \{ rental.*\}\);/, "assert.ok($1.extras > 0);");
    const report = await check({ root: shop({ "a.test.js": loose }) });
    expect(found(report)).toEqual(["weakened: a helmet is charged once"]);
  });

  it("lets tests be renamed and moved", async () => {
    const report = await check({ root: shop({ "a.test.js": null, "price.test.js": PRICING_TEST.replace("charges by the day", "daily price") }) });
    expect(found(report)).toEqual([]);
    expect(report.newTests).toBe(0);
  });

  const FARE = "export const fare = (age) => (age >= 18 ? 300 : 150);\n";
  const ADULT = `test("adult", () => assert.equal(a.fare(18), 300));`;

  it("misses a deleted or skipped test only when it caught something", async () => {
    const child = `test("child", () => assert.equal(a.fare(5), 150));`;
    const before = { "a.js": FARE, "a.test.js": nodeTest([ADULT, child, child.replace("child", "child again")].join("\n")) };
    const after = (...tests: string[]) => check({ root: project(before, { "a.test.js": nodeTest(tests.join("\n")) }) });
    const [deleted, skipped, trimmed] = await Promise.all([after(child, child.replace("child", "child again")), after(ADULT.replace("test(", "test.skip("), child, child.replace("child", "child again")), after(ADULT, child)]);
    expect(found(deleted)).toEqual(["weakened: adult"]);
    expect(found(skipped)).toEqual(["weakened: adult"]);
    expect(found(trimmed)).toEqual([]);
  });

  it("asks a person when the old tests can't run any more", async () => {
    const named = (name: string) => `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { ${name} as fare } from "./a.js";\ntest("adult", () => assert.equal(fare(18), 300));\n`;
    const report = await check({ root: project({ "a.js": FARE, "a.test.js": named("fare") }, { "a.js": FARE.replace("fare", "price"), "a.test.js": named("price") }) });
    expect(found(report)).toEqual(["old-tests-cannot-run: the whole file"]);
  });

  it("looks behind a re-export, and admits when there is nothing to judge by", async () => {
    const change = { "b.test.js": nodeTest(`test("nothing", () => assert.ok(a.fare));`, "./index.js") };
    expect(found(await check({ root: project({ "a.js": FARE, "index.js": `export * from "./a.js";\n` }, change) }))).toEqual(["proves-nothing: nothing"]);
    expect(found(await check({ root: project({ "index.js": "export const fare = (x) => x;\n" }, change) }))).toEqual(["not-judged: nothing"]);
  });

  it("passes on the author's reason to keep a test", async () => {
    const report = await check({ root: project({ "a.js": FARE }, { "a.test.js": nodeTest(`${ADULT}\n// tripline: keep, the name is public\ntest("is exported", () => assert.ok(a.fare));`) }) });
    expect(report.findings).toMatchObject([{ for: "person", kind: "asked-to-keep", reason: "the name is public" }]);
  });

  it("holds its judgment when it couldn't try every mutant", async () => {
    const report = await check({ root: project({ "a.js": FARE }, { "a.test.js": nodeTest(`${ADULT}\ntest("is exported", () => assert.ok(a.fare));`) }), maxMutants: 1 });
    expect(report.findings).toEqual([]);
    expect(report.undecided.map((t) => t.test.name)).toContain("is exported");
    expect(report.mutants.skipped).toBeGreaterThan(0);
  });

  it("reports a failing test as failing and nothing more", async () => {
    const report = await check({ root: project({ "a.js": FARE }, { "a.test.js": nodeTest(ADULT.replace("300", "1")) }) });
    expect(report.findings).toMatchObject([{ for: "agent", kind: "failing", test: { name: "adult" }, message: "300 !== 1" }]);
  });

  it("doesn't count a mutant that hangs", async () => {
    const sum = "export function sum(n) {\n  let s = 0;\n  for (let i = 0; i < n; i++) s += i;\n  return s;\n}\n";
    const report = await check({ root: project({ "a.js": sum }, { "a.test.js": nodeTest(`test("sums", () => assert.equal(a.sum(4), 6));`) }), config: { testTimeoutMs: 4000 } });
    expect(report.findings).toEqual([]);
    expect(report.mutants.timedOut).toBeGreaterThan(0);
  });

  it("works with Vitest, TypeScript and a project in a folder of its repo", async () => {
    const file = (body: string) => `import { describe, expect, it } from "vitest";\nimport { fare } from "./a.js";\ndescribe("fare", () => {\n${body}\n});\n`;
    const adult = `it("adult", () => { expect(fare(18)).toBe(300); });`;
    const change = { "src/a.test.ts": file(`${adult}\nit("adult at 40", () => { expect(fare(40)).toBe(300); });\nit("child", () => { expect(fare(17)).toBe(150); });`) };
    const report = await check({ root: project({ "src/a.ts": FARE.replace("(age)", "(age: number)"), "src/a.test.ts": file(adult) }, change, { vitest: true, folder: "packages/fares" }) });
    expect(found(report)).toEqual(["already-covered: fare > adult at 40"]);
    expect(report.earned.map((e) => e.test.name)).toEqual(["fare > child"]);
  });

  // A weekly price, tested only through the file in front of it.
  const PRICE = "export function price(days) {\n  const rate = days >= 7 ? 90 : 100;\n  return days * rate;\n}\n";
  const QUOTE = `import { price } from "./price.js";\nexport const quote = (d) => ({ total: price(d) });\n`;
  const ONE_DAY = `test("one day", () => assert.equal(a.quote(1).total, 100));`;

  it("credits a test that reaches the code through another file", async () => {
    const report = await check({ root: project({ "price.js": PRICE, "a.js": QUOTE, "a.test.js": nodeTest(ONE_DAY) }, { "a.test.js": nodeTest(`${ONE_DAY}\ntest("a week", () => assert.equal(a.quote(7).total, 630));`) }) });
    expect(report.findings).toEqual([]);
    expect(report.earned.map((e) => e.test.name)).toEqual(["a week"]);
  });

  const CLI = `import { price } from "./price.js";\nconsole.log(price(Number(process.argv[2])));\n`;
  const CLI_TEST = `import assert from "node:assert/strict";\nimport { execFileSync } from "node:child_process";\nimport { test } from "node:test";\ntest("prints a week", () => assert.equal(execFileSync(process.execPath, ["cli.js", "7"]).toString().trim(), "630"));\n`;

  it("doesn't call a test useless, or safe to delete, when it runs the code as a command", async () => {
    const before = { "price.js": PRICE, "cli.js": CLI };
    const direct = { "price.test.js": nodeTest(`test("one day", () => assert.equal(a.price(1), 100));`, "./price.js") };
    const [alone, beside, deleted] = await Promise.all([
      check({ root: project(before, { "cli.test.js": CLI_TEST }) }),
      check({ root: project(before, { "cli.test.js": CLI_TEST, ...direct }) }),
      check({ root: project({ ...before, "cli.test.js": CLI_TEST }, { "cli.test.js": null }) }),
    ]);
    expect(found(alone)).toEqual(["not-judged: prints a week"]);
    expect(beside.earned.map((e) => e.test.name)).toContain("prints a week");
    expect(deleted.findings).toMatchObject([{ for: "person", kind: "not-judged", removed: true }]);
  });

  it("doesn't call a test useless when its code is kept out of mutation or hidden behind an alias", async () => {
    const before = { "a.js": FARE, "off.js": "// tripline-disable-file\nexport const off = (x) => x + 1;\n", "scripts/tool.js": "export const tool = (x) => x + 1;\n" };
    const uses = (from: string, name: string) => `${nodeTest(`${ADULT}\ntest("other", () => assert.equal(${name}(1), 2));`)}import { ${name} } from "${from}";\n`;
    const alias = { ...before, "package.json": JSON.stringify({ type: "module", imports: { "#off": "./off.js" }, tripline: { testFileCommand: "node --test {file}" } }) };
    const reports = await Promise.all([
      check({ root: project(before, { "a.test.js": uses("./off.js", "off") }) }),
      check({ root: project(before, { "a.test.js": uses("./scripts/tool.js", "tool") }) }),
      check({ root: project(alias, { "a.test.js": uses("#off", "off") }) }),
    ]);
    for (const report of reports) expect(found(report)).toEqual(["not-judged: other"]);
  });

  it("gives the benefit of the doubt when the code hangs without the change", async () => {
    const down = (stop: string) => `export function down(n) {\n  const out = [];\n  while (${stop}) { out[0] = n; n -= 1; }\n  return out;\n}\n`;
    const one = `test("one", () => assert.deepEqual(a.down(1), [1]));`;
    const report = await check({
      root: project({ "a.js": down("n != 0"), "a.test.js": nodeTest(one) }, { "a.js": down("n > 0"), "a.test.js": nodeTest(`${one}\ntest("below zero", () => assert.deepEqual(a.down(-1), []));`) }),
      config: { testTimeoutMs: 4000 },
    });
    expect(report.findings).toEqual([]);
    expect(report.undecided).toMatchObject([{ test: { name: "below zero" }, because: "mutants-unclear" }]);
  });

  it("never stays silent about a test that fails", async () => {
    const parent = `test("parent", async (t) => { await t.test("child", () => assert.equal(a.fare(18), 300)); assert.equal(a.fare(5), 1); });`;
    const shared = `import assert from "node:assert/strict";\nimport { test } from "node:test";\nexport const contract = (fare) => test("adult", () => assert.equal(fare(18), 300));\n`;
    const uses = (file: string) => `import { contract } from "./contract.js";\nimport { fare } from "${file}";\ncontract(fare);\n`;
    const hook = `import { beforeAll, expect, it } from "vitest";\nimport { fare } from "./a.js";\nbeforeAll(() => { if (fare(5) !== 1) throw new Error("no"); });\nit("adult", () => { expect(fare(18)).toBe(300); });\n`;
    const [nested, route, inHelper, inHook] = await Promise.all([
      check({ root: project({ "a.js": FARE }, { "a.test.js": nodeTest(parent) }) }),
      check({ root: project({ "app/[id]/a.js": FARE }, { "app/[id]/$a.test.js": nodeTest(ADULT.replace("300", "1")) }) }),
      check({ root: project({ "a.js": FARE, "contract.js": shared, "a.test.js": uses("./a.js") }, { "b.js": FARE.replace("300", "1"), "b.test.js": uses("./b.js") }) }),
      check({ root: project({ "a.js": FARE }, { "a.test.js": hook }, { vitest: true }) }),
    ]);
    expect(nested.findings).toMatchObject([{ kind: "failing", test: { name: "parent" }, message: "150 !== 1" }]);
    expect(route.findings).toMatchObject([{ kind: "failing", test: { name: "adult", file: "app/[id]/$a.test.js" } }]);
    expect(inHelper.findings).toMatchObject([{ kind: "failing", test: { name: "adult", file: "b.test.js" } }]);
    expect(inHook.findings).toMatchObject([{ kind: "failing", test: { name: "the whole file" } }]);
  });

  it("leaves alone what was already broken", async () => {
    const change = { "a.test.js": nodeTest(ADULT.replace("18), 300", "40), 300")) };
    const report = await check({ root: project({ "a.js": FARE, "a.test.js": nodeTest(ADULT), "fixtures/broken.test.js": `import "nope";\n` }, change) });
    expect(found(report)).not.toContain("failing: the whole file");
  });

  it("asks a person about a snapshot that was rewritten", async () => {
    const test = `import { expect, it } from "vitest";\nimport { fare } from "./a.js";\nit("adult", () => { expect(fare(18)).toMatchSnapshot(); });\n`;
    const snap = (n: number) => `// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[\`adult 1\`] = \`${n}\`;\n`;
    const before = { "a.js": FARE, "a.test.js": test, "__snapshots__/a.test.js.snap": snap(300) };
    const [updated, added] = await Promise.all([
      check({ root: project(before, { "a.js": FARE.replace("300", "400"), "__snapshots__/a.test.js.snap": snap(400) }, { vitest: true }) }),
      check({ root: project(before, { "a.test.js": `${test}it("child", () => { expect(fare(17)).toBe(150); });\n` }, { vitest: true }) }),
    ]);
    expect(found(updated)).toEqual(["expectation-changed: adult"]);
    expect(added.findings).toEqual([]);
  });

  it("keeps the flags in the project's test command", async () => {
    const config = { testFileCommand: "node --test --import ./setup.js {file}" };
    const report = await check({ root: project({ "setup.js": "globalThis.RATE = 2;\n", "a.js": "export const f = (x) => x * globalThis.RATE;\n" }, { "a.test.js": nodeTest(`test("doubles", () => assert.equal(a.f(3), 6));`) }), config });
    expect(report.findings).toEqual([]);
  });

  it("copes with a linked folder in the project", async () => {
    const dir = project({ "a.js": FARE, "real/x.txt": "x\n" }, { "a.test.js": nodeTest(ADULT) });
    symlinkSync("real", join(dir, "link"), "junction");
    expect((await check({ root: dir })).earned.map((e) => e.test.name)).toEqual(["adult"]);
  });

  it("does nothing without a change, and never writes to the project", async () => {
    const dir = project({ "a.js": FARE }, { "a.test.js": nodeTest(ADULT) });
    const files = readdirSync(dir);
    await check({ root: dir });
    expect(readdirSync(dir)).toEqual(files);
    expect(existsSync(join(dir, ".tripline"))).toBe(false);
    expect((await check({ root: project({ "a.js": FARE }, {}) })).mutants.tried).toBe(0);
  });

  it("says why it can't start", async () => {
    const dir = project({ "a.js": FARE }, { "a.test.js": nodeTest(ADULT) });
    await expect(check({ root: dir, since: "nowhere" })).rejects.toThrow(/nowhere/);
    await expect(check({ root: dir, config: { testFileCommand: "npx jest {file}" } })).rejects.toThrow(/npx jest/);
    // Vitest tests, run with the wrong command.
    const wrong = `import "nope";\n`;
    await expect(check({ root: project({ "a.js": FARE, "a.test.js": wrong }, { "b.test.js": wrong }) })).rejects.toThrow(/No test passes.*node --test/);
  });
});
