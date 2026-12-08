// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const TIME_NOT_AVAILABLE = "Time not available";
export type PersonZone = string | number;
export type PersonTimeValue = string | number | null | undefined;

const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const UTC_DAY = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(language: string, timeZone: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify([language, timeZone, options]);
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language, { ...options, timeZone });
    formatters.set(key, formatter);
  }
  return formatter;
}

/** A date with no time of day, e.g. "2026-12-01". */
export function isCalendarDay(at: PersonTimeValue): at is string {
  return typeof at === "string" && CALENDAR_DAY.test(at);
}

/** Parse an instant, not a wall time that Date.parse would interpret differently on server and browser. */
export function personInstant(at: PersonTimeValue): number | null {
  if (at == null) return null;
  if (typeof at === "string" && !CALENDAR_DAY.test(at)
      && !/(?:[tT ]\d{2}:\d{2}.*(?:[zZ]|[+-]\d{2}:?\d{2})|\b(?:UTC|GMT))$/u.test(at)) return null;
  const ms = new Date(at).getTime();
  if (!Number.isFinite(ms)) return null;
  if (typeof at === "string" && CALENDAR_DAY.test(at) && new Date(ms).toISOString().slice(0, 10) !== at) return null;
  return ms;
}

function personDay(at: string | number, ms: number, zone: PersonZone): string {
  if (typeof at === "string" && CALENDAR_DAY.test(at)) return at;
  if (typeof zone === "number") return new Date(ms + zone * 60_000).toISOString().slice(0, 10);
  const parts = dateFormatter("en-CA", zone, { day: "2-digit", month: "2-digit", year: "numeric" }).formatToParts(ms);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value;
  return [value("year"), value("month"), value("day")].join("-");
}

/** Count civil-day boundaries instead of 24-hour intervals, including daylight-saving changes. */
export function personDayDistance(at: string | number, instant: number, now: number, zone: PersonZone): number {
  const utcDay = (day: string) => Date.parse(day);
  return (utcDay(personDay(now, now, zone)) - utcDay(personDay(at, instant, zone))) / UTC_DAY;
}

/** In this locale: abbreviated month + day, plus the year when it differs from the person's current year. */
export function personDate(at: PersonTimeValue, zone: PersonZone, language: string, now: number): string {
  const ms = personInstant(at);
  if (at == null || ms === null) return TIME_NOT_AVAILABLE;
  const day = personDay(at, ms, zone);
  const year = day.slice(0, 4) === personDay(now, now, zone).slice(0, 4) ? undefined : "numeric";
  return dateFormatter(language, "UTC", { day: "numeric", month: "short", year }).format(Date.parse(day + "T12:00:00Z"));
}

/** The locale's short time, e.g. “1:00 PM”. */
export function personTime(at: PersonTimeValue, zone: PersonZone, language: string): string {
  const ms = personInstant(at);
  if (ms === null) return TIME_NOT_AVAILABLE;
  const options = { hour: "numeric", minute: "2-digit" } as const;
  return typeof zone === "number" ? dateFormatter(language, "UTC", options).format(ms + zone * 60_000)
    : dateFormatter(language, zone, options).format(ms);
}

/** A date with no time of day is written as a date. */
export function personDateTime(at: PersonTimeValue, zone: PersonZone, language: string, now: number): string {
  const ms = personInstant(at);
  if (at == null || ms === null) return TIME_NOT_AVAILABLE;
  if (typeof at === "string" && CALENDAR_DAY.test(at)) return personDate(at, zone, language, now);
  const year = personDay(ms, ms, zone).slice(0, 4) === personDay(now, now, zone).slice(0, 4) ? undefined : "numeric";
  const options = { day: "numeric", hour: "numeric", minute: "2-digit", month: "short", year } as const;
  return typeof zone === "number" ? dateFormatter(language, "UTC", options).format(ms + zone * 60_000)
    : dateFormatter(language, zone, options).format(ms);
}
