import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "@tripline/core";
import { describe, expect, it, vi } from "vitest";
import { initAction } from "../src/commands.js";
import { checkDemo, copyDemo, demoRunner } from "../src/demo.js";
import { summary } from "../src/format.js";

// Plain text: strip colors from the summary.
// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("demo", () => {
  it("hardens the checkout example from 36% to every mutant but the three equivalent ones", async () => {
    const root = await copyDemo();
    const report = await run({ root, runner: demoRunner() });
    expect(checkDemo(report)).toEqual([]);
    const text = plain(summary(report));
    expect(text).toContain("Mutation score 36% → 93%");
    expect(text).toContain("src/pricing.tripline.test.ts");
    expect(text).toContain("equivalent, says the agent");
    expect(await readFile(join(root, "src/pricing.ts"), "utf8")).not.toContain("amount > FREE_SHIPPING_THRESHOLD");
  }, 120_000);
});

describe("init", () => {
  it("writes a config from the detected runner and ignores .tripline once", async () => {
    const root = await mkdtemp(join(tmpdir(), "tripline-init-"));
    await writeFile(join(root, "package.json"), JSON.stringify({ devDependencies: { vitest: "^5" } }));
    await writeFile(join(root, ".gitignore"), "node_modules");
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await initAction({ cwd: root });
      await initAction({ cwd: root });
    } finally {
      out.mockRestore();
    }
    const config = JSON.parse(await readFile(join(root, "tripline.config.json"), "utf8"));
    expect(config.testFileCommand).toBe("npx vitest run {file}");
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe("node_modules\n.tripline/\n");
  });
});
