// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";

/** One piece of text a screen can show: a string, a template, or the text between JSX tags. */
export interface CopyLiteral {
  /** The text as written. A template keeps its `${...}` expressions. */
  readonly text: string;
  /** The text with each template expression replaced by `\u0001`, so words next to a value stay next to it. */
  readonly staticText: string;
  /** 1-based line where the text starts (a JSX text starts at its first visible character). */
  readonly line: number;
}

/** A marker standing in for a template expression in `staticText`. */
export const EXPRESSION_MARK = "\u0001";

/**
 * Every string, template and JSX text in a file, read from syntax rather than quote characters, so regex
 * literals and comments are never copy. The one reader of "what the screen could say" for the source rules.
 */
export function copyLiteralsIn(source: string, file: string): CopyLiteral[] {
  const parsed = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const found: CopyLiteral[] = [];
  const lineOf = (position: number) => parsed.getLineAndCharacterOfPosition(position).line + 1;

  function visit(node: ts.Node): void {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      found.push({ line: lineOf(node.getStart(parsed)), staticText: node.text, text: node.text });
    } else if (ts.isTemplateExpression(node)) {
      // Preserve interpolation text so two equal authored templates still match.
      found.push({
        line: lineOf(node.getStart(parsed)),
        staticText: [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(EXPRESSION_MARK),
        text: node.getText(parsed).slice(1, -1),
      });
    } else if (ts.isJsxText(node)) {
      const raw = node.getFullText(parsed);
      found.push({ line: lineOf(node.getFullStart() + raw.length - raw.trimStart().length), staticText: raw, text: raw });
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return found;
}

const SAMPLE_MARKER = /(?:^|[._-])(?:demo|practice|fixture|story|scene)(?:[._-]|$)/iu;

/** Files with a `demo`, `practice`, `fixture`, `story` or `scene` filename marker show sample copy on purpose. */
export function isSampleFile(file: string): boolean {
  const basename = file.split("/").pop() ?? "";
  return SAMPLE_MARKER.test(basename.replace(/([a-z\d])([A-Z])/gu, "$1-$2"));
}
