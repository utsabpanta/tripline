import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentResult, AgentRunner, AgentTask } from "./types.js";

/** What a scripted agent does on one turn: write these files, then say this. */
export interface ScriptedTurn {
  files: Record<string, string>;
  text: string;
}

export type Script = (task: AgentTask, turn: number) => ScriptedTurn | Promise<ScriptedTurn>;

/**
 * A deterministic stand-in for Claude, for tests and the offline demo. It writes exactly what
 * the script says, including writes that break the rules, so the guards around it get exercised.
 */
export class ScriptedRunner implements AgentRunner {
  readonly name = "scripted";
  private readonly turns = new Map<string, number>();
  constructor(private readonly script: Script) {}

  async run(task: AgentTask): Promise<AgentResult> {
    const started = Date.now();
    const key = task.resumeSessionId ?? `session-${this.turns.size + 1}`;
    const turn = (this.turns.get(key) ?? 0) + 1;
    this.turns.set(key, turn);
    const out = await this.script(task, turn);
    for (const [path, content] of Object.entries(out.files)) {
      const abs = join(task.cwd, path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content);
    }
    return { ok: true, text: out.text, sessionId: key, turns: 1, costUsd: 0, durationMs: Date.now() - started, denied: [] };
  }
}
