// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseTimestampValue } from "@pdpp/display";
import { clockLabel, personDay, personOffsetAt, type PersonClock } from "../history/day-cut.ts";

export type ViewerTimeZone = number | string;

export function recordTimeValue(entry: { eventAt?: string | undefined; displayAt: string }): string {
  return entry.eventAt ?? entry.displayAt;
}

const WRITTEN_DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/;
const dayFormatters = new Map<string, Intl.DateTimeFormat>();

export function calendarDayAt(ms: number, zone: ViewerTimeZone): string {
  if (typeof zone === "number") {
    return personDay(ms, zone);
  }
  let formatter = dayFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", { day: "2-digit", month: "2-digit", timeZone: zone, year: "numeric" });
    dayFormatters.set(zone, formatter);
  }
  const parts = formatter.formatToParts(ms);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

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
