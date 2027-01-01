import type { LineRange } from "./types.js";

/**
 * Parse `git diff --unified=0` output into the line ranges each file gained or changed,
 * keyed by the new path. Deleted files and pure deletions are left out: there is nothing
 * left on those lines to test.
 */
export function parseUnifiedDiff(diff: string): Map<string, LineRange[]> {
  const result = new Map<string, LineRange[]>();
  let current: string | null = null;
  // Lines still to come in this hunk. They are code, even when they look like a header.
  let body = 0;
  for (const raw of diff.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("diff --git ")) body = 0;
    if (body > 0 && /^[-+]/.test(line)) {
      body--;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        current = null;
      } else {
        current = unquote(target).replace(/^b\//, "");
        if (!result.has(current)) result.set(current, []);
      }
      continue;
    }
    if (!current) continue;
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      const start = Number(hunk[2]);
      const count = Number(hunk[3] ?? 1);
      body = Number(hunk[1] ?? 1) + count;
      if (count > 0) result.get(current)?.push({ start, end: start + count - 1 });
    }
  }
  for (const [file, ranges] of result) {
    if (ranges.length === 0) result.delete(file);
    else result.set(file, mergeRanges(ranges));
  }
  return result;
}

function unquote(path: string): string {
  if (path.startsWith('"') && path.endsWith('"')) {
    return path.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  return path;
}

export function mergeRanges(ranges: LineRange[]): LineRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const out: LineRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}
