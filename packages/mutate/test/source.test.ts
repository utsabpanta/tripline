import { describe, expect, it } from "vitest";
import { findTest, relativeImports } from "../src/index.js";

describe("relativeImports", () => {
  it("resolves the ways TypeScript names a project file", () => {
    const known = new Set(["src/a.ts", "src/b.tsx", "src/c/index.ts", "src/d.js", "src/e.ts"]);
    const source = `import "./a.js"; import b from "./b"; export * from "./c"; const d = await import("./d.js"); import { e } from "../src/e.ts"; import fs from "node:fs"; import "./missing";`;
    expect(relativeImports("src/main.ts", source, known)).toEqual(["src/a.ts", "src/b.tsx", "src/c/index.ts", "src/d.js", "src/e.ts"]);
  });
});

describe("findTest", () => {
  const source = `describe("cart", () => {
  it("adds", () => {});

  // tripline: keep, the name is public
  test.only('is exported', () => {});
  // tripline: keep
  test("no reason", () => {});
  other("adds more", () => {});
});
`;
  it("finds the line, and the reason to keep a test if one is given", () => {
    expect(findTest("a.test.ts", source, "adds")).toEqual({ line: 2 });
    expect(findTest("a.test.ts", source, "is exported")).toEqual({ line: 5, keep: "the name is public" });
    expect(findTest("a.test.ts", source, "no reason")).toEqual({ line: 7 });
    expect(findTest("a.test.ts", source, "adds more")).toBeUndefined();
  });
});
