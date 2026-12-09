// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PAGE = fileURLToPath(new URL("./technical-page.tsx", import.meta.url));
const ENTRY_PAGE = fileURLToPath(new URL("./[traceId]/page.tsx", import.meta.url));
const ENTRY_HREF_RE = /href=\{`\/activity\/\$\{encodeURIComponent\(trace\.trace_id\)\}`\}/;

test("activity gives compact filters and all four filter fields", async () => {
  const src = await readFile(PAGE, "utf8");
  // DIRECTION.md §The frame and the menu: keep the page's existing address and query behavior.
  assert.ok(src.includes("<FilterLine"));
  assert.ok(src.includes('name: "q"'));
  assert.ok(src.includes('name: "status"'));
  assert.ok(src.includes('name: "client_id"'));
  assert.ok(src.includes('name: "provider_id"'));
});

test("a row opens its entry page at every width, with peek kept at xl", async () => {
  const src = await readFile(PAGE, "utf8");
  // DIRECTION.md §The frame and the menu: addresses stay fixed; the brief requires the full entry below xl.
  assert.match(src, ENTRY_HREF_RE);
  assert.ok(src.includes('className="hidden whitespace-nowrap xl:inline-block" href={peekHref}'));
});

test("activity uses the requested sentence and keeps technical row facts folded", async () => {
  const src = await readFile(PAGE, "utf8");
  // DIRECTION.md §What the look is for: few words, with technical detail folded away.
  assert.ok(src.includes("What apps read and when."));
  assert.ok(src.includes('<summary className="cursor-pointer whitespace-nowrap">Technical event data</summary>'));
});

test("the Activity entry names disclosed source, kind and count when present", async () => {
  const src = await readFile(ENTRY_PAGE, "utf8");
  const list = await readFile(PAGE, "utf8");
  // Brief item 1: the entry uses disclosure facts when the event provides them.
  assert.ok(src.includes("traceEntryReadFacts(events, !(cursor || envelope.truncated), clock.language)"));
  assert.ok(src.includes('firstKind === "Data read" ? readFacts ?? "Data read" : firstKind'));
  assert.ok(src.includes("traceAppName(matchedTrace)"));
  assert.ok(list.includes("traceAppName(trace)"));
});

test("desktop peek shows the entry facts and links to its full entry", async () => {
  const src = await readFile(PAGE, "utf8");
  const peek = src.slice(src.indexOf("function TracesPeekPanel"));
  // Brief item 2: the side panel repeats who, what and when, then links to the full entry.
  assert.ok(peek.includes('<SheetTitle as="h2">Activity</SheetTitle>'));
  assert.ok(peek.includes('<FactRow label="Who" value={actor} />'));
  assert.ok(peek.includes('<FactRow label="What" value={what} />'));
  assert.ok(peek.includes('<FactRow label="When"'));
  assert.ok(peek.includes("Full entry →"));
  assert.ok(!peek.includes("<details>"));
  assert.equal((peek.match(/href=\{detailHref\}/g) ?? []).length, 1);
});

test("activity details do not add a second breadcrumb with a loose separator", async () => {
  const src = await readFile(ENTRY_PAGE, "utf8");
  assert.doesNotMatch(src, /<span aria-hidden="true" style=\{\{ margin: "0 calc\(var\(--spacing\) \* 2\)" \}\}>/);
});

test("the technical event data cell keeps its words on one line, and Peek too", async () => {
  const src = await readFile(PAGE, "utf8");
  assert.match(src, /<summary className="[^"]*\bwhitespace-nowrap\b[^"]*">Technical event data<\/summary>/);
  assert.match(src, /<Link className="[^"]*\bwhitespace-nowrap\b[^"]*" href=\{peekHref\} scroll=\{false\}>Peek<\/Link>/);
});

test("a technical page lets every long value wrap inside a phone-width screen (390 px)", async () => {
  const css = await readFile(fileURLToPath(new URL("../../../styles/grammar.css", import.meta.url)), "utf8");
  const technical = css.match(/\.rr-g-page\[data-page-kind="technical"\] :is\(([^)]*)\) \{[^}]*overflow-wrap: anywhere;/);
  assert.ok(technical, "technical pages wrap long values anywhere");
  for (const tag of ["dd", "dt", "td", "code", "li", "p"]) assert.ok(technical[1]?.split(",").map((part) => part.trim()).includes(tag), `${tag} wraps`);
  // A one-column grid whose track may shrink below its longest word; the two-column form keeps the same rule.
  assert.match(css, /\.rr-g-page\[data-page-kind="technical"\] \.rr-g-label-value-grid \{[^}]*grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(css, /\.rr-g-page\[data-page-kind="technical"\] \.rr-g-label-value-grid \{[^}]*grid-template-columns: auto minmax\(0, 1fr\);/);
});
