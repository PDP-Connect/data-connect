// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reference Explore bucket-count operation.
 *
 * Pure operation layer: validates the owner-console request shape, resolves the
 * dense calendar series from backend sparse aggregate rows, and never imports an
 * HTTP framework or storage backend directly.
 */

import {
  bucketStartMsInZone,
  dayStartMsInZone,
  hourBucketEndMsInZone,
  hourBucketRunStartMsInZone,
  isRealCalendarDay,
  isValidTimeZone,
  nextBucketStartMsInZone,
  parseStoredInstantMs,
} from "./zone.ts";

export const EXPLORE_RECORD_BUCKET_GRANULARITIES = ["hour", "day", "week", "month", "quarter", "year"] as const;

export type ExploreRecordBucketGranularity = (typeof EXPLORE_RECORD_BUCKET_GRANULARITIES)[number];

export interface ExploreRecordBucketsInput {
  readonly connectionIds?: readonly string[] | null;
  readonly excludeConnectionIds?: readonly string[] | null;
  readonly excludeStreams?: readonly string[] | null;
  readonly granularity?: ExploreRecordBucketGranularity | "auto" | string | null;
  readonly now?: string | null;
  readonly since?: string | null;
  readonly streams?: readonly string[] | null;
  readonly timeZone?: string | null;
  readonly until?: string | null;
}

export interface ExploreRecordBucketQueryInput {
  readonly connectionIds?: readonly string[];
  readonly excludeConnectionIds?: readonly string[];
  readonly excludeStreams?: readonly string[];
  readonly granularity: ExploreRecordBucketGranularity | "auto";
  readonly since?: string;
  readonly streams?: readonly string[];
  /** The IANA zone whose calendar the buckets follow ("UTC" when the caller named none). */
  readonly timeZone: string;
  readonly until: string;
}

export interface ExploreRecordBucketSparseRow {
  readonly bucketStart: string | null;
  readonly count: number;
  readonly extentCount: number;
  readonly extentEnd: string | null;
  readonly extentStart: string | null;
  readonly granularity: ExploreRecordBucketGranularity;
}

export interface ExploreRecordBucketsDependencies {
  fetchBucketRows: (
    input: ExploreRecordBucketQueryInput
  ) => readonly ExploreRecordBucketSparseRow[] | Promise<readonly ExploreRecordBucketSparseRow[]>;
}

export interface ExploreRecordBucket {
  readonly count: number;
  readonly end: string;
  readonly start: string;
}

export interface ExploreRecordBucketsOutput {
  readonly buckets: readonly ExploreRecordBucket[];
  readonly extent: {
    readonly start: string | null;
    readonly end: string | null;
    readonly count: number;
  };
  readonly granularity: ExploreRecordBucketGranularity;
  readonly object: "explore_record_buckets";
  readonly time_zone: string;
}

export class InvalidExploreRecordBucketsRequestError extends Error {
  readonly code = "invalid_request";
}

const MAX_DENSE_BUCKETS = 5000;

