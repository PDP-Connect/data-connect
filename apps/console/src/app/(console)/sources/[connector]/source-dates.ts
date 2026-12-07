// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatRelative } from "@pdpp/display";
import { personDate, personDay, type PersonZone } from "../../history/day-cut.ts";

/** "today", "yesterday", "N days ago" or a date, by the person's own days. */
export function recordDateLabel(value: string | null, zone: PersonZone, nowMs = Date.now()): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const days = Math.round((Date.parse(`${personDay(nowMs, zone)}T00:00:00Z`) - Date.parse(`${personDay(date.getTime(), zone)}T00:00:00Z`)) / 86_400_000);
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days > 1 && days <= 7) return `${days} days ago`;
  return sourceDateLabel(value, zone, nowMs);
}

export function sourceDateLabel(value: string | null | undefined, zone: PersonZone, now = Date.now()): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "date unavailable";
  if (Math.abs(now - date.getTime()) < 7 * 24 * 60 * 60 * 1000) {
    return formatRelative(date, now);
  }
  return personDate(date.getTime(), zone, personDay(date.getTime(), zone).slice(0, 4) !== personDay(now, zone).slice(0, 4));
}

