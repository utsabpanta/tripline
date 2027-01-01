<h1 align="center">tripline</h1>

<p align="center">
  <b>Find the bugs your tests would miss. Have Claude Code write the tests that catch them.<br>Every new test is proven by mutation testing. No API key.</b>
</p>

<p align="center">
  <a href="https://github.com/utsabpanta/tripline/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/utsabpanta/tripline/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 22.18+" src="https://img.shields.io/badge/node-%E2%89%A522.18-brightgreen">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-blue">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-black"></a>
</p>

---

Coverage tells you a line ran. It doesn't tell you whether any test would notice if that line were wrong.

Here's the pricing module in [`examples/checkout`](examples/checkout). Its tests reach every line, so coverage reports 100%:

```ts
export function shipping(amount: number, country: string): number {
  if (amount >= FREE_SHIPPING_THRESHOLD * 100) return 0;   // free from $50
  return country === "US" ? 599 : 1499;
}
```

Change `>=` to `>`, and a customer who spends exactly $50 pays $5.99 for shipping. Every test still passes. Mutation testing makes small changes like that one, called **mutants**, and runs your tests against each. **27 of the 42 mutants in this file survive the existing suite.** Each survivor is a bug your tests would ship.

tripline finds the survivors, has Claude Code write tests that catch them, and then checks each test itself. A test is accepted only when it passes on your real code every time and fails when the mutant is applied. The agent's word doesn't count.

```console
$ tripline demo     # offline: a scripted agent stands in for Claude
› Running the suite once unmodified: node --test "src/**/*.test.ts"
› Mutation testing 42 mutants in 1 file
› Asking scripted for tests that catch 27 surviving mutants
  src/pricing.ts  27 surviving mutants
    round 1  caught 7/27 · stable on 2 runs · discarded writes to src/pricing.ts
    round 2  caught 24/27 · stable on 2 runs
› Running the whole suite with the new tests
› Writing accepted tests

Mutation score 36% → 93%  (15 → 39 of 42 caught)
  + src/pricing.tripline.test.ts  wrote, catches 24 of 27
      line 15  <= → <  equivalent, says the agent: A line with quantity 0 adds 0 to the total…
      line 44  result < 0 → false  equivalent, says the agent: result can't be negative…
      line 44  < → <=  equivalent, says the agent: When result is exactly 0 both branches return 0.

1 write outside the test file discarded · 2 agent turns · 8s
```

In round 1 the stand-in agent also edits `src/pricing.ts`, the way real agents sometimes "fix" code to make a test pass, and tripline throws that edit away. The three survivors it couldn't catch are listed with the agent's reasons, but they never count toward the score. `tripline demo` runs offline, with a scripted agent playing Claude's part; the mutation testing and every check in it are real. `tripline demo --live` uses Claude Code. The full report is in [docs/sample-report.md](docs/sample-report.md).

## Quick start

