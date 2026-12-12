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

test("the facet's disclosure and exclude action get their own fixed columns", () => {
  const css = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  const grid = css.match(/\.explore-page \.rr-x-facet-row\s*\{([^}]*)\}/)?.[1] ?? "";
  const disclosure = css.match(/\.rr-x-facet-row:has\(> \.rr-x-source-disclosure\)\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(grid, /display:\s*grid/);
  assert.match(disclosure, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto\s+auto/);
  const account = css.match(/\.explore-page \.rr-x-facet__account\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(account, /overflow-wrap:\s*anywhere/);
  assert.match(account, /white-space:\s*normal/);
});
