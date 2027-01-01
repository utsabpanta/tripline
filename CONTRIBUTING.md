# Contributing

Thanks for helping. tripline is an Nx monorepo with npm workspaces.

```sh
npm ci
npx nx run-many -t build typecheck test   # or: npx nx affected -t build typecheck test
npm run lint
node packages/cli/dist/bin.js demo --check
npm run e2e   # install tripline in new Vitest, Jest, Mocha and node --test projects and use it
```

Node 22.18 or newer is needed (the example project uses Node's built-in TypeScript support).

## Where things live

- `packages/mutate`: mutators. A new mutator needs a case in `src/mutator.ts`, a name in `src/types.ts` (adding it to `DEFAULT_MUTATORS` moves everyone's score), and tests showing both what it changes and what it must leave alone.
- `packages/agent`: how tripline talks to Claude Code. The permission policy in `src/policy.ts` is security-relevant; changes need tests in `test/policy.test.ts`.
- `packages/core`: workspaces, the survey, the hardening loop and verification. `test/run.test.ts` runs the whole pipeline on a small project with a scripted agent. `src/check.ts` gathers what `tripline check` needs and `src/judge.ts` decides; the decisions have no I/O in them, so test them there.
- `packages/cli`: commands and the demo. If you change the engine's behavior, `demo --check` tells you whether the demo still tells the same story.

## Principles

1. A mutant counts as caught only if a test run showed it. Never count the agent's word.
2. Nothing touches the user's working tree until the final full-suite check passes.
3. The agent gets the narrowest permissions that let it do the job.
4. Tests run without network access or Claude. Use `ScriptedRunner` for anything agent-shaped.

Commits: small, with a message that says why.
