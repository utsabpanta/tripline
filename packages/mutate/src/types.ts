/** The kinds of change tripline's built-in mutator makes. Names follow Stryker's where they overlap. */
export type MutatorName =
  | "ArithmeticOperator"
  | "EqualityOperator"
  | "LogicalOperator"
  | "BooleanLiteral"
  | "ConditionalExpression"
  | "UnaryOperator"
  | "UpdateOperator"
  | "AssignmentOperator"
  | "StringLiteral"
  | "ArrayDeclaration"
  | "ObjectLiteral"
  | "MethodExpression"
  | "BlockStatement"
  | "NumericLiteral"
  | "TemplateLiteral"
  | "CallRemoval";

/** What `survey` and `run` use unless told otherwise. */
export const DEFAULT_MUTATORS: readonly MutatorName[] = [
  "ArithmeticOperator",
  "EqualityOperator",
  "LogicalOperator",
  "BooleanLiteral",
  "ConditionalExpression",
  "UnaryOperator",
  "UpdateOperator",
  "AssignmentOperator",
  "StringLiteral",
  "ArrayDeclaration",
  "ObjectLiteral",
  "MethodExpression",
  "BlockStatement",
];

/**
 * Every mutator. `check` uses them all: it decides whether a test is worth keeping, so a kind
 * of bug it can't plant is a good test it would reject.
 */
export const ALL_MUTATORS: readonly MutatorName[] = [...DEFAULT_MUTATORS, "NumericLiteral", "TemplateLiteral", "CallRemoval"];

/**
 * One small, deliberate bug: replace `original` (the text between `start` and `end`
 * in the file as it is now) with `replacement`.
 */
export interface Mutant {
  /** Stable id, e.g. `m3f9a01c2`. Derived from file, position and replacement. */
  id: string;
  /** Path relative to the project root, with forward slashes. */
  file: string;
  /** Mutator name. Built-in mutants use {@link MutatorName}; imported ones keep their tool's name. */
  mutator: string;
  /** Character offsets into the original file text. */
  start: number;
  end: number;
  /** 1-based line and column of `start`. */
  line: number;
  column: number;
  /** 1-based line of `end`. */
  endLine: number;
  original: string;
  replacement: string;
}

/** An inclusive range of 1-based line numbers. */
export interface LineRange {
  start: number;
  end: number;
}
