import { isAbsolute, relative, resolve, sep } from "node:path";
import { BLOCKED_TOOLS, READ_ONLY_TOOLS, type AgentTask } from "./types.js";

export type Decision = { allow: true } | { allow: false; reason: string };

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);

/** Normalise a path the agent gave (absolute or relative to cwd) to a project-relative posix path. */
export function toProjectPath(cwd: string, p: string): string | null {
  const abs = isAbsolute(p) ? p : resolve(cwd, p);
  const rel = relative(cwd, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

/** Shell metacharacters that could chain a second command after an allowed prefix. */
const CHAINING = /[;&|`$<>\n]|\$\(/;

/**
 * Decide whether a tool call stays inside the task's limits. Used live by the Agent SDK
 * runner, and as documentation of what the CLI runner's permission rules mean.
 */
export function decide(task: AgentTask, toolName: string, input: Record<string, unknown>): Decision {
  if ((READ_ONLY_TOOLS as readonly string[]).includes(toolName)) return { allow: true };
  if ((BLOCKED_TOOLS as readonly string[]).includes(toolName)) return { allow: false, reason: `${toolName} is not available to tripline agents` };
  if (WRITE_TOOLS.has(toolName)) {
    const raw = input.file_path ?? input.path;
    if (typeof raw !== "string") return { allow: false, reason: `${toolName} without a file path` };
    const rel = toProjectPath(task.cwd, raw);
    if (rel && task.allowedWrites.includes(rel)) return { allow: true };
    return { allow: false, reason: `write to ${rel ?? raw} (only ${task.allowedWrites.join(", ")} may be written)` };
  }
  if (toolName === "Bash") {
    const command = typeof input.command === "string" ? input.command.trim() : "";
    if (CHAINING.test(command)) return { allow: false, reason: `shell command with chaining or redirection: ${command}` };
    if (task.allowedCommands.some((prefix) => command === prefix || command.startsWith(`${prefix} `))) return { allow: true };
    return { allow: false, reason: `shell command outside the test runner: ${command}` };
  }
  return { allow: false, reason: `${toolName} is not available to tripline agents` };
}

/**
 * Permission rules for `claude -p --allowedTools`. Claude Code treats a relative path in an
 * Edit/Write rule as relative to the working directory.
 */
export function cliPermissionRules(task: AgentTask): { allowed: string[]; disallowed: string[] } {
  const allowed: string[] = [...READ_ONLY_TOOLS];
  for (const file of task.allowedWrites) {
    allowed.push(`Write(./${file})`, `Edit(./${file})`, `MultiEdit(./${file})`);
  }
  for (const prefix of task.allowedCommands) allowed.push(`Bash(${prefix}:*)`);
  return { allowed, disallowed: [...BLOCKED_TOOLS] };
}
