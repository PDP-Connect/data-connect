// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personDayWindow } from "@pdpp/display/date-words";
import { parseRecordInstantKeyBigInt, subMillisecondDigits } from "./record-filters.ts";
import { sortInstant } from "./sort-instant.ts";

export interface SqliteFunctionHost {
  function(name: string, options: { deterministic: true }, body: (...args: unknown[]) => unknown): unknown;
}

/**
 * The name under which the sort position of a date is known to SQL. `sqlite-newest-indexes.ts` stores its results in the
 * file, so they may never change: a change of `sortInstant`'s rules needs a new name here. An older version that lacks
 * the new name then fails to save to such a list, which the owner sees, instead of writing the old results into the
 * index, which nobody would.
 */
export const SORT_INSTANT_FUNCTION = "pdpp_sort_instant";

/**
 * Registers the server's own SQL functions. Every connection that opens the server's file needs them, right after it
 * opens: an index can call one, and without it SQLite refuses every write to `records`, `VACUUM` and `integrity_check`.
 */
export function registerSqliteFunctions(raw: SqliteFunctionHost): void {
  // A grant's time value is decided by the one reader every backend shares, not by SQLite's own. A type that is
  // not NULL, `date` or `date-time` reads nothing.
  raw.function("pdpp_instant_key", { deterministic: true }, (at: unknown, type: unknown) =>
    type === null || type === "date" || type === "date-time" ? parseRecordInstantKeyBigInt(at, type ?? undefined) : null
  );
  // What decides between two values with one key: the digits of a second below the millisecond.
  raw.function("pdpp_instant_digits", { deterministic: true }, (at) => subMillisecondDigits(at));
  // The order of a stream sorted by a date or date-time: the instant the value names, not its text.
  raw.function(SORT_INSTANT_FUNCTION, { deterministic: true }, (at: unknown) => sortInstant(at) ?? null);
  const historyDay = rememberedHistoryDay();
  raw.function("pdpp_history_day", { deterministic: true }, (at: unknown, zone: unknown) =>
    typeof at === "string" && typeof zone === "string" ? historyDay(at, zone) : null);
}

/** What strftime('%Y-%m-%dT%H:%M:%fZ') writes for a four-digit year. In this form the order of the text is the order of time. */
const UTC_MILLISECOND_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const REMEMBERED_DAYS = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The local day of an instant, as `personDayWindow` decides it. The history pages ask for the day of every event they
 * read, and each answer costs a run of the calendar library, so a day of 24 hours is worked out once and remembered with
 * its start and end. A day on which the clocks change is asked for each time: where they go back just after midnight
 * (Goose Bay until 2011), the day before comes back for an hour, and one start and one end cannot say that.
 * `at` is a time that SQLite's strftime wrote: it is not checked again.
 */
export function rememberedHistoryDay(): (at: string, zone: string) => string | null {
  const windows = new Map<string, { day: string; end: string; start: string }[]>();
  let count = 0;
  // Events are mostly read in the order of time, so the next one usually falls into the same day as the last one.
  let last = { day: "", end: "", start: "", zone: "" };
  return (at, zone) => {
    if (at >= last.start && at < last.end && zone === last.zone && at.length === 24 && at[10] === "T" && at[23] === "Z") return last.day;
    // Before 1900 the calendar functions disagree about two-digit years.
    if (!UTC_MILLISECOND_TIME.test(at) || at < "1900") return personDayWindow(at, zone)?.day ?? null;
    // One UTC date touches at most a few local days: they are looked through in turn.
    const key = `${at.slice(0, 10)} ${zone}`;
    const known = windows.get(key)?.find(window => at >= window.start && at < window.end);
    if (known) { last = { ...known, zone }; return known.day; }
    const window = personDayWindow(at, zone);
    if (!window) return null;
    const [startMs, endMs] = window.bounds();
    if (endMs - startMs !== DAY_MS) return window.day;
    const [start, end] = [new Date(startMs).toISOString(), new Date(endMs).toISOString()];
    if (count >= REMEMBERED_DAYS) { windows.clear(); count = 0; }
    windows.set(key, [...(windows.get(key) ?? []), { day: window.day, end, start }]);
    count++;
    last = { day: window.day, end, start, zone };
    return window.day;
  };
}
