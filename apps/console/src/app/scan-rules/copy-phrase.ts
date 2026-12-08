// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";

/**
 * Each piece of person-facing text in `source` (string, template part, JSX text) that `phrase` matches,
 * as `line N: <text>`. Reads the syntax tree, so a template that closes on one line and opens on the
 * next is never read as one string, and a comment is never read at all.
 */
export function copyPhraseViolations(source: string, file: string, phrase: RegExp): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  function visit(node: ts.Node): void {
    const text = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node)
      ? node.text
      : undefined;
    if (text !== undefined && phrase.test(text)) {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      found.push(`line ${line + 1}: ${text.trim().replace(/\s+/gu, " ").slice(0, 80)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return found;
}
