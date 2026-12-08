// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personDate, personDateTime, personTime, type PersonZone } from "./date-words.ts";
import { relativeTime } from "./relative-time.ts";

/** Framework-free parsing and formatting for human-readable timestamps. */
export type TimestampValue = string | number | Date | null | undefined;
export type TimestampPrecision = "datetime" | "date" | "time";
export type TimestampValueKind = "auto" | "calendar-date" | "instant";

export type ParsedTimestamp =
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

const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T/;
const SQL_DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;
const OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

function parseCalendarDate(value: string, mode: "exact" | "date-prefix" = "exact"): ParsedTimestamp | null {
  const dateText = mode === "date-prefix" ? value.slice(0, 10) : value;
  const match = CALENDAR_DATE_RE.exec(dateText);
  if (!match) {
    return null;
  }
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return { date, dateTime: dateText, kind: "calendar-date", raw: value };
}

function normalizeInstantString(value: string): string {
  const trimmed = value.trim();
  if (SQL_DATETIME_RE.test(trimmed)) {
    return `${trimmed.replace(" ", "T")}Z`;
  }
  if (ISO_DATETIME_PREFIX_RE.test(trimmed) && !OFFSET_RE.test(trimmed)) {
    return `${trimmed}Z`;
  }
  return trimmed;
}

/**
 * Parses calendar dates independently of the viewer's time zone and treats
 * offset-less date-times as UTC, matching the historical timestamp adapters.
 */
export function parseTimestampValue(
  value: TimestampValue,
  valueKind: TimestampValueKind = "auto"
): ParsedTimestamp | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (valueKind === "calendar-date") {
      return parseCalendarDate(trimmed, "date-prefix");
    }
    if (valueKind !== "instant") {
      const looksLikeCalendarDate = CALENDAR_DATE_RE.test(trimmed);
      const calendarDate = parseCalendarDate(trimmed);
      if (calendarDate || looksLikeCalendarDate) {
        return calendarDate;
      }
    }
    const date = new Date(normalizeInstantString(trimmed));
    return Number.isNaN(date.getTime()) ? null : { date, dateTime: date.toISOString(), kind: "instant", raw: trimmed };
  }

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime())
    ? null
    : { date, dateTime: date.toISOString(), kind: "instant", raw: date.toISOString() };
}

const UTC_PERSON = { language: "en-US", zone: "UTC" } as const;

/** The viewer's own language and zone, for text drawn after mount. Off the browser (the server, a test) it is the default language and UTC: the same text everywhere, never the machine's own. */
function viewerPerson(): { language: string; zone: string } {
  if (typeof window === "undefined") return UTC_PERSON;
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
 * The phrase only ("just now", "5 minutes ago", "yesterday"; a date from 7 days), in the viewer's language and zone unless given.
 * A time still to come ("in 20 minutes") has no style in the date writer, which writes a date for it; callers that promise
 * "will try again in 20 minutes" keep the old phrase here.
 */
export function formatRelative(date: Date, now: number, person: { language: string; zone: PersonZone } = viewerPerson()): string {
  const ahead = date.getTime() - now;
  if (ahead < 45_000) return relativeTime(date.getTime(), { now, ...person });
  const formatter = new Intl.RelativeTimeFormat(person.language, { numeric: "auto" });
  if (ahead < HOUR) return formatter.format(Math.round(ahead / MINUTE), "minute");
  if (ahead < DAY) return formatter.format(Math.round(ahead / HOUR), "hour");
  return formatter.format(Math.round(ahead / DAY), "day");
}

export function formatTimestampTitle(date: Date, mounted: boolean): string {
  if (!mounted) return date.toISOString();
  const { language, zone } = viewerPerson();
  return personDateTime(date.getTime(), zone, language, Date.now());
}
