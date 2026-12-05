// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Calendar-day math in a named IANA zone, for the Explore date chip and the
 * over-time chart. The instants of a day's start and end come from the zone's own
 * calendar (not a fixed offset), so a day is 23 or 25 hours long where the clocks
 * change. Pure: no React, no I/O.
 */

const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function wallClockFormatter(timeZone: string): Intl.DateTimeFormat {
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

/** The wall clock `timeZone` shows for epoch `ms`, read back as if it were UTC. */
function wallClockMsInZone(ms: number, timeZone: string): number {
  const parts = wallClockFormatter(timeZone).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "0");
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
}

/** The day (`YYYY-MM-DD`) in `timeZone` that contains the instant `ms`. */
export function zoneDayOfMs(ms: number, timeZone: string): string {
  return new Date(wallClockMsInZone(ms, timeZone)).toISOString().slice(0, 10);
}

/** The first instant (epoch ms) of the calendar day `YYYY-MM-DD` as observed in `timeZone`. */
export function startOfZoneDayMs(day: string, timeZone: string): number {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  const asIfUtc = Date.UTC(year, month - 1, date);
  const first = asIfUtc - (wallClockMsInZone(asIfUtc, timeZone) - asIfUtc);
  // Read the offset again at the corrected instant: across a clock change the first guess can be an hour off.
  return asIfUtc - (wallClockMsInZone(first, timeZone) - first);
}

/** The first instant of the day after `day` in `timeZone`: an exclusive end for the whole day. */
export function startOfNextZoneDayMs(day: string, timeZone: string): number {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, date + 1)).toISOString().slice(0, 10);
  return startOfZoneDayMs(next, timeZone);
}
