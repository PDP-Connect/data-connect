// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isCalendarDay, isCivilDateTime, isValidPersonZone, personDate, personDateTime, personDayDistance, personInstant, TIME_NOT_AVAILABLE, type PersonTimeValue, type PersonZone } from "./date-words.ts";

type RelativeTimeOptions = { now: number; language: string; zone: PersonZone };

/** The phrase only. The caller supplies any lead-in, e.g. “Updated”. */
export function relativeTime(value: PersonTimeValue, { now, language, zone }: RelativeTimeOptions): string {
  const at = typeof value === "string" ? value.trim() : value;
  // A written wall time or calendar day is readable without a zone or a clock.
  if (isCivilDateTime(at)) return personDateTime(at, zone, language, now);
  if (isCalendarDay(at) && (!isValidPersonZone(zone) || !Number.isFinite(new Date(now).getTime()))) return personDate(at, zone, language, now);
  if (!isValidPersonZone(zone)) return TIME_NOT_AVAILABLE;
  const instant = personInstant(at);
  if (at == null || instant === null || !Number.isFinite(new Date(now).getTime())) return TIME_NOT_AVAILABLE;
  const formatter = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
  if (isCalendarDay(at)) {
    // No time of day: count calendar days in the person's zone. Never hours from the date's UTC midnight.
    const days = personDayDistance(at, instant, now, zone);
    if (!Number.isFinite(days)) return TIME_NOT_AVAILABLE;
    return days < 0 || days >= 7 ? personDate(at, zone, language, now) : formatter.format(-days, "day");
  }
  const elapsed = now - instant;
  if (elapsed < -60_000) return personDate(at, zone, language, now);
  if (elapsed < 60_000) {
    return new Intl.Locale(language).language === "en" ? "just now" : formatter.format(0, "second");
  }
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return formatter.format(-minutes, "minute");
  const days = personDayDistance(at, instant, now, zone);
  if (!Number.isFinite(days)) return TIME_NOT_AVAILABLE;
  if (days >= 7 || days < 0) return personDate(at, zone, language, now);
  if (days > 0) return formatter.format(-days, "day");
  return formatter.format(-Math.floor(minutes / 60), "hour");
}
