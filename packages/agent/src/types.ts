/** One turn of work for an agent: a prompt, a working directory, and the limits it must stay inside. */
export interface AgentTask {
  prompt: string;
  /** Directory the agent works in. tripline always gives it a throwaway copy of the project. */
  cwd: string;
  /** Extra instructions appended to the agent's system prompt. */
  systemPrompt?: string;
  /** Project-relative paths the agent may create or edit. Everything else is read-only. */
  allowedWrites: string[];
  /** Shell commands the agent may run, as prefixes, e.g. `node --test`. */
  allowedCommands: string[];
  /** Continue an earlier session (for feedback rounds) instead of starting fresh. */
  resumeSessionId?: string;
  model?: string;
  maxTurns?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AgentResult {
  ok: boolean;
  /** The agent's final message. */
  text: string;
  sessionId?: string;
  /** Claude Code's estimate of the API-equivalent cost. On a subscription seat nothing is billed per token. */
  costUsd?: number;
  turns?: number;
  durationMs: number;
  error?: string;
  /** Tool calls the runner refused, in plain words. */
  denied: string[];
}

export interface AgentRunner {
  readonly name: string;
  run(task: AgentTask): Promise<AgentResult>;
}

/** Tools that only read. Every runner allows these. */
export const READ_ONLY_TOOLS = ["Read", "Glob", "Grep", "LS"] as const;

/** Tools that reach outside the workspace. No runner allows these. */
export const BLOCKED_TOOLS = ["WebFetch", "WebSearch", "Task", "Agent", "NotebookEdit"] as const;
