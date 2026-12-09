// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { clockLabel, dayLabel, historyTime, personHistoryTime, sentenceDayLabel, startedAgo } from "./day-cut.ts";

const zoneCases = [
  ["America/Los_Angeles", "23:30", "11:30 PM", "Yesterday", "yesterday", "01:58", "03:00"],
  ["Asia/Tokyo", "16:30", "4:30 PM", "Today", "today", "18:58", "19:00"],
] as const;
const clocks = ["2026-03-08T09:59:30Z", "2026-03-08T10:01:30Z"] as const;

for (const [zone, previousClock, previousTime, previousHeading, previousDay, beforeClock, afterClock] of zoneCases) {
  for (const [clock, beforeRelative, afterRelative] of [
    [clocks[0], "1 minute ago", "Just now"],
    [clocks[1], "3 minutes ago", "1 minute ago"],
  ] as const) test(`R20a console date words in ${zone} at ${clock}`, () => {
    const now = Date.parse(clock);
    const language = "en-US";
    const unavailable = "Time not available";
    const rejected = [unavailable, unavailable, unavailable, unavailable, unavailable, unavailable];
    const missing = [unavailable, "", "", unavailable, unavailable, unavailable];
    const day = ["", "", "", "Today", "today", "Mar 8"];
    const wall = ["02:30", "02:30", "2:30 AM", "Today", "today", "Mar 8, 2:30 AM"];
    // dayLabel takes a day key and falls back for older instants and wall times.
    const before = [beforeClock, beforeRelative, beforeRelative, "Today", "today", beforeRelative];
    const after = [afterClock, afterRelative, afterRelative, "Today", "today",
      clock === clocks[0] ? "a few seconds ago" : "1 minute ago"];
    const cases = [
      ["2026-03-08", day],
      [" 2026-03-08 ", day],
      ["2026-03-08T02:30:00", wall],
      [" 2026-03-08 02:30:00 ", wall],
      ["2026-03-07T23:30:00-08:00", [previousClock, previousClock, previousTime, previousHeading, previousDay, "2 hours ago"]],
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
        clockLabel: clockLabel(at, zone),
        historyTime: historyTime(at, zone, now),
        personHistoryTime: personHistoryTime(at, zone, language, now),
        dayLabel: dayLabel(at, zone, language, now),
        sentenceDayLabel: sentenceDayLabel(at, zone, language, now),
        startedAgo: startedAgo(at, now),
      };
      assert.deepEqual(Object.values(actual), words, `value ${JSON.stringify(raw)}; writers ${Object.keys(actual).join(", ")}`);
    }
  });
}
