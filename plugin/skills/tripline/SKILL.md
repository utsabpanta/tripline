---
name: tripline
description: Strengthen tests with mutation testing. Use when the user asks to harden, strengthen or check the quality of their tests, find bugs their tests would miss, raise a mutation score, or review whether new tests actually test anything. Works in JavaScript and TypeScript projects with any test runner.
---

# Hardening tests with tripline

tripline makes small deliberate bugs (mutants) in the source and runs the tests against each one. A mutant that the tests don't notice is a bug they would miss. Your job here is to write tests that catch those mutants. tripline checks every test you write mechanically, so don't claim a mutant is caught until `tripline verify` says so.

## Steps

1. Check the setup once: `tripline doctor`. If the command isn't found, ask the user to install it from https://github.com/utsabpanta/tripline. Never run it with `npx`: the npm package of that name is unrelated. If the test command is wrong, fix `testCommand` and `testFileCommand` in `tripline.config.json` (`tripline init` writes one).
2. Find the survivors. For a whole folder: `tripline survey src/billing`. For the current branch only: `tripline survey --since origin/main`. Results go to `.tripline/survey.json` and `.tripline/report.md`.
3. Pick one source file. Read it, read its existing tests, and read the surviving mutants for it in `.tripline/survey.json`: each has an `id`, `line`, `original` and `replacement`.
4. Write tests in a new file next to the source, named like `pricing.tripline.test.ts` for `pricing.ts`, in the style of the existing tests. Assert exact values. No snapshots, no randomness, no time or network.
5. Check them: `tripline verify src/pricing.tripline.test.ts --source src/pricing.ts`. It runs the file against the unmodified code several times, then against each mutant, and lists what still survives.
6. Repeat 4 and 5 until every mutant is caught or you can explain why one cannot be. A mutant that changes nothing observable (an equivalent mutant) is not a failure: tell the user which one and why, in one line.

## Rules

- Never change the source code to make a test pass or to kill a mutant. If a test reveals a real bug, stop and tell the user.
- Never edit or delete existing tests unless the user asks.
- Report the result as the numbers `tripline verify` printed, plus any mutants you believe are equivalent and why.
