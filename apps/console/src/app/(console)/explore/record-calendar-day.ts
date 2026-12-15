// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { dayOfReadTime, fixedOffsetOrUtc, formatReadDateTime, formatReadTime, isValidPersonZone, readStoredTime } from "@pdpp/display/date-words";
import { instantOfWallMs } from "@pdpp/display/zone";
import { personDay, type PersonZone } from "../history/day-cut.ts";

export type ViewerTimeZone = PersonZone;

export function recordTimeValue(entry: { eventAt?: string | undefined; displayAt: string }): string {
  return entry.eventAt ?? entry.displayAt;
}

/** The person's calendar day for an instant: the one day function, under the name Explore uses. */
export const calendarDayAt = personDay;

/** A date written without a zone has a calendar day but no instant to convert. */
export function writtenRecordDay(value: string): string {
  const read = readStoredTime(value);
  return read.kind === "calendar-day" || read.kind === "wall-time" ? read.day : "";
}

export function recordCalendarDay(value: string, zone: ViewerTimeZone): string {
  return personDay(value, zone);
}

/** Place instants on the reader's calendar and keep the written day of civil dates and clocks. */
function recordDayAndSortKey(value: string, zone: ViewerTimeZone) {
  const time = readStoredTime(value);
  const day = dayOfReadTime(time, zone) ?? "";
  if (time.kind === "wall-time") {
    const sortKey = typeof zone === "number"
      ? time.wallMs - fixedOffsetOrUtc(zone) * 60_000
      : isValidPersonZone(zone) ? instantOfWallMs(time.wallMs, zone, "before-transition") : time.wallMs;
    // All clocks in one skipped interval share the same fractional position.
    const writtenClock = Number.isInteger(sortKey) ? 0 : time.wallMs;
    return { day, sortKey, dateOnly: false, writtenClock };
  }
  return { day, sortKey: time.kind === "instant" ? time.ms : 0, dateOnly: time.kind === "calendar-day", writtenClock: 0 };
}

type RecordWithTime = Parameters<typeof recordTimeValue>[0];

export function orderRecordsByDay<T extends RecordWithTime>(
  entries: readonly T[], zone: ViewerTimeZone, direction: "newest" | "soonest" = "newest",
) {
  const order = direction === "newest" ? -1 : 1;
  return entries.map(entry => ({ entry, ...recordDayAndSortKey(recordTimeValue(entry), zone) }))
    .sort((a, b) => {
      // Keep undated records last, and put date-only records after timed ones in either direction.
      if (!a.day || !b.day) return Number(!a.day) - Number(!b.day);
      return order * a.day.localeCompare(b.day)
        || Number(a.dateOnly) - Number(b.dateOnly)
        || order * (a.sortKey - b.sortKey)
        || order * (a.writtenClock - b.writtenClock);
    });
}

/** A row under a day heading uses the person's clock. A date alone has no clock. */
export function recordClockLabel(value: string, zone: PersonZone, language: string): string | null {
  const read = readStoredTime(value);
  if (read.kind === "calendar-day" || read.kind === "unreadable") return null;
  return formatReadTime(read, zone, language);
}

/**
 * A declared date-time as a date and clock in the reader's zone, not the import time. It is written by the same
 * helper as every other date-time on a record page: the year only when it is not the current one.
 */
export function declaredRecordDateTime(value: string | undefined, zone: ViewerTimeZone, language: string, now: number): { dateTime: string; label: string } | null {
  const time = readStoredTime(value);
  if (time.kind === "unreadable" || time.kind === "calendar-day") return null;
  const day = dayOfReadTime(time, zone);
  if (day === undefined) return null;
  const dateTime = time.kind === "instant" ? new Date(time.ms).toISOString() : value;
  if (dateTime === undefined) return null;
  return { dateTime, label: formatReadDateTime(time, zone, language, now) };
}
