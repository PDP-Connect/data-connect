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

import { bucketStartMsInZone, hourBucketEndMsInZone, nextBucketStartMsInZone, isRealCalendarDay, startOfZoneDayMs } from "@pdpp/display/zone";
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
  zoneRangeBoundMs,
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

/** Only a written day moves with the viewer. A timestamp keeps its instant. */
export function parseStoredPlacementMs(value: string, timeZone: string): number {
  return isRealCalendarDay(value) ? startOfZoneDayMs(value, timeZone) : parseStoredInstantMs(value);
}

/** The grouped SQLite scan visits UTC quarter hours in order. Reuse the
 * current calendar interval up to its actual end, even for a partial hour. */
export function orderedBucketStarts(start = bucketStartMsInZone) {
  let current: { from: number; end: number; zone: string; unit: ExploreRecordBucketGranularity; iso: string } | undefined;
  return (ms: number, unit: ExploreRecordBucketGranularity, zone: string) => {
    if (current && current.unit === unit && current.zone === zone && ms >= current.from && ms < current.end) {
      return current.iso;
    }
    const key = start(ms, unit, zone);
    const end = unit === "hour" ? hourBucketEndMsInZone(ms, zone) : nextBucketStartMsInZone(key, unit, zone);
    current = { from: ms, end, zone, unit, iso: new Date(key).toISOString() };
    return current.iso;
  };
}
