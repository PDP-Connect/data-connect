// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isCivilDateTime, personDate as sharedDate, personDateTime as sharedDateTime, personDateWithYear as sharedDateWithYear, personDayHeading as sharedDayHeading, personInstant, personTime as sharedTime } from "@pdpp/display/date-words";
import { relativeTime } from "@pdpp/display/relative-time";
import { zoneDayOfMs } from "@pdpp/display/zone";

export const DAY_COOKIE = "dc-day-offset";
export const TIME_ZONE_COOKIE = "dc-time-zone";

export type PersonClock = { offset: number; timeZone?: string };

export function personTimeZone(value: string | undefined): string | undefined {
  if (!value || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value) || value.length > 128) return undefined;
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: value }).resolvedOptions().timeZone;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return undefined;
  }
}

/** Use the offset at the instant being formatted, including seasonal changes. */
export function personOffsetAt(at: string | number, clock: PersonClock): number {
  if (!clock.timeZone) return clock.offset;
  const date = new Date(at);
  const zone = new Intl.DateTimeFormat("en-GB", { timeZone: clock.timeZone, timeZoneName: "longOffset" })
    .formatToParts(date).find(part => part.type === "timeZoneName")?.value;
  if (zone === "GMT") return 0;
  const match = /^GMT([+-])(\d{2}):(\d{2})/.exec(zone ?? "");
  return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : clock.offset;
}
export function reportedPersonOffset(value: string | undefined): number | null {
  const offset = value === undefined || value.trim() === "" ? NaN : Number(value);
  return Number.isInteger(offset) && Math.abs(offset) <= 840 ? offset : null;
}
export function reportedPersonClock(offsetValue?: string, zoneValue?: string): PersonClock | null {
  const offset = reportedPersonOffset(offsetValue);
  const timeZone = personTimeZone(zoneValue);
  return offset === null && !timeZone ? null : { offset: offset ?? 0, timeZone };
}

export function personOffset(value: string | undefined, serverOffset = -new Date().getTimezoneOffset()): number {
  return reportedPersonOffset(value) ?? serverOffset;
}
/** A person's zone: a named zone (follows seasonal changes) or a fixed offset in minutes east of UTC. */
export type PersonZone = number | string;

const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * THE day function: the calendar day (YYYY-MM-DD) that contains an instant, in the person's own zone.
 * Every day group, "Today" cut and written date goes through here, so none can read a different day.
 */
export function personDay(at: string | number, zone: PersonZone): string {
  // A date written without a time is a calendar day already; it has no instant to move between zones.
  if (typeof at === "string" && CALENDAR_DAY.test(at)) return at;
  // A date and time with no zone is a written day; the day it names is the day it reads.
  if (isCivilDateTime(at)) return (at as string).slice(0, 10);
  const ms = typeof at === "number" ? at : personInstant(at);
  if (ms === null) throw new RangeError(`"${at}" is not a time`);
  if (typeof zone === "number") {
    return new Date(ms + zone * 60_000).toISOString().slice(0, 10);
  }
  return zoneDayOfMs(ms, zone);
}
/** The zone to hand to `personDay`: the named zone when the browser reported one, else its offset. */
export function zoneOfClock(clock: PersonClock): PersonZone {
  return clock.timeZone ?? clock.offset;
}
/**
 * The zone as the name the server's bucket query takes: an IANA name as it is, a fixed offset as the
 * `Etc/GMT` zone of the same whole hours. An offset that is not whole hours has no such zone and
 * falls back to UTC (the declared zone name is sent whenever the browser reports one).
 */
export function zoneName(zone: PersonZone): string {
  if (typeof zone === "string") { return zone; }
  if (zone === 0 || zone % 60 !== 0 || Math.abs(zone) > 14 * 60) { return "UTC"; }
  const hoursEast = zone / 60;
  return `Etc/GMT${hoursEast > 0 ? "-" : "+"}${Math.abs(hoursEast)}`;
}
/** The calendar date before `day` (`YYYY-MM-DD`): date arithmetic, so a 23- or 25-hour day is still one day. */
function previousDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}
/** Relative words use the same language as the other dates shown to the person. */
export function relativeDayWord(delta: -1 | 0 | 1, language: string, heading = false): string {
  const word = new Intl.RelativeTimeFormat(language, { numeric: "auto" }).format(delta, "day");
  if (!heading) { return word; }
  const [first = "", ...rest] = Array.from(word);
  return first.toLocaleUpperCase(language) + rest.join("");
}

