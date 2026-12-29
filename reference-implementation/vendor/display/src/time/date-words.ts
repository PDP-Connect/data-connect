// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { startOfNextZoneDayMs, startOfZoneDayMs } from "./zone-calendar.ts";
import { readStoredTime, type PersonTimeValue, type ReadTime } from "./read-stored-time.ts";

export { readStoredTime, type PersonTimeValue, type ReadTime } from "./read-stored-time.ts";

export const TIME_NOT_AVAILABLE = "Time not available";
/** A named zone or a fixed offset in minutes east of UTC. */
export type PersonZone = string | number;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
const dayParts = { day: "2-digit", month: "2-digit", year: "numeric" } as const;

function dateFormatter(language: string, timeZone: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify([language, timeZone, options]);
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language, { ...options, timeZone });
    formatters.set(key, formatter);
  }
  return formatter;
}

const NO_BREAK_SPACE = "\u00a0";
/** A plain space or tab, or the narrow no-break space some ICU versions put before AM/PM: all become the one no-break space, so the text is the same wherever it is written. */
const BREAKABLE_OR_NARROW_SPACE = /[ \t\u202f\u2009]/gu;
const DATE_PART_TYPES = new Set<string>(["month", "day", "year", "era"]);
const TIME_PART_TYPES = new Set<string>(["hour", "minute", "second", "dayPeriod", "timeZoneName"]);

function partGroup(type: string): "date" | "time" | undefined {
  return DATE_PART_TYPES.has(type) ? "date" : TIME_PART_TYPES.has(type) ? "time" : undefined;
}

/**
 * The formatter's text, with the spaces inside one date ("Nov 20", "9 Dec", "Nov 20, 2026") and inside one clock
 * ("9:41 AM") made non-breaking. The space between a date and its clock, and around a weekday, stays a break point,
 * so a narrow window wraps between those words and never inside one of them. Only the writer does this.
 */
function writeGrouped(formatter: Intl.DateTimeFormat, ms: number): string {
  const parts = formatter.formatToParts(ms);
  return parts.map((part, index) => {
    if (part.type !== "literal") return part.value;
    const before = parts.slice(0, index).reverse().find(other => other.type !== "literal");
    const after = parts.slice(index + 1).find(other => other.type !== "literal");
    if (!before || !after) return part.value;
    const group = partGroup(before.type);
    return group && group === partGroup(after.type) ? part.value.replace(BREAKABLE_OR_NARROW_SPACE, NO_BREAK_SPACE) : part.value;
  }).join("");
}

/** A day word and its clock as one phrase, "today at 00:14": they wrap together, with the words before and after free to wrap. */
export function dayAtTime(day: string, clock: string): string {
  return `${day}${NO_BREAK_SPACE}at${NO_BREAK_SPACE}${clock}`;
}

/** Ordering key only. A written clock sorts by its written parts. */
export function storedTimeSortKey(value: PersonTimeValue): number | null {
  const time = readStoredTime(value);
  switch (time.kind) {
    case "unreadable": return null;
    case "calendar-day": return time.dayMs;
    case "wall-time": return time.wallMs;
    case "instant": return time.ms;
  }
}

/** A date with no time of day, e.g. "2026-12-01". */
export function isCalendarDay(at: PersonTimeValue): at is string {
  return readStoredTime(at).kind === "calendar-day";
}

/** Return epoch milliseconds. Calendar days retain the historical UTC day key for callers doing calendar math. */
export function personInstant(at: PersonTimeValue): number | null {
  const read = readStoredTime(at);
  if (read.kind === "instant") return read.ms;
  return read.kind === "calendar-day" ? read.dayMs : null;
}

export function isCivilDateTime(at: PersonTimeValue): boolean {
  return readStoredTime(at).kind === "wall-time";
}

