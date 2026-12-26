// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personDayWindow } from "@pdpp/display/date-words";
import { parseRecordInstantKeyBigInt, subMillisecondDigits } from "./record-filters.ts";
import { sortInstant } from "./sort-instant.ts";

export interface SqliteFunctionHost {
  // biome-ignore lint/suspicious/noExplicitAny: a SQL function takes whatever values its statement passes.
  function(name: string, options: { deterministic: true }, body: (...args: any[]) => unknown): unknown;
}

/**
 * The name under which the sort position of a date is known to SQL. `sqlite-newest-indexes.ts` stores its results in the
 * file, so they may never change: a change of `sortInstant`'s rules needs a new name here. An older version that lacks
 * the new name then fails to save to such a list, which the owner sees, instead of writing the old results into the
 * index, which nobody would.
 */
export const SORT_INSTANT_FUNCTION = "pdpp_sort_instant";

const INT64_MAX = BigInt("9223372036854775807");
const INT64_MIN = BigInt("-9223372036854775808");

/**
 * Registers the server's own SQL functions. Every connection that opens the server's file needs them, right after it
 * opens: an index can call one, and without it SQLite refuses every write to `records`, `VACUUM` and `integrity_check`.
 */
export function registerSqliteFunctions(raw: SqliteFunctionHost): void {
  // A grant's time value is decided by the one reader every backend shares, not by SQLite's own
  // ISO text or a numeric epoch (seconds or milliseconds). A type that is not NULL, `date` or `date-time` reads
  // nothing. The key is clamped to SQLite's int64 range: a nanosecond-scale epoch's key exceeds it and
  // better-sqlite3 throws on an out-of-range BigInt, failing the whole query; clamping preserves every
  // comparison against a four-digit-year bound.
  raw.function("pdpp_instant_key", { deterministic: true }, (at: unknown, type: unknown) => {
    if (!((typeof at === "string" || typeof at === "number") && (type === null || type === "date" || type === "date-time"))) {
      return null;
    }
    const key = parseRecordInstantKeyBigInt(at, type ?? undefined);
    if (key === null) {
      return null;
    }
    return key > INT64_MAX ? INT64_MAX : key < INT64_MIN ? INT64_MIN : key;
  });
  // What decides between two values with one key: the digits of a second below the millisecond.
  raw.function("pdpp_instant_digits", { deterministic: true }, (at) => subMillisecondDigits(at));
  // The order of a stream sorted by a date or date-time: the instant the value names, not its text.
  raw.function(SORT_INSTANT_FUNCTION, { deterministic: true }, (at: unknown) => sortInstant(at) ?? null);
  raw.function("pdpp_history_day", { deterministic: true }, (at: unknown, zone: unknown) =>
    typeof at === "string" && typeof zone === "string" ? personDayWindow(at, zone)?.day ?? null : null);
}
