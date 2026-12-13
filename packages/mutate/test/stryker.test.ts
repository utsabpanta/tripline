import { describe, expect, it } from "vitest";
import { applyMutant, importMutationReport, type MutationReport } from "../src/index.js";

const source = "export function f(a) {\n  return a > 1;\n}\n";
const report: MutationReport = {
  schemaVersion: "2",
  files: {
    "/repo/src/f.js": {
      source,
      mutants: [
        { id: "1", mutatorName: "EqualityOperator", replacement: "a >= 1", status: "Survived", location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } } },
        { id: "2", mutatorName: "BlockStatement", replacement: "{}", status: "Killed", location: { start: { line: 1, column: 22 }, end: { line: 3, column: 2 } } },
        { id: "3", mutatorName: "Regex", status: "Survived", location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } },
      ],
    },
  },
};

describe("importMutationReport", () => {
  it("maps report mutants to applicable tripline mutants", () => {
    const out = importMutationReport(report, "/repo");
    expect(out).toHaveLength(2);
    const first = out[0]!;
    expect(first.status).toBe("Survived");
    expect(first.mutant.file).toBe("src/f.js");
    expect(first.mutant.original).toBe("a > 1");
    expect(applyMutant(source, first.mutant)).toContain("return a >= 1;");
    expect(applyMutant(source, out[1]!.mutant)).toBe("export function f(a) {}\n");
  });

  it("can keep only live mutants", () => {
    const out = importMutationReport(report, "/repo", { liveOnly: true });
    expect(out.map((x) => x.status)).toEqual(["Survived"]);
  });
});
