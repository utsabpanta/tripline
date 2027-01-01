import { mutantDiff, type Mutant } from "@tripline/mutate";
import { withFile } from "./exec.js";

export interface PromptContext {
  sourceFile: string;
  source: string;
  testFile: string;
  testFileExists: boolean;
  existingTests: string[];
  testFileCommand: string;
}

export const SYSTEM_PROMPT = [
  "You are working for tripline, a tool that hardens test suites with mutation testing.",
  "You are in a disposable copy of the project. Only the one test file you are given may be written; every other change is discarded.",
  "Your tests are checked mechanically afterwards: they must pass on the unmodified code, pass repeatedly, and fail when each listed change is applied.",
  "Never weaken or delete existing tests, and never change production code to make a test pass.",
].join(" ");

function mutantBlock(source: string, m: Mutant): string {
  const d = mutantDiff(source, m);
  const lines = [...d.before.map((l) => `- ${l}`), ...d.after.map((l) => `+ ${l}`)].join("\n");
  return `### ${m.id} · line ${m.line} · ${m.mutator}\n\`\`\`diff\n${lines}\n\`\`\``;
}

const EQUIVALENT_FOOTER = [
  "When you are done, end your reply with this JSON block. List a change there only if nothing a real caller could do through the module's public behaviour can tell it apart from the original. There is no need for a test with inputs that make no sense, such as a price of NaN:",
  "```json",
  '{"equivalent": [{"id": "m0000abcd", "reason": "why no input can tell the difference"}]}',
  "```",
  'Use `{"equivalent": []}` if there are none.',
].join("\n");

export function initialPrompt(ctx: PromptContext, mutants: readonly Mutant[], hiddenCount: number): string {
  const existing = ctx.existingTests.length
    ? `Existing tests for this file, whose style, imports and framework you should follow: ${ctx.existingTests.map((t) => `\`${t}\``).join(", ")}.`
    : "There are no existing tests that import this file. Look at other tests in the project for the framework and import style.";
  return [
    `Mutation testing found ${mutants.length + hiddenCount} small changes to \`${ctx.sourceFile}\` that the current tests do not notice. Each one is a bug the suite would let through.`,
    "",
    ...mutants.map((m) => mutantBlock(ctx.source, m)),
    hiddenCount > 0 ? `\n(${hiddenCount} more will follow once these are covered.)` : "",
    "",
    `${ctx.testFileExists ? "Extend" : "Create"} \`${ctx.testFile}\` with tests that pass against the current code and fail if any one of these changes were made.${ctx.testFileExists ? " Keep every test that is already in it." : ""}`,
    "",
    "Rules:",
    `- Only create or edit \`${ctx.testFile}\`. Do not change \`${ctx.sourceFile}\` or any other file.`,
    "- Test observable behaviour through the module's exports, the way a caller would use it.",
    `- ${existing}`,
    "- Assert exact values and outcomes. Don't use snapshots, and don't write assertions that only check that something is defined or truthy.",
    "- Keep the tests deterministic: no network, no real clock, no randomness.",
    "- Give each test a name that says what behaviour it pins down, not which change it catches.",
    `- Run the new tests with: \`${withFile(ctx.testFileCommand, ctx.testFile)}\``,
    "",
    EQUIVALENT_FOOTER,
  ]
    .filter((l, i, all) => !(l === "" && all[i - 1] === ""))
    .join("\n");
}

export interface Feedback {
  failedOnOriginal?: string;
  passedRuns?: { passed: number; total: number };
  discarded: string[];
  noTestFile: boolean;
  /** Changes the file caught before this round, and no longer does. */
  lost?: Mutant[];
  newlyKilled: Mutant[];
  stillAlive: Mutant[];
  /** Which of `stillAlive` the agent hasn't seen before. */
  isNew?: (m: Mutant) => boolean;
  hiddenCount: number;
}

export function feedbackPrompt(ctx: PromptContext, fb: Feedback): string {
  const parts: string[] = ["tripline checked your work in a clean copy of the project."];
  if (fb.discarded.length) {
    parts.push(`Your changes to ${fb.discarded.map((f) => `\`${f}\``).join(", ")} were thrown away. Only \`${ctx.testFile}\` may be changed.`);
  }
  if (fb.noTestFile) {
    parts.push(`\`${ctx.testFile}\` does not exist. Write the tests there.`);
  } else if (fb.failedOnOriginal !== undefined) {
    parts.push(`The tests fail against the unmodified code, so none of them can be accepted. Output:\n\`\`\`\n${fb.failedOnOriginal}\n\`\`\``);
  } else if (fb.passedRuns && fb.passedRuns.passed < fb.passedRuns.total) {
    parts.push(`The tests passed only ${fb.passedRuns.passed} of ${fb.passedRuns.total} runs against unmodified code. Make them deterministic.`);
  }
  if (fb.lost?.length) {
    parts.push(
      `\`${ctx.testFile}\` used to catch these changes and no longer does, so this version can't be accepted. Bring back the tests you removed or weakened:`,
      ...fb.lost.map((m) => mutantBlock(ctx.source, m)),
    );
  }
  if (fb.newlyKilled.length) parts.push(`These changes are now caught: ${fb.newlyKilled.map((m) => m.id).join(", ")}.`);
  if (fb.stillAlive.length) {
    const fresh = fb.stillAlive.filter((m) => fb.isNew?.(m));
    const seen = fb.stillAlive.filter((m) => !fresh.includes(m));
    if (seen.length) parts.push("Your tests still pass with these changes:", ...seen.map((m) => mutantBlock(ctx.source, m)));
    if (fresh.length) parts.push("These are the next changes to cover. You haven't seen them before:", ...fresh.map((m) => mutantBlock(ctx.source, m)));
    if (fb.hiddenCount > 0) parts.push(`(${fb.hiddenCount} more after these.)`);
    parts.push(`Strengthen \`${ctx.testFile}\` so it fails for each one, or explain why one cannot be detected.`);
  }
  parts.push(EQUIVALENT_FOOTER);
  return parts.join("\n\n");
}

export interface EquivalentClaim {
  id: string;
  reason: string;
}

/** Pull the `{"equivalent": [...]}` block out of the agent's final message. Tolerant of fences and prose. */
export function parseEquivalentClaims(text: string): EquivalentClaim[] {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) if (m[1]) candidates.push(m[1]);
  const bare = text.lastIndexOf('{"equivalent"');
  if (bare !== -1) candidates.push(text.slice(bare));
  for (const c of candidates.reverse()) {
    const start = c.indexOf("{");
    const end = c.lastIndexOf("}");
    if (start === -1 || end <= start) continue;
    try {
      const parsed = JSON.parse(c.slice(start, end + 1)) as { equivalent?: unknown };
      if (!Array.isArray(parsed.equivalent)) continue;
      return parsed.equivalent
        .filter((e): e is { id: string; reason?: unknown } => !!e && typeof (e as { id?: unknown }).id === "string")
        .map((e) => ({ id: e.id, reason: typeof e.reason === "string" ? e.reason : "" }));
    } catch {
      // try the next candidate
    }
  }
  return [];
}
