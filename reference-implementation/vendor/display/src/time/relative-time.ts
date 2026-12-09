// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatReadDate, formatReadDateTime, isValidPersonZone, readTimeDayDistance, TIME_NOT_AVAILABLE, type PersonZone } from "./date-words.ts";
import { readStoredTime, type PersonTimeValue, type ReadTime } from "./read-stored-time.ts";

type RelativeTimeOptions = { now: number; language: string; zone: PersonZone };

/** The phrase only. The caller supplies any lead-in, e.g. “Updated”. */
export function relativeTime(value: PersonTimeValue, options: RelativeTimeOptions): string {
  return formatReadRelativeTime(readStoredTime(value), options);
}

export function formatReadRelativeTime(read: ReadTime, { now, language, zone }: RelativeTimeOptions): string {
  if (read.kind === "unreadable") return TIME_NOT_AVAILABLE;
  if (read.kind === "wall-time") return formatReadDateTime(read, zone, language, now);

  const formatter = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
  if (read.kind === "calendar-day") {
    // No time of day: count calendar days in the person's zone.
    const days = readTimeDayDistance(read, now, zone);
    return !Number.isFinite(days) || days < 0 || days >= 7
      ? formatReadDate(read, zone, language, now)
      : formatter.format(-days, "day");
  }

  if ((typeof zone === "string" && !isValidPersonZone(zone)) || !Number.isFinite(new Date(now).getTime())) return TIME_NOT_AVAILABLE;
  const elapsed = now - read.ms;
  if (elapsed < 0) return formatReadDate(read, zone, language, now);
  if (elapsed < 60_000) {
    return new Intl.Locale(language).language === "en" ? "just now" : formatter.format(0, "second");
  }
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return formatter.format(-minutes, "minute");
  const days = readTimeDayDistance(read, now, zone);
  if (!Number.isFinite(days)) return TIME_NOT_AVAILABLE;
  if (days >= 7 || days < 0) return formatReadDate(read, zone, language, now);
  if (days > 0) return formatter.format(-days, "day");
  return formatter.format(-Math.floor(minutes / 60), "hour");
}

/** Calendar labels next to dated items can use sentence or heading case. */
export function relativeDayWord(delta: -1 | 0 | 1, language: string, heading = false): string {
  const word = new Intl.RelativeTimeFormat(language, { numeric: "auto" }).format(delta, "day");
  if (!heading) return word;
  const [first = "", ...rest] = Array.from(word);
  return first.toLocaleUpperCase(language) + rest.join("");
}
