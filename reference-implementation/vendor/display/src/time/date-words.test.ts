// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { personDate, personDateTime, personTime, TIME_NOT_AVAILABLE } from "./date-words.ts";

const now = Date.parse("2027-01-01T03:00:00Z");

test("date and date-with-time use the person's year boundary, not the server's", () => {
  const at = "2026-12-01T15:00:00Z";
  assert.equal(personDate(at, "UTC", "en-US", now), "Dec 1, 2026");
  assert.equal(personDate(at, "America/Chicago", "en-US", now), "Dec 1");
  assert.equal(personTime(at, "America/Chicago", "en-US"), "9:00 AM");
  assert.equal(personDateTime("2026-12-01", "America/Chicago", "en-US", now), "Dec 1");
});

test("bad, absent and zone-less instant inputs never become a guessed date", () => {
  for (const at of [undefined, null, "", "not a date", "2026-02-30", "2026-03-08T12:20:00", Infinity]) {
    assert.equal(personDate(at, "UTC", "en-US", now), TIME_NOT_AVAILABLE);
    assert.equal(personTime(at, "UTC", "en-US"), TIME_NOT_AVAILABLE);
    assert.equal(personDateTime(at, "UTC", "en-US", now), TIME_NOT_AVAILABLE);
  }
});
