// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { personDate, TIME_NOT_AVAILABLE } from "./date-words.ts";
import { relativeTime } from "./relative-time.ts";

const now = Date.parse("2026-03-15T12:00:00Z");
const zone = "America/New_York";

test("relative labels change at the seconds, minutes, hours and skew boundaries", () => {
  for (const language of ["en-US", "de-DE"]) {
    const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
    const justNow = language === "en-US" ? "just now" : format.format(0, "second");
    const options = { now, zone, language };
    for (const offset of [-59_000, 0, 60_000]) assert.equal(relativeTime(now + offset, options), justNow);
    assert.equal(relativeTime(now - 60_000, options), format.format(-1, "minute"));
    assert.equal(relativeTime(now - 5 * 60_000, options), format.format(-5, "minute"));
    assert.equal(relativeTime(now - 59 * 60_000, options), format.format(-59, "minute"));
    assert.equal(relativeTime(now - 60 * 60_000, options), format.format(-1, "hour"));
    assert.equal(relativeTime(now - 2 * 60 * 60_000, options), format.format(-2, "hour"));
    assert.equal(relativeTime(now + 60_001, options), personDate(now + 60_001, zone, language, now));
    assert.equal(relativeTime("not a date", options), TIME_NOT_AVAILABLE);
    assert.equal(relativeTime(null, options), TIME_NOT_AVAILABLE);
  }
});

test("calendar labels cross local midnight and use a date on day seven even after a DST change", () => {
  for (const language of ["en-US", "de-DE"]) {
    const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
    const midnight = Date.parse("2026-03-09T04:05:00Z");
    assert.equal(relativeTime("2026-03-09T03:55:00Z", { now: midnight, zone, language }), format.format(-1, "day"));
    assert.equal(relativeTime("2026-03-12T12:00:00Z", { now, zone, language }), format.format(-3, "day"));
    assert.equal(relativeTime("2026-03-09T12:00:00Z", { now, zone, language }), format.format(-6, "day"));
    const seven = "2026-03-08T13:00:00Z";
    assert.equal(relativeTime(seven, { now, zone, language }), personDate(seven, zone, language, now));
  }
});

test("English phrases are the ones the wording rulings name, with no short forms", () => {
  const options = { now, zone, language: "en-US" };
  assert.deepEqual(
    [30_000, 5 * 60_000, 2 * 3_600_000].map(elapsed => relativeTime(now - elapsed, options)),
    ["just now", "5 minutes ago", "2 hours ago"],
  );
  assert.equal(relativeTime("2026-03-12T12:00:00Z", options), "3 days ago");
  assert.equal(relativeTime("2026-03-14T12:00:00Z", options), "yesterday");
  assert.equal(relativeTime("2026-03-08T13:00:00Z", options), "Mar 8");
});
