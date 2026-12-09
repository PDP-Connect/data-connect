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


const LOOKUPS = new Set(["includes", "startsWith", "endsWith", "has", "get"]);
const JSON_ROOTS = ["apps/console/src/", "reference-implementation/vendor/display/src/"];

function wrapped(node: ts.Node): node is ts.ParenthesizedExpression | ts.AsExpression
  | ts.SatisfiesExpression | ts.NonNullExpression | ts.TypeAssertion {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node);
}

function unwrap(node: ts.Node): ts.Node {
  while (wrapped(node)) node = node.expression;
  return node;
}

function outer(node: ts.Node): ts.Node {
  while (node.parent && wrapped(node.parent) && node.parent.expression === node) node = node.parent;
  return node;
}

function literalText(node: ts.Node): string | undefined {
  const value = unwrap(node);
  return ts.isStringLiteralLike(value) ? value.text : undefined;
}

function memberName(node: ts.Node): string | undefined {
  const at = unwrap(node);
  if (ts.isPropertyAccessExpression(at)) return at.name.text;
  if (ts.isElementAccessExpression(at)) return literalText(at.argumentExpression);
  return undefined;
}

function lookupArray(array: ts.ArrayLiteralExpression): boolean {
  let at = outer(array);
  // A statically known spread contributes values to the containing literal.
  // A spread string, in contrast, contributes characters, not connector keys.
  while (at.parent && ts.isSpreadElement(at.parent) && ts.isArrayLiteralExpression(at.parent.parent)) {
    at = outer(at.parent.parent);
  }
  let use = at.parent;
  if (use && ts.isNewExpression(use)) {
    const factory = unwrap(use.expression);
    if (!ts.isIdentifier(factory) || factory.text !== "Set" || use.arguments?.[0] !== at) return false;
    at = outer(use);
    use = at.parent;
    if (!use || !(ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) || use.expression !== at) return false;
    const callee = outer(use);
    return memberName(use) === "has" && ts.isCallExpression(callee.parent) && callee.parent.expression === callee;
  }
  if (!use || !(ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) || use.expression !== at) return false;
  const callee = outer(use);
  return memberName(use) === "includes" && ts.isCallExpression(callee.parent) && callee.parent.expression === callee;
}

function recordKey(node: ts.Node): boolean {
  const type = node.parent;
  if (!type || !ts.isLiteralTypeNode(type)) return false;
  let key: ts.Node = type;
  while (key.parent && (ts.isUnionTypeNode(key.parent) || ts.isParenthesizedTypeNode(key.parent))) key = key.parent;
  const record = key.parent;
  return Boolean(record && ts.isTypeReferenceNode(record) && ts.isIdentifier(record.typeName)
    && record.typeName.text === "Record" && record.typeArguments?.[0] === key);
}

function jsonViolations(source: string, keys: ReadonlySet<string>, kinds: ReadonlySet<string>): string[] {
  // In valid JSON each quoted token is an object key or a string value.
  // Tokenize only after validation; decode escapes before exact matching.
  try { JSON.parse(source); } catch { return []; }
  const found = new Map<number, string>();
  const lines = source.split("\n");
  for (const match of source.matchAll(/"(?:\\.|[^"\\])*"/g)) {
    const value: unknown = JSON.parse(match[0]);
    if (typeof value !== "string" || !(keys.has(value) || kinds.has(value))) continue;
    const line = source.slice(0, match.index).split("\n").length;
    found.set(line, "line " + line + ": " + (lines[line - 1] ?? "").trim().slice(0, 80));
  }
  return [...found.values()];
}

let knownKeys: ReadonlySet<string> | undefined;
let knownKinds: ReadonlySet<string> | undefined;

export const rule: ScanRule = {
  rule: "connector-names",
  extensions: [".ts", ".tsx", ".json"],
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
    if (file.endsWith(".json")) {
      if (!JSON_ROOTS.some((root) => file.startsWith(root)) || /\.(?:test|spec)\.json$/u.test(file)) return [];
      return jsonViolations(source, keys, kinds);
    }
    const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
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
      const literal = outer(node);
      const parent = literal.parent;
      if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return;
      if (ts.isCallExpression(parent) && parent.arguments[0] === literal
        && (parent.expression.kind === ts.SyntaxKind.ImportKeyword
          || ts.isIdentifier(parent.expression) && parent.expression.text === "require")) return;
      if (NAME_TAIL_TEXT.test(node.text)) return report(node);
      if (keys.has(COMPOUND.exec(node.text)?.[1] ?? "")) return report(node);
      const key = keys.has(node.text);
      if (!key && !isKind(node.text)) return;
      const name = ts.isComputedPropertyName(parent) && parent.expression === literal ? parent : literal;
      const declaration = name.parent;
      const inObjectKey = (ts.isPropertyAssignment(declaration) || ts.isMethodDeclaration(declaration)
        || ts.isGetAccessorDeclaration(declaration) || ts.isSetAccessorDeclaration(declaration))
        && declaration.name === name && ts.isObjectLiteralExpression(declaration.parent);
      const inComparison = ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind);
      const inCase = ts.isCaseClause(parent) && parent.expression === literal;
      const inElementKey = ts.isElementAccessExpression(parent) && parent.argumentExpression === literal;
      const method = ts.isCallExpression(parent) ? memberName(parent.expression) : undefined;
      const inLookup = ts.isCallExpression(parent) && parent.arguments.length === 1
        && parent.arguments[0] === literal && method !== undefined && LOOKUPS.has(method);
      const array = ts.isArrayLiteralExpression(parent) ? parent : undefined;
      // A row of a table keyed by connector, or a literal used for membership.
      const tableRow = key && array && array.elements[0] === literal && array.elements.length > 1
        && ts.isArrayLiteralExpression(outer(array).parent);
      if (inComparison || inCase || inObjectKey || inElementKey || inLookup || tableRow
        || recordKey(node) || array && lookupArray(array)) return report(node);
      if (!key) return;
      // A list of mostly connector keys is a table of connectors (this includes Set literals built from an
      // array); a connector word among search keywords or prose is not.
      const inArray = array && array.elements.filter((element) => {
        const name = literalText(element);
        return name !== undefined && keys.has(name);
      }).length * 2 > array.elements.length;
      if (inArray) report(node);
    };
    const visit = (node: ts.Node): void => {
      inspect(node);
      ts.forEachChild(node, visit);
    };
    visit(syntax);
    return [...violations.values()];
  },
};
