import type { CheckEvent, RunEvent, RunReport } from "@tripline/core";
import pc from "picocolors";

const pct = (x: number) => `${Math.round(x * 100)}%`;
const short = (s: string, n = 48) => {
  const one = s.replace(/\s*\n\s*/g, " ");
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export interface Printer {
  event(e: RunEvent | CheckEvent): void;
  done(): void;
}

/** Live progress on stderr, so stdout stays clean for `--json`. */
export function progressPrinter(stream: NodeJS.WriteStream = process.stderr): Printer {
  const tty = !!stream.isTTY;
  let barShown = false;
  let lastBucket = -1;
  const clearBar = () => {
    if (barShown) {
      stream.write("\r\x1b[2K");
      barShown = false;
    }
  };
  const line = (s: string) => {
    clearBar();
    stream.write(`${s}\n`);
  };

  return {
    event(e) {
      switch (e.type) {
        case "phase":
          line(`${pc.cyan("›")} ${e.message}`);
          break;
        case "survey-progress": {
          if (tty) {
            const width = 28;
            const filled = Math.round((e.done / e.total) * width);
            stream.write(`\r\x1b[2K  ${pc.green("█".repeat(filled))}${pc.dim("░".repeat(width - filled))} ${e.done}/${e.total}`);
            barShown = true;
            if (e.done === e.total) clearBar();
          } else {
            const bucket = Math.floor((e.done / e.total) * 4);
            if (bucket !== lastBucket) {
              lastBucket = bucket;
              line(pc.dim(`  ${e.done}/${e.total} mutants run`));
            }
          }
          break;
        }
        case "file-start":
          line(`  ${pc.bold(e.file)}  ${pc.dim(`${e.survivors} surviving mutant${e.survivors === 1 ? "" : "s"}`)}`);
          break;
        case "attempt": {
          const r = e.record;
          const bits: string[] = [];
          if (!r.agentOk) bits.push(pc.red(`agent error: ${short(r.agentError ?? "unknown", 80)}`));
          if (r.passedRuns === 0 && r.agentOk) bits.push(pc.yellow("no passing test file"));
          else if (!r.stable) bits.push(pc.yellow(`passed ${r.passedRuns} of the clean runs, rejected`));
          else bits.push(`${pc.green(`caught ${r.killed.length}/${e.totalSurvivors}`)} ${pc.dim(`· stable on ${r.passedRuns} runs`)}`);
          if (r.discarded.length) bits.push(pc.magenta(`discarded writes to ${r.discarded.join(", ")}`));
          if (r.denied.length) bits.push(pc.dim(`${r.denied.length} tool call${r.denied.length === 1 ? "" : "s"} refused`));
          line(`    ${pc.dim(`round ${r.attempt}`)}  ${bits.join(pc.dim(" · "))}`);
          break;
        }
        case "file-done":
          break;
      }
    },
    done: clearBar,
  };
}

/** The end-of-run summary for humans. */
export function summary(r: RunReport, reportPath?: string): string {
  const t = r.totals;
  const out: string[] = [""];
  if (t.mutants === 0) {
    out.push("No mutants in scope. Nothing to do.");
    return out.join("\n");
  }
  if (r.files.length === 0) {
    out.push(
      `${pc.bold("Mutation score")} ${pct(t.scoreBefore)}  ${pc.dim(`(${t.detectedBefore} of ${t.mutants} mutants caught by your tests)`)}`,
    );
    if (r.surviving.length) {
      out.push("", `${r.surviving.length} survived. A few of them:`);
      for (const s of r.surviving.slice(0, 8)) out.push(`  ${pc.dim(`${s.file}:${s.line}`)}  ${short(s.original, 36)} ${pc.dim("→")} ${short(s.replacement, 36)}`);
    }
  } else {
    const arrow = t.scoreAfter > t.scoreBefore ? pc.green(pct(t.scoreAfter)) : pct(t.scoreAfter);
    out.push(`${pc.bold("Mutation score")} ${pct(t.scoreBefore)} → ${arrow}  ${pc.dim(`(${t.detectedBefore} → ${t.detectedAfter} of ${t.mutants} caught)`)}`);
    for (const f of r.files) {
      if (f.accepted) {
        const verb = r.written.includes(f.testFile) ? (r.dryRun ? "would write" : "wrote") : "not written";
        out.push(`  ${pc.green("+")} ${f.testFile}  ${pc.dim(`${verb}, catches ${f.killed.length} of ${f.survivorsBefore.length}`)}`);
      } else {
        out.push(`  ${pc.yellow("·")} ${f.sourceFile}  ${pc.dim(f.rejectedBecause ?? "no test accepted")}`);
      }
      for (const { mutant: m, claimedEquivalent } of f.remaining) {
        const why = claimedEquivalent !== undefined ? pc.dim(`equivalent, says the agent: ${short(claimedEquivalent, 60)}`) : pc.yellow("still survives");
        out.push(`      ${pc.dim(`line ${m.line}`)}  ${short(m.original, 28)} ${pc.dim("→")} ${short(m.replacement, 28)}  ${why}`);
      }
    }
    if (r.finalCheck.ran && !r.finalCheck.passed) {
      out.push("", pc.red("The full suite failed with the new tests added, so nothing was written:"), pc.dim(r.finalCheck.output ?? ""));
    }
    const facts: string[] = [];
    if (t.discardedWrites) facts.push(`${t.discardedWrites} write${t.discardedWrites === 1 ? "" : "s"} outside the test file discarded`);
    if (t.agentTurns) facts.push(`${t.agentTurns} agent turn${t.agentTurns === 1 ? "" : "s"}`);
    facts.push(`${Math.round(r.durationMs / 1000)}s`);
    out.push("", pc.dim(facts.join(" · ")));
  }
  if (r.survey.skipped) out.push("", pc.yellow(`Only ${t.mutants} of ${t.mutants + r.survey.skipped} mutants were tried, so the score covers those alone.`));
  if (reportPath) out.push(pc.dim(`Report: ${reportPath}`));
  return out.join("\n");
}
