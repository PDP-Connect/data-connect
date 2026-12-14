// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { dayOfReadTime, formatReadDateTime, formatReadTime, readStoredTime } from "@pdpp/display/date-words";
import { personDay, zoneOfClock, type PersonClock, type PersonZone } from "../history/day-cut.ts";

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

/** A written clock stays as written. A date alone has no clock. One clock style everywhere: the person's own language through the shared dates code (Intl decides 12h/24h, never hard-coded). */
export function recordClockLabel(value: string, clock: PersonClock, language: string): string | null {
  const read = readStoredTime(value);
  if (read.kind === "calendar-day" || read.kind === "unreadable") return null;
  return formatReadTime(read, zoneOfClock(clock), language);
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
