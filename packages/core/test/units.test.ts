import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
    // Jest and Mocha are often set up by flags in the script.
    expect(detectTestCommands({ devDependencies: { mocha: "^11" }, scripts: { test: "mocha 'src/**/*.test.js'" } }).testCommand).toBe("npm test --silent");
    expect(detectTestCommands({ devDependencies: { jest: "^30" }, scripts: { test: "NODE_OPTIONS=--experimental-vm-modules jest" } }).testFileCommand).toBe("npm test --silent -- {file}");
    expect(detectTestCommands({ scripts: { test: "vitest run --dir test" } }).testFileCommand).toBe("npx vitest run {file}");
    expect(detectTestCommands({ devDependencies: { jest: "^30" }, scripts: { test: "jest --watch" } }).testCommand).toBe("npx jest");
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

  it("refuses settings it would otherwise ignore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tripline-cfg-"));
    const load = async (text: string) => {
      await writeFile(join(dir, "tripline.config.json"), text);
      return loadConfig(dir);
    };
    await expect(load("{ oops")).rejects.toThrow(/valid JSON/);
    await expect(load('{"testComand": "make test"}')).rejects.toThrow(/no setting called "testComand"/);
    await expect(load('{"mutators": ["Equality"]}')).rejects.toThrow(/no mutator called "Equality"/);
    await expect(load('{"concurrency": 0}')).rejects.toThrow(/concurrency must be at least 1/);
    await expect(load('{"include": "src"}')).rejects.toThrow(/include must be a list/);
    expect((await load('{"$schema": "x", "stability": 2}')).stability).toBe(2);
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
    expect(withFile("node {file}", "my tests/a.ts")).toBe(process.platform === "win32" ? 'node "my tests/a.ts"' : "node 'my tests/a.ts'");
    expect(withFile("node --test", "a.test.ts")).toBe("node --test a.test.ts");
    // Names some frameworks use: a shell would expand one, node and Jest would read the other as a pattern.
    if (process.platform !== "win32") expect(withFile("npx vitest run {file}", "app/$id.test.ts")).toBe("npx vitest run 'app/$id.test.ts'");
    expect(withFile("node --test {file}", "app/[id]/a.test.js")).toContain("app/[[]id]/a.test.js");
    expect(withFile("npx jest {file}", "app/[id]/a.test.js")).toContain("app/\\[id\\]/a.test.js");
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
  it("tests a monorepo's own packages through the copies, not the real code", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "tripline-mono-")));
    const files = { "packages/a/package.json": '{"name":"@m/a","exports":"./a.js"}', "packages/a/a.js": "", "packages/built/package.json": '{"name":"built","main":"dist/x.js"}' };
    for (const [file, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
    await mkdir(join(root, "node_modules/@m/other"), { recursive: true });
    await mkdir(join(root, "node_modules/left-pad"));
    await symlink(join(root, "packages/a"), join(root, "node_modules/@m/a"), "junction");
    await symlink(join(root, "packages/built"), join(root, "node_modules/built"), "junction");
    const ws = await Workspace.create(root, Object.keys(files), ["node_modules"], await realpath(await mkdtemp(join(tmpdir(), "tripline-ws-"))));
    const target = (name: string) => realpath(ws.path(`node_modules/${name}`));
    expect(await target("@m/a")).toBe(ws.path("packages/a"));
    expect(await target("@m/other")).toBe(join(root, "node_modules/@m/other"));
    expect(await target("left-pad")).toBe(join(root, "node_modules/left-pad"));
    // Its build output isn't copied, so the copy couldn't be loaded.
    expect(await target("built")).toBe(join(root, "packages/built"));
    await ws.dispose();
    expect(await readFile(join(root, "packages/a/package.json"), "utf8")).toContain("@m/a");

    // Run inside one package, it still finds what lies above: dependencies and a shared tsconfig.
    execFileSync("git", ["init", "-q"], { cwd: root });
    await writeFile(join(root, "tsconfig.base.json"), "{}");
    const inside = await Workspace.create(join(root, "packages/a"), ["package.json", "a.js"], ["node_modules"], await mkdtemp(join(tmpdir(), "tripline-ws-")));
    expect(await realpath(inside.path("../../node_modules/left-pad"))).toBe(join(root, "node_modules/left-pad"));
    expect(await readFile(inside.path("../../tsconfig.base.json"), "utf8")).toBe("{}");
    await inside.dispose();
    await expect(readFile(inside.path("../../tsconfig.base.json"))).rejects.toThrow();
  });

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
