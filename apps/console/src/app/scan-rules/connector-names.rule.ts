// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { basename } from "node:path";
import ts from "typescript";
import { manifestDerivedConnectorKeys } from "../../../../../reference-implementation/test/helpers/ri-zero-connector-knowledge-scan.ts";
import { matchLines, REPO_ROOT, type ScanRule, withoutComments } from "../../lib/source-scan.ts";

const COMPARISONS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.InKeyword,
]);

let knownKeys: ReadonlySet<string> | undefined;

export const rule: ScanRule = {
  rule: "connector-names",
  scope: [
    "apps/console/src",
    "reference-implementation/vendor/display/src",
    "reference-implementation/vendor/operator-ui/src",
  ],
  violations(source, file) {
    // Demo and practice files deliberately teach with named example data.
    if (/demo|practice/i.test(basename(file))) return [];
    const keys = knownKeys ??= manifestDerivedConnectorKeys({ repoRoot: REPO_ROOT });
    if (keys.size === 0) throw new Error("connector-names needs a readable shipped connector manifest inventory");
    const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const lines = withoutComments(source).split(/\r?\n/);
    const violations = new Map<number, string>();
    const inspect = (node: ts.Node) => {
      if (!ts.isStringLiteralLike(node) || !keys.has(node.text)) return;
      const parent = node.parent;
      const name = ts.isComputedPropertyName(parent) && parent.expression === node ? parent : node;
      const declaration = name.parent;
      const inObjectKey = (ts.isPropertyAssignment(declaration) || ts.isMethodDeclaration(declaration)
        || ts.isGetAccessorDeclaration(declaration) || ts.isSetAccessorDeclaration(declaration))
        && declaration.name === name && ts.isObjectLiteralExpression(declaration.parent);
      const inComparison = ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind);
      const inCase = ts.isCaseClause(parent) && parent.expression === node;
      // A list of mostly connector keys is a table of connectors (this includes Set literals built from an
      // array); a connector word among search keywords or prose is not.
      const inArray = ts.isArrayLiteralExpression(parent)
        && parent.elements.filter((element) => ts.isStringLiteralLike(element) && keys.has(element.text)).length * 2 > parent.elements.length;
      const inSet = ts.isNewExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === "Set";
      if (!inComparison && !inCase && !inArray && !inSet && !inObjectKey) return;
      const { line } = syntax.getLineAndCharacterOfPosition(node.getStart(syntax));
      const snippet = matchLines(lines[line] ?? "", /\S.*$/)[0]?.replace(/^line 1: /, "") ?? node.getText(syntax);
      violations.set(line, `line ${line + 1}: ${snippet}`);
    };
    const visit = (node: ts.Node): void => {
      inspect(node);
      ts.forEachChild(node, visit);
    };
    visit(syntax);
    return [...violations.values()];
  },
};
