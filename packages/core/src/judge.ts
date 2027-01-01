/**
 * What a test is worth, decided from which mutants it catches. No git, files or processes here.
 * The whole change undone counts as one more mutant.
 */
export interface Caught {
  id: string;
  caught: ReadonlySet<string>;
}

export type Verdict =
  | { kind: "earned"; only: string[]; near?: string }
  | { kind: "proves-nothing" }
  | { kind: "already-covered"; by: string[] }
  | { kind: "repeats"; by: string[] };

const union = (tests: readonly Caught[]) => new Set(tests.flatMap((t) => [...t.caught]));
const shared = (a: Caught, b: Caught) => [...a.caught].filter((id) => b.caught.has(id)).length;
const byOverlap = (test: Caught, others: readonly Caught[]) =>
  others
    .map((o) => ({ id: o.id, size: o.caught.size, shared: shared(test, o) }))
    .filter((o) => o.shared > 0)
    // Of equally good homes, prefer the more focused test.
    .sort((a, b) => b.shared - a.shared || a.size - b.size);

/** The fewest tests, near enough, that together catch everything `test` does. The closest comes first. */
function coveredBy(test: Caught, others: readonly Caught[]): string[] {
  const names: string[] = [];
  let left = new Set(test.caught);
  while (left.size > 0) {
    const next = byOverlap({ id: test.id, caught: left }, others)[0];
    if (!next) break;
    names.push(next.id);
    const has = others.find((o) => o.id === next.id)!.caught;
    left = new Set([...left].filter((id) => !has.has(id)));
  }
  return names;
}

export function judgeNewTests(fresh: readonly Caught[], existing: readonly Caught[]): Map<string, Verdict> {
  const verdicts = new Map<string, Verdict>();
  const before = union(existing);
  let left = fresh.filter((test) => {
    if (test.caught.size === 0) {
      verdicts.set(test.id, { kind: "proves-nothing" });
      return false;
    }
    if ([...test.caught].every((id) => before.has(id))) {
      verdicts.set(test.id, { kind: "already-covered", by: coveredBy(test, existing) });
      return false;
    }
    return true;
  });

  // Among the new tests, drop the smallest first, so a broad one isn't thrown out for
  // the sake of several that each repeat a part of it. Ties go to the one written first.
  const order = left.map((test, i) => ({ test, i })).sort((a, b) => a.test.caught.size - b.test.caught.size || b.i - a.i);
  for (const { test } of order) {
    const others = left.filter((t) => t !== test);
    const rest = union([...existing, ...others]);
    if (![...test.caught].every((id) => rest.has(id))) continue;
    verdicts.set(test.id, { kind: "repeats", by: coveredBy(test, [...existing, ...others]) });
    left = others;
  }

  for (const test of left) {
    const rest = union([...existing, ...left.filter((t) => t !== test)]);
    const near = byOverlap(test, existing)[0];
    verdicts.set(test.id, {
      kind: "earned",
      only: [...test.caught].filter((id) => !rest.has(id)),
      ...(near && near.shared * 2 >= test.caught.size ? { near: near.id } : {}),
    });
  }
  return verdicts;
}

/** Mutants an old version of a test caught that nothing in the suite catches now. */
export function lostBy(old: Caught, suite: readonly Caught[]): string[] {
  const now = union(suite);
  return [...old.caught].filter((id) => !now.has(id));
}

/**
 * Pairs each new test with an old one that is gone and caught exactly the same mutants.
 * That is a rename or a move, not a new test.
 */
export function findRenamed(fresh: readonly Caught[], gone: readonly Caught[]): Map<string, string> {
  const pairs = new Map<string, string>();
  const left = [...gone];
  for (const test of fresh) {
    if (test.caught.size === 0) continue;
    const i = left.findIndex((old) => old.caught.size === test.caught.size && shared(old, test) === test.caught.size);
    if (i >= 0) pairs.set(test.id, left.splice(i, 1)[0]!.id);
  }
  return pairs;
}
