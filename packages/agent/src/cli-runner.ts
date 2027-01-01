import { spawn } from "node:child_process";
import { cliPermissionRules } from "./policy.js";
import type { AgentResult, AgentRunner, AgentTask } from "./types.js";

export interface ClaudeCliRunnerOptions {
  /** Path or name of the Claude Code binary. Defaults to `claude` on PATH. */
  bin?: string;
  /** Extra flags passed to every call, e.g. `["--setting-sources", "user,project"]`. */
  extraArgs?: string[];
  /** Environment for the child. Defaults to this process's, so your Claude Code login carries over. */
  env?: NodeJS.ProcessEnv;
}

interface CliResultJson {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  session_id?: string;
  total_cost_usd?: number;
  num_turns?: number;
  permission_denials?: { tool_name?: string; tool_input?: Record<string, unknown> }[];
}

/** Build the argv for one `claude -p` call. Exported for tests. */
export function buildClaudeArgs(task: AgentTask, extraArgs: string[] = []): string[] {
  const rules = cliPermissionRules(task);
  const args = ["-p", "--output-format", "json", "--permission-mode", "default"];
  // The agent only reads, writes one file and runs its tests. It has no use for connected services.
  args.push("--strict-mcp-config");
  args.push("--allowedTools", ...rules.allowed);
  args.push("--disallowedTools", ...rules.disallowed);
  if (task.model) args.push("--model", task.model);
  if (task.maxTurns) args.push("--max-turns", String(task.maxTurns));
  if (task.systemPrompt) args.push("--append-system-prompt", task.systemPrompt);
  if (task.resumeSessionId) args.push("--resume", task.resumeSessionId);
  args.push(...extraArgs);
  return args;
}

/** Find the result object in `claude -p --output-format json` output, tolerating stray log lines. */
export function parseCliOutput(stdout: string): CliResultJson | null {
  const trimmed = stdout.trim();
  const candidates = [trimmed, ...trimmed.split("\n").reverse()];
  for (const c of candidates) {
    const s = c.trim();
    if (!s.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(s) as CliResultJson;
      if (parsed && (parsed.type === "result" || "result" in parsed)) return parsed;
    } catch {
      // not this line
    }
  }
  return null;
}

/**
 * Runs each task through the Claude Code CLI in headless mode (`claude -p`). This uses whatever
 * login your Claude Code already has: a Claude for Work seat, SSO, Bedrock, Vertex, or a key.
 * tripline never reads or stores credentials.
 */
export class ClaudeCliRunner implements AgentRunner {
  readonly name = "claude-cli";
  constructor(private readonly options: ClaudeCliRunnerOptions = {}) {}

  run(task: AgentTask): Promise<AgentResult> {
    const started = Date.now();
    const bin = this.options.bin ?? "claude";
    const args = buildClaudeArgs(task, this.options.extraArgs);
    return new Promise((resolvePromise) => {
      const child = spawn(bin, args, { cwd: task.cwd, env: this.options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (r: Omit<AgentResult, "durationMs">) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        task.signal?.removeEventListener("abort", onAbort);
        resolvePromise({ ...r, durationMs: Date.now() - started });
      };
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish({ ok: false, text: "", error: `claude did not finish within ${Math.round((task.timeoutMs ?? 0) / 1000)}s`, denied: [] });
      }, task.timeoutMs ?? 15 * 60_000);
      const onAbort = () => {
        child.kill("SIGTERM");
        finish({ ok: false, text: "", error: "aborted", denied: [] });
      };
      task.signal?.addEventListener("abort", onAbort);

      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", (err: NodeJS.ErrnoException) => {
        const hint = err.code === "ENOENT" ? ` (is Claude Code installed? tried "${bin}")` : "";
        finish({ ok: false, text: "", error: `${err.message}${hint}`, denied: [] });
      });
      child.on("close", (code) => {
        const parsed = parseCliOutput(stdout);
        if (!parsed) {
          const detail = (stderr || stdout).trim().split("\n").slice(-5).join("\n");
          finish({ ok: false, text: "", error: `claude exited with code ${code} and no result${detail ? `: ${detail}` : ""}`, denied: [] });
          return;
        }
        const denied = (parsed.permission_denials ?? []).map((d) => {
          const target = d.tool_input?.file_path ?? d.tool_input?.command ?? "";
          return `${d.tool_name ?? "tool"}${target ? ` ${String(target)}` : ""}`;
        });
        const isError = parsed.is_error === true || (parsed.subtype !== undefined && parsed.subtype !== "success");
        finish({
          ok: !isError,
          text: parsed.result ?? "",
          sessionId: parsed.session_id,
          costUsd: parsed.total_cost_usd,
          turns: parsed.num_turns,
          error: isError ? describeError(parsed) : undefined,
          denied,
        });
      });
      child.stdin.end(task.prompt);
    });
  }
}

function describeError(parsed: CliResultJson): string {
  const detail = parsed.result?.trim().slice(0, 300);
  if (parsed.subtype && parsed.subtype !== "success") return `claude stopped (${parsed.subtype})${detail ? `: ${detail}` : ""}`;
  return detail || "claude reported an error";
}
