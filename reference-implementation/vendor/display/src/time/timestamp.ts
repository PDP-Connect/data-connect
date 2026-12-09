// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatReadDate, formatReadDateTime, formatReadTime, personDate, personDateTime, personInstantTitle, personTime, type PersonZone } from "./date-words.ts";
import { formatReadRelativeTime, relativeTime } from "./relative-time.ts";
import { readStoredTime, type PersonTimeValue, type ReadTime } from "./read-stored-time.ts";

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

const UTC_PERSON = { language: "en-US", zone: "UTC" } as const;

/** The viewer's own language and zone, for text drawn after mount. Off the browser (the server, a test) it is the default language and UTC: the same text everywhere, never the machine's own. */
function viewerPerson(): { language: string; zone: string } {
  if (!("window" in globalThis)) return UTC_PERSON;
  return { language: navigator.language || "en-US", zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

export function formatCalendarDate(date: Date): string {
  return personDate(date.toISOString().slice(0, 10), "UTC", "en-US", Date.now());
}

/**
 * `mounted` keeps the server and initial client render UTC-stable; local-zone
 * output is intentionally deferred until after mount by the React adapters.
 */
export function formatInstantAbsolute(date: Date, precision: TimestampPrecision, mounted: boolean): string {
  const ms = date.getTime();
  const now = Date.now();
  const { language, zone } = mounted ? viewerPerson() : UTC_PERSON;
  if (precision === "date") {
    return personDate(ms, zone, language, now);
  }
  if (precision === "time" && mounted) {
    return personTime(ms, zone, language);
  }
  return personDateTime(ms, zone, language, now);
}

/**
 * The phrase only ("just now", "5 minutes ago", "yesterday"; a date from 7 days), in the language and zone the caller gives.
 * Pass the stored value as stored: the one reader decides whether it is an instant, a written clock or a day.
 * A time still to come ("in 20 minutes") has no style in the date writer, which writes a date for it; callers that promise
 * "will try again in 20 minutes" keep the old phrase here.
 * The person is required: no path words a time in the process's own language or zone.
 */
export function formatRelative(value: Date | PersonTimeValue, now: number, person: { language: string; zone: PersonZone }): string {
  const read = readStoredTime(value instanceof Date ? value.getTime() : value);
  const ahead = read.kind === "instant" ? read.ms - now : 0;
  if (read.kind !== "instant" || ahead < 45_000) return formatReadRelativeTime(read, { now, ...person });
  const formatter = new Intl.RelativeTimeFormat(person.language, { numeric: "auto" });
  if (ahead < HOUR) return formatter.format(Math.round(ahead / MINUTE), "minute");
  if (ahead < DAY) return formatter.format(Math.round(ahead / HOUR), "hour");
  return formatter.format(Math.round(ahead / DAY), "day");
}

export function formatTimestampTitle(date: Date, mounted: boolean): string {
  if (!mounted) return date.toISOString();
  const { language, zone } = viewerPerson();
  return personInstantTitle(date.getTime(), zone, language);
}

/** Relative words for a recorded instant, in the mounted viewer's language and zone. */
export function formatRelativeTimestamp(date: Date, now: number): string {
  return relativeTime(date.getTime(), { now, ...viewerPerson() });
}
