import { decide } from "./policy.js";
import { BLOCKED_TOOLS, READ_ONLY_TOOLS, type AgentResult, type AgentRunner, type AgentTask } from "./types.js";

export interface AgentSdkRunnerOptions {
  /** Path to the Claude Code binary the SDK should run, if not its bundled one. */
  pathToClaudeCodeExecutable?: string;
  /** Which settings files to load. Defaults to user, project and local, like the CLI, so company auth helpers and policies apply. */
  settingSources?: ("user" | "project" | "local")[];
}

interface SdkMessageLike {
  type: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  session_id?: string;
  total_cost_usd?: number;
  num_turns?: number;
  errors?: string[];
}

type QueryFn = (params: { prompt: string; options?: Record<string, unknown> }) => AsyncIterable<SdkMessageLike>;

async function loadQuery(): Promise<QueryFn> {
  const moduleName = "@anthropic-ai/claude-agent-sdk";
  try {
    const mod = (await import(moduleName)) as { query: QueryFn };
    return mod.query;
  } catch (err) {
    throw new Error(
      `The agent-sdk runner needs ${moduleName}. Install it with "npm i -D ${moduleName}", or use the default claude-cli runner. (${(err as Error).message})`,
      { cause: err },
    );
  }
}

/**
 * Runs each task through the Claude Agent SDK. The SDK runs the Claude Code binary, so it uses
 * the same login Claude Code has. Every write and shell command goes through a live permission
 * check, so a write outside the allowed test file is refused before it happens.
 */
export class AgentSdkRunner implements AgentRunner {
  readonly name = "agent-sdk";
  constructor(private readonly options: AgentSdkRunnerOptions = {}, private readonly queryImpl?: QueryFn) {}

  async run(task: AgentTask): Promise<AgentResult> {
    const started = Date.now();
    const denied: string[] = [];
    let query: QueryFn;
    try {
      query = this.queryImpl ?? (await loadQuery());
    } catch (err) {
      return { ok: false, text: "", error: (err as Error).message, durationMs: 0, denied };
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), task.timeoutMs ?? 15 * 60_000);
    const onAbort = () => abort.abort();
    task.signal?.addEventListener("abort", onAbort);

    const options: Record<string, unknown> = {
      cwd: task.cwd,
      allowedTools: [...READ_ONLY_TOOLS],
      disallowedTools: [...BLOCKED_TOOLS],
      permissionMode: "default",
      settingSources: this.options.settingSources ?? ["user", "project", "local"],
      abortController: abort,
      canUseTool: async (toolName: string, input: Record<string, unknown>) => {
        const d = decide(task, toolName, input);
        if (d.allow) return { behavior: "allow", updatedInput: input };
        denied.push(d.reason);
        return { behavior: "deny", message: `tripline: ${d.reason}` };
      },
    };
    if (task.model) options.model = task.model;
    if (task.maxTurns) options.maxTurns = task.maxTurns;
    if (task.resumeSessionId) options.resume = task.resumeSessionId;
    if (task.systemPrompt) options.systemPrompt = { type: "preset", preset: "claude_code", append: task.systemPrompt };
    if (this.options.pathToClaudeCodeExecutable) options.pathToClaudeCodeExecutable = this.options.pathToClaudeCodeExecutable;

    let result: SdkMessageLike | undefined;
    let sessionId: string | undefined;
    try {
      for await (const message of query({ prompt: task.prompt, options })) {
        if (message.session_id) sessionId = message.session_id;
        if (message.type === "result") result = message;
      }
    } catch (err) {
      return {
        ok: false,
        text: "",
        sessionId,
        error: abort.signal.aborted ? "agent timed out or was aborted" : (err as Error).message,
        durationMs: Date.now() - started,
        denied,
      };
    } finally {
      clearTimeout(timer);
      task.signal?.removeEventListener("abort", onAbort);
    }
    if (!result) return { ok: false, text: "", sessionId, error: "the SDK ended without a result", durationMs: Date.now() - started, denied };
    const ok = result.subtype === "success" && !result.is_error;
    return {
      ok,
      text: result.result ?? "",
      sessionId: result.session_id ?? sessionId,
      costUsd: result.total_cost_usd,
      turns: result.num_turns,
      error: ok ? undefined : `agent ended with ${result.subtype ?? "an error"}${result.errors?.length ? `: ${result.errors.join("; ")}` : ""}`,
      durationMs: Date.now() - started,
      denied,
    };
  }
}
