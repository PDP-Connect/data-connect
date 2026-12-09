// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { personDate, personDateTime, TIME_NOT_AVAILABLE } from "./date-words.ts";
import { relativeTime } from "./relative-time.ts";

const now = Date.parse("2026-03-15T12:00:00Z");
const zone = "America/New_York";

test("relative labels change at the seconds, minutes, hours and the future boundary", () => {
  for (const language of ["en-US", "de-DE"]) {
    const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
    const justNow = language === "en-US" ? "just now" : format.format(0, "second");
    const options = { now, zone, language };
    for (const offset of [-59_000, 0]) assert.equal(relativeTime(now + offset, options), justNow);
    assert.equal(relativeTime(now - 60_000, options), format.format(-1, "minute"));
    assert.equal(relativeTime(now - 95_000, options), format.format(-1, "minute"));
    assert.equal(relativeTime(now + 1, options), personDate(now + 1, zone, language, now));
    assert.equal(relativeTime(now + 5 * 60_000, options), personDate(now + 5 * 60_000, zone, language, now));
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
    assert.equal(relativeTime("2026-03-09T03:55:00Z", { now: midnight, zone, language }), format.format(-10, "minute"));
    assert.equal(relativeTime("2026-03-09T02:30:00Z", { now: midnight, zone, language }), format.format(-1, "day"));
    assert.equal(relativeTime("2026-03-15T13:00:00Z", { now: Date.parse("2026-03-15T15:30:00Z"), zone, language }), format.format(-2, "hour"));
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
  assert.equal(relativeTime("2026-03-08T13:00:00Z", options), "Mar\u00a08");
});

test("a date with no time of day reads as a calendar day, never as hours", () => {
  // 2026-12-02T04:30Z is 22:30 on 1 Dec in Chicago. The old code counted 28 hours from the date's UTC midnight
  // and wrote "28 hours ago" for a date the person's own calendar calls today.
  const evening = Date.parse("2026-12-02T04:30:00Z");
  const chicago = { now: evening, zone: "America/Chicago", language: "en-US" };
  assert.equal(relativeTime("2026-12-01", chicago), "today");
  assert.equal(relativeTime("2026-11-30", chicago), "yesterday");
  assert.equal(relativeTime("2026-11-28", chicago), "3 days ago");
  assert.equal(relativeTime("2026-11-20", chicago), "Nov\u00a020");
  const utc = { now: evening, zone: 0, language: "en-US" };
  assert.equal(relativeTime("2026-12-01", utc), "yesterday");
  assert.equal(relativeTime("2026-12-02", utc), "today");
  // A day later than the person's today is in the future: a date, not "just now" or a negative phrase.
  assert.equal(relativeTime("2026-12-03", chicago), "Dec\u00a03");
  assert.equal(relativeTime("2026-12-02", { ...chicago, now: Date.parse("2026-12-02T00:00:20Z") }), "Dec\u00a02");
  assert.equal(relativeTime("2026-12-02", { now: Date.parse("2026-12-02T00:00:20Z"), zone: 0, language: "en-US" }), "today");
  const german = relativeTime("2026-12-01", { ...chicago, language: "de-DE" });
  assert.equal(german, new Intl.RelativeTimeFormat("de-DE", { numeric: "auto" }).format(0, "day"));
});

test("zone-free timestamps use absolute civil text, even inside the minute window", () => {
  const at = "2026-12-01 15:00:00";
  const now = Date.parse("2026-12-01T15:10:00Z");
  const options = { now, zone: "UTC", language: "en-US" };
  assert.equal(relativeTime(at, options), "Dec\u00a01, 3:00\u00a0PM");
  assert.equal(relativeTime(at, { ...options, zone }), personDateTime(at, zone, options.language, now));
  assert.equal(relativeTime(now, { ...options, zone: "Not/A_Zone" }), TIME_NOT_AVAILABLE);
});

test("midnight rollover is exact, and a bad zone keeps a written date", () => {
  const utc = { now: Date.parse("2026-03-15T00:05:00Z"), zone: "UTC", language: "en-US" };
  assert.equal(relativeTime("2026-03-14T23:06:00Z", utc), "59 minutes ago");
  assert.equal(relativeTime("2026-03-14T23:05:00Z", utc), "yesterday");
  assert.equal(relativeTime("2026-03-13T23:05:00Z", utc), "2 days ago");
  assert.equal(relativeTime("2026-03-08T12:20:00", { ...utc, zone: "Not/A_Zone" }), "Mar\u00a08,\u00a02026, 12:20\u00a0PM");
  assert.equal(relativeTime("2026-03-08", { ...utc, zone: "Not/A_Zone" }), "Mar\u00a08,\u00a02026");
  assert.equal(relativeTime(" 2026-03-08T12:20:00 ", { ...utc, now: NaN }), "Mar\u00a08,\u00a02026, 12:20\u00a0PM");
});
