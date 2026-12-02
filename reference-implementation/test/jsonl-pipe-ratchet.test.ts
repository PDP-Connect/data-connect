// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// U+2028 / U+2029 are legal raw inside JSON, but Node's `readline` ends a line at
// them. The rule for every JSON-lines pipe between processes: write with
// `stringifyForJsonl`, read with `JsonlLineReader` (packages/connector-protocol/src/safe-emit.ts).
// This ratchet finds the two shapes that break the rule in production code:
//   - a raw `JSON.stringify(...)` followed by "\n" (a hand-written JSON line), and
//   - `createInterface(...)` (a `readline` reader).
// Any hit must be an explicit exception below, with the count and a reason. A new
// hit fails; an exception that no longer matches also fails, so the list only shrinks.

const root = fileURLToPath(new URL("../../", import.meta.url));
const SCANNED = [
  "packages/collector-runtime",
  "packages/connector-protocol",
  "packages/polyfill-connectors",
  "reference-implementation/connectors",
  "reference-implementation/runtime",
];

const ALLOWED: Record<string, { count: number; reason: string }> = {
  "packages/collector-runtime/src/collector-runner.ts#raw-json-line": {
    count: 1,
    reason: "writeFileSync of a recovery-summary file on disk, not a pipe",
  },
  "packages/polyfill-connectors/src/fixture-capture.ts#raw-json-line": {
    count: 1,
    reason:
      "appendFileSync of a captured-fixture .jsonl file on disk, not a pipe",
  },
  "reference-implementation/runtime/index.ts#raw-json-line": {
    count: 1,
    reason:
      "safeStderrWrite of the runtime's own progress line to its own stderr, not a child pipe",
  },
  "reference-implementation/runtime/index.ts#readline": {
    count: 1,
    reason:
      "the interactive terminal prompt over the runtime's own stdin/stderr (rl.question), not a child pipe",
  },
};

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name.startsWith(".")
    ) {
      continue;
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      sources(path, out);
    } else if (
      /\.(ts|mts)$/.test(entry.name) &&
      !/\.test\.|\.d\.ts$/.test(entry.name)
    ) {
      out.push(path);
    }
  }
  return out;
}

function isJsonStringify(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.expression.getText() === "JSON" &&
    node.expression.name.text === "stringify"
  );
}

function hits(file: string): string[] {
  const found: string[] = [];
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const visit = (node: ts.Node): void => {
    const templateLine =
      ts.isTemplateExpression(node) &&
      node.templateSpans.some(
        (span) =>
          isJsonStringify(span.expression) &&
          span.literal.text.startsWith("\n"),
      );
    const concatLine =
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      isJsonStringify(node.left) &&
      ts.isStringLiteral(node.right) &&
      node.right.text === "\n";
    if (templateLine || concatLine) {
      found.push("raw-json-line");
    }
    if (
      ts.isCallExpression(node) &&
      /(^|\.)createInterface$/.test(node.expression.getText())
    ) {
      found.push("readline");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("JSON-lines pipes use the shared writer and reader; every other raw line or readline is a listed exception", () => {
  const counts: Record<string, number> = {};
  let scanned = 0;
  for (const dir of SCANNED) {
    for (const file of sources(join(root, dir))) {
      scanned += 1;
      for (const kind of hits(file)) {
        const key = `${relative(root, file)}#${kind}`;
        counts[key] = (counts[key] ?? 0) + 1;
      }
    }
  }
  assert.ok(scanned > 50, "the scan must reach the real source tree");
  const expected = Object.fromEntries(
    Object.entries(ALLOWED).map(([key, { count }]) => [key, count]),
  );
  assert.deepEqual(counts, expected);
});
