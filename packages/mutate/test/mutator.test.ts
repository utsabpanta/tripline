import { describe, expect, it } from "vitest";
import { ALL_MUTATORS, applyMutant, describeMutant, generateMutants, hasDisabledCode, isMutatableFile, mutantDiff, type MutatorName } from "../src/index.js";

const kinds = (src: string, file = "a.ts") => generateMutants(file, src).map((m) => `${m.mutator}:${m.original}->${m.replacement}`);

describe("generateMutants", () => {
  it("swaps comparison operators at both boundaries", () => {
    const out = kinds("export const free = (n: number) => n >= 50;\n");
    expect(out).toContain("EqualityOperator:>=->>");
    expect(out).toContain("EqualityOperator:>=-><");
  });

  it("mutates arithmetic but leaves string concatenation alone", () => {
    const out = kinds('const a = x + y;\nconst s = "id-" + x;\n');
    expect(out.filter((k) => k === "ArithmeticOperator:+->-")).toHaveLength(1);
  });

  it("negates conditions and drops `!`", () => {
    const out = kinds("function f(a: boolean) { if (!a) { return 1; } return 2; }\n");
    expect(out).toContain("ConditionalExpression:!a->true");
    expect(out).toContain("ConditionalExpression:!a->false");
    expect(out).toContain("BooleanLiteral:!->");
  });

  it("only makes loop conditions false, never true (no infinite loops)", () => {
    const out = kinds("for (let i = 0; i < n; i++) { total += i; }\nwhile (busy()) { tick(); }\n");
    expect(out).toContain("ConditionalExpression:i < n->false");
    expect(out).not.toContain("ConditionalExpression:i < n->true");
    expect(out).not.toContain("ConditionalExpression:busy()->true");
    expect(out).toContain("UpdateOperator:++->--");
    expect(out).toContain("AssignmentOperator:+=->-=");
  });

  it("never touches types, imports, or interfaces", () => {
    const src = [
      'import { thing } from "./thing";',
      'export type Mode = "a" | "b";',
      "interface Opts { flag: true }",
      "export declare const x: number;",
      'const y = thing as unknown as "a";',
    ].join("\n");
    const out = generateMutants("a.ts", src);
    expect(out).toEqual([]);
  });

  it("leaves object keys, console messages and require paths alone", () => {
    const src = 'const o = { "key": 1 };\nconsole.log("debug");\nconst m = require("fs");\n';
    const strings = generateMutants("a.js", src).filter((m) => m.mutator === "StringLiteral");
    expect(strings).toEqual([]);
  });

  it("empties strings and gives empty strings content", () => {
    const out = kinds("const a = 'x'; const b = '';\n");
    expect(out).toContain("StringLiteral:'x'->''");
    expect(out).toContain("StringLiteral:''->'__tripline__'");
  });

  it("swaps Math.min/max only on Math, and array methods anywhere", () => {
    const out = kinds("const a = Math.max(0, n); const b = list.some(f); const c = obj.max(1);\n");
    expect(out).toContain("MethodExpression:max->min");
    expect(out).toContain("MethodExpression:some->every");
    expect(out.filter((k) => k.startsWith("MethodExpression:max"))).toHaveLength(1);
  });

  it("empties function bodies", () => {
    const out = generateMutants("a.ts", "function f() {\n  doThing();\n}\n");
    expect(out.find((m) => m.mutator === "BlockStatement")?.replacement).toBe("{}");
  });

  it("honours disable comments", () => {
    const src = "// tripline-disable-next-line\nconst a = b > 1;\nconst c = d > 1;\n";
    const lines = generateMutants("a.ts", src).map((m) => m.line);
    expect(lines).not.toContain(2);
    expect(lines).toContain(3);
    expect(generateMutants("a.ts", "// tripline-disable-file\nconst a = b > 1;\n")).toEqual([]);
    // Naming it in code isn't using it.
    expect(generateMutants("a.ts", 'const off = text === "tripline-disable-file";\n').length).toBeGreaterThan(0);
    expect(["// tripline-disable-file", "x(); // tripline-disable-line", "x();"].map(hasDisabledCode)).toEqual([true, true, false]);
  });

  it("filters to changed lines, counting a function body only when its inside changed", () => {
    const src = "function f(a: number) {\n  return a > 1;\n}\nconst z = 1 + 2;\n";
    const onLine2 = generateMutants("a.ts", src, { lines: [{ start: 2, end: 2 }] });
    expect(onLine2.some((m) => m.mutator === "BlockStatement")).toBe(true);
    expect(onLine2.every((m) => m.line <= 2)).toBe(true);
    const onLine4 = generateMutants("a.ts", src, { lines: [{ start: 4, end: 4 }] });
    expect(onLine4.map((m) => m.original)).toEqual(["+"]);
  });

  it("keeps the mutators that only check needs out of the default score", () => {
    const src = "const MAX = 3;\nconst key = `${user}:${page}`;\nsave(key);\n";
    expect(generateMutants("a.ts", src)).toEqual([]);
    expect(generateMutants("a.ts", src, { mutators: ALL_MUTATORS }).length).toBe(4);
  });

  const broken = (src: string, mutator: MutatorName) => generateMutants("a.ts", src, { mutators: [mutator] }).map((m) => applyMutant(src, m));

  it("moves whole numbers by one and leaves other numbers alone", () => {
    expect(broken("const MAX = 1_000;", "NumericLiteral")).toEqual(["const MAX = 1001;"]);
    expect(broken("const a = 0.5, b = 0xff, c = 1e3;", "NumericLiteral")).toEqual([]);
  });

  it("takes one value at a time out of a template", () => {
    expect(broken("const k = `${ user.id }:${f({ a: 1 })}`;", "TemplateLiteral")).toEqual(["const k = `:${f({ a: 1 })}`;", "const k = `${ user.id }:`;"]);
    expect(broken("console.log(`${a}`);", "TemplateLiteral")).toEqual([]);
  });

  it("leaves out calls made for their effect, but not super() or logging", () => {
    expect(broken("async function f() { await save(x); console.log(1); }", "CallRemoval")).toEqual(["async function f() { ; console.log(1); }"]);
    expect(broken("p.finally(() => map.delete(k));", "CallRemoval")).toEqual([";", "p.finally(() => undefined);"]);
    expect(broken("class B extends A { constructor() { super(); } }", "CallRemoval")).toEqual([]);
  });

  it("restricts mutators when asked", () => {
    const out = generateMutants("a.ts", "const a = b > 1 && c;\n", { mutators: ["LogicalOperator"] });
    expect(out.map((m) => m.mutator)).toEqual(["LogicalOperator"]);
  });

  it("produces stable, unique ids", () => {
    const src = "const a = b > 1 && c < 2;\n";
    const first = generateMutants("a.ts", src).map((m) => m.id);
    const second = generateMutants("a.ts", src).map((m) => m.id);
    expect(first).toEqual(second);
    expect(new Set(first).size).toBe(first.length);
    expect(first.every((id) => /^m[0-9a-f]{8}$/.test(id))).toBe(true);
  });

  it("parses TSX and JSX", () => {
    // The text inside a tag must stay text. Read as plain TypeScript, `<b>` is a type assertion and `it's` opens a string.
    expect(kinds("export const C = ({ n }: { n: number }) => <b title={n > 1 ? 'a' : 'b'}>it's 1 + 1</b>;\n", "a.tsx")).toEqual([
      "ConditionalExpression:n > 1->false",
      "ConditionalExpression:n > 1->true",
      "EqualityOperator:>-><=",
      "EqualityOperator:>->>=",
      "StringLiteral:'a'->''",
      "StringLiteral:'b'->''",
    ]);
    expect(kinds("export const C = ({ n }) => <b>{n > 1 && 'a'} it's 1 + 1</b>;\n", "a.jsx")).toEqual([
      "EqualityOperator:>-><=",
      "EqualityOperator:>->>=",
      "LogicalOperator:&&->||",
      "StringLiteral:'a'->''",
    ]);
  });
});

describe("applyMutant and friends", () => {
  const src = "export function ship(total) {\n  if (total >= 50) return 0;\n  return 5;\n}\n";
  const m = generateMutants("ship.js", src).find((x) => x.original === ">=" && x.replacement === ">")!;

  it("applies a mutant exactly", () => {
    expect(applyMutant(src, m)).toContain("if (total > 50) return 0;");
  });

  it("refuses to apply a mutant to a file that changed", () => {
    expect(() => applyMutant(src.replace(">=", "=="), m)).toThrow(/no longer matches/);
  });

  it("describes and diffs the mutant", () => {
    expect(describeMutant(src, m)).toBe("ship.js:2  if (total >= 50) return 0;  →  if (total > 50) return 0;");
    expect(mutantDiff(src, m)).toEqual({ before: ["  if (total >= 50) return 0;"], after: ["  if (total > 50) return 0;"], firstLine: 2 });
  });

  it("knows which files it can mutate", () => {
    expect(isMutatableFile("src/a.ts")).toBe(true);
    expect(isMutatableFile("src/a.mjs")).toBe(true);
    expect(isMutatableFile("src/a.d.ts")).toBe(false);
    expect(isMutatableFile("src/a.py")).toBe(false);
  });
});
