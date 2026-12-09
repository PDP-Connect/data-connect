// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { personInstantTitle } from "./date-words.ts";
import {
  formatCalendarDate,
  formatInstantAbsolute,
  formatRelative,
  formatTimestampTitle,
  parseTimestampValue,
} from "./timestamp.ts";

const JANUARY_SECOND_2024_RE = /Jan\u00a02,\u00a02024/;

test("parses valid instants and rejects unparseable input", () => {
  assert.equal(parseTimestampValue(""), null);
  assert.equal(parseTimestampValue("not-a-date"), null);

  const parsed = parseTimestampValue("2024-01-02T03:04:05Z");
  assert.ok(parsed);
  assert.equal(parsed.kind, "instant");
  assert.equal(parsed.date.toISOString(), "2024-01-02T03:04:05.000Z");
});

test("keeps calendar dates timezone-stable and validates their calendar values", () => {
  const calendarDate = parseTimestampValue("2024-03-15");
  assert.ok(calendarDate);
  assert.equal(calendarDate.kind, "calendar-date");
  assert.equal(calendarDate.dateTime, "2024-03-15");
  assert.equal(formatCalendarDate(calendarDate.date), "Mar\u00a015,\u00a02024");
  assert.equal(parseTimestampValue("2024-02-30"), null);
});

test("accepts a calendar-date prefix only when explicitly requested", () => {
  const parsed = parseTimestampValue("2024-03-15T12:00:00Z", "calendar-date");
  assert.ok(parsed);
  assert.equal(parsed.kind, "calendar-date");
  assert.equal(parsed.dateTime, "2024-03-15");
});

test("keeps offset-less SQL and ISO date-times as written wall times", () => {
  const sql = parseTimestampValue("2024-01-02 03:04:05");
  const iso = parseTimestampValue("2024-01-02T03:04:05");
  assert.ok(sql);
  assert.ok(iso);
  assert.equal(sql.kind, "wall-time");
  assert.equal(iso.kind, "wall-time");
  assert.equal(sql.dateTime, "2024-01-02T03:04:05");
  assert.equal(iso.dateTime, sql.dateTime);
});

test("uses UTC output before mount for SSR-stable absolute labels and titles", () => {
  const date = new Date("2024-01-02T03:04:05Z");
  assert.equal(formatInstantAbsolute(date, "date", false), "Jan\u00a02,\u00a02024");
  assert.match(formatInstantAbsolute(date, "datetime", false), JANUARY_SECOND_2024_RE);
  assert.match(formatInstantAbsolute(date, "time", false), JANUARY_SECOND_2024_RE);
  assert.equal(formatTimestampTitle(date, false), "2024-01-02T03:04:05.000Z");
});

test("formats relative labels at the established cutoffs", () => {
  const now = Date.UTC(2024, 0, 1, 12, 0, 0);
  const person = { language: "en-US", zone: "UTC" };
  assert.equal(formatRelative(new Date(now - 59_999), now, person), "just now");
  assert.equal(formatRelative(new Date(now - 60_000), now, person), "1 minute ago");
  assert.equal(formatRelative(new Date(now - 2 * 60 * 60_000), now, person), "2 hours ago");
  // A time still to come keeps its own phrase: callers say "will try again in 2 hours".
  assert.equal(formatRelative(new Date(now + 2 * 60 * 60_000), now, person), "in 2 hours");
  // From 7 days back, a date.
  assert.equal(formatRelative(new Date(now - 7 * 86_400_000), now, person), "Dec\u00a025,\u00a02023");
});

