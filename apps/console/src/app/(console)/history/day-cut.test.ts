// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { dayLabel, historyDayCount, historyHref, personDate, personDateSettings, personDateTime, personDay, personDayHeading, personLanguage, personOffset, personTime, sentenceDayLabel } from "./day-cut.ts";
import * as history from "./day-cut.ts";
import { personDayWindow } from "@pdpp/display/date-words";
test("the person's cookie overrides the server; missing and invalid cookies use the server", () => {
  assert.equal(personOffset("120", -360), 120);
  for (const value of [undefined,"","bad"]) { assert.equal(personOffset(value, -360),-360); }
  assert.equal(personOffset("-720", -360), -720);
  assert.equal(personOffset("840", -360), 840);
  assert.equal(personDay("2026-11-24T23:30:00Z",120),"2026-11-25");
  assert.equal(personDay("2026-11-24T23:30:00Z",-360),"2026-11-24");
});
test("history treats an out-of-range viewer offset as unknown and uses UTC", () => {
  const now = Date.parse("2026-03-08T00:05:00Z");
  for (const zone of [-800, -721, 841]) {
    assert.equal(history.reportedPersonClock(String(zone)), null);
    assert.equal(personOffset(String(zone), -360), 0);
    assert.deepEqual(personDateSettings("en-US", String(zone), undefined), { language: "en-US", zone: 0 });
    assert.deepEqual(history.historyRange(zone, now), { first: "1970-01-01", last: "2026-03-08", offset: 0 });
    assert.equal(personDay(now, zone), "2026-03-08");
  }
});
test("history day keys and half-open query bounds follow clock changes and fixed offsets", () => {
  for (const [at, zone, day, start, end] of [
    ["2026-03-08T04:30:00Z", "America/New_York", "2026-03-07", "2026-03-07T05:00:00Z", "2026-03-08T05:00:00Z"],
    ["2026-03-08T16:00:00Z", "America/New_York", "2026-03-08", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
    ["2026-11-01T07:30:00Z", "America/Los_Angeles", "2026-11-01", "2026-11-01T07:00:00Z", "2026-11-02T08:00:00Z"],
    ["2026-11-01T19:00:00Z", 330, "2026-11-02", "2026-11-01T18:30:00Z", "2026-11-02T18:30:00Z"],
  ] as const) {
    const window = personDayWindow(at, zone);
    assert.equal(window?.day, day);
    assert.deepEqual(window.bounds(), [Date.parse(start), Date.parse(end)]);
  }
});
test("day paging validates URL input and filters reset the day count", () => {
  assert.equal(historyDayCount("14"),14); assert.equal(historyDayCount("bad"),7);
  assert.equal(historyHref("/sync-history", { days: "14", connection_id: "mail" }, { days: undefined, only_problems: "true" }), "/sync-history?connection_id=mail&only_problems=true");
});

test("Activity history uses the local date, preserves written clocks and follows the negotiated language", () => {
  const { personHistoryTime } = history;
  assert.equal(typeof personHistoryTime, "function");
  const january = "2026-01-15T05:30:00Z";
  const july = Date.parse("2026-07-15T12:00:00Z");
  assert.equal(personHistoryTime(january, "America/New_York", "en-US", july), "Jan\u00a015");
  assert.equal(personHistoryTime(january, "America/New_York", "de-DE", july), "15.\u00a0Jan.");
  assert.equal(personHistoryTime(january, -240, "en-US", july), "Jan\u00a015");
  assert.equal(personHistoryTime(january, "America/New_York", "de-DE", Date.parse(january) + 120_000), "vor 2 Minuten");
  assert.equal(personHistoryTime(" 2026-01-15 ", "America/New_York", "en-US", july), "");
  assert.equal(personHistoryTime("2026-01-15T05:30:00", "America/New_York", "en-US", july), "Jan\u00a015, 5:30\u00a0AM");
  assert.equal(personHistoryTime("2026-02-30T05:30:00Z", "America/New_York", "en-US", july), "Time not available");
  // Intl's own en-GB clock has no leading zero.
  assert.equal(history.clockLabel("2026-01-15T05:30:00Z", -300, "en-GB"), "0:30");
  assert.equal(history.clockLabel("2026-01-15T05:30:00", -300, "en-GB"), "5:30");
  // One clock, the person's own: en-US reads 12-hour where en-GB reads 24-hour.
  assert.match(history.clockLabel("2026-01-15T18:42:00Z", 0, "en-US"), /6:42\sPM/);
  assert.equal(history.clockLabel("2026-01-15T18:42:00Z", 0, "en-GB"), "18:42");
});


test("history crosses midnight in minutes and writes a date for future and week-old times", () => {
  const now = Date.parse("2026-03-08T08:05:00Z");
  const zone = "America/Los_Angeles";
  for (const [at, words] of [
    ["2026-03-08T07:55:00Z", "10 minutes ago"],
    ["2026-03-08T08:15:00Z", "Mar\u00a08"],
    ["2026-03-01T08:05:00Z", "Mar\u00a01"],
  ] as const) {
    assert.equal(history.personHistoryTime(at, zone, "en-US", now), words);
  }
});
// One clock for every case: 7 December 2026, noon UTC. 5 September 2026 13:00 UTC is this year; the same day in 2025 is not.
const NOW = Date.UTC(2026, 11, 7, 12);
const THIS_YEAR = Date.UTC(2026, 8, 5, 13, 0);
const LAST_YEAR = Date.UTC(2025, 8, 5, 13, 0);

test("the language is the browser's: the first one Accept-Language names that this runtime writes, else en-US", () => {
  assert.equal(personLanguage("de-DE,de;q=0.9,en;q=0.8"), "de-DE");
  assert.equal(personLanguage("en;q=0.4, fr;q=0.9"), "fr");
  assert.equal(personLanguage("en-gb"), "en-GB");
  assert.equal(personLanguage("not a language;q=1, fr;q=0.5"), "fr");
  for (const value of [undefined, null, "", "*", "zz", "x".repeat(500)]) assert.equal(personLanguage(value), "en-US");
});

const CASES = [
  // [language, this year, another year, with time (this year), with time (another year), time, day heading, heading in another year]
  ["en-US", "Sep\u00a05", "Sep\u00a05,\u00a02025", "Sep\u00a05, 1:00\u00a0PM", "Sep\u00a05,\u00a02025, 1:00\u00a0PM", "1:00\u00a0PM", "Sunday, December\u00a06", "Sunday, December\u00a07,\u00a02025"],
  ["en-GB", "5\u00a0Sept", "5\u00a0Sept\u00a02025", "5\u00a0Sept, 13:00", "5\u00a0Sept\u00a02025, 13:00", "13:00", "Sunday 6\u00a0December", "Sunday, 7\u00a0December\u00a02025"],
  ["de-DE", "5.\u00a0Sept.", "5.\u00a0Sept.\u00a02025", "5.\u00a0Sept., 13:00", "5.\u00a0Sept.\u00a02025, 13:00", "13:00", "Sonntag, 6.\u00a0Dezember", "Sonntag, 7.\u00a0Dezember\u00a02025"],
] as const;
for (const [language, date, dateOther, withTime, withTimeOther, time, heading, headingOther] of CASES) {
  test(`one helper writes every date in ${language}: the year only when it is not the current one`, () => {
    assert.equal(personDate(THIS_YEAR, "UTC", language, NOW), date);
    assert.equal(personDate(LAST_YEAR, "UTC", language, NOW), dateOther);
    assert.equal(personDateTime(THIS_YEAR, "UTC", language, NOW), withTime);
    assert.equal(personDateTime(LAST_YEAR, "UTC", language, NOW), withTimeOther);
    assert.equal(personTime(THIS_YEAR, "UTC", language), time);
    assert.equal(personDayHeading("2026-12-06", language, "2026"), heading);
    assert.equal(personDayHeading("2025-12-07", language, "2026"), headingOther);
    // Past absolute dates use a heading or a sentence form as appropriate.
    assert.equal(dayLabel("2026-12-05", 0, language, NOW), personDayHeading("2026-12-05", language, "2026"));
    assert.equal(dayLabel("2025-12-07", 0, language, NOW), headingOther);
    assert.equal(sentenceDayLabel("2026-09-05", 0, language, NOW), date);
  });
}

for (const [language, today, yesterday, todayTitle, yesterdayTitle] of [
  ["en-US", "today", "yesterday", "Today", "Yesterday"],
  ["en-GB", "today", "yesterday", "Today", "Yesterday"],
  ["de-DE", "heute", "gestern", "Heute", "Gestern"],
  ["fr-FR", "aujourd’hui", "hier", "Aujourd’hui", "Hier"],
] as const) {
  test(`history names nearby days in ${language} in headings and sentences`, () => {
    assert.equal(dayLabel("2026-12-07", 0, language, NOW), todayTitle);
    assert.equal(dayLabel("2026-12-06", 0, language, NOW), yesterdayTitle);
    assert.equal(sentenceDayLabel("2026-12-07", 0, language, NOW), today);
    assert.equal(sentenceDayLabel("2026-12-06", 0, language, NOW), yesterday);
  });
}

test("a date is the day it was for the person: the zone moves the day and the time, and the year follows the zone", () => {
  assert.equal(personDate("2026-11-26T01:12:00Z", -360, "en-US", NOW), "Nov\u00a025");
  assert.equal(personDate("2026-11-25T23:12:00Z", 120, "en-US", NOW), "Nov\u00a026");
  assert.equal(personDateTime(Date.UTC(2026, 11, 7, 3, 30), "America/Los_Angeles", "en-US", NOW), "Dec\u00a06, 7:30\u00a0PM");
  assert.equal(personDateTime(Date.UTC(2026, 11, 7, 3, 30), -480, "en-US", NOW), "Dec\u00a06, 7:30\u00a0PM");
  // New Year's Eve in Los Angeles is already next year in UTC: the year is the person's.
  assert.equal(personDate("2027-01-01T03:00:00Z", "America/Los_Angeles", "en-US", Date.UTC(2026, 11, 31, 12)), "Dec\u00a031");
  // A date with no time of day is a calendar day: no zone moves it, and it has no time to write.
  assert.equal(personDate("2026-09-05", "Pacific/Auckland", "en-GB", NOW), "5\u00a0Sept");
  assert.equal(personDateTime("2026-09-05", "Pacific/Auckland", "en-GB", NOW), "5\u00a0Sept");
  assert.equal(personTime("2026-09-05", "Pacific/Auckland", "en-GB"), "");
  assert.equal(personDay(" 2026-09-05 ", "Pacific/Auckland"), "2026-09-05");
  assert.equal(personDay("2026-02-30", "Pacific/Auckland"), "");
  assert.equal(dayLabel(" 2026-12-07 ", 0, "en-US", NOW), "Today");
});

test("one request writes every date from the same two inputs: Accept-Language, and the zone cookies the day cut reads", () => {
  assert.deepEqual(personDateSettings("de-DE,de;q=0.9", "-300", "America/New_York"), { language: "de-DE", zone: "America/New_York" });
  assert.deepEqual(personDateSettings("en-GB", "120", undefined), { language: "en-GB", zone: 120 });
  assert.deepEqual(personDateSettings(null, undefined, undefined).language, "en-US");
});
