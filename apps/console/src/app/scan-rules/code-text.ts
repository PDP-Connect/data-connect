// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a rule may read in a file, split by kind so prose and comments are never
 * read as code:
 *
 *  - `stringPieces`: the text of every string, template and JSX attribute string
 *    of a `.ts` or `.tsx` file (not JSX text, not comments).
 *  - `cssPreludes`: the condition of each `@media`, `@container` and `@import` of a
 *    `.css` file (not declarations, selectors or comments).
 *  - `cssStatements`: each `name: value` declaration and `@apply` line of a `.css` file.
 */

import ts from "typescript";
import { withoutComments } from "../../lib/source-scan.ts";

export interface Piece {
  readonly line: number;
  readonly text: string;
}

export function parseSource(source: string, file: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

export const lineOf = (sourceFile: ts.SourceFile, node: ts.Node): number => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

/** Each node of the file, parents first. */
export function walk(root: ts.Node, visit: (node: ts.Node) => void): void {
  const step = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, step);
  };
  step(root);
}

export function stringPieces(source: string, file: string): Piece[] {
  const sourceFile = parseSource(source, file);
  const pieces: Piece[] = [];
  walk(sourceFile, (node) => {
    if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) pieces.push({ line: lineOf(sourceFile, node), text: node.text });
  });
  return pieces;
}

function lineAt(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

/** The conditions of the at-rules that carry a width test, comments removed. */
export function cssPreludes(source: string): Piece[] {
  const css = withoutComments(source);
  return [...css.matchAll(/@(?:media|container|custom-media|custom-variant|import)\b[^{;]*/g)].map((match) => ({ line: lineAt(css, match.index), text: match[0] }));
}

/** Each declaration (`name: value`) and each `@apply` list, comments removed. */
export function cssStatements(source: string): Piece[] {
  const css = withoutComments(source);
  return [...css.matchAll(/@apply\b[^;{}]*|(?<![\w-])[a-z-]+\s*:[^;{}]*/gi)].map((match) => ({ line: lineAt(css, match.index), text: match[0] }));
}

/** Each match of `pattern` in each piece, as `line N: <text>`. */
export function matchPieces(pieces: readonly Piece[], pattern: RegExp): string[] {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return pieces.flatMap((piece) => [...piece.text.matchAll(new RegExp(pattern.source, flags))].map((match) => `line ${piece.line}: ${match[0].trim().slice(0, 80)}`));
}