// Risk: a stored time was worded in the process's own zone and language, so a viewer west of UTC saw the next day.
test("words a stored value in the person's own zone and language, as stored", () => {
  const now = Date.parse("2026-12-08T20:00:00Z");
  const los = { language: "en-US", zone: "America/Los_Angeles" };
  const utc = { language: "en-US", zone: 0 };
  const tokyo = { language: "en-GB", zone: "Asia/Tokyo" };
  assert.equal(formatRelative("2026-11-30T03:00:00Z", now, los), "Nov\u00a029");
  assert.equal(formatRelative("2026-11-30T03:00:00Z", now, utc), "Nov\u00a030");
  assert.equal(formatRelative("2026-11-30T03:00:00Z", now, { language: "en-US", zone: -480 }), "Nov\u00a029");
  assert.equal(formatRelative("2026-11-30T20:00:00Z", now, tokyo), "1\u00a0Dec");
  assert.equal(formatRelative("2026-11-30T20:00:00Z", now, { language: "en-GB", zone: "UTC" }), "30\u00a0Nov");
  assert.equal(formatRelative(Date.parse("2026-11-30T03:00:00Z"), now, los), "Nov\u00a029");
  assert.equal(formatRelative(new Date("2026-11-30T03:00:00Z"), now, los), "Nov\u00a029");
  // A zone that is not known (out of range, fractional) is UTC, never the process's own.
  assert.equal(formatRelative("2026-11-30T03:00:00Z", now, { language: "en-US", zone: 99_999 }), "Nov\u00a030");
  assert.equal(formatRelative("2026-11-30T03:00:00Z", now, { language: "en-US", zone: -480.5 }), "Nov\u00a030");
  // A written clock keeps its day and clock in every zone, with no distance from now; a day has no clock.
  for (const person of [los, utc, tokyo]) {
    assert.equal(formatRelative("2026-12-08T19:55:00", now, { ...person, language: "en-US" }), "Dec\u00a08, 7:55\u00a0PM");
    assert.equal(formatRelative("2026-11-30", now, { ...person, language: "en-US" }), "Nov\u00a030");
  }
  assert.equal(formatRelative("2026-12-06", now, utc), "2 days ago");
  // Unreadable and missing.
  for (const value of ["", "2026-02-30", "2026-11-30T24:00:00Z", "not a time", null, undefined]) {
    assert.equal(formatRelative(value, now, utc), "Time not available", String(value));
  }
  assert.equal(formatRelative(new Date(Number.NaN), now, utc), "Time not available");
  // Within a week it is a distance in the person's calendar, in their language.
  assert.equal(formatRelative("2026-12-08T18:00:00Z", now, tokyo), "2 hours ago");
  assert.equal(formatRelative("2026-12-08T10:00:00Z", now, { language: "en-US", zone: "Asia/Tokyo" }), "yesterday");
  assert.equal(formatRelative("2026-12-08T10:00:00Z", now, los), "10 hours ago");
  // A time still to come keeps its countdown phrase, in the person's language.
  assert.equal(formatRelative("2026-12-08T22:00:00Z", now, utc), "in 2 hours");
  assert.equal(formatRelative("2026-12-08T22:00:00Z", now, { language: "de-DE", zone: "Europe/Berlin" }), "in 2 Stunden");
  assert.equal(formatRelative("2026-12-08T20:20:00Z", now, { language: "de-DE", zone: "UTC" }), "in 20 Minuten");
});

// Risk: the hover over a recorded time lost its weekday, seconds and zone name.
test("the hover of an instant gives the full date, the clock with seconds and the zone's short name", () => {
  const at = Date.parse("2026-11-30T03:04:05Z");
  const N = "\u00a0";
  assert.equal(personInstantTitle(at, "America/Los_Angeles", "en-US"), `Sun, Nov${N}29,${N}2026, 7:04:05${N}PM${N}PST`);
  assert.equal(personInstantTitle(at, "UTC", "en-US"), `Mon, Nov${N}30,${N}2026, 3:04:05${N}AM${N}UTC`);
  assert.equal(personInstantTitle(at, -480, "en-US"), `Sun, Nov${N}29,${N}2026, 7:04:05${N}PM${N}UTC-8`);
  assert.equal(personInstantTitle(at, 330, "en-US"), `Mon, Nov${N}30,${N}2026, 8:34:05${N}AM${N}UTC+5:30`);
  assert.equal(personInstantTitle(at, 0, "en-GB"), `Mon, 30${N}Nov${N}2026, 3:04:05${N}UTC`);
  assert.equal(personInstantTitle(at, 99_999, "en-US"), `Mon, Nov${N}30,${N}2026, 3:04:05${N}AM${N}UTC`);
  // The weekday, the date and the clock with its zone are the only places the title may wrap.
  for (const zone of ["America/Los_Angeles", -480, 330]) assert.equal(personInstantTitle(at, zone, "en-US").split(" ").length, 3, String(zone));
  assert.equal(personInstantTitle(at, "Not/AZone", "en-US"), "Time not available");
});
