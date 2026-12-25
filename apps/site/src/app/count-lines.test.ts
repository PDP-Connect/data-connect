// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The counts the page writes in words. The opening paragraph and the legend count the services offered. With none offered neither may say "0 data
// sources": each drops the words that count them. The built page and the browser's update (live-catalog.tsx) take the
// same decision (catalog.ts hiddenAt), so both are held here.

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hiddenAt } from "./catalog.ts";
import { Legend, OpeningParagraph } from "./count-lines.tsx";
import { BUILT_SERVICES } from "./built-catalog.tsx";
import { setLines } from "./live-catalog.tsx";
import { openingParagraph } from "./sentences.ts";

/** The words a visitor reads: the parts not marked hidden, tags removed. */
const visible = (html: string): string =>
  html
    .split(/(?=<span [^>]*(?:data-counts=|site-legend__item))/)
    .map((part) => (/^<span [^>]*hidden=""/.test(part) ? part.replace(/^[\s\S]*<\/span>/, "") : part))
    .join("")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const NINE_OF_55 = { development: 46, offered: 9 };
const NONE_OF_55 = { development: 55, offered: 0 };

test("the opening paragraph counts the services offered, says the rest are in development, and is the description's own paragraph", () => {
  const html = renderToStaticMarkup(createElement(OpeningParagraph, { counts: NINE_OF_55 }));
  assert.match(html, /<span class="site-count" data-count="offered">9<\/span> data sources work today\./);
  assert.equal(visible(html), openingParagraph(BUILT_SERVICES, 9));
  assert.doesNotMatch(visible(html), /46|55/);
});

test("the opening paragraph at zero offered does not count: no '0 data sources'", () => {
  const none = visible(renderToStaticMarkup(createElement(OpeningParagraph, { counts: NONE_OF_55 })));
  assert.equal(none, openingParagraph(BUILT_SERVICES, 0));
  assert.doesNotMatch(none, /\d/);
});

test("the legend at zero offered drops the 'data sources today' half and keeps the count in development", () => {
  assert.equal(visible(renderToStaticMarkup(createElement(Legend, { counts: NINE_OF_55 }))), "9 data sources today 46 in development");
  const none = visible(renderToStaticMarkup(createElement(Legend, { counts: NONE_OF_55 })));
  assert.equal(none, "55 in development");
  assert.equal(none.includes("0 data sources"), false);
});

test("hiddenAt: the wording for some shows when any are offered, the wording for none when none are", () => {
  assert.deepEqual([hiddenAt("some", 9), hiddenAt("none", 9)], [false, true]);
  assert.deepEqual([hiddenAt("some", 1), hiddenAt("none", 1)], [false, true]);
  assert.deepEqual([hiddenAt("some", 0), hiddenAt("none", 0)], [true, false]);
});

test("after the browser learns of a newer catalog the lines follow it, in both directions", () => {
  const line = (counts: "some" | "none") => ({ dataset: { counts }, hidden: counts === "none" });
  const built = [line("some"), line("none")];
  setLines(built, NONE_OF_55);
  assert.deepEqual(built.map((entry) => entry.hidden), [true, false]);
  setLines(built, NINE_OF_55);
  assert.deepEqual(built.map((entry) => entry.hidden), [false, true]);
});
