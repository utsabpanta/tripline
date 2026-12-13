import { applyMutant, type Mutant } from "@tripline/mutate";
import { runCommand } from "./exec.js";
import type { WorkspacePool } from "./workspace.js";

export type MutantStatus = "killed" | "survived" | "timeout";

export interface MutantOutcome {
  mutant: Mutant;
  status: MutantStatus;
  durationMs: number;
}

/** True when the tests noticed the mutant (a failing run or a hang both count). */
export const isDetected = (s: MutantStatus) => s !== "survived";

/**
 * Classic mutation testing: apply each mutant in a workspace, run the command, and record
 * whether anything failed. Workspaces are restored after every mutant.
 */
export async function runMutants(
  mutants: readonly Mutant[],
  sources: ReadonlyMap<string, string>,
  pool: WorkspacePool,
  command: (m: Mutant) => string,
  timeoutMs: number,
  onProgress?: (done: number, total: number, outcome: MutantOutcome) => void,
): Promise<MutantOutcome[]> {
  const results: MutantOutcome[] = new Array(mutants.length);
  let done = 0;
  await Promise.all(
    mutants.map((mutant, i) =>
      pool.use(async (ws) => {
        const original = sources.get(mutant.file);
        if (original === undefined) throw new Error(`no source loaded for ${mutant.file}`);
        await ws.write(mutant.file, applyMutant(original, mutant));
        try {
          const r = await runCommand(command(mutant), ws.dir, timeoutMs);
          const status: MutantStatus = r.timedOut ? "timeout" : r.exitCode === 0 ? "survived" : "killed";
          results[i] = { mutant, status, durationMs: r.durationMs };
        } finally {
          await ws.write(mutant.file, original);
        }
        done++;
        onProgress?.(done, mutants.length, results[i] as MutantOutcome);
      }),
    ),
  );
  return results;
}
