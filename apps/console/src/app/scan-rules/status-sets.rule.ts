// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RUN_STATUS_VALUES } from "@pdpp/display/run-status";
import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";

const known: ReadonlySet<string> = new Set(RUN_STATUS_VALUES);
const display = "reference-implementation/vendor/display/src/source/";

// Words like "pending", "failed", "cancelled", "expired" and "in_progress" also belong to other lifecycles
// (attention items, leases, approvals). A group is a run-status copy only when it holds a word that
// only a run uses, or the run terminal pair failed + cancelled.
const RUN_ONLY = new Set([
  "abandoned",
  "canceled",
  "needs_input",
  "skipped",
  "started",
  "succeeded",
  "succeeded_with_gaps",
  "success",
  "waiting_for_input",
  "waiting_for_owner",
]);
// Failed + error is the failed group (FAILED_RUN_STATUSES), but the pair alone is too generic: it counts
// only when the value tested is itself named like a status.
function groupsRunStatuses(statuses: ReadonlySet<string>, statusNamed = false): boolean {
  if (statuses.size < 2) {
    return false;
  }
  if ([...statuses].some((status) => RUN_ONLY.has(status))) {
    return true;
  }
  if (statuses.has("failed") && statuses.has("cancelled")) {
    return true;
  }
  return statusNamed && statuses.has("failed") && statuses.has("error");
}

function statusLiteral(node: ts.Node): string | undefined {
  return (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && known.has(node.text)
    ? node.text
    : undefined;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

// A value read: `x`, `a.b`, `a?.b`, `a["b"]`, `a?.["b"]`, parentheses and `!` / `as` wrappers removed.
function isValueRead(node: ts.Expression): boolean {
  const inner = unwrap(node);
  return ts.isIdentifier(inner) || ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner);
}

function leafName(node: ts.Expression): string {
  const inner = unwrap(node);
  if (ts.isIdentifier(inner)) {
    return inner.text;
  }
  if (ts.isPropertyAccessExpression(inner)) {
    return inner.name.text;
  }
  if (ts.isElementAccessExpression(inner)) {
    const argument = unwrap(inner.argumentExpression);
    return ts.isStringLiteralLike(argument) ? argument.text : "";
  }
  return "";
}

function isStatusNamed(node: ts.Expression): boolean {
  return /status/iu.test(leafName(node));
}

function rootIdentifier(node: ts.Expression): ts.Identifier | undefined {
  let current = unwrap(node);
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    current = unwrap(current.expression);
  }
  return ts.isIdentifier(current) ? current : undefined;
}

function bindingNames(name: ts.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) {
    into.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) {
      bindingNames(element.name, into);
    }
  }
}

function declaresName(scope: ts.Node, name: string): boolean {
  const names = new Set<string>();
  if (ts.isFunctionLike(scope)) {
    for (const parameter of scope.parameters) {
      bindingNames(parameter.name, names);
    }
  }
  if (ts.isCatchClause(scope) && scope.variableDeclaration) {
    bindingNames(scope.variableDeclaration.name, names);
  }
  if (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) {
    const initializer = scope.initializer;
    if (initializer && ts.isVariableDeclarationList(initializer)) {
      for (const declaration of initializer.declarations) {
        bindingNames(declaration.name, names);
      }
    }
  }
  if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope) || ts.isCaseBlock(scope)) {
    const statements = ts.isCaseBlock(scope) ? scope.clauses.flatMap((clause) => [...clause.statements]) : scope.statements;
    for (const statement of statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          bindingNames(declaration.name, names);
        }
      }
    }
  }
  return names.has(name);
}

