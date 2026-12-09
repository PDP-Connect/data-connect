// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type PersonTimeValue = string | number | null | undefined;

export type ReadTime =
  | { kind: "calendar-day"; day: string; dayMs: number }
  | { kind: "wall-time"; day: string; dayMs: number; wallMs: number }
  | { kind: "instant"; ms: number }
  | { kind: "unreadable" };

const WRITTEN_TIME = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2}| (?:UTC|GMT))?)?$/iu;
const UNREADABLE = { kind: "unreadable" } as const;
const MINUTE_MS = 60_000;

/** Read the stored spelling once. For a written day or wall time, UTC milliseconds are only a formatting frame. */
export function readStoredTime(value: PersonTimeValue, kind: "auto" | "written-day" = "auto"): ReadTime {
  if (value == null) return UNREADABLE;
  if (typeof value === "number") {
    if (kind === "written-day") return UNREADABLE;
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? { kind: "instant", ms } : UNREADABLE;
  }

  const parts = WRITTEN_TIME.exec(value.trim());
  if (!parts) return UNREADABLE;

  const [, day = "", hour, minute, second = "00", fraction = "", zone] = parts;
  const dayMs = Date.parse(day);
  if (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== day) return UNREADABLE;
  if (hour === undefined) return { kind: "calendar-day", day, dayMs };

  const hours = Number(hour);
  const minutes = Number(minute);
  const seconds = Number(second);
  if (hours > 23 || minutes > 59 || seconds > 59) return UNREADABLE;
  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, "0"));
  const wallMs = dayMs + (hours * 60 + minutes) * MINUTE_MS + seconds * 1000 + milliseconds;
  if (zone === undefined) {
    return kind === "written-day" ? { kind: "calendar-day", day, dayMs } : { kind: "wall-time", day, dayMs, wallMs };
  }
  if (zone[0] !== "+" && zone[0] !== "-") {
    return kind === "written-day" ? { kind: "calendar-day", day, dayMs } : { kind: "instant", ms: wallMs };
  }

  const offsetHours = Number(zone.slice(1, 3));
  const offsetMinutes = Number(zone.slice(-2));
  if (offsetHours > 23 || offsetMinutes > 59) return UNREADABLE;
  if (kind === "written-day") return { kind: "calendar-day", day, dayMs };
  const sign = zone[0] === "+" ? 1 : -1;
  return { kind: "instant", ms: wallMs - sign * (offsetHours * 60 + offsetMinutes) * MINUTE_MS };
}
