import { dirname, join } from "node:path/posix";
import ts from "typescript";

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** The project files a file imports or re-exports by relative path. `known` holds every project file. */
export function relativeImports(file: string, source: string, known: ReadonlySet<string>): string[] {
  const { importedFiles } = ts.preProcessFile(source, true, true);
  return importedFiles.flatMap(({ fileName }) => {
    if (!fileName.startsWith(".")) return [];
    const path = join(dirname(file), fileName);
    // TypeScript sources import "./a.js" and mean a.ts.
    const stem = path.replace(/\.[cm]?jsx?$/, "");
    const found = [path, ...[stem, path, `${path}/index`].flatMap((p) => EXTENSIONS.map((e) => p + e))].find((p) => known.has(p));
    return found ? [found] : [];
  });
}

export interface FoundTest {
  /** 1-based. */
  line: number;
  /** The reason in a `// tripline: keep <reason>` comment above the test, if there is one. */
  keep?: string;
}

/** What a file imports, as it is written there. */
export function importedNames(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map((f) => f.fileName);
}

/**
 * Find a test by its own title, the `nth` of that title if there are more (from 0). Titles built
 * at run time, as with `test.each`, aren't found.
 */
export function findTest(file: string, source: string, title: string, nth = 0): FoundTest | undefined {
  let skip = nth;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): FoundTest | undefined => {
    if (ts.isCallExpression(node) && /^(it|test|\w+\.test)\b/.test(node.expression.getText(sf))) {
      const name = node.arguments[0];
      if (name && ts.isStringLiteralLike(name) && name.text === title && skip-- === 0) {
        const start = node.getStart(sf);
        const keep = /\/\/\s*tripline:\s*keep\b[,:]?[ \t]*(.*)/.exec(source.slice(node.getFullStart(), start))?.[1]?.trim();
        return { line: sf.getLineAndCharacterOfPosition(start).line + 1, ...(keep ? { keep } : {}) };
      }
    }
    return ts.forEachChild(node, visit);
  };
  return visit(sf);
}
