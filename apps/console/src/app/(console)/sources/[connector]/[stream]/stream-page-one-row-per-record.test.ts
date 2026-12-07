// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// 7a8258edef ("show every record of one kind as its own row"): this page already
// chooses one source and one kind, so it must NOT fold records that share a date
// heading into one run row. Pin the removal so a later change cannot silently
// bring the day-heading grouping back.
test("the stream page shows every record as its own row, with no date-heading grouping", async () => {
  const source = await readFile(fileURLToPath(new URL("../../../data-sources/[connector]/[stream]/page.tsx", import.meta.url)), "utf8");

  // The grouping layer is gone from this page entirely.
  assert.doesNotMatch(source, /groupDateFallbackRuns/, "the stream page must not fold records into date-fallback runs");
  assert.doesNotMatch(source, /RecordRunRow/, "the stream page must not render a folded run row");

  // Every listed record renders directly as its own row.
  assert.match(source, /\{listed\.map\(renderRecord\)\}/, "the list renders each record, not grouped items");
  assert.match(source, /<li className="py-2" key=\{r\.id\}>/, "each record row is keyed by its own record id");
});