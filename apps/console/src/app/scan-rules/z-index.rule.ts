// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";
import { cssStatements, lineOf, matchPieces, parseSource, stringPieces, walk } from "./code-text.ts";

/**
 * Which layer sits on top (menu, sheet, dialog, toast) is named once, in the
 * `--z-*` variables in `reference-implementation/vendor/brand/styles/tokens/primitive.css`.
 * Code asks for a layer by name (`z-index: var(--z-menu)`, `z-(--z-menu)`),
 * never by number, so moving one layer cannot silently put it under another.
 *
 * Code is read as syntax: a style object (`zIndex: 10`, `"zIndex": 10`,
 * `style.zIndex = 10`), a string (`z-index: 5`, `z-50`, `[z-index:5]`) or a
 * JSX attribute string. JSX text and comments are prose. A stylesheet is read
 * from its declarations and `@apply` lists.
 */
const CSS_DECLARATION = /(?<![\w-])z-?index\s*:\s*[+-]?\.?\d/gi;
const TAILWIND = /(?<![\w-])-?z-(?:\d+|\[[+-]?\d+\])(?![\w-])/g;

const Z_NAMES = new Set(["zIndex", "z-index"]);

/** The property a key or member names, when it is spelled out (`zIndex`, `"zIndex"`, `["zIndex"]`, `.zIndex`). */
function nameOf(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isComputedPropertyName(node)) return nameOf(node.expression);
  return undefined;
}

/** Does the expression ask for a layer by number: a number, a numeric string, signed, parenthesised, cast or in a branch? */
function isNumber(node: ts.Expression): boolean {
  if (ts.isNumericLiteral(node)) return true;
  if (ts.isStringLiteralLike(node)) return /^\s*[+-]?\.?\d/.test(node.text);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) return isNumber(node.expression);
  if (ts.isPrefixUnaryExpression(node)) return isNumber(node.operand);
  if (ts.isConditionalExpression(node)) return isNumber(node.whenTrue) || isNumber(node.whenFalse);
  if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) return isNumber(node.left) || isNumber(node.right);
  return false;
}

/** Style objects and member assignments that give `zIndex` a number. */
function styleNumbers(source: string, file: string): string[] {
  const sourceFile = parseSource(source, file);
  const found: string[] = [];
  walk(sourceFile, (node) => {
    const note = (target: ts.Node) => found.push(`line ${lineOf(sourceFile, target)}: ${target.getText(sourceFile).slice(0, 80)}`);
    if (ts.isPropertyAssignment(node) && Z_NAMES.has(nameOf(node.name) ?? "") && isNumber(node.initializer)) note(node);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isNumber(node.right)) {
      const left = node.left;
      const member = ts.isPropertyAccessExpression(left) ? left.name.text : ts.isElementAccessExpression(left) ? nameOf(left.argumentExpression) : undefined;
      if (member && Z_NAMES.has(member)) note(node);
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "setProperty") {
      const [name, value] = node.arguments;
      if (name && value && Z_NAMES.has(nameOf(name) ?? "") && isNumber(value)) note(node);
    }
  });
  return found;
}

export const rule: ScanRule = {
  extensions: [".ts", ".tsx", ".css"],
  rule: "z-index",
  scope: ["apps/console/src", "reference-implementation/vendor/operator-ui/src", "reference-implementation/vendor/brand-react/src"],
  violations: (source, file) => {
    if (file.endsWith(".css")) {
      const statements = cssStatements(source);
      return [...matchPieces(statements, CSS_DECLARATION), ...matchPieces(statements.filter((piece) => piece.text.startsWith("@apply")), TAILWIND)];
    }
    const pieces = stringPieces(source, file);
    return [...styleNumbers(source, file), ...matchPieces(pieces, CSS_DECLARATION), ...matchPieces(pieces, TAILWIND)];
  },
};