// The value `status` means depends on which binding the name resolves to, so two reads of the same
// text from different bindings are different values.
function bindingKey(subject: ts.Expression, parsed: ts.SourceFile): string {
  const root = rootIdentifier(subject);
  let declaring: ts.Node = parsed;
  let enclosingFunction: ts.Node = parsed;
  let sawFunction = false;
  for (let scope: ts.Node | undefined = subject; scope; scope = scope.parent) {
    if (!sawFunction && ts.isFunctionLike(scope)) {
      enclosingFunction = scope;
      sawFunction = true;
    }
    if (root && declaring === parsed && declaresName(scope, root.text)) {
      declaring = scope;
    }
  }
  const text = unwrap(subject).getText(parsed).replace(/\s+/gu, "").replace(/\?\./gu, ".");
  return `${enclosingFunction.getStart(parsed)}:${declaring.getStart(parsed)}:${text}`;
}

const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

export const rule: ScanRule = {
  rule: "status-sets",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/display/src",
    "reference-implementation/vendor/operator-ui/src",
    "reference-implementation/runtime",
    "reference-implementation/server",
  ],
  extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
  exempt: {
    [display + "run-status.ts"]: "Owns the shared run status sets and predicates.",
    [display + "binding-kinds.ts"]: "Owns browser-session binding kinds.",
    "reference-implementation/runtime/scheduler-domain-types.ts":
      "Declares the persisted scheduler's run-status union.",
  },
  violations(source, file) {
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const comparisons = new Map<string, { node: ts.Node; statuses: Set<string>; statusNamed: boolean }>();
    function record(node: ts.Node, description: string): void {
      const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
      found.push(`line ${line}: ${description}`);
    }
    function addToGroup(key: string, node: ts.Node, status: string, statusNamed: boolean): void {
      let group = comparisons.get(key);
      if (!group) {
        comparisons.set(key, (group = { node, statuses: new Set<string>(), statusNamed }));
      }
      group.statuses.add(status);
    }
    // Is this array the receiver of `.includes(value)` / `.indexOf(value)` on a status-named value?
    function membershipSubject(array: ts.Node): ts.Expression | undefined {
      let outer: ts.Node = array;
      while (outer.parent && (ts.isParenthesizedExpression(outer.parent) || ts.isAsExpression(outer.parent))) {
        outer = outer.parent;
      }
      const access = outer.parent;
      if (
        access &&
        ts.isPropertyAccessExpression(access) &&
        access.expression === outer &&
        (access.name.text === "includes" || access.name.text === "indexOf") &&
        ts.isCallExpression(access.parent) &&
        access.parent.expression === access
      ) {
        const argument = access.parent.arguments[0];
        return argument && isValueRead(argument) ? argument : undefined;
      }
      return undefined;
    }
    function visit(node: ts.Node): void {
      // A Set initializer's inner array is an array literal too. AST traversal
      // ignores examples in comments/string prose, including JSX comments.
      if (ts.isArrayLiteralExpression(node)) {
        const statuses = new Set(node.elements.map(statusLiteral).filter((value) => value !== undefined));
        const subject = membershipSubject(node);
        // A list that is mostly other words (outbox counters, detail states) only borrows a status word or two.
        if (
          statuses.size * 2 >= node.elements.length &&
          groupsRunStatuses(statuses, subject !== undefined && isStatusNamed(subject))
        ) {
          record(node, "literal groups multiple run statuses");
        }
      }
      if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
        const right = statusLiteral(unwrap(node.right));
        const left = statusLiteral(unwrap(node.left));
        const status = right ?? left;
        const subject = right === undefined ? node.right : node.left;
        if (status !== undefined && isValueRead(subject)) {
          addToGroup(bindingKey(subject, parsed), node, status, isStatusNamed(subject));
        }
      }
      if (ts.isSwitchStatement(node) && isValueRead(node.expression)) {
        // Grouped `case "a": case "b":` labels are the same set as `a || b`.
        const key = bindingKey(node.expression, parsed);
        for (const clause of node.caseBlock.clauses) {
          const status = ts.isCaseClause(clause) ? statusLiteral(unwrap(clause.expression)) : undefined;
          if (status !== undefined) {
            addToGroup(key, clause, status, isStatusNamed(node.expression));
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(parsed);
    for (const { node, statuses, statusNamed } of comparisons.values()) {
      if (groupsRunStatuses(statuses, statusNamed)) {
        record(node, "the same value is compared with multiple run statuses");
      }
    }
    return found;
  },
};
