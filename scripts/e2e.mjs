// Use tripline the way people do: pack it, install it in new projects, one per test runner, and
// run the commands from the README. No Claude needed: `run` talks to a stand-in for `claude -p`.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const top = mkdtempSync(join(tmpdir(), "tripline-consumers-"));
const put = (dir, files) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
};

const BODY = `function total(items, member) {
  const sum = items.reduce((a, b) => a + b, 0);
  return member && sum >= 100 ? sum * 0.9 : sum;
}
`;
const ESM = { "src/total.js": `export ${BODY}` };
const assert = (runner, body) => `import assert from "node:assert/strict";\n${runner}import { total } from "./total.js";\n${body}\n`;
const expectTests = (head) => ({
  weak: `${head}it("adds", () => { expect(total([1, 2], false)).toBe(3); });\n`,
  useless: `it("is a function", () => { expect(typeof total).toBe("function"); });\n`,
  strong: `${head}it("gives members 10% off from 100", () => { expect([total([100], true), total([99], true), total([200], false)]).toEqual([90, 99, 200]); });\n`,
});
const assertTests = (runner) => ({
  weak: assert(runner, `it("adds", () => { assert.equal(total([1, 2], false), 3); });`),
  useless: `it("is a function", () => { assert.equal(typeof total, "function"); });\n`,
  strong: assert(runner, `it("gives members 10% off from 100", () => { assert.deepEqual([total([100], true), total([99], true), total([200], false)], [90, 99, 200]); });`),
});

const projects = {
  vitest: { pkg: { type: "module" }, dev: ["vitest@5"], files: ESM, tests: expectTests(`import { expect, it } from "vitest";\nimport { total } from "./total.js";\n`), check: true },
  jest: { pkg: { scripts: { test: "jest" } }, dev: ["jest@30"], files: { "src/total.js": `${BODY}exports.total = total;\n` }, tests: expectTests(`const { total } = require("./total.js");\n`) },
  mocha: { pkg: { type: "module", scripts: { test: "mocha src/**/*.test.js" } }, dev: ["mocha@11"], files: ESM, tests: assertTests("") },
  node: { pkg: { type: "module", scripts: { test: "node --test" } }, dev: [], files: ESM, tests: assertTests(`import { it } from "node:test";\n`), check: true },
};

/** `claude -p`, as far as tripline can tell. It writes STRONG to the one file it is allowed to write. */
const STAND_IN = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
for await (const _ of process.stdin);
writeFileSync(process.argv.find((a) => a.startsWith("Write(./")).slice(8, -1), process.env.STRONG);
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s-1", num_turns: 1 }));
`;

const problems = [];
const expectThat = (name, ok, output) => {
  if (!ok) problems.push(`${name}\n${output.replace(/^/gm, "    ")}`);
};

async function tryProject(name, { pkg, dev, files, tests, check }, tarballs) {
  const dir = join(top, name);
  put(dir, { ...files, "src/total.test.js": tests.weak, "package.json": JSON.stringify({ name: `shop-${name}`, ...pkg }), ".gitignore": "node_modules\n" });
  const exec = (file, args, env = {}) =>
    new Promise((done) => {
      const child = spawn(file, args, { cwd: dir, env: { ...process.env, NO_COLOR: "1", ...env }, shell: process.platform === "win32" });
      let output = "";
      child.stdout.on("data", (d) => (output += d));
      child.stderr.on("data", (d) => (output += d));
      child.on("close", (code) => done({ code, output }));
    });
  const step = async (what, args, { code = 0, says = [], env } = {}) => {
    const r = await exec("npx", ["--no-install", "tripline", ...args], env);
    expectThat(`${name}: ${what} (exit ${r.code}, expected ${code})`, r.code === code && says.every((s) => r.output.includes(s)), r.output);
  };
  const git = (...args) => exec("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args]);

  const installed = await exec("npm", ["install", "--no-audit", "--no-fund", "-D", ...tarballs, ...dev]);
  if (installed.code !== 0) return expectThat(`${name}: npm install`, false, installed.output);
  await git("init", "-q", "-b", "main");

  await step("demo", ["demo", "--check"], { says: ["demo check passed"] });
  await step("init", ["init"]);
  await git("add", "-A");
  await git("commit", "-qm", "start");
  await step("doctor", ["doctor"], { says: ["test suite passes"] });
  await step("survey", ["survey"], { says: ["Mutation score 38%"] });
  await step("survey as a gate", ["survey", "--min-score", "70"], { code: 1 });

  writeFileSync(join(dir, "src/total.test.js"), tests.weak + tests.useless);
  if (check) await step("check", ["check"], { code: 1, says: ['"is a function"', "Delete it"] });
  else await step("check", ["check"], { code: 2, says: ["Vitest"] });
  writeFileSync(join(dir, "src/total.test.js"), tests.weak);

  const claude = join(top, `claude-${name}.mjs`);
  writeFileSync(claude, STAND_IN);
  chmodSync(claude, 0o755);
  const config = JSON.parse(readFileSync(join(dir, "tripline.config.json"), "utf8"));
  writeFileSync(join(dir, "tripline.config.json"), JSON.stringify({ ...config, agent: { claudeBin: claude }, attempts: 1 }));
  await step("run", ["run", "src"], { says: ["Mutation score 38% → 100%", "wrote, catches 5 of 5"], env: { STRONG: tests.strong } });
  await step("survey after run", ["survey", "--min-score", "100"], { says: ["Mutation score 100%"] });
}

try {
  const tarballs = ["mutate", "agent", "core", "cli"].map((p) => {
    const out = execFileSync("npm", ["pack", "--json", "--pack-destination", top], { cwd: join(repo, "packages", p), encoding: "utf8", shell: process.platform === "win32", stdio: ["ignore", "pipe", "ignore"] });
    return join(top, JSON.parse(out)[0].filename);
  });
  await Promise.all(Object.entries(projects).map(([name, p]) => tryProject(name, p, tarballs)));
} finally {
  rmSync(top, { recursive: true, force: true, maxRetries: 3 });
}
if (problems.length) {
  console.error(`${problems.length} problem${problems.length === 1 ? "" : "s"} using tripline as a package:\n\n${problems.join("\n\n")}`);
  process.exit(1);
}
console.log(`tripline works as an installed package with ${Object.keys(projects).join(", ")}`);
