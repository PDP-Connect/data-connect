// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { personDate, personDateTime, personInstant, personTime, TIME_NOT_AVAILABLE } from "./date-words.ts";

const now = Date.parse("2027-01-01T03:00:00Z");

test("date and date-with-time use the person's year boundary, not the server's", () => {
  const at = "2026-12-01T15:00:00Z";
  assert.equal(personDate(at, "UTC", "en-US", now), "Dec 1, 2026");
  assert.equal(personDate(at, "America/Chicago", "en-US", now), "Dec 1");
  assert.equal(personTime(at, "America/Chicago", "en-US"), "9:00 AM");
  assert.equal(personDateTime("2026-12-01", "America/Chicago", "en-US", now), "Dec 1");
});

test("bad or absent inputs never become a guessed date", () => {
  for (const at of [undefined, null, "", "not a date", "2026-02-30", "2026-02-30T12:20:00", "2026-03-08T25:20:00", Infinity]) {
    assert.equal(personDate(at, "UTC", "en-US", now), TIME_NOT_AVAILABLE);
    assert.equal(personTime(at, "UTC", "en-US"), TIME_NOT_AVAILABLE);
    assert.equal(personDateTime(at, "UTC", "en-US", now), TIME_NOT_AVAILABLE);
  }
});

test("zone-free wall times retain their date and clock without gaining an instant", () => {
  const thisYear = Date.parse("2026-12-15T12:00:00Z");
  for (const zone of ["UTC", "America/Chicago", "Asia/Tokyo", -300, 330]) {
    const march = "2026-03-08T12:20:00";
    assert.equal(personInstant(march), null);
    assert.equal(personDate(march, zone, "en-US", thisYear), "Mar 8");
    assert.equal(personTime(march, zone, "en-US"), "12:20 PM");
    assert.equal(personDateTime(march, zone, "en-US", thisYear), "Mar 8, 12:20 PM");
    assert.equal(personDateTime("2026-12-01 15:00:00", zone, "en-US", thisYear), "Dec 1, 3:00 PM");
  }
});

test("invalid clock or zone yields the missing-date fallback instead of throwing", () => {
  const at = "2026-12-01T15:00:00Z";
  assert.equal(personDate(at, "UTC", "en-US", NaN), TIME_NOT_AVAILABLE);
  assert.equal(personDateTime(at, "UTC", "en-US", NaN), TIME_NOT_AVAILABLE);
  for (const zone of ["Not/A_Zone", NaN, Infinity]) {
    assert.equal(personDate(at, zone, "en-US", now), TIME_NOT_AVAILABLE);
    assert.equal(personDateTime(at, zone, "en-US", now), TIME_NOT_AVAILABLE);
  }
});
