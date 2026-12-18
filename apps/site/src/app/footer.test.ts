// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The footer's legal block says what pdpp.dev's footer says: the first two paragraphs are the words LF Decentralized Trust asked PDP-Connect to put on pdpp.dev
 * in August 2026 (constants LFDT_COPYRIGHT_NOTICE and LFPROJECTS_URL there). The second is compared word for word with a literal copy of pdpp.dev's sentence. Source-level, like
 * product-words.test.ts: the rendered text of each paragraph is worked out from the JSX in (site)/page.tsx, with no server and no browser.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import ts from "typescript";

const PAGE = join(dirname(new URL(import.meta.url).pathname), "(site)/page.tsx");

/** A JSX text run as JSX renders it: each line trimmed (the first and last lines only on their inner side), empty lines dropped, the rest joined by one space. */
function jsxTextRun(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  const last = lines.length - 1;
  const kept: string[] = [];
  lines.forEach((line, index) => {
    let text = line.replace(/\t/g, " ");
    if (index !== 0) text = text.replace(/^ +/, "");
    if (index !== last) text = text.replace(/ +$/, "");
    if (text) kept.push(text);
  });
  return kept.join(" ");
}

/** The text a visitor reads in a JSX node: text runs, string-literal expressions such as {" "}, and the text of nested elements. */
function renderedText(node: ts.Node): string {
  if (ts.isJsxText(node)) return jsxTextRun(node.text);
  if (ts.isJsxExpression(node)) return node.expression && ts.isStringLiteralLike(node.expression) ? node.expression.text : "";
  if (ts.isJsxElement(node)) return node.children.map(renderedText).join("");
  return "";
}

/** The legal block of the footer: its paragraphs' text (whitespace collapsed) and the links in them. */
function legalBlock(): { paragraphs: string[]; links: { href: string; text: string }[] } {
  const file = ts.createSourceFile("page.tsx", readFileSync(PAGE, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let block: ts.JsxElement | undefined;
  const find = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && node.openingElement.attributes.properties.some((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === "className" && attribute.initializer?.getText() === '"site-footer__legal"')) block = node;
    ts.forEachChild(node, find);
  };
  find(file);
  assert.ok(block, 'the footer has a block with class "site-footer__legal"');
  const paragraphs: string[] = [];
  const links: { href: string; text: string }[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText() === "p") paragraphs.push(renderedText(node));
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText() === "a") {
      const href = node.openingElement.attributes.properties.find((attribute): attribute is ts.JsxAttribute => ts.isJsxAttribute(attribute) && attribute.name.getText() === "href");
      links.push({ href: href?.initializer && ts.isStringLiteral(href.initializer) ? href.initializer.text : "", text: renderedText(node) });
    }
    ts.forEachChild(node, walk);
  };
  walk(block);
  return { links, paragraphs };
}

test("the footer has three paragraphs: whose lab this is, pdpp.dev's copyright sentence word for word, and the other names' notice", () => {
  const { paragraphs } = legalBlock();
  assert.deepEqual(paragraphs, [
    "DataConnect is part of PDP-Connect, an LF Decentralized Trust Lab.",
    // pdpp.dev's footer: LFDT_COPYRIGHT_NOTICE, ". For web site terms of use, trademark policy and other project policies please see ", LFPROJECTS_URL without its scheme, ".".
    "Copyright © LF Decentralized Trust Labs a Series of LF Projects, LLC. For web site terms of use, trademark policy and other project policies please see lfprojects.org.",
    "Other names and logos on this page identify the services DataConnect works with and belong to their owners. DataConnect is independent of those services and is not endorsed by them.",
  ]);
});

test('the footer links "LF Decentralized Trust" and "lfprojects.org" where pdpp.dev does, and carries no logo or Linux Foundation paragraph', () => {
  const { links } = legalBlock();
  assert.deepEqual(links, [
    { href: "https://www.lfdecentralizedtrust.org/", text: "LF Decentralized Trust" },
    { href: "https://lfprojects.org", text: "lfprojects.org" },
  ]);
  const source = readFileSync(PAGE, "utf8");
  assert.doesNotMatch(source, /lfdt-horizontal|site-footer__lfdt|The Linux Foundation|Trademark Usage page/);
});
