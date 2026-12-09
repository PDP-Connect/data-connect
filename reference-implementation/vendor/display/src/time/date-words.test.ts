// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as dateWords from "./date-words.ts";
import * as relativeWords from "./relative-time.ts";
import {
  formatReadDate, formatReadDateTime, formatReadDayHeading, formatReadTime,
  isCalendarDay, isCivilDateTime, isValidPersonZone, personDate, personDateTime, personDateWithYear,
  personDateSettings, personDayDistance, personDayHeading, personInstant, personLanguage, personOffset, personTime,
  personTimeZone, readStoredTime, reportedPersonClock, reportedPersonOffset, TIME_NOT_AVAILABLE, zoneOfClock,
  type PersonTimeValue,
} from "./date-words.ts";
import { formatReadRelativeTime, relativeTime } from "./relative-time.ts";

const now = Date.parse("2027-01-01T03:00:00Z");

test("date and date-with-time use the person's year boundary, not the server's", () => {
  const at = "2026-12-01T15:00:00Z";
  assert.equal(personDate(at, "UTC", "en-US", now), "Dec 1, 2026");
  assert.equal(personDate(at, "America/Chicago", "en-US", now), "Dec 1");
  assert.equal(personTime(at, "America/Chicago", "en-US"), "9:00 AM");
  assert.equal(personDateTime("2026-12-01", "America/Chicago", "en-US", now), "Dec 1");
});

