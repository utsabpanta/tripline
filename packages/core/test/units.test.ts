import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commandPrefixes } from "../src/harden.js";
import { detectTestCommands, loadConfig, testFileFor } from "../src/config.js";
import { runCommand, withFile } from "../src/exec.js";
import { globToRegExp, matchesAny } from "../src/glob.js";
import { parseEquivalentClaims } from "../src/prompts.js";
import { Workspace } from "../src/workspace.js";

describe("glob", () => {
  it("matches the patterns tripline uses", () => {
    expect(globToRegExp("**/*.test.*").test("src/a/b.test.ts")).toBe(true);
    expect(globToRegExp("**/*.test.*").test("b.test.ts")).toBe(true);
    expect(globToRegExp("**/*.{ts,js}").test("src/x.js")).toBe(true);
    expect(globToRegExp("**/*.{ts,js}").test("src/x.py")).toBe(false);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
    expect(matchesAny("src/__tests__/x.ts", ["**/__tests__/**"])).toBe(true);
  });
});

describe("config", () => {
  it("puts the new test file next to its source", () => {
    expect(testFileFor("src/pricing.ts", "{dir}/{name}.tripline.test{ext}")).toBe("src/pricing.tripline.test.ts");
    expect(testFileFor("index.js", "{dir}/{name}.tripline.test{ext}")).toBe("index.tripline.test.js");
    expect(testFileFor("src/a.ts", "test/{name}.spec{ext}")).toBe("test/a.spec.ts");
  });

  it("detects the test runner from dependencies", () => {
    expect(detectTestCommands({ devDependencies: { vitest: "^5" } }).testFileCommand).toBe("npx vitest run {file}");
    expect(detectTestCommands({ devDependencies: { jest: "^30" } }).testCommand).toBe("npx jest");
    expect(detectTestCommands(null).testCommand).toBe("node --test");
  });

  it("reads package.json#tripline and lets overrides win", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tripline-cfg-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ tripline: { testCommand: "make test", stability: 5 } }));
    const config = await loadConfig(dir, { stability: 2, attempts: undefined });
    expect(config.testCommand).toBe("make test");
    expect(config.stability).toBe(2);
    expect(config.attempts).toBe(3);
    await expect(loadConfig(dir, { attempts: 0 })).rejects.toThrow(/attempts/);
  });
});

describe("prompts", () => {
  it("reads equivalent-mutant claims from fenced or bare JSON", () => {
    expect(parseEquivalentClaims('Done.\n```json\n{"equivalent":[{"id":"m1","reason":"same"}]}\n```')).toEqual([{ id: "m1", reason: "same" }]);
    expect(parseEquivalentClaims('All set {"equivalent":[{"id":"m2"}]}')).toEqual([{ id: "m2", reason: "" }]);
    expect(parseEquivalentClaims("no claims here")).toEqual([]);
    expect(parseEquivalentClaims('```json\n{"equivalent": "nope"}\n```')).toEqual([]);
  });
});

describe("exec", () => {
  it("substitutes or appends the file", () => {
    expect(withFile("npx vitest run {file}", "a.test.ts")).toBe("npx vitest run a.test.ts");
    expect(withFile("node {file}", "my tests/a.ts")).toBe('node "my tests/a.ts"');
    expect(withFile("node --test", "a.test.ts")).toBe("node --test a.test.ts");
    expect(commandPrefixes("npx vitest run {file}")).toEqual(["npx vitest run"]);
  });

  it("reports exit codes and kills commands that run too long", async () => {
    const ok = await runCommand("node -e \"process.exit(3)\"", tmpdir(), 10_000);
    expect(ok.exitCode).toBe(3);
    const slow = await runCommand("node -e \"setTimeout(() => {}, 60000)\"", tmpdir(), 300);
    expect(slow.timedOut).toBe(true);
  });
});

describe("workspace", () => {
  it("notices and undoes changes to files it should not touch", async () => {
    const root = await mkdtemp(join(tmpdir(), "tripline-root-"));
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/a.ts"), "export const a = 1;\n");
    const parent = await mkdtemp(join(tmpdir(), "tripline-ws-"));
    const ws = await Workspace.create(root, ["src/a.ts"], ["node_modules"], parent);
    const start = Date.now() - 5;
    await writeFile(ws.path("src/a.ts"), "export const a = 2;\n");
    await writeFile(ws.path("src/new.ts"), "export {};\n");
    const changed = (await ws.changedSince(start)).sort();
    expect(changed).toEqual(["src/a.ts", "src/new.ts"]);
    for (const f of changed) await ws.restore(f);
    expect(await readFile(ws.path("src/a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(await ws.changedSince(Date.now() + 1000)).toEqual([]);
    await ws.dispose();
  });

  it("compares snapshots, so files copied a moment ago are not mistaken for agent writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "tripline-root-"));
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/a.ts"), "export const a = 1;\n");
    await writeFile(join(root, "src/b.ts"), "export const b = 1;\n");
    const ws = await Workspace.create(root, ["src/a.ts", "src/b.ts"], [], await mkdtemp(join(tmpdir(), "tripline-ws-")));
    const before = await ws.snapshot();
    expect(await ws.changedFrom(before)).toEqual([]);
    await writeFile(ws.path("src/a.ts"), "export const a = 2;\n");
    await rm(ws.path("src/b.ts"));
    await mkdir(ws.path(".claude"), { recursive: true });
    await writeFile(ws.path(".claude/state.json"), "{}");
    expect(await ws.changedFrom(before)).toEqual(["src/a.ts", "src/b.ts"]);
    await ws.restore("src/b.ts");
    expect(await readFile(ws.path("src/b.ts"), "utf8")).toBe("export const b = 1;\n");
    await ws.dispose();
  });
});
