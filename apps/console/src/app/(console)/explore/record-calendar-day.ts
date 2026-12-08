// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseTimestampValue } from "@pdpp/display";
import { formatReadTime, readStoredTime } from "@pdpp/display/date-words";
import { DEFAULT_LANGUAGE, personDateWithYear, personDay, personTime, zoneOfClock, type PersonClock, type PersonZone } from "../history/day-cut.ts";

// Keep the established 24-hour clock on rows that have no language setting of their own.
const RECORD_CLOCK_LOCALE = "en-GB";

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

/** A written clock stays as written. A date alone has no clock. */
export function recordClockLabel(value: string, clock: PersonClock): string | null {
  const read = readStoredTime(value);
  if (read.kind === "calendar-day" || read.kind === "unreadable") return null;
  return formatReadTime(read, zoneOfClock(clock), RECORD_CLOCK_LOCALE, "2-digit");
}

/** A declared instant as an absolute date and clock in the reader's zone, not the import time. */
export function declaredRecordDateTime(value: string | undefined, zone: ViewerTimeZone, language = DEFAULT_LANGUAGE): { dateTime: string; label: string } | null {
  const parsed = parseTimestampValue(value);
  if (parsed?.kind !== "instant") return null;
  const date = personDateWithYear(personDay(parsed.dateTime, zone), language, true);
  return { dateTime: parsed.dateTime, label: `${date}, ${personTime(parsed.dateTime, zone, language)}` };
}
