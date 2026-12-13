import { mutantId } from "./mutator.js";
import type { Mutant } from "./types.js";

/** The subset of mutation-testing-report-schema (used by Stryker JS, Stryker.NET and Stryker4s) tripline reads. */
interface ReportPosition {
  line: number;
  column: number;
}
interface ReportMutant {
  id: string;
  mutatorName: string;
  replacement?: string;
  location: { start: ReportPosition; end: ReportPosition };
  status: string;
}
interface ReportFile {
  source: string;
  mutants: ReportMutant[];
}
export interface MutationReport {
  schemaVersion?: string;
  files: Record<string, ReportFile>;
}

export interface ImportedMutant {
  mutant: Mutant;
  /** The status the report gave it, e.g. `Survived`, `NoCoverage`, `Killed`. */
  status: string;
}

const LIVE_STATUSES = new Set(["Survived", "NoCoverage"]);

function offsetOf(source: string, pos: ReportPosition): number {
  let offset = 0;
  for (let line = 1; line < pos.line; line++) {
    const next = source.indexOf("\n", offset);
    if (next === -1) return source.length;
    offset = next + 1;
  }
  return offset + pos.column - 1;
}

/**
 * Read a mutation testing report and return its mutants with tripline ids. Mutants with no
 * `replacement` are skipped, because tripline has to apply them itself to verify a test.
 * File paths are made relative to `rootDir` when they are absolute.
 */
export function importMutationReport(report: MutationReport, rootDir: string, options: { liveOnly?: boolean } = {}): ImportedMutant[] {
  const out: ImportedMutant[] = [];
  const root = rootDir.replace(/\\/g, "/").replace(/\/$/, "");
  for (const [rawPath, file] of Object.entries(report.files ?? {})) {
    let path = rawPath.replace(/\\/g, "/");
    if (path.startsWith(`${root}/`)) path = path.slice(root.length + 1);
    for (const m of file.mutants ?? []) {
      if (m.replacement === undefined) continue;
      if (options.liveOnly && !LIVE_STATUSES.has(m.status)) continue;
      const start = offsetOf(file.source, m.location.start);
      const end = offsetOf(file.source, m.location.end);
      out.push({
        status: m.status,
        mutant: {
          id: mutantId(path, start, end, m.mutatorName, m.replacement),
          file: path,
          mutator: m.mutatorName,
          start,
          end,
          line: m.location.start.line,
          column: m.location.start.column,
          endLine: m.location.end.line,
          original: file.source.slice(start, end),
          replacement: m.replacement,
        },
      });
    }
  }
  return out;
}
