import type { CheckFinding, CheckReport, EarnedTest, TestRef } from "@tripline/core";
import pc from "picocolors";

/** 0: nothing to do. 1: tests to fix. 3: only a person can say. (2 means tripline itself couldn't run.) */
export function checkExitCode(r: CheckReport): number {
  if (r.findings.some((f) => f.for === "agent")) return 1;
  return r.findings.length ? 3 : 0;
}

const where = (t: TestRef) => `${t.file}${t.line ? `:${t.line}` : ""}`;
const quote = (t: TestRef) => `"${t.name}"`;
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What is wrong, and what to do about it. */
function explain(f: CheckFinding): [problem: string, action: string] {
  switch (f.kind) {
    case "failing":
      return [`It fails: ${f.message}`, "Make the suite pass first."];
    case "proves-nothing":
      return [`No mutant makes it fail${f.passedBefore ? ", and it passes without the change" : ""}.`, "Delete it, or check a result that would be wrong if the code were."];
    case "already-covered": {
      const home = f.by[0] as TestRef;
      return [`Everything it catches was already caught by ${f.by.map(quote).join(", ")}.`, `Delete it. If the change adds a case, put that case in ${quote(home)} (${where(home)}).`];
    }
    case "repeats":
      return [`Everything it catches is also caught by ${f.by.map(quote).join(", ")}.`, "Keep one of them."];
    case "weakened":
      return [
        `The old version caught ${count(f.missed.length, "mutant")} that no test catches now, like ${f.missed[0]}`,
        f.removed ? "Bring the test back, or cover the same case elsewhere." : "Put the stronger check back.",
      ];
    case "expectation-changed":
      return [`The old version fails on the new code: ${f.message}`, `It was ${f.removed ? "removed" : "edited to match"}. Was this change in behavior asked for?`];
    case "old-tests-cannot-run":
      return [`The old version can't run on the new code: ${f.message}`, "Check by hand that nothing it promised was dropped."];
    case "not-judged":
      return f.removed
        ? ["It was removed, and tripline can't see which code it ran.", "Check by hand that nothing it covered was lost."]
        : ["It caught nothing, but tripline can't see all the code it runs, so that says little.", "Read it by hand."];
    case "asked-to-keep":
      return [`It adds nothing tripline can see. The author asks to keep it: ${f.reason}`, "Agree, or ask for it to go."];
  }
}

function earned(e: EarnedTest): string[] {
  const out = [`  ${pc.green("+")} ${pc.dim(where(e.test))}  ${quote(e.test)}`, `      ${pc.dim(`the only test that ${e.example ? `catches ${e.example}` : "fails without this change"}`)}`];
  if (e.near) out.push(`      ${pc.dim(`${quote(e.near)} catches much of the same. Could this be one more case there?`)}`);
  return out;
}

export function checkSummary(r: CheckReport): string {
  const agent = r.findings.filter((f) => f.for === "agent");
  const person = r.findings.filter((f) => f.for === "person");
  const out: string[] = [""];
  if (agent.length) out.push(pc.red(`${count(agent.length, "test problem")} to fix`));
  else if (person.length) out.push(pc.yellow(`${count(person.length, "decision")} for a person`));
  else if (!r.changedTestFiles) out.push("No tests changed");
  else if (r.undecided.length || r.mutants.skipped) out.push("Nothing to fix so far");
  else out.push(pc.green("The tests in this change earn their place"));

  const section = (title: string, findings: CheckFinding[]) => {
    if (!findings.length) return;
    out.push("", pc.bold(title));
    for (const f of findings) {
      const [problem, action] = explain(f);
      out.push(`  ${pc.dim(where(f.test))}  ${quote(f.test)}`, `      ${problem}`, `      ${pc.cyan(action)}`);
    }
  };
  section("For whoever wrote the tests", agent);
  section("For a person to decide", person);
  if (r.updated.length) out.push("", pc.bold("Updated, and they fail without this change"), ...r.updated.map((t) => `  ${pc.green("✓")} ${pc.dim(where(t))}  ${quote(t)}`));
  if (r.earned.length) out.push("", pc.bold("New, and worth having"), ...r.earned.flatMap(earned));
  if (r.undecided.length) {
    const why = {
      "mutants-skipped": "not every mutant it could catch was tried",
      "mutants-unclear": "some mutants hung, or stopped it from running",
      "named-at-run-time": "its name is made up as it runs, so it may be one row of a table",
    };
    out.push("", pc.bold("Caught nothing of their own, but that isn't the last word"));
    for (const u of r.undecided.slice(0, 10)) out.push(`  ${pc.dim(where(u.test))}  ${quote(u.test)}  ${pc.dim(why[u.because])}`);
    if (r.undecided.length > 10) out.push(`  and ${r.undecided.length - 10} more`);
  }
  if (r.uncaught.length) out.push("", pc.bold(`${count(r.uncaught.length, "mutant")} on the changed lines that no test importing that code catches`), ...r.uncaught.slice(0, 5).map((m) => `  ${m}`));
  const facts = [count(r.newTests, "new test"), count(r.mutants.tried, "mutant")];
  if (r.mutants.timedOut) facts.push(`${r.mutants.timedOut} hung and weren't counted`);
  out.push("", pc.dim(facts.join(" · ")));
  const { tried, skipped } = r.mutants;
  if (skipped) out.push(pc.yellow(`Only ${tried} of ${tried + skipped} mutants were tried, so a weakened test could be missed. Raise --max-mutants to try them all.`));
  return out.join("\n");
}
