import type { AgentRunner } from "@tripline/agent";
import type { Mutant } from "@tripline/mutate";
import type { TriplineConfig } from "./config.js";
import { runCommand, withFile } from "./exec.js";
import { feedbackPrompt, initialPrompt, parseEquivalentClaims, SYSTEM_PROMPT, type EquivalentClaim, type PromptContext } from "./prompts.js";
import { isDetected, runMutants } from "./survey.js";
import type { Workspace, WorkspacePool } from "./workspace.js";

export interface AttemptRecord {
  attempt: number;
  /** The agent finished without an error. */
  agentOk: boolean;
  agentError?: string;
  /** Files outside the target that the agent changed; tripline discarded them. */
  discarded: string[];
  /** Tool calls the runner refused. */
  denied: string[];
  /** Runs that passed against unmodified code, out of `stability`. Zero if there was no test file. */
  passedRuns: number;
  stable: boolean;
  killed: string[];
  costUsd?: number;
  turns?: number;
  durationMs: number;
}

export interface FileResult {
  sourceFile: string;
  testFile: string;
  survivorsBefore: Mutant[];
  /** Mutants the accepted test file catches. */
  killed: Mutant[];
  /** Mutants still undetected, with what the agent said about them, if anything. */
  remaining: { mutant: Mutant; claimedEquivalent?: string }[];
  attempts: AttemptRecord[];
  accepted: boolean;
  /** Why nothing was accepted, in plain words. */
  rejectedBecause?: string;
  /** The accepted test file's content. */
  testContent?: string;
}

export interface HardenDeps {
  config: TriplineConfig;
  runner: AgentRunner;
  agentWorkspace: Workspace;
  verifyPool: WorkspacePool;
  testTimeoutMs: number;
  onAttempt?: (file: string, record: AttemptRecord, totalSurvivors: number) => void;
}

interface Verification {
  passedRuns: number;
  failureOutput?: string;
  killed: Set<string>;
  /** Mutants the test file caught before, and this version doesn't. */
  lost: Mutant[];
}

/** Check a candidate test file: green on unmodified code `stability` times, then red against each mutant. */
async function verify(deps: HardenDeps, ctx: PromptContext, content: string, survivors: readonly Mutant[], keep: readonly Mutant[] = []): Promise<Verification> {
  const { config, verifyPool, testTimeoutMs } = deps;
  const command = withFile(config.testFileCommand, ctx.testFile);
  const sources = new Map([[ctx.sourceFile, ctx.source]]);

  const clean = await verifyPool.use(async (ws) => {
    await ws.write(ctx.testFile, content);
    try {
      let passedRuns = 0;
      let failureOutput: string | undefined;
      for (let i = 0; i < config.stability; i++) {
        const r = await runCommand(command, ws.dir, testTimeoutMs);
        if (r.exitCode === 0 && !r.timedOut) passedRuns++;
        else {
          failureOutput ??= r.timedOut ? `(timed out after ${Math.round(testTimeoutMs / 1000)}s)\n${r.output}` : r.output;
          if (passedRuns === 0) break; // failing outright: no point repeating
        }
      }
      return { passedRuns, failureOutput };
    } finally {
      await ws.restore(ctx.testFile);
    }
  });

  const killed = new Set<string>();
  if (clean.passedRuns !== config.stability) return { ...clean, killed, lost: [] };

  // Every workspace in the pool needs the candidate test file while mutants run.
  await Promise.all(verifyPool.all.map((ws) => ws.write(ctx.testFile, content)));
  let lost: Mutant[];
  try {
    const outcomes = await runMutants([...survivors, ...keep], sources, verifyPool, () => command, testTimeoutMs);
    const caught = new Set(outcomes.filter((o) => isDetected(o.status)).map((o) => o.mutant.id));
    for (const m of survivors) if (caught.has(m.id)) killed.add(m.id);
    lost = keep.filter((m) => !caught.has(m.id));
  } finally {
    await Promise.all(verifyPool.all.map((ws) => ws.restore(ctx.testFile)));
  }
  return { ...clean, killed, lost };
}

function tail(text: string, lines = 40): string {
  return text.trim().split("\n").slice(-lines).join("\n");
}

/**
 * The loop for one source file: ask the agent for tests, check them mechanically, feed back
 * what is still uncaught, and keep the best test file that passed every check.
 */
