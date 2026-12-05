// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { newestRead, readInstant } from "./newest-read.ts";

const NOW = Date.parse("2026-12-05T12:00:00Z");

test("a read is a date at or before now; nothing else is", () => {
  assert.equal(readInstant("2026-12-05T11:00:00Z", NOW), Date.parse("2026-12-05T11:00:00Z"));
  assert.equal(readInstant("2026-12-05T12:00:00Z", NOW), NOW, "exactly now happened");
  for (const value of ["2026-12-05T12:00:00.001Z", "2026-12-06T13:00:00Z", "not a date", "", null, undefined]) {
    assert.equal(readInstant(value, NOW), null, String(value));
  }
});

test("the newest read is the latest instant, ignoring future and missing ones, and the first of equals wins", () => {
  const rows = [
    { id: "future", at: "2026-12-05T12:01:00Z" },
    { id: "text-later", at: "2026-12-05T10:00:00Z" },
    { id: "precise", at: "2026-12-05T10:00:00.100Z" },
    { id: "offset", at: "2026-12-05T11:30:00+01:00" }, // 10:30 UTC
    { id: "none", at: null },
    { id: "tie", at: "2026-12-05T10:30:00Z" },
  ];
  const newest = newestRead(rows, (row) => row.at, NOW);
  assert.equal(newest?.item.id, "offset");
  assert.equal(newest?.at, "2026-12-05T11:30:00+01:00");
  assert.equal(newestRead([{ at: "2026-12-06T00:00:00Z" }], (row) => row.at, NOW), null);
  assert.equal(newestRead([], () => null, NOW), null);
});
