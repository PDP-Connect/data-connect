// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { sortInstant } from "../server/sort-instant.ts";

test("sort instants normalize offsets, dates and leap seconds", () => {
  assert.ok(sortInstant("2026-03-01T01:00:00+02:00")! < sortInstant("2026-02-28T23:30:00Z")!);
  assert.equal(sortInstant("2026-03-01"), sortInstant("2026-03-01T02:00:00+02:00"));
  assert.equal(sortInstant("2016-12-31T23:59:60Z"), sortInstant("2017-01-01T00:00:00Z"));
  assert.ok(sortInstant("0001-01-01")! < sortInstant("1900-01-01")!);
});

test("sort instants retain nanosecond distinctions and fixed width", () => {
  const before = sortInstant("2026-03-01T00:00:00.000000001Z");
  const after = sortInstant("2026-03-01T00:00:00.000000002Z");
  assert.ok(before && after && before < after);
  assert.equal(before.length, after.length);
  assert.equal(sortInstant("2026-03-01T00:00:00.1Z"), sortInstant("2026-03-01T00:00:00.100000000Z"));
});

test("invalid or absent sort instants have no key", () => {
  for (const value of [undefined, null, "", 1, "2026-02-30", "1900-02-29", "2026-01-01T25:00:00Z", "2026-01-01T00:00:00", "2026-01-01T00:00:00+24:00", "2026-01-01T00:00:61Z"]) {
    assert.equal(sortInstant(value), undefined, String(value));
  }
  assert.ok(sortInstant("2000-02-29"));
});
