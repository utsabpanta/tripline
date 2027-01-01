import { createHash } from "node:crypto";
import ts from "typescript";
import { DEFAULT_MUTATORS, type LineRange, type Mutant, type MutatorName } from "./types.js";

export interface GenerateOptions {
  /** Only keep mutants that touch one of these line ranges (e.g. lines changed in a diff). */
  lines?: LineRange[];
  /** Which mutators to run. Defaults to {@link DEFAULT_MUTATORS}. */
  mutators?: readonly MutatorName[];
}

const BINARY_SWAPS: Partial<Record<ts.SyntaxKind, { mutator: MutatorName; to: string[] }>> = {
  [ts.SyntaxKind.PlusToken]: { mutator: "ArithmeticOperator", to: ["-"] },
  [ts.SyntaxKind.MinusToken]: { mutator: "ArithmeticOperator", to: ["+"] },
  [ts.SyntaxKind.AsteriskToken]: { mutator: "ArithmeticOperator", to: ["/"] },
  [ts.SyntaxKind.SlashToken]: { mutator: "ArithmeticOperator", to: ["*"] },
  [ts.SyntaxKind.PercentToken]: { mutator: "ArithmeticOperator", to: ["*"] },
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: { mutator: "EqualityOperator", to: ["!=="] },
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: { mutator: "EqualityOperator", to: ["==="] },
  [ts.SyntaxKind.EqualsEqualsToken]: { mutator: "EqualityOperator", to: ["!="] },
  [ts.SyntaxKind.ExclamationEqualsToken]: { mutator: "EqualityOperator", to: ["=="] },
  [ts.SyntaxKind.LessThanToken]: { mutator: "EqualityOperator", to: ["<=", ">="] },
  [ts.SyntaxKind.LessThanEqualsToken]: { mutator: "EqualityOperator", to: ["<", ">"] },
  [ts.SyntaxKind.GreaterThanToken]: { mutator: "EqualityOperator", to: [">=", "<="] },
  [ts.SyntaxKind.GreaterThanEqualsToken]: { mutator: "EqualityOperator", to: [">", "<"] },
  [ts.SyntaxKind.AmpersandAmpersandToken]: { mutator: "LogicalOperator", to: ["||"] },
  [ts.SyntaxKind.BarBarToken]: { mutator: "LogicalOperator", to: ["&&"] },
  [ts.SyntaxKind.QuestionQuestionToken]: { mutator: "LogicalOperator", to: ["&&"] },
  [ts.SyntaxKind.PlusEqualsToken]: { mutator: "AssignmentOperator", to: ["-="] },
  [ts.SyntaxKind.MinusEqualsToken]: { mutator: "AssignmentOperator", to: ["+="] },
  [ts.SyntaxKind.AsteriskEqualsToken]: { mutator: "AssignmentOperator", to: ["/="] },
  [ts.SyntaxKind.SlashEqualsToken]: { mutator: "AssignmentOperator", to: ["*="] },
  [ts.SyntaxKind.BarBarEqualsToken]: { mutator: "AssignmentOperator", to: ["&&="] },
  [ts.SyntaxKind.AmpersandAmpersandEqualsToken]: { mutator: "AssignmentOperator", to: ["||="] },
  [ts.SyntaxKind.QuestionQuestionEqualsToken]: { mutator: "AssignmentOperator", to: ["&&="] },
};

const METHOD_SWAPS: Record<string, string> = {
  some: "every",
  every: "some",
  startsWith: "endsWith",
  endsWith: "startsWith",
  toUpperCase: "toLowerCase",
  toLowerCase: "toUpperCase",
  trimStart: "trimEnd",
  trimEnd: "trimStart",
  min: "max",
  max: "min",
  floor: "ceil",
  ceil: "floor",
};

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(c|m)?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** True for the file extensions the built-in mutator understands. */
export function isMutatableFile(file: string): boolean {
  return /\.(c|m)?(t|j)sx?$/.test(file) && !file.endsWith(".d.ts") && !/\.d\.(c|m)ts$/.test(file);
}