export function isValidPersonZone(zone: PersonZone): boolean {
  if (typeof zone === "number") return Number.isInteger(zone) && zone >= -12 * 60 && zone <= 14 * 60;
  try {
    dateFormatter("en-CA", zone, dayParts);
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

/** Whole-minute offsets outside UTC−12 through UTC+14 are unknown. Display and history queries use UTC for them. */
export function fixedOffsetOrUtc(offset: number): number {
  return isValidPersonZone(offset) ? offset : 0;
}

export const DAY_COOKIE = "dc-day-offset";
export const TIME_ZONE_COOKIE = "dc-time-zone";

export type PersonClock = { offset: number; timeZone?: string };

/** A zone name's shape only: no runtime is asked, so a name this browser's tables lack still counts as written. */
export function isTimeZoneName(value: string | undefined): value is string {
  return !!value && value.length <= 128 && /^(?:[A-Za-z][A-Za-z0-9_+/-]*|[+-]\d{2}:\d{2})$/.test(value);
}

export function personTimeZone(value: string | undefined): string | undefined {
  if (!isTimeZoneName(value)) return undefined;
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: value }).resolvedOptions().timeZone;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return undefined;
  }
}

function offsetFromCookie(value: string | undefined): number {
  return value === undefined || value.trim() === "" ? NaN : Number(value);
}
export function reportedPersonOffset(value: string | undefined): number | null {
  const offset = offsetFromCookie(value);
  return isValidPersonZone(offset) ? offset : null;
}
export function reportedPersonClock(offsetValue?: string, zoneValue?: string): PersonClock | null {
  const offset = reportedPersonOffset(offsetValue);
  const timeZone = personTimeZone(zoneValue);
  if (offset === null && !timeZone) return null;
  return timeZone ? { offset: offset ?? 0, timeZone } : { offset: offset ?? 0 };
}

export function personOffset(value: string | undefined, serverOffset = -new Date().getTimezoneOffset()): number {
  const offset = offsetFromCookie(value);
  return fixedOffsetOrUtc(Number.isNaN(offset) ? serverOffset : offset);
}

/** The zone to hand to `personDay`: the named zone when the browser reported one, else its offset. */
export function zoneOfClock(clock: PersonClock): PersonZone {
  return clock.timeZone ?? clock.offset;
}
// Both People rosters and the other date readers use the person's language and zone, so a page never mixes
// date styles. The language is the browser's own (Accept-Language on the server, handed to client components by
// the layout, never read again from the browser), so the server and the client write the same text.

export const DEFAULT_LANGUAGE = "en-US";

/** The first language in an Accept-Language value that this runtime can write dates in; en-US when none is. */
export function personLanguage(header: string | null | undefined): string {
  if (!header || header.length > 400) { return DEFAULT_LANGUAGE; }
  const ranked = header.split(",").map((part, index) => {
    const [tag = "", ...params] = part.trim().split(";");
    const weight = params.map(param => /^\s*q=([0-9.]+)\s*$/.exec(param)?.[1]).find(value => value !== undefined);
    return { index, tag: tag.trim(), weight: weight === undefined ? 1 : Number(weight) };
  }).filter(entry => entry.tag !== "" && entry.tag !== "*" && entry.weight > 0).sort((a, b) => b.weight - a.weight || a.index - b.index);
  for (const { tag } of ranked) {
    try {
      const [canonical] = Intl.getCanonicalLocales(tag);
      if (canonical && Intl.DateTimeFormat.supportedLocalesOf(canonical).length > 0) { return canonical; }
    } catch (error) {
      if (!(error instanceof RangeError)) { throw error; }
    }
  }
  return DEFAULT_LANGUAGE;
}

/** The language and zone one request writes every date in: Accept-Language, and the same two cookies the day cut reads. */
export function personDateSettings(acceptLanguage: string | null | undefined, offsetCookie: string | undefined, zoneCookie: string | undefined): { language: string; zone: PersonZone } {
  const clock = reportedPersonClock(offsetCookie, zoneCookie) ?? { offset: personOffset(offsetCookie) };
  return { language: personLanguage(acceptLanguage), zone: zoneOfClock(clock) };
}

function instantFrame(ms: number, zone: PersonZone): { ms: number; timeZone: string } | null {
  if (typeof zone === "string" && !isValidPersonZone(zone)) return null;
  const date = new Date(typeof zone === "number" ? ms + fixedOffsetOrUtc(zone) * MINUTE_MS : ms).getTime();
  if (!Number.isFinite(date)) return null;
  return { ms: date, timeZone: typeof zone === "number" ? "UTC" : zone };
}

