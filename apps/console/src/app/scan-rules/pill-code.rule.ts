// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";

type Shape = "verdict" | "pill" | "label";
type Bindings = Map<string, Shape | null>;

function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression) ||
    ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) || ts.isTypeAssertionExpression(expression)) {
    expression = expression.expression;
  }
  return expression;
}

function propertyName(name: ts.PropertyName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    const expression = unwrap(name.expression);
    if (ts.isStringLiteralLike(expression)) return expression.text;
  }
  return undefined;
}

function member(expression: ts.Expression): { receiver: ts.Expression; key: string } | undefined {
  if (ts.isPropertyAccessExpression(expression)) return { receiver: expression.expression, key: expression.name.text };
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression) {
    const argument = unwrap(expression.argumentExpression);
    if (ts.isStringLiteralLike(argument)) return { receiver: expression.expression, key: argument.text };
  }
  return undefined;
}

function namedShape(name: string): Shape | null {
  if (/[Pp]ill$/u.test(name)) return "pill";
  if (/[Vv]erdict$/u.test(name)) return "verdict";
  return null;
}

// Names of helpers that decide from a value they are given, such as checkVocabulary(pill.label, ...).
const CHECKING_HELPER = /Vocabular|^(?:check|assert|validate|is|has)[A-Z]/u;

function field(receiver: Shape | null, key: string): Shape | null {
  if (key === "label" && (receiver === "pill" || receiver === "verdict")) return "label";
  return namedShape(key);
}

// Demo data uses the same raw label both as a pill's display value and in a
// decision inside that very pill object. That is still pill-label debt.
function pillObjectLabel(expression: ts.Expression): boolean {
  const label = unwrap(expression);
  if (!ts.isIdentifier(label)) return false;
  for (let outer: ts.Node | undefined = label.parent; outer; outer = outer.parent) {
    if (ts.isFunctionLike(outer)) return false;
    if (!ts.isObjectLiteralExpression(outer)) continue;
    if (!ts.isPropertyAssignment(outer.parent) || propertyName(outer.parent.name) !== "pill") return false;
    return outer.properties.some((entry) => {
      if (ts.isShorthandPropertyAssignment(entry)) return entry.name.text === "label" && label.text === "label";
      if (!ts.isPropertyAssignment(entry) || propertyName(entry.name) !== "label") return false;
      const value = unwrap(entry.initializer);
      return ts.isIdentifier(value) && value.text === label.text;
    });
  }
  return false;
}

export const rule: ScanRule = {
  rule: "pill-code",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/display/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/scripts/stream-health-audit",
  ],
  violations(source, file) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const reportedLines = new Set<number>();
    const scopes: Bindings[] = [new Map()];

    function shape(input: ts.Expression): Shape | null {
      const expression = unwrap(input);
      if (ts.isIdentifier(expression)) {
        for (let index = scopes.length - 1; index >= 0; index -= 1) {
          const known = scopes[index]?.get(expression.text);
          if (known !== undefined) return known;
        }
        return namedShape(expression.text);
      }
      // A defaulted label ("verdict.pill.label ?? fallback") is still the label.
      if (ts.isBinaryExpression(expression) &&
        (expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          expression.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
        return shape(expression.left) ?? shape(expression.right);
      }
      const access = member(expression);
      return access ? field(shape(access.receiver), access.key) : null;
    }

    function bind(name: ts.BindingName, value: Shape | null, scope: Bindings, allowName = false): void {
      if (ts.isIdentifier(name)) {
        scope.set(name.text, value ?? (allowName ? namedShape(name.text) : null));
      } else if (ts.isObjectBindingPattern(name)) {
        for (const entry of name.elements) {
          const key = propertyName(entry.propertyName ?? (ts.isIdentifier(entry.name) ? entry.name : undefined));
          bind(entry.name, key !== undefined && !entry.dotDotDotToken && value ? field(value, key) : null, scope);
        }
      } else {
        for (const entry of name.elements) if (ts.isBindingElement(entry)) bind(entry.name, null, scope);
      }
    }

    function comparesLabel(expression: ts.Expression): boolean {
      return shape(expression) === "label" || pillObjectLabel(expression);
    }

    function report(node: ts.Node): void {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      if (reportedLines.has(line)) return;
      reportedLines.add(line);
      found.push("line " + (line + 1) + ": decides from the pill label instead of its stable code");
    }

    function visit(node: ts.Node): void {
      const functionScope = ts.isFunctionLike(node);
      const opensScope = functionScope || ts.isBlock(node) || ts.isCaseBlock(node);
      if (opensScope) scopes.push(new Map());
      const scope = scopes[scopes.length - 1]!;
      if (functionScope) for (const parameter of node.parameters) bind(parameter.name, null, scope, true);
      if (ts.isVariableDeclaration(node)) {
        const isConst = ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;
        bind(node.name, isConst && node.initializer ? shape(node.initializer) : null, scope, true);
      }
      if (ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken) &&
        (comparesLabel(node.left) || comparesLabel(node.right))) report(node);
      if (ts.isSwitchStatement(node) && comparesLabel(node.expression)) report(node);
      if (ts.isCallExpression(node)) {
        const method = member(unwrap(node.expression));
        if ((method?.key === "includes" || method?.key === "has") &&
          (comparesLabel(method.receiver) || node.arguments.some(comparesLabel))) report(node);
      }
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        const name = ts.isIdentifier(callee) ? callee.text : member(callee)?.key;
        // A checking helper that is handed the pill label judges it by wording.
        if (name !== undefined && CHECKING_HELPER.test(name) && node.arguments.some(comparesLabel)) report(node);
      }
      ts.forEachChild(node, visit);
      if (opensScope) scopes.pop();
    }
    visit(tree);
    return found;
  },
  exempt: { "reference-implementation/runtime/rendered-verdict.ts": "Owns the stable codes and their user-facing labels." },
};
