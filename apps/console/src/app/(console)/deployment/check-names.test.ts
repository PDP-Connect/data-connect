// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import {
  CHECK_EMBEDDING_CACHE,
  CHECK_MCP_REFRESH_TOKEN_ADVERTISEMENT,
  CHECK_OWNER_PASSWORD_GATE,
  CHECK_REFERENCE_ORIGIN_ALIGNMENT,
  CHECK_STORAGE_BACKEND,
  SEARCH_INDEX_CHECK_NAME,
  STORAGE_CHECK_NAME,
} from "./check-names.ts";

type Slot = "case" | "check" | "name" | "name-fallback" | "storage-case-return";

function occurrences(file: string, text: string, slot: Slot): number {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const parsed = ts.createSourceFile(
    file, source, ts.ScriptTarget.Latest, false,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const matches = (expression: ts.Expression | undefined) =>
    expression !== undefined && ts.isStringLiteral(expression) && expression.text === text;
  let count = 0;
  function visit(node: ts.Node): void {
    if (slot === "case" && ts.isCaseClause(node) && matches(node.expression)) {
      count += 1;
    } else if ((slot === "check" || slot === "name") && ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) && node.name.text === slot && matches(node.initializer)) {
      count += 1;
    } else if (slot === "name-fallback" && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
      node.name.text === "names" && node.initializer && ts.isConditionalExpression(node.initializer) &&
      ts.isArrayLiteralExpression(node.initializer.whenFalse)) {
      count += node.initializer.whenFalse.elements.filter(matches).length;
    } else if (slot === "storage-case-return" && ts.isCaseClause(node) &&
      ts.isStringLiteral(node.expression) && node.expression.text === CHECK_STORAGE_BACKEND) {
      count += node.statements.filter(statement => ts.isReturnStatement(statement) && matches(statement.expression)).length;
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return count;
}

const names = [
  ["CHECK_OWNER_PASSWORD_GATE", CHECK_OWNER_PASSWORD_GATE, 3],
  ["CHECK_REFERENCE_ORIGIN_ALIGNMENT", CHECK_REFERENCE_ORIGIN_ALIGNMENT, 4],
  ["CHECK_STORAGE_BACKEND", CHECK_STORAGE_BACKEND, 5],
  ["CHECK_EMBEDDING_CACHE", CHECK_EMBEDDING_CACHE, 7],
  ["CHECK_MCP_REFRESH_TOKEN_ADVERTISEMENT", CHECK_MCP_REFRESH_TOKEN_ADVERTISEMENT, 4],
] as const;

for (const [name, text, readinessCount] of names) {
  test(`source: ${name} stays in every readiness row and its server check case`, () => {
    assert.equal(occurrences("../components/deployment-readiness-rows.ts", text, "check"), readinessCount);
    assert.equal(occurrences("./server-checks.tsx", text, "case"), 1);
  });
}

test("source: the plain check rows and the list fallback name the search index; the technical case names storage", () => {
  assert.equal(occurrences("./plain-checks.ts", SEARCH_INDEX_CHECK_NAME, "name"), 6);
  assert.equal(occurrences("./plain-checks.ts", SEARCH_INDEX_CHECK_NAME, "name-fallback"), 1);
  assert.equal(occurrences("./server-checks.tsx", STORAGE_CHECK_NAME, "storage-case-return"), 1);
});
