# tripline in CI

There are three ways to use tripline in CI. The first two need no Claude access at all.

## 1. Gate pull requests on the mutation score (no agent)

`tripline survey` only runs mutation testing. Scope it to the lines a pull request changed and fail the job if too many changes go unnoticed:

```yaml
name: Test strength
on: pull_request
jobs:
  survey:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      # tripline isn't on npm yet. The npm package of that name is someone else's, so don't use npx here.
      - run: |
          git clone --depth 1 https://github.com/utsabpanta/tripline "$RUNNER_TEMP/tripline"
          cd "$RUNNER_TEMP/tripline" && npm ci && npm run build && npm link ./packages/cli
      - run: tripline survey --since origin/${{ github.base_ref }} --min-score 70
      - if: always()
        run: cat .tripline/report.md >> "$GITHUB_STEP_SUMMARY"
```

## 2. Judge the tests in a pull request (no agent)

`tripline check` turns down new tests that add nothing and finds tests that got weaker. Use the same job as above with this step in place of `survey`:

```yaml
      - run: tripline check --since origin/${{ github.base_ref }}
```

It exits with 1 when tests need fixing, and with 3 when an expected result changed and a person has to say whether that was intended. To let those through with a warning, and leave the decision to the reviewer:

```yaml
      - run: |
          tripline check --since origin/${{ github.base_ref }} || code=$?
          if [ "${code:-0}" = 3 ]; then echo "::warning::An expected test result changed. See the log."; exit 0; fi
          exit "${code:-0}"
```

## 3. Have Claude Code write the missing tests

`tripline run` calls Claude Code, so the runner needs Claude Code installed and signed in the way your company allows for automation. tripline never reads or stores credentials; it starts `claude` (or the Agent SDK) and inherits its login.

Common setups:

| Your company uses | What the job needs |
| --- | --- |
| Claude for Work (Team or Enterprise) | A token from `claude setup-token`, stored as the `CLAUDE_CODE_OAUTH_TOKEN` secret, if your admin permits automation with it |
| Amazon Bedrock | `CLAUDE_CODE_USE_BEDROCK=1` plus AWS credentials (OIDC role recommended) |
| Google Vertex AI | `CLAUDE_CODE_USE_VERTEX=1` plus Google credentials (workload identity recommended) |
| Microsoft Foundry | `CLAUDE_CODE_USE_FOUNDRY=1` plus its environment variables |
| An API key | `ANTHROPIC_API_KEY` |

Check your organization's policy before running Claude Code unattended. The example below writes tests in dry-run mode and posts the report; drop `--dry-run` and add a step that commits or opens a pull request once you trust it.

```yaml
name: Harden tests
on:
  workflow_dispatch:
jobs:
  harden:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npm install -g @anthropic-ai/claude-code
      # tripline isn't on npm yet. The npm package of that name is someone else's, so don't use npx here.
      - run: |
          git clone --depth 1 https://github.com/utsabpanta/tripline "$RUNNER_TEMP/tripline"
          cd "$RUNNER_TEMP/tripline" && npm ci && npm run build && npm link ./packages/cli
      - run: tripline run --since origin/main --dry-run
        env:
          CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      - if: always()
        run: cat .tripline/report.md >> "$GITHUB_STEP_SUMMARY"
```

`--json` prints the whole report on stdout for other tools; `.tripline/report.json` has the same data.