export function mutantId(file: string, start: number, end: number, mutator: string, replacement: string): string {
  const h = createHash("sha1").update(`${file}\0${start}\0${end}\0${mutator}\0${replacement}`).digest("hex");
  return `m${h.slice(0, 8)}`;
}

/** Nodes whose subtree is never mutated: types, imports, declarations with no runtime effect. */
function isSkippedSubtree(node: ts.Node): boolean {
  return (
    ts.isTypeNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isImportDeclaration(node) ||
    ts.isImportEqualsDeclaration(node) ||
    ts.isExportDeclaration(node) ||
    ts.isDecorator(node) ||
    ts.isModuleDeclaration(node) ||
    ts.isTypeParameterDeclaration(node) ||
    ts.isHeritageClause(node) ||
    (ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword))
  );
}

function isStringConcatenation(node: ts.BinaryExpression): boolean {
  const looksLikeString = (n: ts.Expression) =>
    ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);
  return looksLikeString(node.left) || looksLikeString(node.right);
}

function isRequireOrImportCall(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ((ts.isIdentifier(node.expression) && node.expression.text === "require") ||
      node.expression.kind === ts.SyntaxKind.ImportKeyword)
  );
}

function isConsoleCall(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "console"
  );
}

/** A call made for what it does or returns, with or without `await`. `super()` can't be left out. */
function isRemovableCall(node: ts.Expression): boolean {
  if (ts.isAwaitExpression(node) || ts.isVoidExpression(node)) return isRemovableCall(node.expression);
  return ts.isCallExpression(node) && node.expression.kind !== ts.SyntaxKind.SuperKeyword && !isConsoleCall(node);
}

function isLiteralBoolean(node: ts.Expression): boolean {
  return node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword;
}

function disabledLines(source: string): { file: boolean; lines: Set<number> } {
  const lines = new Set<number>();
  let file = false;
  source.split("\n").forEach((line, i) => {
    // Only in a comment. Code that handles the directive names it too.
    const text = /(?:\/\/|\/\*).*/.exec(line)?.[0] ?? "";
    if (/tripline-disable-file/.test(text)) file = true;
    if (/tripline-disable-next-line/.test(text)) lines.add(i + 2);
    if (/tripline-disable-line/.test(text)) lines.add(i + 1);
  });
  return { file, lines };
}

/** Whether any of the file is kept out of mutation with a `tripline-disable` comment. */
export function hasDisabledCode(source: string): boolean {
  const { file, lines } = disabledLines(source);
  return file || lines.size > 0;
}

/**
 * Parse a TypeScript or JavaScript file and return every mutant the built-in mutators
 * produce for it, sorted by position.
 */
