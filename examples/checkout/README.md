# checkout example

A small pricing module with tests that run every line (100% line coverage) and check almost nothing. Mutation testing finds that 27 of its 42 mutants survive.

```sh
node --test "src/**/*.test.ts"         # the weak tests pass
npx tripline survey                    # 36% mutation score
npx tripline demo                      # tripline hardens a copy of this folder
```

`tripline demo` copies this folder to a temp directory first, so the example stays weak for the next run.