You need Node 22.18 or newer and a git repository. You need [Claude Code](https://claude.com/claude-code), signed in, only for `tripline run`.

**1. Install it.** tripline isn't on npm yet, so build it once and link the command:

```sh
git clone https://github.com/utsabpanta/tripline
cd tripline
npm ci && npm run build
npm link ./packages/cli
tripline demo              # optional: 8 seconds, offline, no Claude
```

To update it later, run `git pull && npm ci && npm run build` in the same folder.

> **Don't use `npx tripline`.** That name on npm belongs to an unrelated package.

**2. Look at your own tests.** In your project's folder:

```sh
tripline doctor            # is everything set up, and do your tests pass?
tripline survey src/       # which bugs would your tests miss?
```

The survey prints a score and the first few bugs. The full list is in `.tripline/report.md`.

**3. Do something about it:**

```sh
tripline run src/billing   # have Claude Code write the missing tests for one folder
tripline check             # judge the tests that you or an agent added in this branch
```

Add `--dry-run` to `run` to see the result without writing anything, or `--since origin/main` to look only at the lines your branch changed.

## Who it's for

Engineers whose company gives them **Claude Code** or the **Claude Agent SDK** but no personal Anthropic API key. tripline never asks for a key. It starts the `claude` you already use, or the Agent SDK, and inherits however your company signs you in: a Claude for Work seat, SSO, Amazon Bedrock, Google Vertex AI or Microsoft Foundry. It never reads or stores credentials.

## How it works

```mermaid
flowchart LR
    A[Your code + tests] --> B[Scope<br/>paths or --since]
    B --> C[Mutate<br/>TypeScript AST]
    C --> D[Run tests<br/>per mutant]
    D -->|survivors| E[Claude Code<br/>writes one test file]
    E --> F{Verify}
    F -->|passes on real code N times,<br/>fails on each mutant| G[Final full-suite check]
    F -->|still survivors| E
    G --> H[Write tests + report]
```

1. **Scope.** Whole folders, or only the lines changed since a git ref (`--since origin/main`), so a pull request takes minutes, not hours.
2. **Mutate.** 13 mutators work on the TypeScript syntax tree: boundaries (`<` → `<=`), operators, conditions, booleans, strings, arrays, objects, method swaps (`some` ↔ `every`, `Math.min` ↔ `Math.max`) and function bodies. Types, imports and logging aren't touched.
3. **Survey.** Your own test command runs against each mutant in parallel throwaway copies of the project, with `node_modules` linked rather than copied. Your working tree is never modified during the run.
4. **Harden.** For each file with survivors, Claude Code gets the source, the existing tests' style, and a diff for each survivor. It may read anything, write exactly one file (`pricing.tripline.test.ts`), and run only your test command on it. Every other tool call is refused, unless your own Claude Code settings already allow it. Connected services (MCP servers) are left out.
5. **Verify.** tripline runs the new test file on the unmodified code `stability` times (default 3), then against every survivor. What's still alive goes back to the same Claude session for another round (default 3 rounds).
6. **Write.** The accepted test files run together with your whole suite one last time. Only then is anything written to your project.

## Guarantees

- **A caught mutant is a fact, not a claim.** Every one was checked by running the test.
- **Flaky tests are rejected.** A test file must pass on unmodified code on every repeated run.
- **The agent can't touch your code.** Writes outside the target test file are blocked by permission rules, and any that get through are detected and discarded. The report counts them.
- **Equivalent mutants stay honest.** When the agent says a mutant can't be caught, the reason is shown and the mutant still counts as surviving. Meta's [ACH paper](https://arxiv.org/abs/2501.12862) measured LLM equivalence judgments at 0.79 precision raw, so tripline treats them as opinions.
- **Nothing is written if your suite breaks.** A final full-suite run gates every write, and a red suite at the start stops the run before it begins.

## Settings

Most projects need none. A setting tripline doesn't know is an error, so a typo can't go unnoticed. tripline reads `tripline.config.json` or `package.json#tripline`. `tripline init` writes one with your test runner detected (Vitest, Jest, Mocha or `node --test`). Any runner works, as long as you tell tripline how to run the whole suite and how to run one file:

```json
{
  "testCommand": "npx vitest run",
  "testFileCommand": "npx vitest run {file}",
  "include": ["src/**/*.ts"]
}
```

| Option | Default | |
| --- | --- | --- |
| `testCommand` | detected | Runs the whole suite. Must pass before tripline starts. |
| `testFileCommand` | detected | Runs one test file; `{file}` is replaced with its path. |
| `include` / `exclude` | all JS/TS, minus tests, configs, scripts, `dist` | Which source files to mutate. |
| `testFilePattern` | `{dir}/{name}.tripline.test{ext}` | Where new tests go. |
| `attempts` | `3` | Rounds per source file. |
| `stability` | `3` | Passes on unmodified code a new test file needs. |
| `concurrency` | half your cores, up to 4 | Parallel test workspaces. |
| `agents` | `2` | Source files hardened at once, each in its own Claude session. |
| `maxMutantsPerPrompt` | `15` | Survivors shown to the agent per round. |
| `mutators` | the usual 13, or all 16 for `check` | Use only some mutators, e.g. `["EqualityOperator"]`. |
| `agent.runner` | `claude-cli` | `claude-cli` or `agent-sdk` (install `@anthropic-ai/claude-agent-sdk`). |
| `agent.model` | your Claude Code default | Model passed to Claude Code. |

Skip code with `// tripline-disable-next-line`, `// tripline-disable-line` or `// tripline-disable-file`.

## Check the tests an agent wrote

`survey` and `run` find tests you're missing. `tripline check` looks at the tests a change adds or edits, and asks whether they're worth having. Agents like to add a new file of tests next to the one that already covers the code, write checks that can't fail, or edit an expected result until the suite is green.

```console
$ tripline check

5 test problems to fix

For whoever wrote the tests
  src/pricing.weekly.test.ts:8  "weekly discount > quote is a function"
      No mutant makes it fail, and it passes without the change.
      Delete it, or check a result that would be wrong if the code were.
  src/pricing.weekly.test.ts:30  "weekly discount > a 2-day rental has no discount"
      Everything it catches was already caught by "charges by the day".
      Delete it. If the change adds a case, put that case in "charges by the day" (src/pricing.test.ts:7).
  …

New, and worth having
  + src/pricing.weekly.test.ts:18  "weekly discount > takes 10% off a 10-day rental"
      the only test that fails without this change
      "charges by the day" catches much of the same. Could this be one more case there?
```

It works like `survey`, but records which test catches which mutant, then judges each test by what only it catches:

| It finds | Who settles it |
| --- | --- |
| A new test that no mutant can break | whoever wrote it |
| A new test that catches only what existing tests already catch, with the one to update instead | whoever wrote it |
| New tests that repeat each other | whoever wrote it |
| A changed, skipped or deleted test that used to catch a mutant nothing catches now | whoever wrote it |
| An old test that fails on the new code, because its expected result was edited or it was removed | a person |
| Old tests that can't run any more, such as after a rename | a person |
| A test, new or deleted, that runs code tripline can't follow or may not mutate, such as a command | a person |

To find edited expectations, it runs the **old** tests against the **new** code, so a changed answer can't hide in a long diff. Renaming and moving tests is fine.

It compares with `origin/main` unless you say `--since`, and includes uncommitted work. It exits with 0 when there's nothing to do, 1 when tests need fixing, 3 when only a person can decide, and 2 when tripline couldn't run. It works on copies and doesn't change your files, though Vitest keeps its usual cache in `node_modules`.

- **Limits.** It reads results test by test, which works for `node --test` and Vitest so far. It tries up to 200 mutants (`--max-mutants`), changed lines first, and takes about your suite's time multiplied by that number, divided by `concurrency`. If it can't try them all, or some of them hang, it says so instead of calling a test useless.
- **Which files are tests.** Anything named `*.test.*` or `*.spec.*` or kept in `__tests__`, and with `node --test` also the other names Node runs, if the file imports `node:test`.
- **Tests made in a loop.** Rows of `test.each` and the like have no name of their own in the code. They can be found worth having, but never useless.
- **It can be wrong.** A test can matter for a reason no mutant shows, like a promise in a public API. Put `// tripline: keep <reason>` above it, and the decision goes to a person.
- **Three more mutators.** `check` also moves whole numbers by one, takes one value out of a template string, and leaves out calls. `survey` and `run` keep their usual 13, so existing scores don't move. Add `NumericLiteral`, `TemplateLiteral` or `CallRemoval` to `mutators` to use them there too.

## Use it inside Claude Code

If you'd rather write the tests in your interactive session, install the plugin. It uses the `tripline` command, so do step 1 of the [quick start](#quick-start) first. Claude then runs `tripline survey`, writes the tests, and proves each one with `tripline verify`.

```
/plugin marketplace add utsabpanta/tripline
/plugin install tripline@tripline
/tripline:harden src/billing
```

`tripline verify <testFile>` works on its own too, against whatever test file you or Claude wrote: it reports how many surviving mutants that file catches.

## In CI

`tripline survey --since origin/main --min-score 70` gates pull requests on how well the changed lines are tested, and needs no Claude access at all. `tripline check` does the same for the tests in a pull request. To have Claude write the missing tests in CI, you need a Claude for Work token, Bedrock, Vertex or Foundry. All three setups are in [docs/ci.md](docs/ci.md).

## How it compares

| | Finds weak tests | Writes tests | Checks the tests it writes | Needs an API key | Status |
| --- | --- | --- | --- | --- | --- |
| **tripline** | mutation testing | Claude Code | yes, against each mutant, repeated runs | no | active |
| [Stryker](https://stryker-mutator.io) | mutation testing | no | n/a | no | active |
| [Qodo Cover](https://github.com/qodo-ai/qodo-cover) | coverage | yes | coverage only | yes (LLM provider key) | archived |
| [Mutahunter](https://github.com/codeintegrity-ai/mutahunter) | LLM-made mutants | no | n/a | yes (LLM provider key) | |
| Asking an agent to "add tests" | no | yes | no | depends | |

Stryker is the standard for JS mutation testing, and tripline doesn't replace it. `@tripline/mutate` can read Stryker's `mutation-testing-report-schema` reports, and using a Stryker run as tripline's survey is on the roadmap.

## Why mutation testing

- Mutants are a valid stand-in for real faults: test suites that catch more mutants catch more real bugs ([Just et al., FSE 2014](https://homes.cs.washington.edu/~mernst/pubs/mutation-effectiveness-fse2014-abstract.html)).
- Google runs mutation testing in code review, scoped to the lines a change touches, and reports surviving mutants to developers alongside other review findings ([Petrović & Ivanković, ICSE SEIP 2018](https://research.google/pubs/state-of-mutation-testing-at-google/)).
- Meta's ACH system used LLMs to write tests that kill mutants. Engineers accepted 73% of those tests ([Foster et al., FSE 2025](https://arxiv.org/abs/2501.12862)).

tripline puts that loop on your own machine and your own Claude Code login.

## FAQ

**What does it cost?** It uses whatever Claude Code access your company gives you. With the CLI runner, the report shows turns, and the API-equivalent cost when Claude Code reports one. Scoping with `--since` keeps runs small.

**How long does it take?** About as long as your tests take, multiplied by the number of mutants, divided by `concurrency`, plus agent time. The demo takes about 8 seconds. Scope by path or `--since` on large codebases.

**Which languages?** JavaScript and TypeScript (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`), with any test runner. `tripline check` needs Vitest or `node --test`.

**Monorepos?** Yes, from the top folder (`tripline survey packages/billing`) or inside a package. Packages that import each other by name are tested against the mutant too, unless they're used through build output such as `dist`. Then a bug that only another package's tests would catch is listed as missed.

**Does it edit my existing tests?** No. It only writes `*.tripline.test.*` files. If one is already there, the new version has to catch everything the old one did. Rename or merge them as you like.

**Can I trust Claude in an unattended run?** tripline's design doesn't require trust. Writes are confined to one file, every result is re-checked by running the tests, and nothing lands unless your full suite passes.

## Project layout

An [Nx](https://nx.dev) monorepo in strict TypeScript.

| Package | |
| --- | --- |
| [`packages/mutate`](packages/mutate) | Mutant generation on the TypeScript AST, diff scoping, Stryker report import |
| [`packages/agent`](packages/agent) | Claude Code runners (CLI and Agent SDK) and the write-permission policy |
| [`packages/core`](packages/core) | Workspaces, survey, the hardening loop, verification, `check`, reports |
| [`packages/cli`](packages/cli) | The `tripline` command and the demo |
| [`plugin`](plugin) | Claude Code plugin with the `/tripline:harden` command |
| [`examples/checkout`](examples/checkout) | The demo project: 100% line coverage, 36% mutation score |

```sh
npm ci
npx nx run-many -t build typecheck test
npm run lint
node packages/cli/dist/bin.js demo --check
npm run e2e   # install tripline in new Vitest, Jest, Mocha and node --test projects and use it
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
