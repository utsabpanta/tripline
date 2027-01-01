import type { TestEvent } from "node:test/reporters";

/** One line of the report. */
export interface NodeTestLine {
  file: string;
  path: string[];
  status: "pass" | "fail" | "skip" | "inner-fail";
  message?: string;
  /** Has subtests of its own. */
  parent: boolean;
}

interface Entry extends Omit<NodeTestLine, "file"> {
  depth: number;
}

/**
 * A `node --test` reporter that writes one JSON line per test with its full name. Node reports
 * what is inside a suite before the suite itself, so names are completed on the way out.
 */
export default async function* report(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const open = new Map<string | undefined, Entry[]>();
  for await (const { type, data } of source) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    const waiting = open.get(data.file) ?? [];
    open.set(data.file, waiting);
    const inside: Entry[] = [];
    while ((waiting.at(-1)?.depth ?? -1) > data.nesting) inside.unshift(waiting.pop() as Entry);
    for (const t of inside) waiting.push({ ...t, depth: data.nesting, path: [data.name, ...t.path] });

    const error = type === "test:fail" ? (data.details.error as Error & { failureType?: string }) : undefined;
    // A parent fails when a subtest does. That failure belongs to the subtest.
    const inner = error?.failureType === "subtestsFailed";
    const isSuite = data.details.type === "suite";
    // A suite isn't a test, but one that fails by itself (in a hook, say) has to show up.
    if (!isSuite || (error && !inner)) {
      const cause = (error?.cause ?? error) as Error | string | undefined;
      const skipped = data.skip || data.skip === "" || data.todo || data.todo === "";
      waiting.push({
        depth: data.nesting,
        path: [data.name],
        status: skipped ? "skip" : inner ? "inner-fail" : error ? "fail" : "pass",
        message: error && !inner ? String(typeof cause === "object" ? cause.message : cause) : undefined,
        parent: isSuite || inside.length > 0,
      });
    }
    if (data.nesting === 0) {
      for (const { depth: _, ...t } of waiting) yield `${JSON.stringify({ file: data.file, ...t })}\n`;
      open.set(data.file, []);
    }
  }
}
