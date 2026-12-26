// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The page names things a person meets in the app with the app's own words (@pdpp/display/product-words, the list the app's menu and headings read). The checks read
 * the visible copy of the page's sources: JSX text and string literals, never identifiers, class names, comments
 * or addresses. Source-level, like site.invariants.test.ts: no server and no browser.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { productNouns, productPageNames } from "@pdpp/display/product-words";
import { COMING_NEXT, NEW_CARD_LINE } from "./catalog.ts";

const APP = dirname(new URL(import.meta.url).pathname);
const APPROVED = join(APP, "../../approved.json");
const COPY_FILES = ["(site)/page.tsx", "life.ts", "(site)/layout.tsx", "live-catalog.tsx", "built-catalog.tsx", "count-lines.tsx", "stage.tsx", "sentences.ts", "kinds-sentence.tsx", "downloads.ts", "download-link.tsx"];

/** JSX attributes whose values are addresses, keys or classes, not words a visitor reads. */
const NOT_COPY_ATTRIBUTE = /^(?:className|href|src|key|id|name|type|value|rel|target|loading|tier|htmlFor|d|viewBox|rx|width|height|aria-labelledby|aria-hidden|data-[\w-]+)$/;

/**
 * Sentences the page keeps although they break a rule below, each with why. Copy outside the decided changes is
 * not this check's to rewrite; an entry here is a reviewed decision, and a new one needs the same review.
 */
const KEPT: Readonly<Record<string, string>> = {
  // The developer card: a data source is a connector, and the card links to the connectors repository.
  "Every data source is a small open source connector. If a service shows you your data, one can be written for it.": "developer card",
  "Build a connector": "developer card",
  // The footer's link to the connectors repository is named for the repository.
  Connectors: "footer link to the data-connectors repository",
};

