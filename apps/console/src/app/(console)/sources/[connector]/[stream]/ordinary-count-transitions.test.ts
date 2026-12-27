// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { formatStreamPageCount } from "./stream-page-count.ts";

const first = {
  filtered: false, hasMore: true, matchingCount: null,
  pageNumber: 1, shown: 50, totalHeld: null,
};

test("an unknown record total still tells the reader when more pages are available", () => {
  assert.equal(formatStreamPageCount(first), "Page 1 · 50 · more available");
  const refreshed = { ...first, totalHeld: 72 };
  assert.equal(formatStreamPageCount(refreshed), "Page 1 · 50 of 72");
});

test("the last page does not invent an overall total from the number of rows on it", () => {
  const last = { ...first, pageNumber: 2, hasMore: false, shown: 22 };
  assert.equal(formatStreamPageCount(last), "Page 2 · 22");
  assert.equal(formatStreamPageCount({ ...last, totalHeld: 72 }), "Page 2 · 22 of 72");
});

test("receiving a matching count keeps it separate from the total records held", () => {
  // These are already-computed display facts, not a filter or a data query.
  const before = { ...first, filtered: true, pageNumber: 2, shown: 2, totalHeld: 42 };
  assert.equal(formatStreamPageCount(before), "Page 2 · 2 for current filters · 42 total held");
  const after = { ...before, matchingCount: 7 };
  assert.equal(formatStreamPageCount(after), "Page 2 · 2 of 7 matching records · 42 total held");
});
