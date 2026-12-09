// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";

/** `a?.b.total_records` and `a.b.total_records` name the same value. */
function plain(node: ts.Node): string {
  return node.getText().replace(/\?\./gu, ".").replace(/\s+/gu, "");
}

/**
 * A guarded read keeps the value with its state: the state of the SAME object is read in the same call, object
 * literal, conditional or destructuring. A `total_records_state` on the same line, or on another object, is no guard.
 */
function carriesStateOfSameObject(read: ts.Node, owner: string): boolean {
  const state = `${owner}.total_records_state`;
  for (let node = read.parent; node && !ts.isStatement(node) && !ts.isFunctionLike(node); node = node.parent) {
    if (ts.isObjectLiteralExpression(node) || ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isConditionalExpression(node)) {
      if (plain(node).includes(state)) return true;
    }
  }
  return false;
}

function propertyName(element: ts.BindingElement): string | undefined {
  const name = element.propertyName ?? element.name;
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

export const rule: ScanRule = {
  rule: "total-records",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/operator-ui/src",
  ],
  exempt: {
    "reference-implementation/vendor/operator-ui/src/lib/total-records-label.ts": "Reads authoritative total record evidence.",
  },
  violations(source, file) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const found: string[] = [];
    const report = (node: ts.Node) => {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      found.push(`line ${line + 1}: ${node.getText().replace(/\s+/gu, " ").slice(0, 80)}`);
    };
    function visit(node: ts.Node): void {
      if (ts.isPropertyAccessExpression(node) && node.name.text === "total_records"
          || ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "total_records") {
        if (!carriesStateOfSameObject(node, plain(node.expression))) report(node);
      } else if (ts.isObjectBindingPattern(node)) {
        // Destructuring: a declaration or a function's own parameter. Fine when the same pattern also takes the state.
        const names = node.elements.map(propertyName);
        if (names.includes("total_records") && !names.includes("total_records_state")) report(node);
      } else if (ts.isObjectLiteralExpression(node) && node.parent && ts.isBinaryExpression(node.parent)
          && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && node.parent.left === node) {
        const names = node.properties.map(property => property.name && ts.isIdentifier(property.name) ? property.name.text : undefined);
        if (names.includes("total_records") && !names.includes("total_records_state")) report(node);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    return found;
  },
};
