// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import ts from "typescript";
import type { ScanRule } from "../../lib/source-scan.ts";
import { lineOf, parseSource, walk } from "./code-text.ts";

/**
 * A sentence a person reads is typeset: an apostrophe is ’ and a quotation is “ ”, never the keyboard's ' and ".
 * A straight one beside curly ones on the next row reads as a mistake, and a fix that is made one sentence at a time
 * never reaches the next sentence written.
 *
 * Prose is a string, template piece or JSX text of two or more words that holds no code character. It breaks the
 * rule when it has an apostrophe between two letters (it's), a word in straight single quotes, or a straight double
 * quote. Text read as code (a path, a selector, a regular expression, an address, an object) is not prose.
 */

const SCOPE = [
  "apps/console/src",
  "reference-implementation/vendor/operator-ui/src",
  "reference-implementation/vendor/display/src",
  "reference-implementation/lib",
];
const APOSTROPHE = /[A-Za-z]'[A-Za-z]/u;
const SINGLE_QUOTED = /(?:^|[\s(])'[^'\n]{2,}'(?=[\s.,;:!?)]|$)/u;
const CODE = /=>|[{}[\];=<>\\$|]|\/\/|::|\bhttps?:|\.\w+\(/u;
const ENTITIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/&apos;|&#39;|&#x27;/gu, "'"],
  [/&quot;|&#34;|&#x22;/gu, '"'],
];

function isProse(text: string): boolean {
  return text.split(" ").length >= 2 && /[A-Za-z]{3}/u.test(text) && !CODE.test(text);
}

/** A piece of a template that follows a value starts mid-word: `${name}'s access`. */
const AFTER_VALUE = /^'[A-Za-z]/u;

function straight(text: string, afterValue: boolean): boolean {
  return APOSTROPHE.test(text) || (afterValue && AFTER_VALUE.test(text)) || SINGLE_QUOTED.test(text) || text.includes('"');
}

function straightApostrophe(text: string, afterValue: boolean): boolean {
  return APOSTROPHE.test(text) || (afterValue && AFTER_VALUE.test(text));
}

function violations(source: string, file: string, breaks: (text: string, afterValue: boolean) => boolean): string[] {
  const tree = parseSource(source, file);
  const found: string[] = [];
  const check = (raw: string, node: ts.Node, afterValue = false): void => {
    const text = ENTITIES.reduce((current, [pattern, plain]) => current.replace(pattern, plain), raw).replace(/\s+/gu, " ").trim();
    if (isProse(text) && breaks(text, afterValue)) found.push(`line ${lineOf(tree, node)}: "${text.slice(0, 80)}"`);
  };
  walk(tree, (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)) check(node.text, node);
    else if (ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) check(node.text, node, true);
    else if (ts.isJsxText(node)) check(node.getText(tree), node);
  });
  return found;
}

export function typographicViolations(source: string, file: string): string[] {
  return violations(source, file, straight);
}

/** Only the apostrophe half of the rule: a straight apostrophe between two letters in prose. */
export function straightApostropheViolations(source: string, file: string): string[] {
  return violations(source, file, straightApostrophe);
}

export const rule: ScanRule = {
  rule: "typographic-apostrophes",
  scope: SCOPE,
  violations: typographicViolations,
};
