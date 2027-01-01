import { describe, expect, it } from "vitest";
import { mergeRanges, parseUnifiedDiff } from "../src/index.js";

const diff = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -3,0 +4,2 @@ export function a() {
+  const x = 1;
+  return x;
@@ -10 +12 @@ foo
-old
+new
@@ -20,3 +22,0 @@ bar
diff --git a/src/gone.ts b/src/gone.ts
--- a/src/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-a
-b
diff --git a/src/new.ts b/src/new.ts
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,3 @@
+a
+b
+c
`;

describe("parseUnifiedDiff", () => {
  it("collects added and changed lines per file", () => {
    const out = parseUnifiedDiff(diff);
    expect(out.get("src/a.ts")).toEqual([{ start: 4, end: 5 }, { start: 12, end: 12 }]);
    expect(out.get("src/new.ts")).toEqual([{ start: 1, end: 3 }]);
    expect(out.has("src/gone.ts")).toBe(false);
  });

  it("handles quoted paths", () => {
    const out = parseUnifiedDiff('+++ "b/src/odd name.ts"\n@@ -1 +1 @@\n');
    expect(out.get("src/odd name.ts")).toEqual([{ start: 1, end: 1 }]);
  });

  it("doesn't take changed code for a file name", () => {
    const out = parseUnifiedDiff("diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1,2 @@\n--- x;\n+++ count;\n+b\n@@ -9,0 +11 @@\n+c\ndiff --git a/b.js b/b.js\n+++ b/b.js\n@@ -0,0 +1 @@\n+d\n");
    expect([...out]).toEqual([["a.js", [{ start: 1, end: 2 }, { start: 11, end: 11 }]], ["b.js", [{ start: 1, end: 1 }]]]);
  });

  it("merges touching ranges", () => {
    expect(mergeRanges([{ start: 5, end: 6 }, { start: 1, end: 2 }, { start: 3, end: 3 }])).toEqual([
      { start: 1, end: 3 },
      { start: 5, end: 6 },
    ]);
  });
});
