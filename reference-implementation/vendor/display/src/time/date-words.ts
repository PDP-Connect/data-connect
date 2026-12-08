// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const TIME_NOT_AVAILABLE = "Time not available";
/** A named zone or a fixed offset in minutes east of UTC. */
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
  if (typeof at === "string") at = at.trim();
  if (typeof at === "string" && !CALENDAR_DAY.test(at)
      && !/(?:[tT ]\d{2}:\d{2}.*(?:[zZ]|[+-]\d{2}:?\d{2})|\b(?:UTC|GMT))$/u.test(at)) return null;
  const ms = new Date(at).getTime();
  if (!Number.isFinite(ms)) return null;
  if (typeof at === "string" && CALENDAR_DAY.test(at) && new Date(ms).toISOString().slice(0, 10) !== at) return null;
  return ms;
}


/** Parse a zone-free wall time without assigning it an instant. UTC is only a formatting frame.
 *  `wall` is null when the date is readable but the clock is not; the date alone can still be shown. */
function civilDateTime(at: PersonTimeValue): { day: string; wall: number | null } | null {
  if (typeof at !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/u.exec(at.trim());
  if (!match) return null;
  const [, day = "", hour = "", minute = "", second = "00"] = match;
  if (personInstant(day) === null) return null;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return { day, wall: null };
  return { day, wall: Date.parse(day + "T" + hour + ":" + minute + ":" + second + "Z") };
}

export function isCivilDateTime(at: PersonTimeValue): boolean {
  return civilDateTime(at) !== null;
}

export function isValidPersonZone(zone: PersonZone): boolean {
  if (typeof zone === "number") return Number.isFinite(zone);
  try {
    dateFormatter("en-CA", zone, { day: "2-digit", month: "2-digit", year: "numeric" });
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

function canPlace(ms: number, zone: PersonZone): boolean {
  return Number.isFinite(new Date(typeof zone === "number" ? ms + zone * 60_000 : ms).getTime());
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
  if (!isValidPersonZone(zone) || !canPlace(now, zone) || !canPlace(instant, zone)) return NaN;
  const utcDay = (day: string) => Date.parse(day);
  return (utcDay(personDay(now, now, zone)) - utcDay(personDay(at, instant, zone))) / UTC_DAY;
}


/** The person's current year, or undefined when the zone or the clock cannot place it. */
function currentYear(zone: PersonZone, now: number): string | undefined {
  return isValidPersonZone(zone) && canPlace(now, zone) ? personDay(now, now, zone).slice(0, 4) : undefined;
}

/** In this locale: abbreviated month + day, plus the year when it differs from the person's current year,
 *  or when that year is unavailable. A written wall time or calendar day needs neither zone nor clock. */
export function personDate(at: PersonTimeValue, zone: PersonZone, language: string, now: number): string {
  if (at == null) return TIME_NOT_AVAILABLE;
  if (typeof at === "string") at = at.trim();
  const civil = civilDateTime(at);
  let day: string;
  if (civil) day = civil.day;
  else if (isCalendarDay(at) && personInstant(at) !== null) day = at;
  else {
    const ms = personInstant(at);
    if (ms === null || !isValidPersonZone(zone) || !canPlace(ms, zone) || !canPlace(now, zone)) return TIME_NOT_AVAILABLE;
    day = personDay(at, ms, zone);
  }
  return personDateWithYear(day, language, day.slice(0, 4) !== currentYear(zone, now));
}

function noonOf(day: string): number {
  return isCalendarDay(day) && personInstant(day) !== null ? Date.parse(day + "T12:00:00Z") : NaN;
}

/** A civil date with the year forced on or off, so both ends of a range can read alike. */
export function personDateWithYear(day: string, language: string, withYear: boolean): string {
  const noon = noonOf(day);
  return Number.isFinite(noon)
    ? dateFormatter(language, "UTC", { day: "numeric", month: "short", year: withYear ? "numeric" : undefined }).format(noon)
    : TIME_NOT_AVAILABLE;
}

/** A civil day heading, e.g. “Sunday, December 6”, with a year only outside the current year. */
export function personDayHeading(day: string, language: string, currentYear: string): string {
  const noon = noonOf(day);
  return Number.isFinite(noon)
    ? dateFormatter(language, "UTC", { day: "numeric", month: "long", weekday: "long", year: day.slice(0, 4) === currentYear ? undefined : "numeric" }).format(noon)
    : TIME_NOT_AVAILABLE;
}

/** The locale's short time, e.g. “1:00 PM”. */
export function personTime(at: PersonTimeValue, zone: PersonZone, language: string): string {
  if (typeof at === "string") at = at.trim();
  const civil = civilDateTime(at);
  if (civil && civil.wall === null) return TIME_NOT_AVAILABLE;
  const ms = civil?.wall ?? personInstant(at);
  if (ms === null || (!civil && (!isValidPersonZone(zone) || !canPlace(ms, zone)))) return TIME_NOT_AVAILABLE;
  const options = { hour: "numeric", minute: "2-digit" } as const;
  if (civil) return dateFormatter(language, "UTC", options).format(ms);
  return typeof zone === "number" ? dateFormatter(language, "UTC", options).format(ms + zone * 60_000)
    : dateFormatter(language, zone, options).format(ms);
}

/** A date with no time of day is written as a date. A wall time needs neither zone nor clock; a bad clock leaves the date. */
export function personDateTime(at: PersonTimeValue, zone: PersonZone, language: string, now: number): string {
  if (at == null) return TIME_NOT_AVAILABLE;
  if (typeof at === "string") at = at.trim();
  const civil = civilDateTime(at);
  if (isCalendarDay(at) || (civil && civil.wall === null)) return personDate(at, zone, language, now);
  const ms = civil?.wall ?? personInstant(at);
  if (ms === null || (!civil && (!isValidPersonZone(zone) || !canPlace(ms, zone) || !canPlace(now, zone)))) return TIME_NOT_AVAILABLE;
  const day = civil?.day ?? personDay(ms, ms, zone);
  const year = day.slice(0, 4) === currentYear(zone, now) ? undefined : "numeric";
  const options = { day: "numeric", hour: "numeric", minute: "2-digit", month: "short", year } as const;
  if (civil) return dateFormatter(language, "UTC", options).format(ms);
  return typeof zone === "number" ? dateFormatter(language, "UTC", options).format(ms + zone * 60_000)
    : dateFormatter(language, zone, options).format(ms);
}