function instantDay(ms: number, zone: PersonZone): string | undefined {
  const frame = instantFrame(ms, zone);
  if (!frame) return undefined;
  if (frame.timeZone === "UTC") return new Date(frame.ms).toISOString().split("T")[0];
  const parts = dateFormatter("en-CA", frame.timeZone, dayParts).formatToParts(frame.ms);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(value => value.type === type)?.value ?? "";
  return [part("year").padStart(4, "0"), part("month"), part("day")].join("-");
}

/** The written day, or the local day of an instant in the person's zone. */
export function dayOfReadTime(read: ReadTime, zone: PersonZone): string | undefined {
  if (read.kind === "unreadable") return undefined;
  return read.kind === "instant" ? instantDay(read.ms, zone) : read.day;
}

/** A civil day key and its half-open instant range, in the same viewer zone. */
export function personDayWindow(at: PersonTimeValue, zone: PersonZone): { day: string; bounds: () => [startMs: number, endMs: number] } | null {
  const day = dayOfReadTime(readStoredTime(at), zone);
  if (!day || (typeof zone === "string" && !isValidPersonZone(zone))) return null;
  return {
    day,
    bounds: () => {
      if (typeof zone === "string") return [startOfZoneDayMs(day, zone), startOfNextZoneDayMs(day, zone)];
      const start = Date.parse(day) - fixedOffsetOrUtc(zone) * MINUTE_MS;
      return [start, start + DAY_MS];
    },
  };
}

/** Count civil-day boundaries instead of 24-hour intervals, including daylight-saving changes. */
export function readTimeDayDistance(read: ReadTime, now: number, zone: PersonZone): number {
  const today = instantDay(now, zone);
  const day = dayOfReadTime(read, zone);
  return today && day ? (Date.parse(today) - Date.parse(day)) / DAY_MS : NaN;
}

/** The instant argument is retained for compatibility. The read value supplies the instant or written day. */
export function personDayDistance(at: string | number, _instant: number, now: number, zone: PersonZone): number {
  return readTimeDayDistance(readStoredTime(at), now, zone);
}

function formatDay(dayMs: number, language: string, withYear: boolean): string {
  return writeGrouped(dateFormatter(language, "UTC", {
    day: "numeric", month: "short", year: withYear ? "numeric" : undefined,
  }), dayMs);
}

/** In this locale: abbreviated month + day, plus the year when it differs from the person's current year,
 *  or when that year is unavailable. A written wall time or calendar day needs neither zone nor clock. */
export function personDate(at: PersonTimeValue, zone: PersonZone, language: string, now: number): string {
  return formatReadDate(readStoredTime(at), zone, language, now);
}

export function formatReadDate(read: ReadTime, zone: PersonZone, language: string, now: number): string {
  if (read.kind === "unreadable") return TIME_NOT_AVAILABLE;
  const current = instantDay(now, zone);
  if (read.kind !== "instant") return formatDay(read.dayMs, language, read.day.split("-")[0] !== current?.split("-")[0]);
  const day = instantDay(read.ms, zone);
  return day && current
    ? formatDay(Date.parse(day), language, day.split("-")[0] !== current.split("-")[0])
    : TIME_NOT_AVAILABLE;
}

/** The month of a date with its year, e.g. “March 2024”. */
export function personMonth(at: PersonTimeValue, zone: PersonZone, language: string): string {
  const day = dayOfReadTime(readStoredTime(at), zone);
  return day ? writeGrouped(dateFormatter(language, "UTC", { month: "long", year: "numeric" }), Date.parse(day)) : TIME_NOT_AVAILABLE;
}

/** A civil date with the year forced on or off, so both ends of a range can read alike. */
export function personDateWithYear(day: string, language: string, withYear: boolean): string {
  const read = readStoredTime(day);
  return read.kind === "calendar-day" ? formatDay(read.dayMs, language, withYear) : TIME_NOT_AVAILABLE;
}

