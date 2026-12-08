// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { relativeTime } from "@pdpp/display/relative-time";
import { personDay, type PersonZone } from "../../history/day-cut.ts";

/** "today", "yesterday", "N days ago" or a date, by the person's own days. */
export function recordDateLabel(value: string | null, zone: PersonZone, language: string, nowMs = Date.now()): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return relativeTime(personDay(ms, zone), { now: nowMs, language, zone });
}

/** A relative phrase inside the week, a date after; "Time not available" when the value cannot be read. */
export function sourceDateLabel(value: string | null | undefined, zone: PersonZone, language: string, now = Date.now()): string | null {
  if (!value) return null;
  return Number.isNaN(new Date(value).getTime()) ? TIME_NOT_AVAILABLE : relativeTime(value, { now, language, zone });
}
