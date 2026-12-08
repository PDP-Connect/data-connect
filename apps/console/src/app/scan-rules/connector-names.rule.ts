// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { basename } from "node:path";
import ts from "typescript";
import { manifestDerivedConnectorKeys, manifestDerivedValidationKinds } from "../../../../../reference-implementation/test/helpers/ri-zero-connector-knowledge-scan.ts";
import { matchLines, REPO_ROOT, type ScanRule, withoutComments } from "../../lib/source-scan.ts";

const COMPARISONS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.InKeyword,
]);

/** `<connector>/<stream>` or `<connector>::<stream>`: one connector's stream, named. */
const COMPOUND = /^([a-z0-9][a-z0-9-]*)(?:::|\/)[a-z0-9_]+$/u;
/** A display name cut back from a tail the manifests put in it: "COROS (Browser Sign-In)". Rewriting that tail is a special case for those manifests. */
const NAME_TAIL_REGEX = /browser\s+sign-in|browser\s+session|live\s+session/iu;
const NAME_TAIL_TEXT = /\((?:browser\s+sign-in|browser\s+session|live\s+session)\)/iu;

let knownKeys: ReadonlySet<string> | undefined;
let knownKinds: ReadonlySet<string> | undefined;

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
    const kinds = knownKinds ??= manifestDerivedValidationKinds({ repoRoot: REPO_ROOT });
    if (keys.size === 0) throw new Error("connector-names needs a readable shipped connector manifest inventory");
    const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const lines = withoutComments(source).split(/\r?\n/);
    const violations = new Map<number, string>();
    const report = (node: ts.Node) => {
      const { line } = syntax.getLineAndCharacterOfPosition(node.getStart(syntax));
      const snippet = matchLines(lines[line] ?? "", /\S.*$/)[0]?.replace(/^line 1: /, "") ?? node.getText(syntax);
      violations.set(line, `line ${line + 1}: ${snippet}`);
    };
    // A manifest's file-format kind (`whatsapp_chat_export`) or a name made of one (`strava_account_export_csv`).
    const isKind = (text: string) => [...kinds].some((kind) => text === kind || text.startsWith(`${kind}_`));
    const inspect = (node: ts.Node) => {
      if (ts.isRegularExpressionLiteral(node) && NAME_TAIL_REGEX.test(node.text)) return report(node);
      if (!ts.isStringLiteralLike(node)) return;
      const parent = node.parent;
      if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return;
      if (NAME_TAIL_TEXT.test(node.text)) return report(node);
      if (keys.has(COMPOUND.exec(node.text)?.[1] ?? "")) return report(node);
      const key = keys.has(node.text);
      if (!key && !isKind(node.text)) return;
      const name = ts.isComputedPropertyName(parent) && parent.expression === node ? parent : node;
      const declaration = name.parent;
      const inObjectKey = (ts.isPropertyAssignment(declaration) || ts.isMethodDeclaration(declaration)
        || ts.isGetAccessorDeclaration(declaration) || ts.isSetAccessorDeclaration(declaration))
        && declaration.name === name && ts.isObjectLiteralExpression(declaration.parent);
      const inComparison = ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind);
      const inCase = ts.isCaseClause(parent) && parent.expression === node;
      // A row of a table keyed by connector: `["amazon", "Amazon"]` inside `new Map([...])` or a list of pairs.
      const tableRow = key && ts.isArrayLiteralExpression(parent) && parent.elements[0] === node && parent.elements.length > 1
        && ts.isArrayLiteralExpression(parent.parent);
      if (inComparison || inCase || inObjectKey || tableRow) return report(node);
      if (!key) return;
      // A list of mostly connector keys is a table of connectors (this includes Set literals built from an
      // array); a connector word among search keywords or prose is not.
      const inArray = ts.isArrayLiteralExpression(parent)
        && parent.elements.filter((element) => ts.isStringLiteralLike(element) && keys.has(element.text)).length * 2 > parent.elements.length;
      const inSet = ts.isNewExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === "Set";
      if (inArray || inSet) report(node);
    };
    const visit = (node: ts.Node): void => {
      inspect(node);
      ts.forEachChild(node, visit);
    };
    visit(syntax);
    return [...violations.values()];
  },
};
