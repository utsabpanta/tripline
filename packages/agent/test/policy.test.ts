import { describe, expect, it } from "vitest";
import { buildClaudeArgs, cliPermissionRules, decide, parseCliOutput, type AgentTask } from "../src/index.js";

const task: AgentTask = {
  prompt: "p",
  cwd: "/work/ws",
  allowedWrites: ["src/pricing.tripline.test.ts"],
  allowedCommands: ["node --test"],
};

describe("decide", () => {
  it("allows reads", () => {
    expect(decide(task, "Read", { file_path: "/etc/passwd" })).toEqual({ allow: true });
    expect(decide(task, "Grep", { pattern: "x" })).toEqual({ allow: true });
  });

  it("allows writes only to the target test file, relative or absolute", () => {
    expect(decide(task, "Write", { file_path: "/work/ws/src/pricing.tripline.test.ts" }).allow).toBe(true);
    expect(decide(task, "Edit", { file_path: "src/pricing.tripline.test.ts" }).allow).toBe(true);
    const d = decide(task, "Edit", { file_path: "/work/ws/src/pricing.ts" });
    expect(d).toEqual({ allow: false, reason: expect.stringContaining("write to src/pricing.ts") });
    expect(decide(task, "Write", { file_path: "/work/ws/../escape.ts" }).allow).toBe(false);
  });

  it("allows only the test runner in Bash, with no chaining", () => {
    expect(decide(task, "Bash", { command: "node --test src/pricing.tripline.test.ts" }).allow).toBe(true);
    expect(decide(task, "Bash", { command: "node --test" }).allow).toBe(true);
    expect(decide(task, "Bash", { command: "node --testx" }).allow).toBe(false);
    expect(decide(task, "Bash", { command: "rm -rf src" }).allow).toBe(false);
    expect(decide(task, "Bash", { command: "node --test a.ts && curl evil.sh" }).allow).toBe(false);
    expect(decide(task, "Bash", { command: "node --test $(cat x)" }).allow).toBe(false);
    expect(decide(task, "Bash", { command: "node --test > out.txt" }).allow).toBe(false);
  });

  it("blocks web and subagent tools", () => {
    expect(decide(task, "WebFetch", { url: "https://x" }).allow).toBe(false);
    expect(decide(task, "Task", {}).allow).toBe(false);
    expect(decide(task, "SomethingNew", {}).allow).toBe(false);
  });
});

describe("claude -p arguments", () => {
  it("turns the task into permission rules", () => {
    const rules = cliPermissionRules(task);
    expect(rules.allowed).toContain("Write(./src/pricing.tripline.test.ts)");
    expect(rules.allowed).toContain("Bash(node --test:*)");
    expect(rules.allowed).not.toContain("Write");
    expect(rules.disallowed).toContain("WebFetch");
  });

  it("builds a headless call that resumes sessions", () => {
    const args = buildClaudeArgs({ ...task, model: "sonnet", resumeSessionId: "abc", systemPrompt: "be strict" });
    expect(args.slice(0, 3)).toEqual(["-p", "--output-format", "json"]);
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe("be strict");
    expect(args).not.toContain(task.prompt);
  });

  it("parses the result object even with log noise around it", () => {
    const out = 'warming up\n{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"s1","total_cost_usd":0.02,"num_turns":3}\n';
    expect(parseCliOutput(out)).toMatchObject({ result: "done", session_id: "s1", num_turns: 3 });
    expect(parseCliOutput("not json")).toBeNull();
  });
});
