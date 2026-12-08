// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { relativeTime } from "@pdpp/display/relative-time";
import { personDay, type PersonZone } from "../../history/day-cut.ts";

/** "today", "yesterday", "N days ago" or a date, by the person's own days. The stored value goes in as stored. */
export function recordDateLabel(value: string | null, zone: PersonZone, language: string, now: number): string | null {
  if (!value) return null;
  const day = personDay(value, zone);
  return day ? relativeTime(day, { now, language, zone }) : null;
}

/** A relative phrase inside the week, a date after; "Time not available" when the value cannot be read. */
export function sourceDateLabel(value: string | null | undefined, zone: PersonZone, language: string, now: number): string | null {
  return value ? relativeTime(value, { now, language, zone }) : null;
}
