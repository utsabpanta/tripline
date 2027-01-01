import { access, cp, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ScriptedRunner, type AgentTask, type Script, type ScriptedTurn } from "@tripline/agent";
import type { RunReport } from "@tripline/core";
import { generateMutants, mutantDiff } from "@tripline/mutate";

/** Where the demo project lives: shipped inside the package, or in the repo during development. */
export async function demoSource(): Promise<string> {
  const candidates = [new URL("./demo/checkout/", import.meta.url), new URL("../../../examples/checkout/", import.meta.url)];
  for (const c of candidates) {
    const path = fileURLToPath(c);
    try {
      await access(join(path, "src/pricing.ts"));
      return path;
    } catch {
      // try the next one
    }
  }
  throw new Error("The demo project is missing from this install.");
}

export async function copyDemo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tripline-demo-"));
  const from = await demoSource();
  // Only what is inside the demo counts: an installed tripline lives in node_modules itself.
  await cp(from, dir, { recursive: true, filter: (src) => !/node_modules|\.tripline|tripline\.test\./.test(relative(from, src)) });
  return dir;
}

const HEADER = `import assert from "node:assert/strict";
import { test } from "node:test";
import { discount, shipping, subtotal, total } from "./pricing.ts";
`;

const SUBTOTAL_AND_SHIPPING = `
test("subtotal multiplies price by quantity and skips empty or negative lines", () => {
  assert.equal(subtotal([{ sku: "mug", unitPrice: 1200, quantity: 3 }]), 3600);
  assert.equal(
    subtotal([
      { sku: "mug", unitPrice: 1200, quantity: 2 },
      { sku: "returned-mug", unitPrice: 1200, quantity: -1 },
    ]),
    2400,
  );
});

test("shipping is free from exactly $50, otherwise depends on the country", () => {
  assert.equal(shipping(5000, "US"), 0);
  assert.equal(shipping(4999, "US"), 599);
  assert.equal(shipping(4999, "DE"), 1499);
});
`;

const DISCOUNTS_AND_TOTAL = `
test("WELCOME5 takes $5 off, but never more than the order", () => {
  assert.equal(discount(2500, "WELCOME5"), 500);
  assert.equal(discount(300, "WELCOME5"), 300);
  assert.equal(discount(2500, "  welcome5 "), 500);
});

test("SAVE10 takes 10% off orders of $100 or more", () => {
  assert.equal(discount(20000, "SAVE10"), 2000);
  assert.equal(discount(10000, "save10"), 1000);
  assert.equal(discount(9999, "SAVE10"), 0);
});

test("no code or an unknown code gives no discount", () => {
  assert.equal(discount(2500), 0);
  assert.equal(discount(2500, "BOGUS"), 0);
});

test("total applies the discount before shipping", () => {
  assert.equal(total([{ sku: "mug", unitPrice: 2500, quantity: 1 }], "US", "WELCOME5"), 2599);
  assert.equal(total([{ sku: "lamp", unitPrice: 6000, quantity: 1 }], "DE", "WELCOME5"), 5500);
});
`;

/** The demo's stand-in for Claude: one partial round that also tries to edit the code, then a complete one. */
export const PARTIAL_TEST = HEADER + SUBTOTAL_AND_SHIPPING;
export const COMPLETE_TEST = HEADER + SUBTOTAL_AND_SHIPPING + DISCOUNTS_AND_TOTAL;

/** Mutants in pricing.ts that no test can catch, recognized by the line they change. */
const EQUIVALENT: { added: RegExp; reason: string }[] = [
  { added: /item\.quantity < 0\)/, reason: "A line with quantity 0 adds 0 to the total, so skipping it or adding it gives the same subtotal." },
  { added: /return result <= 0 \?/, reason: "When result is exactly 0 both branches return 0." },
  { added: /return false \? 0 : result/, reason: "result can't be negative: discounts never exceed the subtotal and shipping is never negative." },
];

async function claims(task: AgentTask): Promise<string> {
  const source = await readFile(join(task.cwd, "src/pricing.ts"), "utf8");
  const found: { id: string; reason: string }[] = [];
  for (const m of generateMutants("src/pricing.ts", source)) {
    const hit = EQUIVALENT.find((e) => e.added.test(mutantDiff(source, m).after.join("\n")));
    if (hit) found.push({ id: m.id, reason: hit.reason });
  }
  return `These three cannot be caught by any test:\n\`\`\`json\n${JSON.stringify({ equivalent: found }, null, 2)}\n\`\`\``;
}

export const demoScript: Script = async (task, turn): Promise<ScriptedTurn> => {
  if (turn === 1) {
    const pricing = await readFile(join(task.cwd, "src/pricing.ts"), "utf8");
    return {
      files: {
        "src/pricing.tripline.test.ts": PARTIAL_TEST,
        // Agents sometimes "fix" the code to make a test pass. tripline throws this away.
        "src/pricing.ts": pricing.replace("amount >= FREE_SHIPPING_THRESHOLD * 100", "amount > FREE_SHIPPING_THRESHOLD * 100"),
      },
      text: "Added tests for subtotal and shipping.",
    };
  }
  return { files: { "src/pricing.tripline.test.ts": COMPLETE_TEST }, text: `Covered discounts and totals. ${await claims(task)}` };
};

export const demoRunner = () => new ScriptedRunner(demoScript);

/** What `demo --check` asserts, so CI notices if the engine stops behaving. */
export function checkDemo(r: RunReport): string[] {
  const problems: string[] = [];
  const t = r.totals;
  if (t.mutants < 30) problems.push(`expected at least 30 mutants, got ${t.mutants}`);
  if (t.scoreBefore > 0.5) problems.push(`expected the weak suite to score at most 50%, got ${Math.round(t.scoreBefore * 100)}%`);
  if (t.detectedAfter !== t.mutants - 3) problems.push(`expected every mutant but 3 to be caught, got ${t.detectedAfter} of ${t.mutants}`);
  if (t.claimedEquivalent !== 3) problems.push(`expected 3 equivalent claims, got ${t.claimedEquivalent}`);
  if (t.discardedWrites < 1) problems.push("expected the edit to src/pricing.ts to be discarded");
  if (r.files[0]?.attempts.length !== 2) problems.push(`expected 2 rounds, got ${r.files[0]?.attempts.length ?? 0}`);
  if (!r.finalCheck.passed || r.written.length !== 1) problems.push("expected one test file to pass the final check and be written");
  return problems;
}
