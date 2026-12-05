// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { navTrail } from "./navigation-trail.ts";
import { RecordPage } from "./record-page.tsx";
Object.assign(globalThis, { React });

const render = (foldFields: boolean, text: boolean) => renderToStaticMarkup(React.createElement(RecordPage, {
  title: "Lease renewal", origin: "Gmail · Dec 4, 2026", trail: navTrail("/data-sources", { label: "Lease renewal" }), technical: "/t", foldFields,
  text: text ? React.createElement("p", { className: "rr-g-record-text" }, "MAIN-TEXT") : undefined,
  fields: React.createElement("p", null, "OTHER-FIELD"),
  related: React.createElement("p", null, "RELATED-ROW"),
}));
const at = (html: string, needle: string) => {
  const index = html.indexOf(needle);
  assert.ok(index >= 0, `${needle} is on the page`);
  return index;
};

test("a record page reads title, source and date, main text, other details, then what it is related to", () => {
  const html = render(true, true);
  const order = ["Lease renewal", "Gmail · Dec 4, 2026", "MAIN-TEXT", ">Details<", "OTHER-FIELD", "RELATED-ROW"].map(needle => at(html, needle));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // The other fields are inside the fold.
  assert.ok(at(html, "<details") < at(html, "OTHER-FIELD") && at(html, "OTHER-FIELD") < at(html, "</details>"));
});

test("a record with no main text shows its fields in the open", () => {
  const html = render(false, false);
  assert.ok(!html.includes("<details"));
  assert.ok(at(html, "Gmail · Dec 4, 2026") < at(html, "OTHER-FIELD"));
});

test("a record names its other fields Details, under a fold, after the text and the named fields", () => {
  const html = renderToStaticMarkup(React.createElement(RecordPage, {
    title: "Whey isolate deals", origin: "ChatGPT · Dec 4, 2026", trail: navTrail("/data-sources", { label: "Whey isolate deals" }), technical: "/t", foldFields: true,
    text: React.createElement("p", null, "THE-CONVERSATION"),
    named: React.createElement("p", null, "NAMED-FIELD"),
    fields: React.createElement("p", null, "UNNAMED-FIELD"),
  }));
  const order = ["THE-CONVERSATION", "NAMED-FIELD", ">Details<", "UNNAMED-FIELD"].map(needle => at(html, needle));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(!html.includes("Other details"));
  assert.ok(at(html, "<details") < at(html, "UNNAMED-FIELD") && at(html, "NAMED-FIELD") < at(html, "<details"));
});

test("a record with a fold has one fold, and the technical details link sits inside it, not beside it", () => {
  {
    const html = renderToStaticMarkup(React.createElement(RecordPage, {
      title: "Whey isolate deals", origin: "ChatGPT · Dec 4, 2026", trail: navTrail("/data-sources", { label: "Whey isolate deals" }), technical: "/t", foldFields: true,
      text: React.createElement("p", null, "THE-TEXT"),
      fields: React.createElement("p", null, "UNNAMED-FIELD"),
    }));
    assert.equal(html.split("<details").length - 1, 1);
    const link = at(html, 'href="/t"');
    assert.ok(at(html, "<details") < link && link < at(html, "</details>"));
    assert.equal(html.split('href="/t"').length - 1, 1);
  }
});

test("a record with no fold keeps the technical details link at the foot", () => {
  const html = render(false, false);
  assert.equal(html.split('href="/t"').length - 1, 1);
});

test("the author of a record with a body is read above the body, and nowhere else", () => {
  const html = renderToStaticMarkup(React.createElement(RecordPage, {
    title: "Lease renewal", origin: "Gmail · Dec 4, 2026", trail: navTrail("/data-sources", { label: "Lease renewal" }), technical: "/t", foldFields: true, author: "Alex Rivera",
    text: React.createElement("p", null, "MAIN-TEXT"),
    fields: React.createElement("p", null, "OTHER-FIELD"),
  }));
  assert.ok(at(html, "Gmail · Dec 4, 2026") < at(html, "Alex Rivera") && at(html, "Alex Rivera") < at(html, "MAIN-TEXT"));
  assert.equal(html.split("Alex Rivera").length - 1, 1);
});
