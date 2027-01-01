#!/usr/bin/env node
import { VERSION, TriplineError } from "@tripline/core";
import { Command, Option } from "commander";
import pc from "picocolors";
import { checkCommandAction, demoAction, doctorAction, initAction, runCommandAction, surveyCommandAction, verifyCommandAction } from "./commands.js";

const program = new Command()
  .name("tripline")
  .description("Find the bugs your tests would miss, and have Claude Code write the tests that catch them.")
  .version(VERSION);

const runner = new Option("--runner <runner>", "how to reach Claude: the claude CLI or the Agent SDK").choices(["claude-cli", "agent-sdk"]);

const scoped = (cmd: Command) =>
  cmd
    .argument("[paths...]", "only these files or folders")
    .option("--since <ref>", "only lines changed since this git ref (plus uncommitted work)")
    .option("--max-mutants <n>", "test at most this many mutants")
    .option("--concurrency <n>", "parallel test workspaces")
    .option("--min-score <percent>", "exit 1 if the final mutation score is lower")
    .option("--cwd <dir>", "project root", ".")
    .option("--json", "print the report as JSON on stdout");

scoped(program.command("run").description("mutation-test, have Claude write tests for the survivors, verify them, write the ones that pass"))
  .addOption(runner)
  .option("--model <model>", "model for Claude Code to use")
  .option("--attempts <n>", "rounds per source file")
  .option("--stability <n>", "passes on unmodified code a new test file needs")
  .option("--agents <n>", "source files hardened at once")
  .option("--dry-run", "report what would be written, write nothing")
  .action(async (paths: string[], flags) => exit(await runCommandAction(paths, flags)));

scoped(program.command("survey").description("mutation-test only: show which bugs your tests would miss (no agent)")).action(
  async (paths: string[], flags) => exit(await surveyCommandAction(paths, flags)),
);

program
  .command("check")
  .description("judge the tests in this branch: which are useless, which got weaker, which expectations changed (no agent)")
  .option("--since <ref>", "what this work branched from (default: origin/main, or main)")
  .option("--max-mutants <n>", "test at most this many mutants, changed lines first", "200")
  .option("--concurrency <n>", "parallel test workspaces")
  .option("--cwd <dir>", "project root", ".")
  .option("--json", "print the report as JSON on stdout")
  .action(async (flags) => exit(await checkCommandAction(flags)));

program
  .command("verify")
  .description("check a test file against the last survey: green on unmodified code, red on each mutant")
  .argument("<testFile>")
  .option("--source <file>", "only mutants in this source file")
  .option("--cwd <dir>", "project root", ".")
  .option("--json", "print JSON")
  .action(async (testFile: string, flags) => exit(await verifyCommandAction(testFile, flags)));

program
  .command("doctor")
  .description("check Node, git, Claude Code and your test command")
  .option("--live", "also make one tiny Claude Code call to confirm your login works")
  .option("--cwd <dir>", "project root", ".")
  .action(async (flags) => exit(await doctorAction(flags)));

program
  .command("init")
  .description("write tripline.config.json and ignore .tripline/")
  .option("--cwd <dir>", "project root", ".")
  .action(async (flags) => exit(await initAction(flags)));

program
  .command("demo")
  .description("run tripline on a bundled example project; offline unless --live")
  .option("--live", "use Claude Code instead of the scripted agent")
  .option("--check", "fail unless the result matches what the demo should produce (for CI)")
  .option("--json", "print the report as JSON")
  .action(async (flags) => exit(await demoAction(flags)));

// Leave through the front door when stopped, so commands still running and temporary folders go too.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(130));

function exit(code: number): void {
  process.exitCode = code;
}

program.parseAsync().catch((err: unknown) => {
  if (err instanceof TriplineError) process.stderr.write(`${pc.red("tripline:")} ${err.message}\n`);
  else process.stderr.write(`${pc.red("tripline crashed:")} ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 2;
});
