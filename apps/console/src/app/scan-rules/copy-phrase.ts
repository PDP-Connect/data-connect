// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";

/** The words of a template or of a JSX element with each `${...}` / `{...}` left out, so a phrase split by a value still reads as one. */
function staticWords(node: ts.Node): string | undefined {
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join(" ");
  if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
    const children = node.children.filter(ts.isJsxText);
    return children.length === node.children.length ? undefined : children.map(child => child.text).join(" ");
  }
  return undefined;
}

/**
 * Each piece of person-facing text in `source` (string, JSX text) that `phrase` matches, as `line N: <text>`.
 * A template or JSX element that holds values is read once, with the values left out, so a phrase a value splits
 * ("Your records${x} are kept") still counts. Reads the syntax tree, so a template that closes on one line and opens
 * on the next is never read as one string, and a comment is never read at all.
 */
export function copyPhraseViolations(source: string, file: string, phrase: RegExp): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  function visit(node: ts.Node): void {
    const piece = ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
      || ts.isJsxText(node) && node.parent !== undefined && staticWords(node.parent) !== undefined;
    const text = staticWords(node) ?? (ts.isStringLiteralLike(node) || ts.isJsxText(node) ? node.text : undefined);
    if (!piece && text !== undefined && phrase.test(text)) {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      found.push(`line ${line + 1}: ${text.trim().replace(/\s+/gu, " ").slice(0, 80)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return found;
}
