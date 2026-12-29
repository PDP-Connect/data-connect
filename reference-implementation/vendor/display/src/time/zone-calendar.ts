// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Calendar-boundary math in a named IANA time zone: the one place that turns a wall-clock
 * reading ("1 Nov, 01:30 in Los Angeles") into an instant, and the start of an hour, day, week, month,
 * quarter or year into an instant. The Explore bucket aggregate (server, both databases) and the console's
 * date chip, presets and over-time chart all use it, so a day, a bar and a chip boundary can never disagree.
 *
 * Pure: no storage, no HTTP, no framework.
 *
 * Wall times are not one-to-one with instants. A wall time can happen twice (the hour the clocks go back) or
 * never (the hour they go forward, or a whole date, as Samoa skipped 30 Dec 2011). `instantOfWall` takes the
 * earlier instant of two, and for none the first instant after the gap.
 */

export type ZoneGranularity = "hour" | "day" | "week" | "month" | "quarter" | "year";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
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

/** Milliseconds east of UTC that `timeZone` is at the instant `ms` (to the second). */
function offsetMsAt(ms: number, timeZone: string): number {
  const wall = wallClockAt(ms, timeZone);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant a wall clock reads `year-month-day hour:00` in `timeZone`. `month` and `day` may overflow
 * (month 13, day 0): `Date.UTC` normalizes them.
 *
 * The offsets a day before and a day after the wall time are the two a transition near it switches between.
 * An instant is an answer when the zone really is at that offset there. When two answers exist the earlier is
 * taken. When none exists, the wall time is read with the offset from before the gap, which is the first
 * instant after it: the start of a skipped date is the moment the clocks jumped over it, never an instant of
 * the day before.
 */
function instantOfWall(year: number, month: number, day: number, hour: number, timeZone: string): number {
  return instantOfWallMs(Date.UTC(year, month - 1, day, hour), timeZone);
}

/** Resolve a written clock encoded as UTC fields, in the same way as calendar boundaries. */
export function instantOfWallMs(
  asIfUtc: number, timeZone: string, gap: "shift" | "before-transition" = "shift",
): number {
  const before = offsetMsAt(asIfUtc - DAY_MS, timeZone);
  const after = offsetMsAt(asIfUtc + DAY_MS, timeZone);
  const answers = [...new Set([before, after])]
    .map((offset) => asIfUtc - offset)
    .filter((instant) => offsetMsAt(instant, timeZone) === asIfUtc - instant)
    .sort((a, b) => a - b);
  if (answers[0] !== undefined) return answers[0];
  if (gap === "shift") return asIfUtc - before;

  // In the skipped interval, use a position between the last instant before
  // the jump and the first one after it. A secondary clock key orders the gap.
  let low = asIfUtc - after;
  let high = asIfUtc - before;
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (offsetMsAt(mid, timeZone) === before) low = mid;
    else high = mid;
  }
  return high - 0.5;
}

/** The day (`YYYY-MM-DD`) in `timeZone` that contains the instant `ms`. */
export function zoneDayOfMs(ms: number, timeZone: string): string {
  const wall = wallClockAt(ms, timeZone);
  return new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).toISOString().slice(0, 10);
}

const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `day` is a `YYYY-MM-DD` that exists on the calendar (not 2026-13-01, 2026-01-00 or 2026-02-30). */
export function isRealCalendarDay(day: string): boolean {
  const match = CALENDAR_DAY.exec(day);
  if (!match) {
    return false;
  }
  const [, year = 0, month = 0, date = 0] = match.map(Number);
  const rolled = new Date(Date.UTC(year, month - 1, date));
  return rolled.getUTCFullYear() === year && rolled.getUTCMonth() === month - 1 && rolled.getUTCDate() === date;
}

/** The parts of a calendar day; a day that is not on the calendar throws, so it is never rolled into the next month. */
function calendarDayParts(day: string): [number, number, number] {
  if (!isRealCalendarDay(day)) {
    throw new RangeError(`"${day}" is not a calendar day (YYYY-MM-DD)`);
  }
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return [year, month, date];
}

/** The first instant (epoch ms) of the calendar day `YYYY-MM-DD` as observed in `timeZone`. */
export function startOfZoneDayMs(day: string, timeZone: string): number {
  const [year, month, date] = calendarDayParts(day);
  return instantOfWall(year, month, date, 0, timeZone);
}

