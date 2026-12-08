// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { newestFirst, newestRead, readInstant } from "./newest-read.ts";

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

test("an impossible date is not a read, and cannot beat a real one", () => {
  for (const value of [
    "2026-02-30T00:00:00Z", "2026-04-31T00:00:00Z", "2025-02-29T00:00:00Z", "2026-13-01T00:00:00Z", "2026-00-10T00:00:00Z",
    "2026-03-01T24:00:00Z", "2026-03-01T10:60:00Z", "2026-03-01T10:00:60Z", "2026-03-01T10:00:00+24:00", "2026-03-01T10:00:00+01:60",
    "2026-03-01", "2026-03-01T10:00:00", "2026-03-01 10:00:00Z",
  ]) {
    assert.equal(readInstant(value, NOW), null, value);
  }
  const rows = [{ id: "real", at: "2026-03-01T00:00:00Z" }, { id: "bogus", at: "2026-02-30T00:00:00Z" }];
  assert.equal(newestRead(rows, (row) => row.at, NOW)?.item.id, "real", "2026-02-30 would have rolled to 2026-03-02 and won");
  assert.equal(newestFirst("2026-02-30T00:00:00Z", "2026-01-01T00:00:00Z"), 1, "an impossible date sorts last");
});

test("a leap day, offsets and fractional seconds that name the same instant are the same read", () => {
  assert.equal(readInstant("2024-02-29T12:00:00Z", NOW), Date.UTC(2024, 1, 29, 12));
  const instant = Date.UTC(2026, 11, 5, 10, 30);
  for (const value of ["2026-12-05T10:30:00Z", "2026-12-05T10:30:00.000Z", "2026-12-05T10:30:00.000000Z", "2026-12-05T11:30:00+01:00", "2026-12-05T05:30:00-05:00", "2026-12-05T16:00:00+05:30"]) {
    assert.equal(readInstant(value, NOW), instant, value);
  }
  const rows = [{ id: "first", at: "2026-12-05T10:30:00Z" }, { id: "same-offset", at: "2026-12-05T11:30:00+01:00" }];
  assert.equal(newestRead(rows, (row) => row.at, NOW)?.item.id, "first", "equal instants: the first wins");
});
