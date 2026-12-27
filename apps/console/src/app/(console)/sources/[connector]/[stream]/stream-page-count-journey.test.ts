// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { formatStreamPageCount } from "./stream-page-count.ts";

test("navigating matching pages keeps the match count distinct from the total held", () => {
  const first = { filtered: true, hasMore: true, matchingCount: 3, pageNumber: 1, shown: 2, totalHeld: 8 };
  const last = { ...first, hasMore: false, pageNumber: 2, shown: 1 };
  assert.equal(formatStreamPageCount(first), "Page 1 · 2 of 3 matching records · 8 total held");
  assert.equal(formatStreamPageCount(last), "Page 2 · 1 of 3 matching records · 8 total held");
});

test("pages with no total say more is available until the final page", () => {
  const first = { filtered: false, hasMore: true, matchingCount: null, pageNumber: 1, shown: 2, totalHeld: null };
  const last = { ...first, hasMore: false, pageNumber: 2, shown: 1 };
  assert.equal(formatStreamPageCount(first), "Page 1 · 2 · more available");
  assert.equal(formatStreamPageCount(last), "Page 2 · 1");
});
