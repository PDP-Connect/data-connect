// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatReadDate, formatReadDateTime, formatReadTime } from "./date-words.ts";
import { readStoredTime, type ReadTime } from "./read-stored-time.ts";

/** Framework-free parsing and formatting for human-readable timestamps. */
export type TimestampValue = string | number | Date | null | undefined;
export type TimestampPrecision = "datetime" | "date" | "time";
export type TimestampValueKind = "auto" | "calendar-date" | "instant";

export type ParsedTimestamp =
  | (Extract<ReadTime, { kind: "wall-time" }> & { dateTime: string })
  | {
      date: Date;
      dateTime: string;
      kind: "calendar-date";
      raw: string;
    }
  | {
      date: Date;
      dateTime: string;
      kind: "instant";
      raw: string;
    };

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const RELATIVE_CUTOFF = 7 * DAY;

const localDateFmt = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

const localDateTimeFmt = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
  year: "numeric",
});

const localTimeFmt = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

const tooltipFmt = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
  second: "2-digit",
  timeZoneName: "short",
  weekday: "short",
  year: "numeric",
});

const relFmt = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

const utcDateFmt = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

const utcDateTimeFmt = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

/** Adapt the stored-time reader for consumers of the timestamp components. */
export function parseTimestampValue(
  value: TimestampValue,
  valueKind: TimestampValueKind = "auto"
): ParsedTimestamp | null {
  const stored = value instanceof Date ? value.getTime() : value;
  const read = readStoredTime(stored, valueKind === "calendar-date" && typeof stored === "string" ? "written-day" : "auto");
  switch (read.kind) {
    case "unreadable":
      return null;
    case "calendar-day":
      if (valueKind === "instant") return null;
      return { date: new Date(read.dayMs), dateTime: read.day, kind: "calendar-date", raw: typeof value === "string" ? value : read.day };
    case "wall-time":
      return { ...read, dateTime: new Date(read.wallMs).toISOString().replace(/\.000Z$|Z$/u, "") };
    case "instant": {
      const date = new Date(read.ms);
      const dateTime = date.toISOString();
      return { date, dateTime, kind: "instant", raw: typeof value === "string" ? value : dateTime };
    }
  }
}

/** Both adapters use the same written day and clock, independent of the viewer's zone. */
export function formatWallTimestamp(
  read: Extract<ParsedTimestamp, { kind: "wall-time" }>,
  precision: TimestampPrecision,
  language: string,
  now: number
): { label: string; title: string } {
  const title = formatReadDateTime(read, "UTC", language, now);
  if (precision === "time") return { label: formatReadTime(read, "UTC", language), title };
  if (precision === "date") return { label: formatReadDate(read, "UTC", language, now), title };
  return { label: title, title };
}

export function formatCalendarDate(date: Date): string {
  return utcDateFmt.format(date);
}

/**
 * `mounted` keeps the server and initial client render UTC-stable; local-zone
 * output is intentionally deferred until after mount by the React adapters.
 */
export function formatInstantAbsolute(date: Date, precision: TimestampPrecision, mounted: boolean): string {
  if (precision === "date") {
    return mounted ? localDateFmt.format(date) : utcDateFmt.format(date);
  }
  if (precision === "time") {
    return mounted ? localTimeFmt.format(date) : utcDateTimeFmt.format(date);
  }
  return mounted ? localDateTimeFmt.format(date) : utcDateTimeFmt.format(date);
}

export function formatRelative(date: Date, now: number): string {
  const diffMs = date.getTime() - now;
  const absoluteDifference = Math.abs(diffMs);
  if (absoluteDifference < 45_000) {
    return "just now";
  }
  if (absoluteDifference < HOUR) {
    return relFmt.format(Math.round(diffMs / MINUTE), "minute");
  }
  if (absoluteDifference < DAY) {
    return relFmt.format(Math.round(diffMs / HOUR), "hour");
  }
  return relFmt.format(Math.round(diffMs / DAY), "day");
}

export function formatTimestampTitle(date: Date, mounted: boolean): string {
  return mounted ? tooltipFmt.format(date) : date.toISOString();
}
