// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Calendar-boundary math in a named IANA time zone, for the Explore bucket
 * aggregate. Pure: no storage, no HTTP. A "bucket start" is the instant the
 * zone's calendar unit (hour, day, Monday-started week, month, quarter, year)
 * begins, so a record saved at 23:30 on Dec 4 in Los Angeles is in the Dec 4
 * bucket whatever the server's own zone is.
 *
 * Both storage backends must agree with these functions: Postgres computes the
 * same boundary with `date_trunc(… AT TIME ZONE zone)`, and SQLite (which has no
 * zone database) calls `bucketStartInZone` itself through a registered function.
 */

import type { ExploreRecordBucketGranularity } from "./index.ts";

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      month: "2-digit",
      second: "2-digit",
      timeZone,
      year: "numeric",
    });
    FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

/** True when `timeZone` is a name the runtime's zone database knows. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

interface WallClock {
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly month: number;
  readonly second: number;
  readonly year: number;
}

function wallClockAt(ms: number, timeZone: string): WallClock {
  const parts = formatterFor(timeZone).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "0");
  return {
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    month: get("month"),
    second: get("second"),
    year: get("year"),
  };
}

/** The wall clock `timeZone` shows for `ms`, read back as if it were UTC. */
function wallAsUtcMs(ms: number, timeZone: string): number {
  const wall = wallClockAt(ms, timeZone);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
}

/** Milliseconds east of UTC that `timeZone` is at the instant `ms`. */
function offsetMsAt(ms: number, timeZone: string): number {
  return wallAsUtcMs(ms, timeZone) - Math.floor(ms / 1000) * 1000;
}

const DAY_MS = 86_400_000;

/**
 * The instant a wall clock reads `year-month-day hour:00` in `timeZone`. `month`
 * and `day` may overflow (month 13, day 0): `Date.UTC` normalizes them.
 *
 * A wall time can happen twice (the hour the clocks go back) or never (the hour they
 * go forward, or a whole date, as Samoa skipped 30 Dec 2011). The offsets a day before
 * and a day after the wall time are the two a transition near it switches between.
 * An instant is an answer when the zone really is at that offset there. When two
 * answers exist the earlier is taken. When none exists, the wall time is read with the
 * offset from before the gap, which is the first instant after it: the start of a
 * skipped date is the moment the clocks jumped over it, never an instant of the day before.
 */
function instantOfWall(year: number, month: number, day: number, hour: number, timeZone: string): number {
  const asIfUtc = Date.UTC(year, month - 1, day, hour);
  const before = offsetMsAt(asIfUtc - DAY_MS, timeZone);
  const after = offsetMsAt(asIfUtc + DAY_MS, timeZone);
  const answers = [...new Set([before, after])]
    .map((offset) => asIfUtc - offset)
    .filter((instant) => offsetMsAt(instant, timeZone) === asIfUtc - instant)
    .sort((a, b) => a - b);
  return answers[0] ?? asIfUtc - before;
}

/** The start (an instant, ms) of the calendar unit of `granularity` containing `ms` in `timeZone`. */
export function bucketStartMsInZone(ms: number, granularity: ExploreRecordBucketGranularity, timeZone: string): number {
  const wall = wallClockAt(ms, timeZone);
  if (granularity === "hour") {
    return ms - ((wall.minute * 60 + wall.second) * 1000 + (((ms % 1000) + 1000) % 1000));
  }
  const dayStart = (day: number, month = wall.month, year = wall.year) => instantOfWall(year, month, day, 0, timeZone);
  switch (granularity) {
    case "day":
      return dayStart(wall.day);
    case "week": {
      const weekday = new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay(); // 0 = Sunday
      return dayStart(wall.day - ((weekday + 6) % 7));
    }
    case "month":
      return dayStart(1);
    case "quarter":
      return dayStart(1, Math.floor((wall.month - 1) / 3) * 3 + 1);
    default:
      return dayStart(1, 1);
  }
}

/** The start of the unit after the one that begins at `startMs`. */
export function nextBucketStartMsInZone(
  startMs: number,
  granularity: ExploreRecordBucketGranularity,
  timeZone: string
): number {
  if (granularity === "hour") {
    return startMs + 3_600_000;
  }
  const wall = wallClockAt(startMs, timeZone);
  switch (granularity) {
    case "day":
      return instantOfWall(wall.year, wall.month, wall.day + 1, 0, timeZone);
    case "week":
      return instantOfWall(wall.year, wall.month, wall.day + 7, 0, timeZone);
    case "month":
      return instantOfWall(wall.year, wall.month + 1, 1, 0, timeZone);
    case "quarter":
      return instantOfWall(wall.year, wall.month + 3, 1, 0, timeZone);
    default:
      return instantOfWall(wall.year + 1, 1, 1, 0, timeZone);
  }
}

/** The first instant of the calendar day (YYYY-MM-DD) in `timeZone`. */
export function dayStartMsInZone(day: string, timeZone: string): number {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return instantOfWall(year, month, date, 0, timeZone);
}

const NAIVE_INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/**
 * Parse a stored timestamp to an instant. A timestamp written without a zone is UTC,
 * as SQLite's date functions read it; the runtime's own zone never enters.
 */
export function parseStoredInstantMs(value: string): number {
  const text = value.trim();
  return Date.parse(NAIVE_INSTANT.test(text) ? `${text.replace(" ", "T")}Z` : text);
}

/** The bucket start for a stored timestamp as the ISO string both backends return, or null when unparseable. */
export function bucketStartIsoInZone(
  value: string | null,
  granularity: ExploreRecordBucketGranularity,
  timeZone: string
): string | null {
  if (value === null || value === "") {
    return null;
  }
  const ms = parseStoredInstantMs(value);
  return Number.isNaN(ms) ? null : new Date(bucketStartMsInZone(ms, granularity, timeZone)).toISOString();
}
