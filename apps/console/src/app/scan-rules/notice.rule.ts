// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";

// A notice is a box with a coloured left edge: a 3px inset left shadow, or a
// 4px left border whose colour is the neutral or destructive edge. Read as
// syntax: the class strings of an element or call, in any order, with any
// responsive or state prefix. Not the coloured timeline/event rows (their edge
// colour is not one of these), not button bevels, not prose or comments.

const INSET_EDGE = /^shadow-\[inset_3px_0_0_0_[^\s\]]+\]$/u;
const EDGE_WIDTH = "border-l-4";
const EDGE_COLOUR = /^border-l-(?:border|destructive\/\d+)$/u;
// Words that are classes without a dash, colon, bracket or slash. A string
// outside a class attribute or call counts as classes only if every word is one
// of these or has such a character.
const BARE_CLASSES = new Set(["border", "rounded", "flex", "grid", "block", "hidden", "relative", "absolute", "italic", "underline", "truncate", "container", "transition", "shadow", "ring", "inline"]);

interface Piece {
  readonly text: string;
  readonly line: number;
}

function splitToken(token: string): { variants: string; utility: string } {
  let depth = 0;
  let cut = -1;
  for (let index = 0; index < token.length; index += 1) {
    const char = token[index];
    if (char === "[") depth += 1;
    else if (char === "]") depth -= 1;
    else if (char === ":" && depth === 0) cut = index;
  }
  return { variants: token.slice(0, cut + 1), utility: token.slice(cut + 1).replace(/^!/u, "") };
}

function isClassWord(word: string): boolean {
  return BARE_CLASSES.has(word) || /[-:[/]/u.test(word);
}

function isClassAttribute(node: ts.Node): node is ts.JsxAttribute {
  return ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && (node.name.text === "className" || node.name.text === "class");
}

function isRoot(node: ts.Node): boolean {
  return (
    isClassAttribute(node) ||
    ts.isCallExpression(node) ||
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node)
  );
}

function evaluate(pieces: readonly Piece[], classy: boolean): string[] {
  const found: string[] = [];
  const widths: Array<{ variants: string; piece: Piece }> = [];
  const colours: Array<{ variants: string; piece: Piece; token: string }> = [];
  for (const piece of pieces) {
    const words = piece.text.split(/\s+/u).filter(Boolean);
    if (!classy && !words.every(isClassWord)) continue;
    for (const word of words) {
      const { variants, utility } = splitToken(word);
      if (INSET_EDGE.test(utility)) found.push(`line ${piece.line}: ${word.slice(0, 80)}`);
      else if (utility === EDGE_WIDTH) widths.push({ variants, piece });
      else if (EDGE_COLOUR.test(utility)) colours.push({ variants, piece, token: word });
    }
  }
  for (const width of widths) {
    const colour = colours.find((candidate) => candidate.variants === width.variants || candidate.variants === "" || width.variants === "");
    if (colour) found.push(`line ${width.piece.line}: ${EDGE_WIDTH} ${colour.token}`.slice(0, 96));
  }
  return found;
}

export const rule: ScanRule = {
  rule: "notice",
  scope: ["apps/console/src", "reference-implementation/vendor/operator-ui/src"],
  violations(source, file) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
    const lineOf = (node: ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    const found: string[] = [];

    const rootAt = (root: ts.Node): void => {
      const pieces: Piece[] = [];
      const inner: ts.Node[] = [];
      const collect = (node: ts.Node): void => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) pieces.push({ text: node.text, line: lineOf(node) });
        else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) pieces.push({ text: node.text, line: lineOf(node) });
        else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) inner.push(node);
        else ts.forEachChild(node, collect);
      };
      if (ts.isJsxAttribute(root)) {
        if (root.initializer) collect(root.initializer);
      } else {
        collect(root);
      }
      found.push(...evaluate(pieces, isClassAttribute(root) || ts.isCallExpression(root)));
      for (const node of inner) visit(node);
    };

    function visit(node: ts.Node): void {
      if (isRoot(node)) rootAt(node);
      else ts.forEachChild(node, visit);
    }
    visit(tree);
    return found;
  },
  exempt: { "reference-implementation/vendor/operator-ui/src/components/primitives.tsx": "Callout is the only home for left-edged notice markup." },
};
