import type { RunReport } from "./run.js";

const pct = (x: number) => `${Math.round(x * 100)}%`;
const code = (s: string) => `\`${s.replace(/`/g, "ˋ").replace(/\s*\n\s*/g, " ").slice(0, 60)}\``;

/** A Markdown report suitable for a PR description or a CI job summary. */
export function renderMarkdown(r: RunReport): string {
  const t = r.totals;
  const lines: string[] = ["# tripline report", ""];
  if (t.mutants === 0) {
    lines.push("No mutants in scope. Nothing to harden.", "");
    return lines.join("\n");
  }
  lines.push(
    `**Mutation score: ${pct(t.scoreBefore)} → ${pct(t.scoreAfter)}** (${t.detectedBefore} → ${t.detectedAfter} of ${t.mutants} mutants caught)`,
    "",
    "| | |",
    "|---|---|",
    `| Source files in scope | ${r.sourceFiles} |`,
    `| Mutants that survived the existing suite | ${r.survey.survived} |`,
    `| Caught by new tests | ${t.newlyCaught} |`,
    `| The agent says cannot be caught (equivalent) | ${t.claimedEquivalent} |`,
    `| Test files ${r.dryRun ? "that would be written" : "written"} | ${r.written.length} |`,
    `| Agent | ${r.runner}${t.agentTurns ? `, ${t.agentTurns} turns` : ""}${t.costUsd ? `, ~$${t.costUsd.toFixed(2)} API-equivalent` : ""} |`,
    `| Writes outside the test file, discarded | ${t.discardedWrites} |`,
    "",
  );
  if (r.survey.skipped) lines.push(`> Only ${t.mutants} of ${t.mutants + r.survey.skipped} mutants were tried, so the score covers those alone.`, "");
  if (r.finalCheck.ran && !r.finalCheck.passed) {
    lines.push("> **Nothing was written.** The full suite failed with the new tests added together:", "", "```", r.finalCheck.output ?? "", "```", "");
  }
  for (const f of r.files) {
    lines.push(`## \`${f.sourceFile}\``, "");
    if (f.accepted) {
      const rounds = `${f.attempts.length} round${f.attempts.length === 1 ? "" : "s"}`;
      lines.push(`\`${f.testFile}\` catches **${f.killed.length} of ${f.survivorsBefore.length}** surviving mutants after ${rounds}.`, "");
    } else {
      lines.push(`No test file accepted: ${f.rejectedBecause ?? "unknown reason"}.`, "");
    }
    lines.push("| Mutant | Line | Change | Result |", "|---|---|---|---|");
    for (const m of f.killed) lines.push(`| ${m.id} | ${m.line} | ${code(m.original)} → ${code(m.replacement)} | caught |`);
    for (const { mutant: m, claimedEquivalent } of f.remaining) {
      const verdict =
        claimedEquivalent !== undefined
          ? `equivalent, per the agent: ${claimedEquivalent.replace(/\|/g, "/").replace(/\n/g, " ").slice(0, 160)}`
          : "still survives";
      lines.push(`| ${m.id} | ${m.line} | ${code(m.original)} → ${code(m.replacement)} | ${verdict} |`);
    }
    lines.push("");
    const discarded = [...new Set(f.attempts.flatMap((a) => a.discarded))];
    if (discarded.length) lines.push(`Discarded writes outside the test file: ${discarded.map((d) => `\`${d}\``).join(", ")}.`, "");
  }
  lines.push(
    "---",
    "Every mutant marked caught was checked mechanically: the new test file passes on the unmodified code on every repeated run, " +
      "and fails when that one change is applied. Equivalent-mutant claims are the agent's opinion and never count as caught.",
    "",
  );
  return lines.join("\n");
}
