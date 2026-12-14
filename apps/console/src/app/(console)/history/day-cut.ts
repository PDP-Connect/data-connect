// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  dayOfReadTime,
  fixedOffsetOrUtc,
  formatReadDate,
  formatReadDayHeading,
  formatReadTime,
  isValidPersonZone,
  personDayWindow,
  personDate as sharedDate,
  personDateTime as sharedDateTime,
  readStoredTime,
  readTimeDayDistance,
  type PersonClock,
  type PersonZone,
} from "@pdpp/display/date-words";

import { formatReadRelativeTime, relativeDayWord } from "@pdpp/display/relative-time";

export type { PersonClock, PersonZone } from "@pdpp/display/date-words";
export {
  DAY_COOKIE,
  DEFAULT_LANGUAGE,
  isTimeZoneName,
  personDateSettings,
  personLanguage,
  personOffset,
  personTimeZone,
  reportedPersonClock,
  reportedPersonOffset,
  TIME_ZONE_COOKIE,
  zoneOfClock,
} from "@pdpp/display/date-words";
export { relativeDayWord } from "@pdpp/display/relative-time";
export { dayAtTime, personDateWithYear, personDayHeading, personTime } from "@pdpp/display/date-words";

/** Use the offset at the instant being formatted, including seasonal changes. */
export function personOffsetAt(at: string | number, clock: PersonClock): number {
  if (!clock.timeZone) return clock.offset;
  const read = readStoredTime(at);
  if (read.kind !== "instant") return clock.offset;
  const zone = new Intl.DateTimeFormat("en-GB", { timeZone: clock.timeZone, timeZoneName: "longOffset" })
    .formatToParts(read.ms).find(part => part.type === "timeZoneName")?.value;
  if (zone === "GMT") return 0;
  const match = /^GMT([+-])(\d{2}):(\d{2})/.exec(zone ?? "");
  return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : clock.offset;
}

/**
 * THE day function: the written calendar day, or the day that contains an instant in the person's own zone.
 * Every day group, "Today" cut and written date goes through the date home.
 */
export function personDay(at: string | number, zone: PersonZone): string {
  return dayOfReadTime(readStoredTime(at), zone) ?? "";
}

/**
 * The zone as the name the server's bucket query takes: an IANA name as it is, a fixed offset as the
 * `Etc/GMT` zone of the same whole hours. An offset that is not whole hours has no such zone and
 * falls back to UTC (the declared zone name is sent whenever the browser reports one).
 */
export function zoneName(zone: PersonZone): string {
  if (typeof zone === "string") { return zone; }
  if (zone === 0 || zone % 60 !== 0 || !isValidPersonZone(zone)) { return "UTC"; }
  const hoursEast = zone / 60;
  return `Etc/GMT${hoursEast > 0 ? "-" : "+"}${Math.abs(hoursEast)}`;
}
export function dayLabel(day: string, offset: PersonZone, language: string, now = Date.now()): string {
  const read = readStoredTime(day);
  const days = readTimeDayDistance(read, now, offset);
  if (days === 0) return relativeDayWord(0, language, true);
  if (days === 1) return relativeDayWord(-1, language, true);
  return formatReadDayHeading(read, language, personDay(now, offset).slice(0, 4));
}

/** One clock style everywhere: the person's language, Intl deciding 12h/24h. */
export function clockLabel(at: string, zone: PersonZone, language: string): string {
  return formatReadTime(readStoredTime(at), zone, language);
}

/** A history row already sits under its day heading, so a day-only value needs no additional text. */
export function personHistoryTime(at: string | null, zone: PersonZone, language: string, now = Date.now()): string {
  if (!at) return "";
  const read = readStoredTime(at);
  return read.kind === "calendar-day" ? "" : formatReadRelativeTime(read, { now, zone, language });
}

export function historyQueryZone(offset: number, zone: PersonZone): { offset: number; time_zone?: string } {
  return typeof zone === "string" ? { offset: fixedOffsetOrUtc(offset), time_zone: zone } : { offset: fixedOffsetOrUtc(zone) };
}

export function historyRange(offset: number, now = Date.now(), zone: PersonZone = offset) {
  return { first: "1970-01-01", last: personDayWindow(now, zone)?.day ?? "", ...historyQueryZone(offset, zone) };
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
  const read = readStoredTime(day);
  const days = readTimeDayDistance(read, now, offset);
  if (days === 0) return relativeDayWord(0, language);
  if (days === 1) return relativeDayWord(-1, language);
  return formatReadDate(read, offset, language, now);
}
// ── The one date writer ──────────────────────────────────────────────────────────────────────────────────────

/** "Sep 5" (en-US) or "5 Sept" (en-GB); the year follows only when it is not the current year. */
export function personDate(at: string | number, zone: PersonZone, language: string, now = Date.now()): string {
  return sharedDate(at, zone, language, now);
}

/** The same date with the locale's short time: "Sep 5, 1:00 PM". A date with no time of day is written as a date. */
export function personDateTime(at: string | number, zone: PersonZone, language: string, now = Date.now()): string {
  return sharedDateTime(at, zone, language, now);
}
