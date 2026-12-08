// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { personDate, personDateTime, personDateWithYear, personDayHeading, personTime } from "@pdpp/display/date-words";
import {
  personDate as historyDate,
  personDateTime as historyDateTime,
  personTime as historyTime,
  personDay,
  personDateWithYear as historyDateWithYear,
  personDayHeading as historyDayHeading,
} from "./day-cut.ts";

test("moving to shared date words preserves the accepted console output across languages and zones", () => {
  const now = Date.parse("2027-01-01T01:00:00Z");
  const samples = [
    "2026-12-01",
    " 2026-12-01 ",
    "2026-03-08T02:15:00",
    "2026-02-30T12:20:00Z",
    "2026-03-08T24:00:00-08:00",
    "2026-12-31T23:59:00Z",
    "2027-01-01T00:00:00Z",
    "2026-03-08T06:59:00Z",
    "2026-03-08T07:01:00Z",
    Date.parse("2026-11-01T05:30:00Z"),
    Date.parse("2026-11-01T06:30:00Z"),
  ];
  for (const language of ["en-US", "en-GB", "de-DE", "ja-JP"]) {
    for (const zone of ["UTC", "America/New_York", "Asia/Tokyo", -300, 330]) {
      for (const at of samples) {
        assert.deepEqual(
          [personDate(at, zone, language, now), personTime(at, zone, language), personDateTime(at, zone, language, now)],
          [historyDate(at, zone, language, now), historyTime(at, zone, language), historyDateTime(at, zone, language, now)],
          JSON.stringify({ at, language, zone }),
        );
        const day = personDay(at, zone);
        if (!day) {
          assert.equal(personDate(at, zone, language, now), "Time not available");
          continue;
        }
        const currentYear = personDay(now, zone).slice(0, 4);
        const noon = Date.parse(day + "T12:00:00Z");
        const year = day.slice(0, 4) === currentYear ? undefined : "numeric";
        const legacyHeading = new Intl.DateTimeFormat(language, {
          timeZone: "UTC", day: "numeric", month: "long", weekday: "long", year,
        }).format(noon);
        assert.equal(personDayHeading(day, language, currentYear), legacyHeading);
        assert.equal(historyDayHeading(day, language, currentYear), legacyHeading);
        for (const withYear of [true, false]) {
          const legacyForced = new Intl.DateTimeFormat(language, {
            timeZone: "UTC", day: "numeric", month: "short", year: withYear ? "numeric" : undefined,
          }).format(noon);
          assert.equal(personDateWithYear(day, language, withYear), legacyForced);
          assert.equal(historyDateWithYear(day, language, withYear), legacyForced);
        }
      }
    }
  }
});
