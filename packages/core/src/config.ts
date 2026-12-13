import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { MutatorName } from "@tripline/mutate";

export type RunnerName = "claude-cli" | "agent-sdk";

export interface AgentConfig {
  runner: RunnerName;
  /** Model alias or id passed to Claude Code, e.g. `sonnet`, `opus`. Defaults to Claude Code's own default. */
  model?: string;
  maxTurns?: number;
  /** Per agent turn. */
  timeoutMs: number;
  /** Claude Code binary for the claude-cli runner. */
  claudeBin?: string;
  extraArgs?: string[];
}

export interface TriplineConfig {
  /** Runs the whole suite. Must exit 0 on a healthy project. */
  testCommand: string;
  /** Runs one test file; `{file}` is replaced with its path. */
  testFileCommand: string;
  /** Source files to mutate. */
  include: string[];
  exclude: string[];
  /** Where new tests go. `{dir}`, `{name}` and `{ext}` come from the source file. */
  testFilePattern: string;
  /** Agent rounds per source file. */
  attempts: number;
  /** How many times a new test file must pass against unmodified code. */
  stability: number;
  /** Parallel test workspaces for mutation runs. */
  concurrency: number;
  /** Source files hardened in parallel (one Claude session each). */
  agents: number;
  /** Per test run. Defaults to three times the clean suite's time plus five seconds. */
  testTimeoutMs?: number;
  /** Most mutants shown to the agent at once. */
  maxMutantsPerPrompt: number;
  mutators?: MutatorName[];
  /** Folders symlinked into workspaces instead of copied. */
  linkDirs: string[];
  agent: AgentConfig;
}

export const DEFAULT_EXCLUDE = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/__mocks__/**",
  "**/test/**",
  "**/tests/**",
  "**/e2e/**",
  "**/*.d.ts",
  "**/*.d.mts",
  "**/*.d.cts",
  "**/*.config.*",
  "**/dist/**",
  "**/build/**",
  "**/coverage/**",
  "**/fixtures/**",
  "**/scripts/**",
];

interface PackageJson {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  tripline?: Partial<TriplineConfig>;
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Guess test commands from the project's dependencies. */
export function detectTestCommands(pkg: PackageJson | null): Pick<TriplineConfig, "testCommand" | "testFileCommand"> {
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  if (deps.vitest) return { testCommand: "npx vitest run", testFileCommand: "npx vitest run {file}" };
  if (deps.jest) return { testCommand: "npx jest", testFileCommand: "npx jest {file}" };
  if (deps.mocha) return { testCommand: "npx mocha", testFileCommand: "npx mocha {file}" };
  return { testCommand: pkg?.scripts?.test ? "npm test --silent" : "node --test", testFileCommand: "node --test {file}" };
}

export async function loadConfig(root: string, overrides: Partial<TriplineConfig> = {}): Promise<TriplineConfig> {
  const pkg = await readJson<PackageJson>(join(root, "package.json"));
  const file = (await readJson<Partial<TriplineConfig>>(join(root, "tripline.config.json"))) ?? pkg?.tripline ?? {};
  const detected = detectTestCommands(pkg);
  const cpus = availableParallelism();
  const merged: TriplineConfig = {
    ...detected,
    include: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    exclude: DEFAULT_EXCLUDE,
    testFilePattern: "{dir}/{name}.tripline.test{ext}",
    attempts: 3,
    stability: 3,
    concurrency: Math.max(1, Math.min(4, Math.floor(cpus / 2))),
    agents: 2,
    maxMutantsPerPrompt: 15,
    linkDirs: ["node_modules"],
    ...file,
    ...stripUndefined(overrides),
    agent: { runner: "claude-cli", timeoutMs: 15 * 60_000, ...file.agent, ...stripUndefined(overrides.agent ?? {}) },
  };
  if (merged.attempts < 1) throw new Error("attempts must be at least 1");
  if (merged.stability < 1) throw new Error("stability must be at least 1");
  return merged;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** The test file tripline writes for a source file. */
export function testFileFor(source: string, pattern: string): string {
  const slash = source.lastIndexOf("/");
  const dir = slash === -1 ? "." : source.slice(0, slash);
  const base = slash === -1 ? source : source.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const name = dot === -1 ? base : base.slice(0, dot);
  const ext = dot === -1 ? "" : base.slice(dot);
  const out = pattern.replaceAll("{dir}", dir).replaceAll("{name}", name).replaceAll("{ext}", ext);
  return out.startsWith("./") ? out.slice(2) : out;
}
