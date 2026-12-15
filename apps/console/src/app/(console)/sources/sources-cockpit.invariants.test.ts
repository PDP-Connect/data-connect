// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CSS_FILE = `${HERE}sources-view.css`;
const VIEW_FILE = `${HERE}sources-view.tsx`;
const SOURCE_PAGE_FILE = `${HERE}[connector]/source-page.tsx`;
const STREAM_FACTS_FILE = `${HERE}[connector]/stream-collection-facts.tsx`;


function hasSourceDetailRow(source: string): boolean {
  const tree = ts.createSourceFile(VIEW_FILE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function scan(node: ts.Node): boolean {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        ts.isIdentifier(node.tagName) && node.tagName.text === "Row") {
      const href = node.attributes.properties.find((prop): prop is ts.JsxAttribute =>
        ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === "href");
      const value = href?.initializer;
      const expression = value && ts.isJsxExpression(value) ? value.expression : undefined;
      if (expression && ts.isPropertyAccessExpression(expression) && !expression.questionDotToken &&
          ts.isIdentifier(expression.expression) && expression.expression.text === "instance" &&
          expression.name.text === "detailHref") return true;
    }
    return ts.forEachChild(node, scan) ?? false;
  }
  return scan(tree);
}

test("the row navigation assertion is insensitive to JSX formatting but checks the component and target", () => {
  assert.ok(hasSourceDetailRow('<Row className="count"\n  href={ instance.detailHref } />'));
  assert.equal(hasSourceDetailRow('<> <a href={instance.detailHref} /><Row href={instance.otherHref} /> </>'), false);
  assert.equal(hasSourceDetailRow('<Row href="instance.detailHref" />'), false);
});

// DIRECTION.md, “Data sources /sources”: every screen uses one list, and each row opens its data source page.
test("the sources page renders one list and no selected-source panel", async () => {
  const [view, css] = await Promise.all([readFile(VIEW_FILE, "utf8"), readFile(CSS_FILE, "utf8")]);
  assert.match(view, /aria-label="Data sources"[\s\S]*<ul className="rr-s-list">/);
  assert.ok(hasSourceDetailRow(view), "a shared Row opens its own data source");
  assert.doesNotMatch(view, /SourcePassport|rr-s-passport|Streams on this source/);
  assert.doesNotMatch(css, /\.rr-s-(?:item|passport|detail)\b/);
});

// DIRECTION.md, “Data sources /sources”: desktop uses the five specified columns and one menu column.
test("desktop rows use the data, status, records, schedule, action, and menu columns", async () => {
  const css = await readFile(CSS_FILE, "utf8");
  assert.match(css, /\.rr-s\s*\{[^}]*max-width:\s*1040px/);
  // Lead decision (list-pictures 2): header and rows share fixed tracks; the row link is a subgrid of them.
  // DIRECTION.md, “Data sources /sources”: the desktop row has data, status, records, schedule, action, and menu tracks.
  assert.match(css, /--rr-s-tracks:\s*minmax\(0,\s*1fr\)\s+minmax\(240px,\s*1\.2fr\)\s+90px\s+120px\s+120px\s+var\(--scale-40\)/);
  assert.match(css, /\.rr-s-columns,\s*\.rr-s-row\s*\{[^}]*grid-template-columns:\s*var\(--rr-s-tracks\)/);
  assert.match(css, /\.rr-s-row__link\s*\{[^}]*grid-column:\s*1 \/ 5;[^}]*grid-template-columns:\s*subgrid/);
  assert.match(css, /\.rr-s-row__records\s*\{[^}]*text-align:\s*right/);
});