function normalizeStringList(values: readonly string[] | null | undefined): readonly string[] | undefined {
  if (!values || values.length === 0) {
    return;
  }
  const normalized = Array.from(
    new Set(values.map((value) => String(value).trim()).filter((value) => value.length > 0))
  );
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeGranularity(raw: ExploreRecordBucketsInput["granularity"]): ExploreRecordBucketGranularity | "auto" {
  if (raw === null || raw === undefined) {
    return "auto";
  }
  const value = String(raw).trim();
  if (value === "") {
    return "auto";
  }
  if (value === "auto" || EXPLORE_RECORD_BUCKET_GRANULARITIES.includes(value as ExploreRecordBucketGranularity)) {
    return value as ExploreRecordBucketGranularity | "auto";
  }
  throw new InvalidExploreRecordBucketsRequestError(
    `granularity must be one of auto, ${EXPLORE_RECORD_BUCKET_GRANULARITIES.join(", ")}`
  );
}

/**
 * A `since`/`until` bound as an ISO instant. A bare date is a calendar day in the
 * caller's zone: its first instant for `since`, its last millisecond for `until`.
 */
function normalizeInstant(raw: string | null | undefined, boundary: "start" | "end", timeZone: string): string | undefined {
  if (raw === null || raw === undefined || raw === "") {
    return;
  }
  const value = String(raw).trim();
  // biome-ignore lint/performance/useTopLevelRegex: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  const isDay = /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (isDay && !isRealCalendarDay(value)) {
    throw new InvalidExploreRecordBucketsRequestError(
      `${boundary === "start" ? "since" : "until"} must be a date that exists (YYYY-MM-DD), got ${value}`
    );
  }
  const ms = isDay
    ? boundary === "start"
      ? dayStartMsInZone(value, timeZone)
      : nextDayStartMs(value, timeZone) - 1
    : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new InvalidExploreRecordBucketsRequestError(
      `${boundary === "start" ? "since" : "until"} must be a date or date-time`
    );
  }
  return new Date(ms).toISOString();
}

function nextDayStartMs(day: string, timeZone: string): number {
  return nextBucketStartMsInZone(dayStartMsInZone(day, timeZone), "day", timeZone);
}

function normalizeNow(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === "") {
    return new Date().toISOString();
  }
  const ms = Date.parse(String(raw));
  if (!Number.isFinite(ms)) {
    throw new InvalidExploreRecordBucketsRequestError("now must be a date-time");
  }
  return new Date(ms).toISOString();
}

function denseBuckets(
  rows: readonly ExploreRecordBucketSparseRow[],
  granularity: ExploreRecordBucketGranularity,
  timeZone: string
): readonly ExploreRecordBucket[] {
  // biome-ignore lint/style/useDestructuring: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  const first = rows[0];
  if (!(first?.extentStart && first.extentEnd) || first.extentCount === 0) {
    return [];
  }

  // Every counted record is in exactly one bucket: rows with the same bucket add up (none overwrites another), a row
  // with no bucket is an error (its records would vanish from the chart), and what the buckets hold must add up to
  // what the database counted for the whole extent.
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!row.bucketStart) {
      throw new Error(`bucket row without a bucket in ${timeZone} (${granularity}): ${Number(row.count ?? 0)} records`);
    }
    const key = new Date(row.bucketStart).toISOString();
    counts.set(key, (counts.get(key) ?? 0) + Number(row.count ?? 0));
  }
  const measured = [...counts.values()].reduce((sum, count) => sum + count, 0);
  if (measured !== Number(first.extentCount)) {
    throw new Error(
      `bucket counts do not add up to the extent in ${timeZone} (${granularity}): ${measured} of ${Number(first.extentCount)}`
    );
  }

  const extentStartMs = parseStoredInstantMs(first.extentStart);
  const extentEndMs = parseStoredInstantMs(first.extentEnd);
  const buckets: ExploreRecordBucket[] = [];
  // `key` is how the database grouped the records (an instant, internal); `startMs`/`endMs` are the bucket's true
  // bounds, which is what the response returns. They differ only across a clock change shorter than an hour.
  let lastKey: number | null = null;
  const push = (key: number, startMs: number, endMs: number) => {
    const previous = buckets.at(-1);
    if (previous && lastKey === key) {
      // Two runs of local hours the grouping cuts to one key (a 45-minute zone across its clock change): one bucket.
      buckets[buckets.length - 1] = { ...previous, end: new Date(endMs).toISOString() };
      return;
    }
    if (buckets.length >= MAX_DENSE_BUCKETS) {
      throw new InvalidExploreRecordBucketsRequestError(`bucket response would exceed ${MAX_DENSE_BUCKETS} buckets`);
    }
    if (previous && !(startMs >= Date.parse(previous.end) && (lastKey === null || key > lastKey))) {
      throw new Error(`bucket bounds overlap or go backwards in ${timeZone} at ${new Date(startMs).toISOString()} (${granularity})`);
    }
    lastKey = key;
    buckets.push({
      count: counts.get(new Date(key).toISOString()) ?? 0,
      end: new Date(endMs).toISOString(),
      start: new Date(startMs).toISOString(),
    });
  };

  if (granularity === "hour") {
    // A local hour ends at the next local :00 or at a clock change, whichever is first, so the hours are walked
    // from instants with the same boundaries the grouping uses: they are not always one hour apart.
    let cursor = extentStartMs;
    while (cursor <= extentEndMs) {
      const end = hourBucketEndMsInZone(cursor, timeZone);
      if (!(end > cursor)) {
        throw new Error(`bucket boundary did not advance in ${timeZone} at ${new Date(cursor).toISOString()} (hour)`);
      }
      push(bucketStartMsInZone(cursor, "hour", timeZone), hourBucketRunStartMsInZone(cursor, timeZone), end);
      cursor = end;
    }
  } else {
    const endMs = bucketStartMsInZone(extentEndMs, granularity, timeZone);
    let cursor = bucketStartMsInZone(extentStartMs, granularity, timeZone);
    while (cursor <= endMs) {
      const next = nextBucketStartMsInZone(cursor, granularity, timeZone);
      if (!(next > cursor)) {
        // A step that does not move forward would never end: that is a bug in the boundary math, not a request.
        throw new Error(`bucket boundary did not advance in ${timeZone} at ${new Date(cursor).toISOString()} (${granularity})`);
      }
      push(cursor, cursor, next);
      cursor = next;
    }
  }

  // No count may be lost by the fill: every bucket the database returned has to be one of the dense buckets.
  const filled = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  if (filled !== measured) {
    throw new Error(`bucket fill lost records in ${timeZone} (${granularity}): ${filled} of ${measured}`);
  }
  return buckets;
}