export function generateMutants(file: string, source: string, options: GenerateOptions = {}): Mutant[] {
  const enabled = new Set(options.mutators ?? DEFAULT_MUTATORS);
  const disabled = disabledLines(source);
  if (disabled.file) return [];

  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const out: Mutant[] = [];
  const seen = new Set<string>();

  const add = (mutator: MutatorName, start: number, end: number, replacement: string) => {
    if (!enabled.has(mutator)) return;
    const original = source.slice(start, end);
    if (original === replacement) return;
    const pos = sf.getLineAndCharacterOfPosition(start);
    const endPos = sf.getLineAndCharacterOfPosition(end);
    const line = pos.line + 1;
    if (disabled.lines.has(line)) return;
    const id = mutantId(file, start, end, mutator, replacement);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, file, mutator, start, end, line, column: pos.character + 1, endLine: endPos.line + 1, original, replacement });
  };

  const conditionMutants = (expr: ts.Expression, allowTrue: boolean) => {
    if (isLiteralBoolean(expr)) return;
    const start = expr.getStart(sf);
    if (allowTrue) add("ConditionalExpression", start, expr.end, "true");
    add("ConditionalExpression", start, expr.end, "false");
  };

  const visit = (node: ts.Node, inConsole: boolean): void => {
    if (isSkippedSubtree(node)) return;
    if (isRequireOrImportCall(node)) return;
    const consoleHere = inConsole || isConsoleCall(node);

    if (ts.isBinaryExpression(node)) {
      const swap = BINARY_SWAPS[node.operatorToken.kind];
      const isPlus = node.operatorToken.kind === ts.SyntaxKind.PlusToken || node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken;
      if (swap && !(isPlus && isStringConcatenation(node))) {
        const start = node.operatorToken.getStart(sf);
        for (const to of swap.to) add(swap.mutator, start, node.operatorToken.end, to);
      }
    } else if (ts.isPrefixUnaryExpression(node)) {
      const start = node.getStart(sf);
      if (node.operator === ts.SyntaxKind.ExclamationToken) {
        add("BooleanLiteral", start, start + 1, "");
      } else if (node.operator === ts.SyntaxKind.MinusToken && !ts.isNumericLiteral(node.operand)) {
        add("UnaryOperator", start, start + 1, "");
      } else if (node.operator === ts.SyntaxKind.PlusPlusToken) {
        add("UpdateOperator", start, start + 2, "--");
      } else if (node.operator === ts.SyntaxKind.MinusMinusToken) {
        add("UpdateOperator", start, start + 2, "++");
      }
    } else if (ts.isPostfixUnaryExpression(node)) {
      const opStart = node.operand.end;
      add("UpdateOperator", opStart, node.end, node.operator === ts.SyntaxKind.PlusPlusToken ? "--" : "++");
    } else if (node.kind === ts.SyntaxKind.TrueKeyword) {
      add("BooleanLiteral", node.getStart(sf), node.end, "false");
    } else if (node.kind === ts.SyntaxKind.FalseKeyword) {
      add("BooleanLiteral", node.getStart(sf), node.end, "true");
    } else if (ts.isIfStatement(node)) {
      conditionMutants(node.expression, true);
    } else if (ts.isConditionalExpression(node)) {
      conditionMutants(node.condition, true);
    } else if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      conditionMutants(node.expression, false);
    } else if (ts.isForStatement(node) && node.condition) {
      conditionMutants(node.condition, false);
    } else if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && !consoleHere) {
      const parent = node.parent;
      const isKey =
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
        ts.isLiteralTypeNode(parent) ||
        (ts.isExpressionStatement(parent) && node.text === "use strict");
      if (!isKey) {
        const start = node.getStart(sf);
        const quote = source[start] ?? '"';
        add("StringLiteral", start, node.end, node.text.length > 0 ? `${quote}${quote}` : `${quote}__tripline__${quote}`);
      }
    } else if (ts.isNumericLiteral(node) && /^[\d_]+$/.test(node.getText(sf))) {
      add("NumericLiteral", node.getStart(sf), node.end, String(Number(node.text) + 1));
    } else if (ts.isTemplateSpan(node) && !consoleHere) {
      // One value goes missing from the text, as when a cache key forgets a part.
      add("TemplateLiteral", node.pos - 2, source.indexOf("}", node.expression.end) + 1, "");
    } else if (ts.isArrayLiteralExpression(node) && node.elements.length > 0) {
      add("ArrayDeclaration", node.getStart(sf), node.end, "[]");
    } else if (ts.isObjectLiteralExpression(node) && node.properties.length > 0) {
      const parent = node.parent;
      // Destructuring patterns parse as object literals on the left of `=`; leave them alone.
      const isAssignmentTarget = ts.isBinaryExpression(parent) && parent.left === node;
      if (!isAssignmentTarget) add("ObjectLiteral", node.getStart(sf), node.end, "{}");
    } else if (ts.isPropertyAccessExpression(node) && ts.isCallExpression(node.parent) && node.parent.expression === node) {
      const name = node.name.text;
      const swap = METHOD_SWAPS[name];
      const isMath = ts.isIdentifier(node.expression) && node.expression.text === "Math";
      const mathOnly = name === "min" || name === "max" || name === "floor" || name === "ceil";
      if (swap && (!mathOnly || isMath)) add("MethodExpression", node.name.getStart(sf), node.name.end, swap);
    } else if (
      ts.isBlock(node) &&
      node.statements.length > 0 &&
      (ts.isFunctionDeclaration(node.parent) ||
        ts.isFunctionExpression(node.parent) ||
        ts.isArrowFunction(node.parent) ||
        ts.isMethodDeclaration(node.parent) ||
        ts.isGetAccessorDeclaration(node.parent) ||
        ts.isSetAccessorDeclaration(node.parent) ||
        ts.isConstructorDeclaration(node.parent))
    ) {
      add("BlockStatement", node.getStart(sf), node.end, "{}");
    }

    // Something that should happen doesn't. These nodes can also be mutated in the ways above.
    if (ts.isExpressionStatement(node) && isRemovableCall(node.expression)) {
      add("CallRemoval", node.getStart(sf), node.end, ";");
    } else if (ts.isArrowFunction(node) && !ts.isBlock(node.body) && isRemovableCall(node.body)) {
      add("CallRemoval", node.body.getStart(sf), node.body.end, "undefined");
    }

    ts.forEachChild(node, (child) => visit(child, consoleHere));
  };

  ts.forEachChild(sf, (child) => visit(child, false));

  const ranges = options.lines;
  const kept = ranges
    ? out.filter((m) => ranges.some((r) => m.line <= r.end && m.endLine >= r.start && (m.mutator !== "BlockStatement" || overlapsBody(m, r))))
    : out;
  return kept.sort((a, b) => a.start - b.start || a.end - b.end || a.replacement.localeCompare(b.replacement));
}