test("bad or absent inputs never become a guessed date", () => {
  for (const at of [undefined, null, "", "not a date", "2026-02-30", "2026-02-30T12:20:00", Infinity]) {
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
  for (const zone of ["Not/A_Zone"]) {
    assert.equal(personDate(at, zone, "en-US", now), TIME_NOT_AVAILABLE);
    assert.equal(personDateTime(at, zone, "en-US", now), TIME_NOT_AVAILABLE);
  }
});

test("a readable written date survives a bad zone, a bad reference clock and padding", () => {
  const wall = "2026-03-08T12:20:00";
  for (const zone of ["Not/A_Zone"]) {
    for (const reference of [now, NaN]) {
      assert.equal(personDate(wall, zone, "en-US", reference), "Mar 8, 2026");
      assert.equal(personDateTime(wall, zone, "en-US", reference), "Mar 8, 2026, 12:20 PM");
      assert.equal(personDate("2026-03-08", zone, "en-US", reference), "Mar 8, 2026");
      assert.equal(personDateTime("2026-03-08", zone, "en-US", reference), "Mar 8, 2026");
    }
  }
  assert.equal(personTime(wall, "Not/A_Zone", "en-US"), "12:20 PM");
});

test("a numeric zone ends at UTC−12 and UTC+14", () => {
  const at = "2026-03-08T12:20:00Z";
  assert.equal(personDateTime(at, -720, "en-US", now), "Mar 8, 12:20 AM");
  assert.equal(personDateTime(at, 840, "en-US", now), "Mar 9, 2026, 2:20 AM");
  for (const zone of [-800, -721, 841, NaN, Infinity]) {
    assert.equal(isValidPersonZone(zone), false);
    assert.equal(personDateTime(at, zone, "en-US", now), "Mar 8, 2026, 12:20 PM");
    assert.equal(personDateTime("2026-03-08", zone, "en-US", now), "Mar 8, 2026");
  }
});

test("the reader keeps day keys and written clocks separate from instants", () => {
  const day = "2026-03-08";
  const dayMs = Date.UTC(2026, 2, 8);
  assert.deepEqual(readStoredTime("  " + day + " "), { kind: "calendar-day", day, dayMs });
  assert.equal(isCalendarDay(" " + day + " "), true);
  assert.equal(isCalendarDay("2026-02-30"), false);
  assert.equal(personInstant(day), dayMs);
  assert.deepEqual(readStoredTime(day + " 01:30:00.123456"), { kind: "wall-time", day, dayMs, wallMs: dayMs + 5_400_123 });
  assert.equal(isCivilDateTime(day + "T01:30"), true);
  assert.equal(isCivilDateTime(day + "T24:00"), false);
  assert.equal(personInstant(day + "T01:30"), null);
  assert.deepEqual(readStoredTime(day + "t01:30:00.1-0800"), { kind: "instant", ms: dayMs + 34_200_100 });
  assert.equal(personInstant(day + "t01:30:00.1-0800"), dayMs + 34_200_100);
  assert.deepEqual(readStoredTime(day + "T01:30:00+00:60"), { kind: "unreadable" });
  assert.deepEqual(readStoredTime(day + "T01:30:00-24:00"), { kind: "unreadable" });
  assert.deepEqual(readStoredTime(day + "T01:30:60Z"), { kind: "unreadable" });
  assert.equal(personDayDistance(" " + day + " ", dayMs, dayMs + 8 * 3_600_000, "America/Los_Angeles"), 0);
  assert.ok(Number.isNaN(personDayDistance("2026-02-30", dayMs, dayMs, "UTC")));
});

const zones = ["America/Los_Angeles", "Asia/Tokyo"] as const;
// Los Angeles jumps from 01:59:59 to 03:00:00 on March 8. Tokyo's clock keeps running.
const clocks = [Date.UTC(2026, 2, 8, 9, 59, 30), Date.UTC(2026, 2, 8, 10, 1, 30)] as const;
const language = "en-US";
const unavailable = "Time not available";

type Words = {
  date: string;
  time: string;
  dateTime: string;
  forced: string;
  heading: string;
  relative: readonly [before: string, after: string];
};

const unreadable: Words = {
  date: unavailable, time: unavailable, dateTime: unavailable, forced: unavailable, heading: unavailable,
  relative: [unavailable, unavailable],
};
const calendar: Words = {
  date: "Mar 8", time: "", dateTime: "Mar 8", forced: "Mar 8, 2026", heading: "Sunday, March 8",
  relative: ["today", "today"],
};
function clockWords(date: string, time: string, relative: Words["relative"]): Words {
  return { ...unreadable, date, time, relative, dateTime: `${date}, ${time}` };
}
const wall = clockWords("Mar 8", "2:30 AM", ["Mar 8, 2:30 AM", "Mar 8, 2:30 AM"]);
const beforeSwitchLA = clockWords("Mar 8", "1:58 AM", ["1 minute ago", "3 minutes ago"]);
const beforeSwitchTokyo = clockWords("Mar 8", "6:58 PM", ["1 minute ago", "3 minutes ago"]);
const afterSwitchLA = clockWords("Mar 8", "3:00 AM", ["Mar 8", "1 minute ago"]);
const afterSwitchTokyo = clockWords("Mar 8", "7:00 PM", ["Mar 8", "1 minute ago"]);
const priorDayLA = clockWords("Mar 7", "11:30 PM", ["yesterday", "yesterday"]);
const priorDayTokyo = clockWords("Mar 8", "4:30 PM", ["2 hours ago", "2 hours ago"]);

const readable = [
  ["calendar day", "2026-03-08", calendar, calendar],
  ["wall time in the skipped LA hour", "2026-03-08T02:30:00", wall, wall],
  ["Z instant before the change", "2026-03-08T09:58:00Z", beforeSwitchLA, beforeSwitchTokyo],
  ["offset instant before midnight in LA", "2026-03-07T23:30:00-08:00", priorDayLA, priorDayTokyo],
  ["offset instant after the change", "2026-03-08T03:00:00-07:00", afterSwitchLA, afterSwitchTokyo],
  ["numeric instant after the change", Date.UTC(2026, 2, 8, 10), afterSwitchLA, afterSwitchTokyo],
  ["padded calendar day", " 2026-03-08 ", calendar, calendar],
  ["padded wall time", " 2026-03-08 02:30:00 ", wall, wall],
  ["padded instant", " 2026-03-08T09:58:00Z ", beforeSwitchLA, beforeSwitchTokyo],
] as const;

const rejected = [
  ["bad calendar day", "2026-02-30"],
  ["bad wall day", "2026-02-30T12:20:00"],
  ["bad Z day", "2026-02-30T12:20:00Z"],
  ["bad offset day", "2026-02-30T12:20:00-08:00"],
  ["bad wall hour", "2026-03-08T25:20:00"],
  ["bad Z hour", "2026-03-08T25:20:00Z"],
  ["bad offset hour", "2026-03-08T25:20:00-08:00"],
  ["wall hour 24", "2026-03-08T24:00:00"],
  ["Z hour 24", "2026-03-08T24:00:00Z"],
  ["offset hour 24", "2026-03-08T24:00:00-08:00"],
  ["empty", ""],
  ["missing", undefined],
  ["null", null],
] as const;

const inputs = [
  ...readable,
  ...rejected.map(([label, at]) => [label, at, unreadable, unreadable] as const),
];

for (const [label, at, losAngeles, tokyo] of inputs) {
  for (const [zone, words] of [[zones[0], losAngeles], [zones[1], tokyo]] as const) {
    for (const [side, now] of [[0, clocks[0]], [1, clocks[1]]] as const) {
      test(`date words: ${label} in ${zone} ${side === 0 ? "before" : "after"} the clock change`, () => {
        const storedDay = at as PersonTimeValue & string; // Exercise the day-only entry points on runtime data as well.
        const read = readStoredTime(at);
        const writers = {
          personDate: [personDate(at, zone, language, now), words.date],
          personTime: [personTime(at, zone, language), words.time],
          personDateTime: [personDateTime(at, zone, language, now), words.dateTime],
          personDateWithYear: [personDateWithYear(storedDay, language, true), words.forced],
          personDayHeading: [personDayHeading(storedDay, language, "2026"), words.heading],
          relativeTime: [relativeTime(at, { now, zone, language }), words.relative[side]],
          formatReadRelativeTime: [formatReadRelativeTime(read, { now, zone, language }), words.relative[side]],
          formatReadDate: [formatReadDate(read, zone, language, now), words.date],
          formatReadTime: [formatReadTime(read, zone, language), words.time],
          formatReadDateTime: [formatReadDateTime(read, zone, language, now), words.dateTime],
          formatReadDayHeading: [formatReadDayHeading(read, language, "2026"), words.heading],
        } as const;
        // This is the complete runtime export inventory. A new export needs a handwritten case
        // unless it is explicitly identified as parsing, calendar math or a constant.
        assert.deepEqual([...Object.keys(dateWords), ...Object.keys(relativeWords)].sort(), [
          ...Object.keys(writers), "relativeDayWord", "TIME_NOT_AVAILABLE", "readStoredTime", "dayOfReadTime",
          "fixedOffsetOrUtc", "isCalendarDay", "isCivilDateTime", "isValidPersonZone", "personInstant",
          "personDayDistance", "personDayWindow", "readTimeDayDistance", "storedTimeSortKey",
          // The hover of an instant only (no readable kind but an instant has one); its cases are in timestamp.test.ts.
          "personInstantTitle",
          // Constants: the two cookie names and the language used when none can be read.
          "DAY_COOKIE", "TIME_ZONE_COOKIE", "DEFAULT_LANGUAGE",
          // Readers of the browser's cookies and Accept-Language; their handwritten cases are in the test below.
          "personTimeZone", "reportedPersonOffset", "reportedPersonClock", "personOffset", "zoneOfClock",
          "personLanguage", "personDateSettings",
        ].sort());
        for (const [writer, [actual, expected]] of Object.entries(writers)) assert.equal(actual, expected, writer);
      });
    }
  }
}

test("the browser's zone, offset and language are read as reported, and nothing unreadable becomes a guess", () => {
  // A named zone: only one the runtime knows, written the runtime's way.
  assert.equal(personTimeZone("America/Chicago"), "America/Chicago");
  assert.equal(personTimeZone("america/chicago"), "America/Chicago");
  assert.equal(personTimeZone("Etc/GMT+5"), "Etc/GMT+5");
  for (const zone of [undefined, "", "Not/AZone", "bad zone!", "A".repeat(129)]) assert.equal(personTimeZone(zone), undefined, String(zone));

  // A reported offset, in minutes east of UTC, from UTC−12 to UTC+14.
  assert.equal(reportedPersonOffset("-300"), -300);
  assert.equal(reportedPersonOffset("0"), 0);
  assert.equal(reportedPersonOffset("840"), 840);
  assert.equal(reportedPersonOffset("-720"), -720);
  for (const offset of [undefined, "", " ", "abc", "841", "-721", "1.5"]) assert.equal(reportedPersonOffset(offset), null, String(offset));

  // The clock is the named zone when there is one; an offset alone stands in for it.
  assert.equal(reportedPersonClock(), null);
  assert.equal(reportedPersonClock("abc", "bad zone!"), null);
  assert.deepEqual(reportedPersonClock("-300"), { offset: -300 });
  assert.deepEqual(reportedPersonClock(undefined, "Asia/Tokyo"), { offset: 0, timeZone: "Asia/Tokyo" });
  assert.deepEqual(reportedPersonClock("540", "Asia/Tokyo"), { offset: 540, timeZone: "Asia/Tokyo" });
  assert.equal(zoneOfClock({ offset: -300 }), -300);
  assert.equal(zoneOfClock({ offset: 0, timeZone: "Asia/Tokyo" }), "Asia/Tokyo");

  // With no readable offset, the server's own; an offset out of range is UTC.
  assert.equal(personOffset("60", 0), 60);
  assert.equal(personOffset(undefined, -300), -300);
  assert.equal(personOffset("", 330), 330);
  assert.equal(personOffset("abc", 120), 120);
  assert.equal(personOffset("2000", 0), 0);

  // The first language this runtime can write, by the header's own weights; en-US when there is none.
  assert.equal(personLanguage("fr-CA,fr;q=0.9"), "fr-CA");
  assert.equal(personLanguage("de;q=0.5, ja"), "ja");
  assert.equal(personLanguage("en-gb"), "en-GB");
  assert.equal(personLanguage("x-!!,de"), "de");
  for (const header of [null, undefined, "", "*", "de;q=0", "a".repeat(401)]) assert.equal(personLanguage(header), "en-US", String(header).slice(0, 20));

  // One request's settings: its language, and the named zone over the offset.
  assert.deepEqual(personDateSettings("ja", "540", "Asia/Tokyo"), { language: "ja", zone: "Asia/Tokyo" });
  assert.deepEqual(personDateSettings(null, "-300", undefined), { language: "en-US", zone: -300 });
  assert.deepEqual(personDateSettings("fr-CA", undefined, "Europe/Paris"), { language: "fr-CA", zone: "Europe/Paris" });
});

test("day words use the right case and language", () => {
  for (const [delta, word, heading] of [
    [-1, "yesterday", "Yesterday"], [0, "today", "Today"], [1, "tomorrow", "Tomorrow"],
  ] as const) {
    assert.equal(relativeWords.relativeDayWord(delta, "en-US"), word);
    assert.equal(relativeWords.relativeDayWord(delta, "en-US", true), heading);
  }
  assert.equal(relativeWords.relativeDayWord(-1, "de-DE", true), "Gestern");
});

test("relative words across midnight and using the UTC fallback", () => {
  const now = Date.parse("2026-03-08T08:05:00Z");
  for (const [zone, at, words] of [
    ["America/Los_Angeles", "2026-03-08T07:55:00Z", "10 minutes ago"],
    ["America/Los_Angeles", "2026-03-08T08:15:00Z", "Mar 8"],
    [-800, "2026-03-08T01:00:00Z", "7 hours ago"],
    [841, "2026-03-08T01:00:00Z", "7 hours ago"],
  ] as const) {
    const options = { now, zone, language };
    assert.equal(relativeTime(at, options), words);
    assert.equal(formatReadRelativeTime(readStoredTime(at), options), words);
  }
});