export async function hardenFile(
  deps: HardenDeps,
  ctx: PromptContext,
  survivors: readonly Mutant[],
  /** Mutants in this file that the suite already catches. */
  detected: readonly Mutant[] = [],
): Promise<FileResult> {
  const { config, runner, agentWorkspace: ws } = deps;
  const attempts: AttemptRecord[] = [];
  let best: { content: string; killed: Set<string> } | undefined;
  let claims = new Map<string, string>();
  let sessionId: string | undefined;
  let alive = [...survivors];
  let previouslyKilled = new Set<string>();
  let lastFailure = "";

  // The test file may be there from an earlier run. What it catches has to stay caught.
  let keep: Mutant[] = [];
  if (ctx.testFileExists && detected.length) {
    const now = await verify(deps, ctx, await ws.read(ctx.testFile), detected);
    keep = detected.filter((m) => now.killed.has(m.id));
  }

  const visible = (list: readonly Mutant[]) => list.slice(0, config.maxMutantsPerPrompt);
  const shown = new Set(visible(alive).map((m) => m.id));
  let prompt = initialPrompt(ctx, visible(alive), Math.max(0, alive.length - config.maxMutantsPerPrompt));

  for (let n = 1; n <= config.attempts; n++) {
    const startedAt = Date.now();
    const before = await ws.snapshot();
    const result = await runner.run({
      prompt,
      cwd: ws.dir,
      systemPrompt: SYSTEM_PROMPT,
      allowedWrites: [ctx.testFile],
      allowedCommands: commandPrefixes(config.testFileCommand),
      resumeSessionId: sessionId,
      model: config.agent.model,
      maxTurns: config.agent.maxTurns,
      timeoutMs: config.agent.timeoutMs,
    });
    sessionId = result.sessionId ?? sessionId;

    const changed = await ws.changedFrom(before);
    const discarded = changed.filter((f) => f !== ctx.testFile);
    for (const f of discarded) await ws.restore(f);

    let content: string | undefined;
    try {
      content = await ws.read(ctx.testFile);
    } catch {
      content = undefined;
    }

    for (const c of parseEquivalentClaims(result.text)) claims.set(c.id, c.reason);

    const record: AttemptRecord = {
      attempt: n,
      agentOk: result.ok,
      agentError: result.error,
      discarded,
      denied: result.denied,
      passedRuns: 0,
      stable: false,
      killed: [],
      costUsd: result.costUsd,
      turns: result.turns,
      durationMs: 0,
    };

    let check: Verification | undefined;
    if (content !== undefined && content.trim() !== "") {
      check = await verify(deps, ctx, content, survivors, keep);
      record.passedRuns = check.passedRuns;
      record.stable = check.passedRuns === config.stability;
      record.killed = survivors.filter((m) => check?.killed.has(m.id)).map((m) => m.id);
      if (record.stable && check.lost.length === 0 && (!best || check.killed.size >= best.killed.size)) best = { content, killed: check.killed };
      if (check.failureOutput) lastFailure = tail(check.failureOutput);
    }
    record.durationMs = Date.now() - startedAt;
    attempts.push(record);

    const killedNow = check && record.stable && !check.lost.length ? check.killed : new Set<string>();
    alive = survivors.filter((m) => !killedNow.has(m.id) && !(best?.killed.has(m.id) ?? false));
    deps.onAttempt?.(ctx.sourceFile, record, survivors.length);

    const unresolved = alive.filter((m) => !claims.has(m.id));
    if (unresolved.length === 0 && record.stable && !check?.lost.length) break;
    if (!result.ok && !result.sessionId) break; // the agent could not start; another round won't help
    if (n === config.attempts) break;

    const newlyKilled = survivors.filter((m) => killedNow.has(m.id) && !previouslyKilled.has(m.id));
    previouslyKilled = new Set([...previouslyKilled, ...killedNow]);
    const toShow = unresolved.length ? unresolved : alive;
    prompt = feedbackPrompt(ctx, {
      noTestFile: content === undefined,
      failedOnOriginal: check && check.passedRuns === 0 ? lastFailure : undefined,
      passedRuns: check ? { passed: check.passedRuns, total: config.stability } : undefined,
      discarded,
      lost: visible(check?.lost ?? []),
      newlyKilled,
      stillAlive: visible(toShow),
      isNew: (m) => !shown.has(m.id),
      hiddenCount: Math.max(0, toShow.length - config.maxMutantsPerPrompt),
    });
    for (const m of visible(toShow)) shown.add(m.id);
  }

  claims = new Map([...claims].filter(([id]) => survivors.some((m) => m.id === id)));
  const killed = best ? survivors.filter((m) => best?.killed.has(m.id)) : [];
  const remaining = survivors
    .filter((m) => !killed.includes(m))
    .map((mutant) => ({ mutant, claimedEquivalent: claims.get(mutant.id) }));

  let rejectedBecause: string | undefined;
  if (!best || killed.length === 0) {
    const last = attempts[attempts.length - 1];
    if (!last) rejectedBecause = "no attempt was made";
    else if (!best && attempts.every((a) => !a.agentOk && a.passedRuns === 0 && a.killed.length === 0)) {
      rejectedBecause = `the agent did not produce a test file (${last.agentError ?? "no error reported"})`;
    } else if (!best && attempts.some((a) => a.stable)) rejectedBecause = "every candidate dropped something the test file already caught";
    else if (!best) rejectedBecause = "no candidate passed reliably against the unmodified code";
    else rejectedBecause = "the tests passed but caught none of the surviving mutants";
  }

  return {
    sourceFile: ctx.sourceFile,
    testFile: ctx.testFile,
    survivorsBefore: [...survivors],
    killed,
    remaining,
    attempts,
    accepted: !!best && killed.length > 0,
    rejectedBecause,
    testContent: best && killed.length > 0 ? best.content : undefined,
  };
}

/**
 * Turn a test command template into the prefixes the agent may run. `npx vitest run {file}`
 * becomes `npx vitest run`, which also allows running it with no file.
 */
export function commandPrefixes(template: string): string[] {
  const prefix = template.split("{file}")[0]?.trim() ?? template.trim();
  return [prefix || template.trim()];
}

export type { EquivalentClaim };
