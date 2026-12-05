// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Calendar-boundary math in a named IANA time zone, for the Explore bucket aggregate. The wall-time algorithm
 * itself is `@pdpp/display/zone`, shared with the console's date chip and over-time chart so a bucket and a day
 * boundary can never disagree. What stays here is how a stored timestamp is read.
 *
 * Both storage backends must agree with these functions: Postgres computes the same boundary with
 * `date_trunc(… AT TIME ZONE zone)`, and SQLite (which has no zone database) calls `bucketStartMsInZone`
 * itself through a registered function.
 */

import { bucketStartMsInZone } from "@pdpp/display/zone";
import type { ExploreRecordBucketGranularity } from "./index.ts";

// biome-ignore lint/performance/noBarrelFile: one import surface for the operation and its tests.
export {
  bucketStartMsInZone,
  hourBucketEndMsInZone,
  hourBucketRunStartMsInZone,
  isRealCalendarDay,
  isValidTimeZone,
  nextBucketStartMsInZone,
  startOfZoneDayMs as dayStartMsInZone,
} from "@pdpp/display/zone";

const NAIVE_INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/**
 * Parse a stored timestamp to an instant. A timestamp written without a zone is UTC,
 * as SQLite's date functions read it; the runtime's own zone never enters.
 */
export function parseStoredInstantMs(value: string): number {
  const text = value.trim();
  return Date.parse(NAIVE_INSTANT.test(text) ? `${text.replace(" ", "T")}Z` : text);
}

/** The bucket start for a stored timestamp as the ISO string both backends return, or null when unparseable. */
export function bucketStartIsoInZone(
  value: string | null,
  granularity: ExploreRecordBucketGranularity,
  timeZone: string
): string | null {
  if (value === null || value === "") {
    return null;
  }
  const ms = parseStoredInstantMs(value);
  return Number.isNaN(ms) ? null : new Date(bucketStartMsInZone(ms, granularity, timeZone)).toISOString();
}

type BucketStartIso = typeof bucketStartIsoInZone;

/**
 * `bucketStartIsoInZone` remembered by (granularity, zone, the minute the instant falls in). A bucket is an hour or
 * more, so every record in one minute lands in the same bucket and the zone arithmetic runs once per minute instead
 * of once per row. The memory is bounded: when it holds `limit` entries it starts over. Only the first answer for a
 * minute is kept; an unparseable value is never kept.
 */
export function memoisedBucketStartIsoInZone(compute: BucketStartIso = bucketStartIsoInZone, limit = 20_000): BucketStartIso {
  const remembered = new Map<string, string>();
  return (value, granularity, timeZone) => {
    if (value === null || value === "") {
      return null;
    }
    const ms = parseStoredInstantMs(value);
    if (Number.isNaN(ms)) {
      return null;
    }
    const key = `${granularity}|${timeZone}|${Math.floor(ms / 60_000)}`;
    const known = remembered.get(key);
    if (known !== undefined) {
      return known;
    }
    const answer = compute(value, granularity, timeZone);
    if (answer !== null) {
      if (remembered.size >= limit) {
        remembered.clear();
      }
      remembered.set(key, answer);
    }
    return answer;
  };
}