/** A block mutant only counts as "touched" when a changed line falls inside the body, not just on its braces. */
function overlapsBody(m: Mutant, r: LineRange): boolean {
  const innerStart = m.line + 1;
  const innerEnd = Math.max(innerStart, m.endLine - 1);
  return r.start <= innerEnd && r.end >= innerStart;
}

/** Return the file text with the mutant applied. Throws if the file has changed under it. */
export function applyMutant(source: string, mutant: Mutant): string {
  const actual = source.slice(mutant.start, mutant.end);
  if (actual !== mutant.original) {
    throw new Error(
      `Mutant ${mutant.id} no longer matches ${mutant.file}:${mutant.line} (expected ${JSON.stringify(mutant.original)}, found ${JSON.stringify(actual)})`,
    );
  }
  return source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end);
}

/** The original and mutated source lines a mutant touches, for reports and prompts. */
export function mutantDiff(source: string, mutant: Mutant): { before: string[]; after: string[]; firstLine: number } {
  const lineStart = source.lastIndexOf("\n", mutant.start - 1) + 1;
  let lineEnd = source.indexOf("\n", mutant.end);
  if (lineEnd === -1) lineEnd = source.length;
  const beforeText = source.slice(lineStart, lineEnd);
  const afterText =
    source.slice(lineStart, mutant.start) + mutant.replacement + source.slice(mutant.end, lineEnd);
  const clip = (lines: string[]) => (lines.length > 8 ? [...lines.slice(0, 3), "  …", ...lines.slice(-3)] : lines);
  return { before: clip(beforeText.split("\n")), after: clip(afterText.split("\n")), firstLine: mutant.line };
}

/** One line a human can read: `src/pricing.ts:12  subtotal >= 50  →  subtotal > 50`. */
export function describeMutant(source: string, mutant: Mutant): string {
  const { before, after } = mutantDiff(source, mutant);
  const b = before.length === 1 ? (before[0] ?? "").trim() : `${mutant.original.split("\n")[0]}…`;
  const a = after.length === 1 ? (after[0] ?? "").trim() : `${mutant.replacement}`;
  return `${mutant.file}:${mutant.line}  ${b}  →  ${a}`;
}
