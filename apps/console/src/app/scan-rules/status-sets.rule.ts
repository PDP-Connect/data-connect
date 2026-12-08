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
function groupsRunStatuses(statuses: ReadonlySet<string>): boolean {
  if (statuses.size < 2) {
    return false;
  }
  if ([...statuses].some((status) => RUN_ONLY.has(status))) {
    return true;
  }
  return statuses.has("failed") && statuses.has("cancelled");
}

function statusLiteral(node: ts.Node): string | undefined {
  return (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && known.has(node.text)
    ? node.text
    : undefined;
}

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
    const comparisons = new Map<string, { node: ts.Node; statuses: Set<string> }>();
    function record(node: ts.Node, description: string): void {
      const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
      found.push(`line ${line}: ${description}`);
    }
    function visit(node: ts.Node): void {
      // A Set initializer's inner array is an array literal too. AST traversal
      // ignores examples in comments/string prose, including JSX comments.
      if (ts.isArrayLiteralExpression(node)) {
        const statuses = new Set(node.elements.map(statusLiteral).filter((value) => value !== undefined));
        // A list that is mostly other words (outbox counters, detail states) only borrows a status word or two.
        if (statuses.size * 2 >= node.elements.length && groupsRunStatuses(statuses)) {
          record(node, "literal groups multiple run statuses");
        }
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
        const right = statusLiteral(node.right);
        const left = statusLiteral(node.left);
        const status = right ?? left;
        const subject = right === undefined ? node.right : node.left;
        if (
          status !== undefined &&
          (ts.isIdentifier(subject) || ts.isPropertyAccessExpression(subject) || ts.isElementAccessExpression(subject))
        ) {
          let scope: ts.Node = node;
          while (scope.parent && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) {
            scope = scope.parent;
          }
          const key = scope.getStart(parsed) + ":" + subject.getText(parsed).replace(/\s+/gu, "");
          let group = comparisons.get(key);
          if (!group) {
            comparisons.set(key, (group = { node, statuses: new Set<string>() }));
          }
          group.statuses.add(status);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(parsed);
    for (const { node, statuses } of comparisons.values()) {
      if (groupsRunStatuses(statuses)) {
        record(node, "the same value is compared with multiple run statuses");
      }
    }
    return found;
  },
};
