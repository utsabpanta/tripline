---
description: Find the bugs your tests would miss in a file or folder, then write tests that tripline proves catch them
argument-hint: "[path or --since <ref>]"
---

Use the tripline skill to harden the tests for: $ARGUMENTS

If no path is given, use `--since origin/main` so only this branch's changes are checked. Start with `npx tripline survey`, work one source file at a time, and finish each file with `npx tripline verify`. Summarize the mutation score before and after.