// DIRECTION.md, “Data sources /sources”: phone rows put status below identity and hide the other columns.
test("phone rows keep identity, status, and action while hiding records and schedule", async () => {
  const css = await readFile(CSS_FILE, "utf8");
  // Lead decision (list-pictures 7): the narrow layout follows the list's own width; the menu sits on the
  // name line and the action goes beneath the status, aligned with the text.
  // DIRECTION.md, “Data sources /sources”: phone rows show the status below identity and hide other columns.
  assert.match(
    css,
    /@container rr-s-list \(max-width:\s*880px\)[\s\S]*?\.rr-s-row__link\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/
  );
  assert.match(css, /\.rr-s-menu-trigger\s*\{\s*grid-column:\s*2;\s*grid-row:\s*1;/);
  // Grammar round 2 (owner): a row's button never sits alone on a second line; on a narrow list the
  // row links to the source's page, whose state line carries the action.
  assert.match(css, /\.rr-s-row__action,\s*\.rr-s-row__action-form\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.rr-s-row__records,\s*\.rr-s-row__schedule\s*\{\s*display:\s*none/);
  // DIRECTION.md, “Data sources /sources”: status aligns beneath the data source name.
  assert.match(css, /\.rr-s-row__status\s*\{\s*margin-left:\s*46px/);
});

// DIRECTION.md, “Data sources /sources”: row state changes the words, not the row geometry.
test("status tone does not add row-specific geometry or a selected-source rail", async () => {
  const css = await readFile(CSS_FILE, "utf8");
  assert.doesNotMatch(
    css,
    /\.rr-s-row(?:__status)?(?:\[data-[^\]]+\]|\.[a-z-]+)\s*\{[^}]*?(?:margin|width|border-radius)\s*:/i
  );
  assert.doesNotMatch(css, /\.rr-s-row\.is-on|\.rr-s-row__link\.is-on/);
});

// DIRECTION.md, “One data source”: per-kind counts and collection facts stay on the source page.
test("the source page keeps the moved per-kind list and its collection facts", async () => {
  const [page, facts] = await Promise.all([readFile(SOURCE_PAGE_FILE, "utf8"), readFile(STREAM_FACTS_FILE, "utf8")]);
  // detail-page-2 decision 6: the title alone; coverage facts are a plain line inside folded Details, not a chip.
  assert.match(page, /label="What is here"/);
  assert.match(page, /sourceKindLine\(source,\s*stream.name\)/);
  assert.match(await readFile(new URL("../lib/source-kind-line.ts", import.meta.url), "utf8"), /coverage_condition/);
  assert.match(facts, /data-testid="stream-coverage-fact"/);
  assert.match(facts, /data-testid="stream-collected-counts"/);
  assert.match(facts, /data-testid="stream-forward-disposition"/);
});

// DIRECTION.md, “Data sources /sources”: duplicate sources keep an individual row under one shared review notice.
test("duplicate sources are not collapsed out of the list", async () => {
  const [view, model] = await Promise.all([
    readFile(VIEW_FILE, "utf8"),
    readFile(`${HERE}sources-view-model.ts`, "utf8"),
  ]);
  assert.match(view, /buildDuplicateSourceReview/);
  // The grouping step gives each input to one bucket, without key deduplication.
  assert.match(view, /const groups = groupSourcesForList\(filteredRows, sort\)/);
  assert.match(model, /for \(const instance of instances\) \{[\s\S]*?groups\[key\]\.push\(instance\)/);
  assert.match(view, /<NeedsYou entries=\{needsEntries\}/);
  assert.doesNotMatch(view, /Waiting more than a week/);
  for (const group of ["running", "manual", "scheduled", "device"]) {
    assert.match(view, new RegExp(`groups\\.${group}\\.map\\(\\(instance\\) => <SourceRow [^\\n]*key=\\{instance\\.id\\}`, "u"));
  }
  assert.doesNotMatch(view, /collapseDuplicateFallbackSources/);
  assert.match(model, /const views = summaries\.map\(/);
  assert.match(model, /return views\.map\(/);
});

// DIRECTION.md, “Data sources /sources”: the status action owns the row action; other labels open the safe detail address.
test("server CTA row actions keep their label without inventing a run", async () => {
  const view = await readFile(VIEW_FILE, "utf8");
  assert.match(
    view,
    /primaryVerdictAction\.kind === "refresh_now" \|\| instance\.primaryVerdictAction\.kind === "retry_gap"/
  );
  assert.match(view, /<Link className=\{`\$\{buttonClass\([\s\S]*?href=\{instance\.detailHref\}/);
});
