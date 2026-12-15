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

test("Explore source and account names each stay on one line with ellipsis", () => {
  const css = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  const identity = /\.rr-x-facet__identity > span,[^{]*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(identity, /white-space:\s*nowrap/);
  assert.match(identity, /overflow:\s*hidden/);
  assert.match(identity, /text-overflow:\s*ellipsis/);
  const account = /\.rr-x-facet__account\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.doesNotMatch(account, /white-space|overflow/);
  assert.match(css, /\.rr-x\.explore-page\s*\{\s*--explore-source-column:\s*clamp\(280px, 23vw, 320px\);\s*grid-template-columns:\s*var\(--explore-source-column\)/);
  assert.match(css, /\.rr-x\.explore-page\.has-selection\s*\{\s*--explore-source-column:\s*clamp\(250px, 23vw, 320px\);\s*grid-template-columns:\s*var\(--explore-source-column\)/);
  assert.match(css, /\.rr-x-facet-row\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(css, /\.rr-x-facet-not,\s*\.explore-page \.rr-x-source-disclosure\s*\{[^}]*flex:\s*0 0 auto/);
});

test("Explore disclosure marks are the app's chevron icon, not bare glyphs", () => {
  const src = readFileSync(new URL("./explore-canvas.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /[▸▾▶]/u);
  assert.match(src, /ChevronRight/);
  assert.match(src, /ChevronDown/);
});
