// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { exploreKindFacetCount } from "./explore-presentation.ts";

test("an exact zero for a kind is displayed, unlike a not-yet-known total", () => {
  assert.equal(exploreKindFacetCount({ loaded: 0, total: null, language: "en-US" }), null);
  assert.equal(exploreKindFacetCount({ loaded: 0, total: 0, language: "en-US" }), "0");
});

test("a loaded-only kind count uses the reader's number formatting before the exact count arrives", () => {
  assert.equal(exploreKindFacetCount({ loaded: 1234, total: null, language: "de-DE" }), "1.234 so far");
  assert.equal(exploreKindFacetCount({ loaded: 1234, total: 2345, language: "de-DE" }), "2.345");
});
