// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseTimestampValue } from "@pdpp/display";
import { readStoredTime } from "@pdpp/display/date-words";
import { clockLabel, DEFAULT_LANGUAGE, personDateWithYear, personDay, personOffsetAt, personTime, type PersonClock, type PersonZone } from "../history/day-cut.ts";

export type ViewerTimeZone = PersonZone;

export function recordTimeValue(entry: { eventAt?: string | undefined; displayAt: string }): string {
  return entry.eventAt ?? entry.displayAt;
}

const WRITTEN_DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/;

/** The person's calendar day for an instant: the one day function, under the name Explore uses. */
export const calendarDayAt = personDay;

/** A date written without a zone has a calendar day but no instant to convert. */
export function writtenRecordDay(value: string): string {
  const trimmed = value.trim();
  if (!WRITTEN_DATE.test(trimmed)) {
    return "";
  }
  return parseTimestampValue(trimmed, "calendar-date")?.dateTime ?? "";
}

export function recordCalendarDay(value: string, zone: ViewerTimeZone): string {
  if (WRITTEN_DATE.test(value.trim())) {
    return writtenRecordDay(value);
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? calendarDayAt(ms, zone) : "";
}

/** A written clock stays as written. A date alone has no clock. */
export function recordClockLabel(value: string, clock: PersonClock): string | null {
  if (writtenRecordDay(value)) return value.trim().slice(11, 16) || null;
  return Number.isFinite(Date.parse(value)) ? clockLabel(value, personOffsetAt(value, clock)) : null;
}

/** A declared time as an absolute date and clock in the reader's zone, not the import time. A written time keeps its written day and clock. */
export function declaredRecordDateTime(value: string | undefined, zone: ViewerTimeZone, language = DEFAULT_LANGUAGE): { dateTime: string; label: string } | null {
  const read = readStoredTime(value);
  if (read.kind !== "instant" && read.kind !== "wall-time") return null;
  const dateTime = read.kind === "instant" ? new Date(read.ms).toISOString() : new Date(read.wallMs).toISOString().slice(0, 19);
  const date = personDateWithYear(personDay(value as string, zone), language, true);
  return { dateTime, label: `${date}, ${personTime(value, zone, language)}` };
}
