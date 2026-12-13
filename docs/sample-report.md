# tripline report

**Mutation score: 36% → 93%** (15 → 39 of 42 mutants caught)

| | |
|---|---|
| Source files in scope | 1 |
| Mutants that survived the existing suite | 27 |
| Caught by new tests | 24 |
| The agent says cannot be caught (equivalent) | 3 |
| Test files written | 1 |
| Agent | scripted, 2 turns |
| Writes outside the test file, discarded | 1 |

## `src/pricing.ts`

`src/pricing.tripline.test.ts` catches **24 of 27** surviving mutants after 2 rounds.

| Mutant | Line | Change | Result |
|---|---|---|---|
| mcf97b7c4 | 15 | `item.quantity <= 0` → `false` | caught |
| m1c453ae2 | 16 | `*` → `/` | caught |
| m2e83f5ea | 26 | `!code` → `true` | caught |
| mfa3e5980 | 27 | `toUpperCase` → `toLowerCase` | caught |
| mff72e752 | 28 | `normalized === "WELCOME5"` → `false` | caught |
| m0bc5adfb | 28 | `normalized === "WELCOME5"` → `true` | caught |
| m2f403e9a | 28 | `===` → `!==` | caught |
| mded37e56 | 28 | `"WELCOME5"` → `""` | caught |
| mb4659a07 | 28 | `min` → `max` | caught |
| m0534b41c | 29 | `normalized === "SAVE10" && amount >= 10000` → `false` | caught |
| m10a3f430 | 29 | `normalized === "SAVE10" && amount >= 10000` → `true` | caught |
| m5b030a1e | 29 | `===` → `!==` | caught |
| ma788d319 | 29 | `"SAVE10"` → `""` | caught |
| m5db0a84c | 29 | `&&` → `||` | caught |
| m1cc626e8 | 29 | `>=` → `<` | caught |
| medfb127c | 29 | `>=` → `>` | caught |
| m74bfcc71 | 29 | `*` → `/` | caught |
| mc7cbe866 | 35 | `>=` → `>` | caught |
| m1ff76fe0 | 36 | `country === "US"` → `false` | caught |
| mb144fb79 | 36 | `country === "US"` → `true` | caught |
| m9c8a48e2 | 36 | `===` → `!==` | caught |
| m72b85838 | 36 | `"US"` → `""` | caught |
| mdc25d576 | 42 | `-` → `+` | caught |
| m6815169f | 43 | `+` → `-` | caught |
| m731ca63f | 15 | `<=` → `<` | equivalent, per the agent: A line with quantity 0 adds 0 to the total, so skipping it or adding it gives the same subtotal. |
| m118dd9eb | 44 | `result < 0` → `false` | equivalent, per the agent: result can't be negative: discounts never exceed the subtotal and shipping is never negative. |
| m4b158835 | 44 | `<` → `<=` | equivalent, per the agent: When result is exactly 0 both branches return 0. |

Discarded writes outside the test file: `src/pricing.ts`.

---
Every mutant marked caught was checked mechanically: the new test file passes on the unmodified code on every repeated run, and fails when that one change is applied. Equivalent-mutant claims are the agent's opinion and never count as caught.
