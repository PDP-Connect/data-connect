// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// A kind's name in the facet list is never cut with an ellipsis: it wraps.
test("Explore facet names wrap instead of ending in an ellipsis", () => {
  const css = readFileSync(new URL("./explore-page.css", import.meta.url), "utf8");
  // Kind names wrap at their words; a data source's name (the `--source` modifier) is truncated instead.
  const rule = /\.explore-page \.rr-x-facet__name:not\(\.rr-x-facet__name--source\) \.rr-x-facet__label\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(rule, /white-space:\s*normal/);
  assert.match(rule, /text-overflow:\s*clip/);
  const name = /\.explore-page \.rr-x-facet__name:not\(\.rr-x-facet__name--source\)(?:,|\s*\{)/.test(css);
  assert.ok(name, "kind names are the ones that wrap");
  assert.match(css, /\.rr-x-facet__name--source/);
});
