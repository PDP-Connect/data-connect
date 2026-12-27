// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { ftsUserTextQuery, searchExcerpt } from "../server/search-words.ts";

test("tab and newline separators keep independent search words rather than requiring adjacent words", () => {
  const text = "Alpha comes before beta in this invented sentence.";
  for (const separator of ["\t", "\n", "\u00a0"]) {
    const query = `alpha${separator}beta`;
    const excerpt = searchExcerpt(text, query);
    assert.ok(excerpt);
    assert.match(excerpt, /<mark>Alpha<\/mark> comes before <mark>beta<\/mark>/u);
    assert.equal(ftsUserTextQuery(query), '"alpha" "beta"');
  }
});

test("an excerpt cut from long text keeps useful words immediately before the first match", () => {
  const text = `${"filler ".repeat(900)}important preceding context needle following context ${"filler ".repeat(20)}`;
  const excerpt = searchExcerpt(text, "needle");
  assert.ok(excerpt);
  assert.match(excerpt, /important preceding context <mark>needle<\/mark> following context/u);
});
