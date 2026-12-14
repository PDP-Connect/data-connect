// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// A kind's name in the facet list is never cut with an ellipsis: it wraps.
test("Explore facet names wrap instead of ending in an ellipsis", () => {
  const css = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  // The same rule keeps both the facet name container and its label from clipping.
  const rule = /\.explore-page \.rr-x-facet__name,\s*\.explore-page \.rr-x-facet__label\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(rule, /white-space:\s*normal/);
  assert.match(rule, /overflow:\s*visible/);
  assert.match(rule, /overflow-wrap:\s*anywhere/);
});

test("Explore left list: account whole on its own line, controls never wrap", () => {
  const css = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  // About 250px wide on desktop, service over account.
  assert.match(css, /grid-template-columns:\s*250px minmax\(0, 1fr\)/);
  const account = /\.rr-x-facet__identity > \.rr-x-facet__account\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(account, /white-space:\s*normal/);
  assert.match(account, /overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(account, /text-overflow:\s*ellipsis/);
  // The round exclude button and disclosure chevron stay on the row's line.
  assert.match(css, /\.rr-x-facet-row\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(css, /\.rr-x-facet-not,\s*\.explore-page \.rr-x-source-disclosure\s*\{[^}]*flex:\s*0 0 auto/);
});

test("Explore disclosure marks are the app's chevron icon, not bare glyphs", () => {
  const src = readFileSync(new URL("./explore-canvas.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /[▸▾▶]/u);
  assert.match(src, /ChevronRight/);
  assert.match(src, /ChevronDown/);
});