/** Resolve a [start, end) range. A named last day includes the whole day.
 * An instant, including a chart bar's exclusive end, passes through unchanged. */
export function zoneRangeBoundMs(value: string, boundary: "start" | "end", timeZone: string): number {
  if (!isRealCalendarDay(value)) return Date.parse(value);
  return boundary === "start" ? startOfZoneDayMs(value, timeZone) : startOfNextZoneDayMs(value, timeZone);
}

/** The first written day whose start is on or after a half-open window boundary. */
export function firstDayStartingAtOrAfter(ms: number, timeZone: string): string {
  const day = zoneDayOfMs(ms, timeZone);
  if (ms === startOfZoneDayMs(day, timeZone)) return day;
  return zoneDayOfMs(startOfNextZoneDayMs(day, timeZone), timeZone);
}

/** The first instant of the day after `day` in `timeZone`: an exclusive end for the whole day. */
export function startOfNextZoneDayMs(day: string, timeZone: string): number {
  const [year, month, date] = calendarDayParts(day);
  return instantOfWall(year, month, date + 1, 0, timeZone);
}

/**
 * The start (an instant, ms) of the calendar unit of `granularity` containing `ms` in `timeZone`. An hour is cut
 * on the instant, by taking off the minutes and seconds past the local hour, so the wall hour that repeats when
 * the clocks go back is two buckets, and a zone off UTC by a part of an hour has hours that start at its own
 * :00.
 */
export function bucketStartMsInZone(ms: number, granularity: ZoneGranularity, timeZone: string): number {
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

/**
 * The first instant after `ms` that is in another hour bucket. A local hour ends at the next local :00 or at a
 * clock change, whichever comes first, so across a 30-minute change (Lord Howe) the buckets are not one hour
 * apart: 14:00Z, 14:30Z and 15:30Z follow each other there.
 */
export function hourBucketEndMsInZone(ms: number, timeZone: string): number {
  const candidate = bucketStartMsInZone(ms, "hour", timeZone) + HOUR_MS;
  return offsetRunEnd(ms, candidate, timeZone);
}

/** Stop at the first offset change inside a short interval. */
function offsetRunEnd(ms: number, candidate: number, timeZone: string): number {
  const offset = offsetMsAt(ms, timeZone);
  if (offsetMsAt(candidate, timeZone) === offset) {
    return candidate;
  }
  // The offset changed inside this interval: find the first millisecond at the new offset.
  let low = ms;
  let high = candidate;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (offsetMsAt(middle, timeZone) === offset) {
      low = middle;
    } else {
      high = middle;
    }
  }
  return high;
}

/**
 * The first instant of the hour bucket's run that contains `ms`: the hour's start, or the clock change inside
 * that hour if there is one. Together with `hourBucketEndMsInZone` these are the true bounds of the run, which
 * never overlap the neighbouring runs; the group key (`bucketStartMsInZone`) is not a bound across a change.
 */
export function hourBucketRunStartMsInZone(ms: number, timeZone: string): number {
  const key = bucketStartMsInZone(ms, "hour", timeZone);
  const offset = offsetMsAt(ms, timeZone);
  if (offsetMsAt(key, timeZone) === offset) {
    return key;
  }
  // The offset changed between the key and `ms`: find the first millisecond at this offset.
  let low = key;
  let high = ms;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (offsetMsAt(middle, timeZone) === offset) {
      high = middle;
    } else {
      low = middle;
    }
  }
  return high;
}

/**
 * The start of the day, week, month, quarter or year after the one that begins at `startMs`. Hours are not
 * stepped from a start: use `hourBucketEndMsInZone` from an instant inside the bucket.
 */
export function nextBucketStartMsInZone(startMs: number, granularity: Exclude<ZoneGranularity, "hour">, timeZone: string): number {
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

/** A clock can cross midnight and then return to yesterday. Never reuse a
 * calendar key across an offset change without checking the new local date.
 * Look ahead at most one day so two seasonal changes cannot cancel out. */
export function calendarKeyRunEndMs(ms: number, key: number, unit: Exclude<ZoneGranularity, "hour">, zone: string): number {
  const end = Math.min(nextBucketStartMsInZone(key, unit, zone), ms + DAY_MS);
  if (end <= ms) return ms; // A return to a day whose first midnight boundary has passed.
  const change = offsetRunEnd(ms, end, zone);
  return change < end && bucketStartMsInZone(change, unit, zone) !== key ? change : end;
}
