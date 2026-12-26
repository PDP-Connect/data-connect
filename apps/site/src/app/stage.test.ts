// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What the stage draws for each number of cards: two or more turn with tabs and a progress line; one card stands alone with
// neither; no card draws nothing at all.

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Stage } from "./stage.tsx";

const TILES = [{ id: "ynab", mark: "Y", offered: true }, { id: "amazon", mark: "A", offered: true }];

const stageOf = (tabs: readonly string[], tiles = TILES): string =>
  renderToStaticMarkup(
    createElement(Stage, {
      cards: tabs.map((tab) => createElement("p", { key: tab }, `card ${tab}`)),
      drawnFrom: tabs.map(() => ["ynab"]),
      label: "Things an AI can do",
      tabs,
      tiles,
    }),
  );

test("three cards or more: the stage has a tab for each card and a progress line on the one showing", () => {
  const html = stageOf(["One", "Two", "Three"]);
  assert.equal(html.match(/role="tab"/g)?.length, 3);
  assert.equal(html.match(/site-stage__progress/g)?.length, 1);
  assert.equal(html.match(/site-stage__moment/g)?.length, 3);
});

test("two cards: the stage as it is, with two tabs", () => {
  const html = stageOf(["One", "Two"]);
  assert.equal(html.match(/role="tab"/g)?.length, 2);
  assert.equal(html.match(/site-stage__progress/g)?.length, 1);
  assert.equal(html.match(/site-stage__moment/g)?.length, 2);
});

test("one card: the card and the marks, with no tab bar, no progress line and nothing that advances by itself", () => {
  const html = stageOf(["Only"]);
  assert.match(html, /card Only/);
  assert.match(html, /data-tile="ynab"/);
  assert.equal(html.includes("site-stage__tabs"), false);
  assert.equal(html.includes("role=\"tab"), false);
  assert.equal(html.includes("site-stage__progress"), false);
});

test("no card: nothing is drawn, no marks and no card", () => {
  assert.equal(stageOf([]), "");
});

test("the tabs carry how many sit in a row where they wrap, written into the page itself so it holds with no script", () => {
  for (const [tabs, columns] of [[["A", "B"], 2], [["A", "B", "C"], 3], [["A", "B", "C", "D"], 2], [["A", "B", "C", "D", "E"], 3], [["A", "B", "C", "D", "E", "F"], 3]] as const) {
    assert.match(stageOf(tabs), new RegExp(`class="site-stage__tabs"[^>]*style="--site-tab-columns:${columns}"`), `${tabs.length} tabs`);
  }
});

test("a mark of a service in development is told apart, and a key says what its edge means; with none, there is no key", () => {
  const all = stageOf(["One", "Two"]);
  assert.doesNotMatch(all, /data-tier="development"|in development/);
  const some = stageOf(["One", "Two"], [{ id: "ynab", mark: "Y", offered: true }, { id: "oura", mark: "O", offered: false }]);
  assert.match(some, /data-tier="offered" data-tile="ynab"/);
  assert.match(some, /data-tier="development" data-tile="oura"/);
  assert.match(some, /<p class="site-legend site-stage__key">.*data-tier="development".*in development/);
});
