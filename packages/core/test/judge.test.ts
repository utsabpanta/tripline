import { describe, expect, it } from "vitest";
import { findRenamed, judgeNewTests, lostBy } from "../src/judge.js";

const t = (id: string, ...caught: string[]) => ({ id, caught: new Set(caught) });
const kinds = (fresh: ReturnType<typeof t>[], existing: ReturnType<typeof t>[] = []) =>
  Object.fromEntries([...judgeNewTests(fresh, existing)].map(([id, v]) => [id, v.kind]));

describe("judgeNewTests", () => {
  it("judges a new test by what only it catches", () => {
    const existing = [t("old", "a", "b"), t("older", "c")];
    expect(kinds([t("none"), t("same", "a"), t("spread", "b", "c"), t("more", "a", "d")], existing)).toEqual({
      none: "proves-nothing",
      same: "already-covered",
      spread: "already-covered",
      more: "earned",
    });
  });

  it("keeps the first of several that repeat each other", () => {
    expect(kinds([t("1", "a"), t("2", "a"), t("3", "a")])).toEqual({ 1: "earned", 2: "repeats", 3: "repeats" });
  });

  it("keeps a broad test over the narrow one it contains", () => {
    expect(kinds([t("narrow", "a"), t("broad", "a", "b")])).toEqual({ narrow: "repeats", broad: "earned" });
  });

  it("never drops the last test that catches a mutant", () => {
    const fresh = [t("1", "a", "b"), t("2", "b", "c"), t("3", "a", "c")];
    const verdicts = judgeNewTests(fresh, []);
    const kept = fresh.filter((f) => verdicts.get(f.id)?.kind === "earned").flatMap((f) => [...f.caught]);
    expect(new Set(kept)).toEqual(new Set(["a", "b", "c"]));
  });

  it("names the closest and most focused test, and only as many as it takes", () => {
    const home = judgeNewTests([t("new", "a", "b")], [t("huge", "a", "b", "c", "d"), t("home", "a", "b"), t("half", "a")]);
    expect(home.get("new")).toEqual({ kind: "already-covered", by: ["home"] });
    const two = judgeNewTests([t("new", "a", "b", "c")], [t("most", "a", "b"), t("same", "a", "b", "x"), t("rest", "c")]);
    expect(two.get("new")).toEqual({ kind: "already-covered", by: ["most", "rest"] });
  });
});

it("matches a renamed test with the old one, once", () => {
  const pairs = findRenamed([t("new", "a", "b"), t("copy", "a", "b"), t("empty")], [t("old", "b", "a"), t("gone")]);
  expect([...pairs]).toEqual([["new", "old"]]);
});

it("misses a loosened test only if nothing else catches the same mutant", () => {
  expect(lostBy(t("old", "a", "b"), [t("now", "a")])).toEqual(["b"]);
  expect(lostBy(t("old", "a", "b"), [t("now", "a"), t("other", "b")])).toEqual([]);
});