/** The visible copy in one source: each JSX text run and each string literal a visitor can read. */
export function visibleCopy(source: string, fileName = "source.tsx"): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const copy: string[] = [];
  const isCopyLiteral = (node: ts.Node, text: string): boolean => {
    const parent = node.parent;
    if (!parent || ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isExpressionStatement(parent)) return false;
    if (ts.isJsxAttribute(parent) || (ts.isJsxExpression(parent) && parent.parent && ts.isJsxAttribute(parent.parent))) {
      const attribute = ts.isJsxAttribute(parent) ? parent : (parent.parent as ts.JsxAttribute);
      if (NOT_COPY_ATTRIBUTE.test(attribute.name.getText())) return false;
    }
    if (ts.isPropertyAssignment(parent) && parent.initializer === node && /^(?:key|id|href|src|url|className)$/.test(parent.name.getText())) return false;
    if (/^(?:https?:|\/|#|\.)/.test(text)) return false;
    // A lowercase token with no space is a key, an id or a class name.
    return !/^[a-z0-9_.:@?=&%/#-]*$/.test(text);
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      const text = node.text.replace(/\s+/g, " ").trim();
      if (text) copy.push(text);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const text = node.text.replace(/\s+/g, " ").trim();
      if (text && isCopyLiteral(node, text)) copy.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return copy;
}

/** The sentences in some copy that break the app's words: "rule: text". */
export function wordViolations(copy: readonly string[], kept: Readonly<Record<string, string>> = KEPT): string[] {
  const found: string[] = [];
  for (const text of copy) {
    if (text in kept) continue;
    const plain = text.replace(/\bopen[\s-]source\b/gi, "");
    if (/(?<!\bdata[\s-])\bsources?\b/i.test(plain)) found.push(`"source" without "data": ${text}`);
    if (/\bAI apps?\b/.test(text)) found.push(`"AI app": ${text}`);
    if (/\bconnectors?\b/i.test(text)) found.push(`"connector" outside the developer card: ${text}`);
  }
  return found;
}

/** APP_VIEWS in page.tsx: each view's title and alt. */
export function appViews(source: string): { alt: string; key: string; title: string }[] {
  const file = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let views: { alt: string; key: string; title: string }[] | null = null;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === "APP_VIEWS" && node.initializer) {
      let list: ts.Expression = node.initializer;
      while (ts.isAsExpression(list) || ts.isSatisfiesExpression(list) || ts.isParenthesizedExpression(list)) list = list.expression;
      if (!ts.isArrayLiteralExpression(list)) throw new Error("APP_VIEWS is not an array literal");
      views = list.elements.map((element) => {
        if (!ts.isObjectLiteralExpression(element)) throw new Error("an APP_VIEWS entry is not an object literal");
        const field = (name: string): string => {
          const property = element.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === name);
          if (!property || !ts.isStringLiteralLike(property.initializer)) throw new Error(`an APP_VIEWS entry has no literal ${name}`);
          return property.initializer.text;
        };
        return { alt: field("alt"), key: field("key"), title: field("title") };
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!views) throw new Error("page.tsx has no APP_VIEWS");
  return views;
}

/** The app pages APP_VIEWS names that are not the app's: "title: …" or "alt: …". */
export function viewNameViolations(views: readonly { alt: string; title: string }[], pages: readonly string[]): string[] {
  const found: string[] = [];
  for (const view of views) {
    const named = /DataConnect’s (.+?) page/.exec(view.alt)?.[1];
    if (!named) found.push(`alt names no page as "DataConnect’s … page": ${view.alt}`);
    else if (!pages.includes(named)) found.push(`alt: ${named}`);
    // A one-word caption reads as a page name; longer captions ("Every service in one list") say what the page does.
    if (!/\s/.test(view.title) && !pages.includes(view.title)) found.push(`title: ${view.title}`);
  }
  return found;
}

/** The text of the site bar's link to an anchor, or null. */
export function navLabel(source: string, anchor: string): string | null {
  const file = ts.createSourceFile("page.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let label: string | null = null;
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node)) {
      const attributes = node.openingElement.attributes.properties.filter(ts.isJsxAttribute);
      const value = (name: string) => {
        const initializer = attributes.find((a) => a.name.getText() === name)?.initializer;
        return initializer && ts.isStringLiteral(initializer) ? initializer.text : null;
      };
      if (value("href") === anchor && value("className")?.split(" ").includes("site-bar__link")) {
        label = node.children.map((child) => (ts.isJsxText(child) ? child.text : "")).join("").replace(/\s+/g, " ").trim();
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return label;
}

const read = (name: string) => readFileSync(join(APP, name), "utf8");

test("the page's copy uses the app's words for data sources, assistants and connectors", () => {
  for (const name of COPY_FILES) {
    assert.deepEqual(wordViolations(visibleCopy(read(name), name)), [], name);
  }
});

/**
 * The page's words and look belong to the DataConnect design lead (apps/site/AGENTS.md). approved.json holds every word a visitor reads and the mark of each
 * stylesheet, as the lead last approved them, so no change to either goes live by accident.
 */
test("the page's words and look are the ones the design lead approved", () => {
  const now = {
    look: Object.fromEntries(["site.css", "site-tokens.css"].map((name) => [name, createHash("sha256").update(read(`../styles/${name}`)).digest("hex")])),
    words: { ...Object.fromEntries(COPY_FILES.map((name) => [name, visibleCopy(read(name), name)])), "catalog.ts": [COMING_NEXT, NEW_CARD_LINE] },
  };
  if (process.env.SITE_APPROVED_BY_DESIGN_LEAD === "1") writeFileSync(APPROVED, `${JSON.stringify(now, null, 2)}\n`);
  assert.deepEqual(now, JSON.parse(readFileSync(APPROVED, "utf8")), "The site's words or look changed. Only the design lead approves that, after seeing the page: read apps/site/AGENTS.md.");
});

test("every kept exception still appears in the copy", () => {
  const copy = new Set(COPY_FILES.flatMap((name) => visibleCopy(read(name), name)));
  assert.deepEqual(Object.keys(KEPT).filter((text) => !copy.has(text)), [], "remove KEPT entries the page no longer says");
});

test("the pictures of the app name its pages by the app's page names", () => {
  assert.deepEqual(viewNameViolations(appViews(read("(site)/page.tsx")), Object.values(productPageNames)), []);
});

test("the site bar's link to the wall is the app's name for that page", () => {
  const dataSources = productPageNames.dataSources;
  assert.ok(dataSources, "the app's page names have no dataSources; the site bar's link has no name to follow");
  assert.equal(dataSources.toLowerCase(), productNouns.dataSource.other, "the page is named for the noun");
  assert.equal(navLabel(read("(site)/page.tsx"), "#sources"), dataSources);
});

test("the word checks catch what they are for", () => {
  assert.notDeepEqual(wordViolations(["29 sources today"]), []);
  assert.notDeepEqual(wordViolations(["A source is a small connector."]), []);
  assert.notDeepEqual(wordViolations(["the open standard AI apps use"]), []);
  assert.notDeepEqual(wordViolations(["Build a connector for it"]), []);
  assert.deepEqual(wordViolations(["29 data sources today", "Free and open source.", "a small open-source tool", "Data sources"]), []);
  assert.deepEqual(visibleCopy('const a = { key: "sources" }; <a className="site-bar__sources" href="#sources">Data sources</a>', "a.tsx"), ["Data sources"]);
  assert.deepEqual(viewNameViolations([{ alt: "DataConnect’s Sources page: x", title: "Sources" }], ["Data sources"]), ["alt: Sources", "title: Sources"]);
  assert.equal(navLabel('<a className="site-bar__link" href="#sources">\n Sources\n</a>', "#sources"), "Sources");
});