/** A civil day heading, e.g. “Sunday, December 6”, with a year only outside the current year. */
export function personDayHeading(day: string, language: string, currentYear: string): string {
  const read = readStoredTime(day);
  return formatReadDayHeading(read, language, currentYear);
}

export function formatReadDayHeading(read: ReadTime, language: string, currentYear: string): string {
  if (read.kind !== "calendar-day") return TIME_NOT_AVAILABLE;
  return writeGrouped(dateFormatter(language, "UTC", {
    day: "numeric", month: "long", weekday: "long", year: read.day.slice(0, 4) === currentYear ? undefined : "numeric",
  }), read.dayMs);
}

function clockFrame(read: Extract<ReadTime, { kind: "wall-time" | "instant" }>, zone: PersonZone) {
  return read.kind === "wall-time" ? { ms: read.wallMs, timeZone: "UTC" } : instantFrame(read.ms, zone);
}

/** The locale's short time, e.g. “1:00 PM”. A calendar day has no clock words. */
export function personTime(at: PersonTimeValue, zone: PersonZone, language: string): string {
  return formatReadTime(readStoredTime(at), zone, language);
}

export function formatReadTime(read: ReadTime, zone: PersonZone, language: string, hour: "numeric" | "2-digit" = "numeric"): string {
  if (read.kind === "calendar-day") return "";
  if (read.kind === "unreadable") return TIME_NOT_AVAILABLE;
  const frame = clockFrame(read, zone);
  return frame ? writeGrouped(dateFormatter(language, frame.timeZone, { hour, minute: "2-digit" }), frame.ms) : TIME_NOT_AVAILABLE;
}

/** A date with no time of day is written as a date. A wall time needs neither zone nor clock. */
export function personDateTime(at: PersonTimeValue, zone: PersonZone, language: string, now: number): string {
  return formatReadDateTime(readStoredTime(at), zone, language, now);
}

export function formatReadDateTime(read: ReadTime, zone: PersonZone, language: string, now: number): string {
  if (read.kind === "calendar-day") return formatReadDate(read, zone, language, now);
  if (read.kind === "unreadable") return TIME_NOT_AVAILABLE;
  const frame = clockFrame(read, zone);
  const current = instantDay(now, zone);
  if (!frame || (read.kind === "instant" && !current)) return TIME_NOT_AVAILABLE;
  const day = dayOfReadTime(read, zone);
  const year = day?.slice(0, 4) === current?.slice(0, 4) ? undefined : "numeric";
  return writeGrouped(dateFormatter(language, frame.timeZone, {
    day: "numeric", hour: "numeric", minute: "2-digit", month: "short", year,
  }), frame.ms);
}

/** A fixed-offset zone's name, e.g. “UTC-8” or “UTC+5:30”. A named zone gets its own short name from the formatter. */
function fixedOffsetName(zone: number): string {
  const offset = fixedOffsetOrUtc(zone);
  if (offset === 0) return "UTC";
  const minutes = Math.abs(offset);
  return `UTC${offset < 0 ? "-" : "+"}${Math.floor(minutes / 60)}${minutes % 60 ? `:${String(minutes % 60).padStart(2, "0")}` : ""}`;
}

/**
 * The hover text of a recorded instant: weekday, full date, clock with seconds, and the zone's short name.
 * A written wall time has no zone, so it has no hover of this kind (its hover is its date and clock).
 */
export function personInstantTitle(ms: number, zone: PersonZone, language: string): string {
  const frame = instantFrame(ms, zone);
  if (!frame) return TIME_NOT_AVAILABLE;
  const parts = { day: "numeric", hour: "numeric", minute: "2-digit", month: "short", second: "2-digit", weekday: "short", year: "numeric" } as const;
  // The date, the clock with its seconds and the zone name each hold together; the breaks between the weekday, date and clock stay.
  if (typeof zone === "string") return writeGrouped(dateFormatter(language, zone, { ...parts, timeZoneName: "short" }), ms);
  return `${writeGrouped(dateFormatter(language, "UTC", parts), frame.ms)}${NO_BREAK_SPACE}${fixedOffsetName(zone)}`;
}
