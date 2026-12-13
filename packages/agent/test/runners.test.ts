import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentSdkRunner, ClaudeCliRunner, ScriptedRunner, type AgentTask } from "../src/index.js";

async function tmp() {
  return mkdtemp(join(tmpdir(), "tripline-agent-"));
}

const baseTask = (cwd: string): AgentTask => ({ prompt: "write tests", cwd, allowedWrites: ["a.test.ts"], allowedCommands: ["node --test"] });

describe("ClaudeCliRunner", () => {
  it("runs a claude-compatible binary, sends the prompt on stdin and reads the result", async () => {
    const dir = await tmp();
    const fake = join(dir, "fake-claude.mjs");
    await writeFile(
      fake,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  writeFileSync("argv.json", JSON.stringify({ argv: process.argv.slice(2), input }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "s-1", total_cost_usd: 0.5, num_turns: 4,
    permission_denials: [{ tool_name: "Edit", tool_input: { file_path: "/x/src/a.ts" } }] }));
});
`,
    );
    await chmod(fake, 0o755);
    const r = await new ClaudeCliRunner({ bin: fake }).run(baseTask(dir));
    expect(r).toMatchObject({ ok: true, text: "ok", sessionId: "s-1", costUsd: 0.5, turns: 4, denied: ["Edit /x/src/a.ts"] });
    const seen = JSON.parse(await readFile(join(dir, "argv.json"), "utf8"));
    expect(seen.input).toBe("write tests");
    expect(seen.argv).toContain("Write(./a.test.ts)");
  });

  it("reports a missing binary helpfully", async () => {
    const r = await new ClaudeCliRunner({ bin: "definitely-not-claude-xyz" }).run(baseTask(await tmp()));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/is Claude Code installed/);
  });

  it("reports an error result", async () => {
    const dir = await tmp();
    const fake = join(dir, "fake.mjs");
    await writeFile(fake, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>console.log(JSON.stringify({type:"result",subtype:"error_max_turns",is_error:true})));\n`);
    await chmod(fake, 0o755);
    const r = await new ClaudeCliRunner({ bin: fake }).run(baseTask(dir));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/error_max_turns/);
  });

  it("times out a hung process", async () => {
    const dir = await tmp();
    const fake = join(dir, "hang.mjs");
    await writeFile(fake, `#!/usr/bin/env node\nsetInterval(()=>{},1000);\n`);
    await chmod(fake, 0o755);
    const r = await new ClaudeCliRunner({ bin: fake }).run({ ...baseTask(dir), timeoutMs: 300 });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/did not finish/);
  });
});

describe("AgentSdkRunner", () => {
  it("passes limits to the SDK and enforces them through canUseTool", async () => {
    let seenOptions: Record<string, unknown> = {};
    const decisions: unknown[] = [];
    const fakeQuery = (params: { prompt: string; options?: Record<string, unknown> }) => {
      seenOptions = params.options ?? {};
      const canUseTool = seenOptions.canUseTool as (n: string, i: Record<string, unknown>) => Promise<unknown>;
      return (async function* () {
        decisions.push(await canUseTool("Write", { file_path: join(seenOptions.cwd as string, "a.test.ts") }));
        decisions.push(await canUseTool("Edit", { file_path: join(seenOptions.cwd as string, "src/a.ts") }));
        yield { type: "system", subtype: "init", session_id: "sdk-1" };
        yield { type: "result", subtype: "success", is_error: false, result: "fine", session_id: "sdk-1", total_cost_usd: 0.1, num_turns: 2 };
      })();
    };
    const dir = await tmp();
    const r = await new AgentSdkRunner({}, fakeQuery).run({ ...baseTask(dir), model: "opus", resumeSessionId: "prev" });
    expect(r).toMatchObject({ ok: true, text: "fine", sessionId: "sdk-1", turns: 2 });
    expect(r.denied).toEqual([expect.stringContaining("write to src/a.ts")]);
    expect(decisions[0]).toMatchObject({ behavior: "allow" });
    expect(decisions[1]).toMatchObject({ behavior: "deny" });
    expect(seenOptions).toMatchObject({ model: "opus", resume: "prev", permissionMode: "default", settingSources: ["user", "project", "local"] });
    expect(seenOptions.allowedTools).not.toContain("Write");
  });

  it("surfaces SDK errors", async () => {
    const failing = () =>
      (async function* () {
        yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"] };
      })();
    const r = await new AgentSdkRunner({}, failing).run(baseTask(await tmp()));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/boom/);
  });
});

describe("ScriptedRunner", () => {
  it("writes the scripted files and counts turns per session", async () => {
    const dir = await tmp();
    const runner = new ScriptedRunner((_t, turn) => ({ files: { "a.test.ts": `// turn ${turn}` }, text: `turn ${turn}` }));
    const first = await runner.run(baseTask(dir));
    const second = await runner.run({ ...baseTask(dir), resumeSessionId: first.sessionId });
    expect(second.text).toBe("turn 2");
    expect(await readFile(join(dir, "a.test.ts"), "utf8")).toBe("// turn 2");
  });
});
