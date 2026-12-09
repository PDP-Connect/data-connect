// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { SourceName } from "../../../components/source-name.tsx";

// A kind's name in the facet list is never cut with an ellipsis: it wraps.
test("Explore facet names wrap instead of ending in an ellipsis", () => {
  const css = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  // The same rule keeps both the facet name container and its label from clipping.
  const rule = /\.explore-page \.rr-x-facet__name,\s*\.explore-page \.rr-x-facet__label\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(rule, /white-space:\s*normal/);
  assert.match(rule, /overflow:\s*visible/);
  assert.match(rule, /overflow-wrap:\s*anywhere/);
});

// A name is drawn with a break point after "@", "." and "-", never cut, and reads as the same text.
test("a source name is drawn with break points after @, . and -, and its text is unchanged", () => {
  const name = "Mail · weekly-shopping@example.co.uk";
  const document = new JSDOM(renderToStaticMarkup(createElement(SourceName, { value: name }))).window.document;
  assert.equal(document.body.textContent, name);
  const breaks = [...document.querySelectorAll("wbr")].map(point => point.previousSibling?.textContent ?? "");
  assert.deepEqual(breaks, ["Mail · weekly-", "shopping@", "example.", "co."]);
  assert.equal(document.querySelector(".rr-source-name")?.tagName, "BDI");
});

test("a name with no break point and an empty name are drawn whole", () => {
  const long = "JuniperHarborWeekendAccountForReadingAndGames";
  const html = renderToStaticMarkup(createElement(SourceName, { value: long }));
  assert.ok(!html.includes("<wbr"));
  assert.equal(new JSDOM(html).window.document.body.textContent, long);
  assert.equal(new JSDOM(renderToStaticMarkup(createElement(SourceName, { value: "" }))).window.document.body.textContent, "");
});