export async function executeExploreRecordBuckets(
  input: ExploreRecordBucketsInput,
  deps: ExploreRecordBucketsDependencies
): Promise<ExploreRecordBucketsOutput> {
  const timeZone =
    input.timeZone === null || input.timeZone === undefined || input.timeZone === ""
      ? "UTC"
      : String(input.timeZone).trim();
  if (!isValidTimeZone(timeZone)) {
    throw new InvalidExploreRecordBucketsRequestError("time_zone must be an IANA time zone name such as UTC or America/Chicago");
  }

  const since = normalizeInstant(input.since, "start", timeZone);
  const until = normalizeInstant(input.until, "end", timeZone) ?? normalizeNow(input.now);
  if (since && Date.parse(since) > Date.parse(until)) {
    throw new InvalidExploreRecordBucketsRequestError("since must be before until");
  }

  const connectionIds = normalizeStringList(input.connectionIds);
  const streams = normalizeStringList(input.streams);
  const excludeConnectionIds = normalizeStringList(input.excludeConnectionIds);
  const excludeStreams = normalizeStringList(input.excludeStreams);
  const queryInput: ExploreRecordBucketQueryInput = {
    ...(connectionIds ? { connectionIds } : {}),
    ...(streams ? { streams } : {}),
    ...(excludeConnectionIds ? { excludeConnectionIds } : {}),
    ...(excludeStreams ? { excludeStreams } : {}),
    ...(since ? { since } : {}),
    granularity: normalizeGranularity(input.granularity),
    timeZone,
    until,
  };

  const rows = await deps.fetchBucketRows(queryInput);
  // biome-ignore lint/style/useDestructuring: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  const first = rows[0];
  const granularity = first?.granularity ?? (queryInput.granularity === "auto" ? "day" : queryInput.granularity);

  return {
    buckets: denseBuckets(rows, granularity, timeZone),
    extent: {
      count: Number(first?.extentCount ?? 0),
      end: first?.extentEnd ?? null,
      start: first?.extentStart ?? null,
    },
    granularity,
    object: "explore_record_buckets",
    time_zone: timeZone,
  };
}
