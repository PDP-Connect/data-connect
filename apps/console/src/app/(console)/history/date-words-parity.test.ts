// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import * as history from "./day-cut.ts";

// One clock style everywhere: en-US is 12-hour via Intl, for clockLabel too.
const zoneCases = [
  ["America/Los_Angeles", "11:30\u00a0PM", "11:30\u00a0PM", "Yesterday", "yesterday", "1:58\u00a0AM", "3:00\u00a0AM"],
  ["Asia/Tokyo", "4:30\u00a0PM", "4:30\u00a0PM", "Today", "today", "6:58\u00a0PM", "7:00\u00a0PM"],
] as const;
const clocks = ["2026-03-08T09:59:30Z", "2026-03-08T10:01:30Z"] as const;

for (const [zone, previousClock, previousTime, previousHeading, previousDay, beforeClock, afterClock] of zoneCases) {
  for (const [clock, beforeRelative, afterRelative] of [
    [clocks[0], "1 minute ago", "Mar\u00a08"],
    [clocks[1], "3 minutes ago", "1 minute ago"],
  ] as const) test(`R20a console date words in ${zone} at ${clock}`, () => {
    const now = Date.parse(clock);
    const language = "en-US";
    const unavailable = "Time not available";
    const rejected = [unavailable, unavailable, unavailable, unavailable, unavailable, unavailable, unavailable, unavailable, unavailable];
    const missing = [unavailable, "", unavailable, unavailable, unavailable, unavailable, unavailable, unavailable, unavailable];
    const day = ["", "", "Today", "today", "Mar\u00a08", "Mar\u00a08", "Mar\u00a08,\u00a02026", "Sunday, March\u00a08", ""];
    const wall = ["2:30\u00a0AM", "Mar\u00a08, 2:30\u00a0AM", "Today", "today", "Mar\u00a08", "Mar\u00a08, 2:30\u00a0AM", unavailable, unavailable, "2:30\u00a0AM"];
    // dayLabel takes a day key and falls back for older instants and wall times.
    const isLosAngeles = zone === "America/Los_Angeles";
    const before = [beforeClock, beforeRelative, "Today", "today", "Mar\u00a08",
      isLosAngeles ? "Mar\u00a08, 1:58\u00a0AM" : "Mar\u00a08, 6:58\u00a0PM", unavailable, unavailable, isLosAngeles ? "1:58\u00a0AM" : "6:58\u00a0PM"];
    const after = [afterClock, afterRelative, "Today", "today", "Mar\u00a08",
      isLosAngeles ? "Mar\u00a08, 3:00\u00a0AM" : "Mar\u00a08, 7:00\u00a0PM", unavailable, unavailable, isLosAngeles ? "3:00\u00a0AM" : "7:00\u00a0PM"];
    const previousDate = isLosAngeles ? "Mar\u00a07" : "Mar\u00a08";
    const previous = [previousClock, isLosAngeles ? "yesterday" : "2 hours ago", previousHeading, previousDay,
      previousDate, `${previousDate}, ${previousTime}`, unavailable, unavailable, previousTime];
    const cases = [
      ["2026-03-08", day],
      [" 2026-03-08 ", day],
      ["2026-03-08T02:30:00", wall],
      [" 2026-03-08 02:30:00 ", wall],
      ["2026-03-07T23:30:00-08:00", previous],
      ["2026-03-08T09:58:00Z", before],
      [" 2026-03-08T09:58:00Z ", before],
      ["2026-03-08T03:00:00-07:00", after],
      ["2026-02-30", rejected],
      ["2026-02-30T12:20:00", rejected],
      ["2026-02-30T12:20:00Z", rejected],
      ["2026-02-30T12:20:00-08:00", rejected],
      ["2026-03-08T25:20:00", rejected],
      ["2026-03-08T25:20:00Z", rejected],
      ["2026-03-08T25:20:00-08:00", rejected],
      ["2026-03-08T24:00:00", rejected],
      ["2026-03-08T24:00:00Z", rejected],
      ["2026-03-08T24:00:00-08:00", rejected],
      ["", missing],
      [null, missing],
      [undefined, missing],
    ] as const;
    for (const [raw, words] of cases) {
      const at = raw as string; // Check absent runtime inputs for the string-only writers too.
      const actual = {
        clockLabel: history.clockLabel(at, zone, language),
        personHistoryTime: history.personHistoryTime(at, zone, language, now),
        dayLabel: history.dayLabel(at, zone, language, now),
        sentenceDayLabel: history.sentenceDayLabel(at, zone, language, now),
        personDate: history.personDate(at, zone, language, now),
        personDateTime: history.personDateTime(at, zone, language, now),
        personDateWithYear: history.personDateWithYear(at, language, true),
        personDayHeading: history.personDayHeading(at, language, "2026"),
        personTime: history.personTime(at, zone, language),
      };
      // Every export belongs to this matrix, the day-word cases below, or the explicit nonwriter list.
      assert.deepEqual(Object.keys(history).sort(), [
        ...Object.keys(actual), "relativeDayWord", "isTimeZoneName",
        "DAY_COOKIE", "TIME_ZONE_COOKIE", "DEFAULT_LANGUAGE", "personTimeZone", "personOffsetAt",
        "reportedPersonOffset", "reportedPersonClock", "personOffset", "personDay", "zoneOfClock",
        "zoneName", "historyQueryZone", "historyRange", "visibleDays", "historyDayCount", "historyHref",
        "personLanguage", "personDateSettings", "dayAtTime",
      ].sort());
      assert.deepEqual(Object.values(actual), words, `value ${JSON.stringify(raw)}; writers ${Object.keys(actual).join(", ")}`);
    }
  });
}

test("the console uses shared day words in both cases", () => {
  for (const [day, sentence, heading] of [
    [-1, "yesterday", "Yesterday"], [0, "today", "Today"], [1, "tomorrow", "Tomorrow"],
  ] as const) {
    assert.equal(history.relativeDayWord(day, "en-US"), sentence);
    assert.equal(history.relativeDayWord(day, "en-US", true), heading);
  }
});