export function dayLabel(day: string, offset: PersonZone, language: string, now = Date.now()): string {
  const today = personDay(now, offset);
  if (day === today) { return relativeDayWord(0, language, true); }
  if (day === previousDay(today)) { return relativeDayWord(-1, language, true); }
  return personDayHeading(day, language, today.slice(0, 4));
}
export function clockLabel(at: string, offset: number): string {
  return new Date(Date.parse(at) + offset * 60_000).toISOString().slice(11,16);
}
export function historyTime(at: string | null, offset: number, now = Date.now(), language = DEFAULT_LANGUAGE): string {
  if (!at) { return ""; }
  const instant = personInstant(at);
  if (instant !== null && personDay(at, offset) === personDay(now, offset) && now - instant < 60 * 60_000) {
    return relativeTime(at, { language, now, zone: offset });
  }
  return clockLabel(at, offset);
}
/** A history time in the same locale and zone as other dates on the page. */
export function personHistoryTime(at: string | null, zone: PersonZone, language: string, now = Date.now()): string {
  if (!at) return "";
  const instant = personInstant(at);
  if (instant !== null && personDay(at, zone) === personDay(now, zone) && now - instant < 60 * 60_000) {
    return relativeTime(at, { language, now, zone });
  }
  return personTime(at, zone, language);
}

export function historyRange(offset: number, now = Date.now()) {
  return { first: "1970-01-01", last: personDay(now,offset), offset };
}
export function visibleDays(rows: { day: string }[], count: number): string[] {
  return [...new Set(rows.map(row => row.day))].sort().reverse().slice(0,count);
}
export function historyDayCount(value?: string): number {
  const count = Number(value);
  return Number.isInteger(count) && count >= 7 && count <= 10_000 ? count : 7;
}
export function historyHref(path: string, params: Record<string,string | undefined>, patch: Record<string,string | undefined>): string {
  const query = new URLSearchParams();
  for (const [key,value] of Object.entries({ ...params, ...patch })) { if (value) { query.set(key,value); } }
  return `${path}${query.size ? `?${query}` : ""}`;
}

export function sentenceDayLabel(day: string, offset: PersonZone, language: string, now = Date.now()): string {
  const today = personDay(now, offset);
  if (day === today) { return relativeDayWord(0, language); }
  if (day === previousDay(today)) { return relativeDayWord(-1, language); }
  return personDate(day, offset, language, now);
}
/** How long ago a sync started, as the one relative phrase ("just now", "5 minutes ago", a date from 7 days). */
export function startedAgo(at: string, now = Date.now(), zone: PersonZone = 0, language = DEFAULT_LANGUAGE): string {
  return relativeTime(at, { language, now, zone });
}

// ── The one date writer ──────────────────────────────────────────────────────────────────────────────────────
// Every date the console shows is written here, in the person's language and zone, so one page never mixes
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
  const clock = reportedPersonClock(offsetCookie, zoneCookie) ?? { offset: personOffset(undefined) };
  return { language: personLanguage(acceptLanguage), zone: zoneOfClock(clock) };
}

/** "Sep 5" (en-US) or "5 Sept" (en-GB); the year follows only when it is not the current year. */
export function personDate(at: string | number, zone: PersonZone, language: string, now = Date.now()): string {
  return sharedDate(at, zone, language, now);
}

/** The same date with the year forced on or off, for a range whose two ends must read alike. */
export function personDateWithYear(day: string, language: string, withYear: boolean): string {
  return sharedDateWithYear(day, language, withYear);
}

/** The locale's short time, "1:00 PM". */
export function personTime(at: string | number, zone: PersonZone, language: string): string {
  return sharedTime(at, zone, language);
}

/** The same date with the locale's short time: "Sep 5, 1:00 PM". A date with no time of day is written as a date. */
export function personDateTime(at: string | number, zone: PersonZone, language: string, now = Date.now()): string {
  return sharedDateTime(at, zone, language, now);
}

/** A day heading, "Sunday, December 6" (en-US); the year follows only when it is not `currentYear`. */
export function personDayHeading(day: string, language: string, currentYear: string): string {
  return sharedDayHeading(day, language, currentYear);
}
