// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { executeExploreTimeline, executeExploreUpcoming } from "../operations/rs-explore-timeline/index.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  executeExploreRecordBuckets,
  InvalidExploreRecordBucketsRequestError,
} from "../operations/rs-explore-record-buckets/index.ts";
import {
  bucketStartMsInZone,
  dayStartMsInZone,
  isValidTimeZone,
  orderedBucketStarts,
  nextBucketStartMsInZone,
} from "../operations/rs-explore-record-buckets/zone.ts";
import { mapBucketsResponseToSeries } from "../vendor/operator-ui/src/explore/over-time-chart-bucket-mapping.ts";
import { startOfNextZoneDayMs, startOfZoneDayMs } from "../vendor/operator-ui/src/explore/zone-day.ts";
import type { ExploreRecordBucketsResponse } from "../vendor/operator-ui/src/lib/rs-client.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
  buildExploreRecordBucketsDeps,
  buildExploreTimelineDeps,
  buildPostgresExploreRecordBucketsDeps,
  buildSqliteExploreRecordBucketsDeps,
} from "../server/explore-timeline-substrate.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { __setFirstCopyClockForTest } from "../server/storage-utils.ts";

// These fixtures place records by the dates they pass as emitted_at, so each is first copied at its emitted_at.
__setFirstCopyClockForTest((emittedAt) => emittedAt);

const LOS_ANGELES = "America/Los_Angeles";
const iso = (ms: number) => new Date(ms).toISOString();

test("a calendar day in Los Angeles starts at local midnight, across a daylight-saving change", () => {
  assert.equal(iso(bucketStartMsInZone(Date.parse("2026-12-05T07:30:00Z"), "day", LOS_ANGELES)), "2026-12-04T08:00:00.000Z");
  assert.equal(iso(bucketStartMsInZone(Date.parse("2026-07-05T06:30:00Z"), "day", LOS_ANGELES)), "2026-07-04T07:00:00.000Z");
  // The day the clocks go forward is 23 hours long; the day they go back is 25.
  const springForward = dayStartMsInZone("2026-03-08", LOS_ANGELES);
  assert.equal(nextBucketStartMsInZone(springForward, "day", LOS_ANGELES) - springForward, 23 * 3_600_000);
  const fallBack = dayStartMsInZone("2026-11-01", LOS_ANGELES);
  assert.equal(nextBucketStartMsInZone(fallBack, "day", LOS_ANGELES) - fallBack, 25 * 3_600_000);
});

test("weeks start on Monday, months and years on the first, in the person's zone", () => {
  // Sunday 2026-12-06 20:00 in Los Angeles is Monday 04:00Z: still the week of Nov 30 there.
  assert.equal(iso(bucketStartMsInZone(Date.parse("2026-12-07T04:00:00Z"), "week", LOS_ANGELES)), "2026-11-30T08:00:00.000Z");
  assert.equal(iso(bucketStartMsInZone(Date.parse("2027-01-01T03:00:00Z"), "month", LOS_ANGELES)), "2026-12-01T08:00:00.000Z");
  assert.equal(iso(bucketStartMsInZone(Date.parse("2027-01-01T03:00:00Z"), "year", LOS_ANGELES)), "2026-01-01T08:00:00.000Z");
  assert.equal(iso(bucketStartMsInZone(Date.parse("2026-12-31T20:00:00Z"), "quarter", LOS_ANGELES)), "2026-10-01T07:00:00.000Z");
});

test("an hour starts on the person's hour, even in a zone that is a half hour off UTC", () => {
  assert.equal(iso(bucketStartMsInZone(Date.parse("2026-12-05T10:10:00Z"), "hour", "Asia/Kolkata")), "2026-12-05T09:30:00.000Z");
});

test("a zone name the runtime does not know is refused", async () => {
  assert.equal(isValidTimeZone("America/Chicago"), true);
  assert.equal(isValidTimeZone("Not/AZone"), false);
  await assert.rejects(
    executeExploreRecordBuckets({ timeZone: "Not/AZone" }, { fetchBucketRows: () => [] }),
    InvalidExploreRecordBucketsRequestError
  );
});

// Samoa skipped 30 Dec 2011: the clocks went from 23:59:59 on 29 Dec (UTC-10) to 00:00:00 on 31 Dec (UTC+14).
const APIA = "Pacific/Apia";

const sparse = (bucketStart: string | null, count: number, extentCount: number) => ({
  bucketStart,
  count,
  extentCount,
  extentEnd: "2026-12-05T01:00:00.000Z",
  extentStart: "2026-12-05T00:00:00.000Z",
  granularity: "hour" as const,
});

test("rows for one bucket add up, and what the buckets hold equals what the database counted", async () => {
  const run = (rows: ReturnType<typeof sparse>[]) =>
    executeExploreRecordBuckets({ granularity: "hour", now: "2030-01-01T00:00:00.000Z" }, { fetchBucketRows: () => rows });
  // Two rows with the same bucket are 1 + 2 records in it, not 2.
  const added = await run([
    sparse("2026-12-05T00:00:00.000Z", 1, 4),
    sparse("2026-12-05T00:00:00.000Z", 2, 4),
    sparse("2026-12-05T01:00:00.000Z", 1, 4),
  ]);
  assert.deepEqual(added.buckets.map((bucket) => bucket.count), [3, 1]);
  // Buckets that hold fewer records than the database counted for the extent are an error.
  await assert.rejects(run([sparse("2026-12-05T00:00:00.000Z", 1, 3)]), /do not add up to the extent/);
  // Records the database could not place (no bucket) are a stated gap, and what is placed plus what is not still has
  // to equal the count: 1 placed + 2 unplaced is not 4.
  await assert.rejects(run([sparse("2026-12-05T00:00:00.000Z", 1, 4), sparse(null, 2, 4)]), /do not add up to the extent/);
});

test("records whose time cannot be read are counted as a gap, and the rest of the chart still draws", async () => {
  const run = (rows: ReturnType<typeof sparse>[]) =>
    executeExploreRecordBuckets({ granularity: "hour", now: "2030-01-01T00:00:00.000Z" }, { fetchBucketRows: () => rows });
  // 1 + 1 records have a bucket, 2 have none: the chart keeps its buckets and says how many are not on it.
  const gap = await run([
    sparse(null, 2, 4),
    sparse("2026-12-05T00:00:00.000Z", 1, 4),
    sparse("2026-12-05T01:00:00.000Z", 1, 4),
  ]);
  assert.deepEqual(gap.buckets.map((bucket) => bucket.count), [1, 1]);
  // The response keeps its published shape: the count includes the undated records, the buckets hold the placed ones.
  assert.equal(gap.extent.count, 4);
  assert.deepEqual(Object.keys(gap.extent).sort(), ["count", "end", "start"]);
  const clean = await run([sparse("2026-12-05T00:00:00.000Z", 1, 2), sparse("2026-12-05T01:00:00.000Z", 1, 2)]);
  assert.deepEqual(Object.keys(clean.extent).sort(), ["count", "end", "start"]);
  // The earliest and latest stored text can be the unreadable values themselves: the walk then runs between the
  // buckets that do exist.
  const unreadableEnds = await run([
    { ...sparse(null, 1, 3), extentEnd: "not a date", extentStart: "2026-12-05T00:00:00.000Z" },
    { ...sparse("2026-12-05T00:00:00.000Z", 1, 3), extentEnd: "not a date" },
    { ...sparse("2026-12-05T02:00:00.000Z", 1, 3), extentEnd: "not a date" },
  ]);
  assert.deepEqual(unreadableEnds.buckets.map((bucket) => [bucket.start, bucket.count]), [
    ["2026-12-05T00:00:00.000Z", 1],
    ["2026-12-05T01:00:00.000Z", 0],
    ["2026-12-05T02:00:00.000Z", 1],
  ]);
  assert.equal(unreadableEnds.extent.count, 3);
  assert.deepEqual(Object.keys(unreadableEnds.extent).sort(), ["count", "end", "start"]);
  // Every record unplaced: no buckets, all of them counted as the gap.
  const none = await run([{ ...sparse(null, 3, 3), extentEnd: "x", extentStart: "y" }]);
  assert.deepEqual(none.buckets, []);
  assert.equal(none.extent.count, 3);
  assert.deepEqual(Object.keys(none.extent).sort(), ["count", "end", "start"]);
});

test("ordered quarter hours reuse one zone calculation per calendar day across the clock change", () => {
  let computed = 0;
  const key = orderedBucketStarts((ms, unit, zone) => {
    computed += 1;
    return bucketStartMsInZone(ms, unit, zone);
  });
  const zone = "America/Chicago";
  const first = dayStartMsInZone("2026-03-07", zone);
  const end = dayStartMsInZone("2026-03-10", zone);
  for (let ms = first; ms < end; ms += 900_000) {
    for (const instant of [ms, ms + 899_999]) {
      assert.equal(key(instant, "day", zone), iso(bucketStartMsInZone(instant, "day", zone)));
    }
  }
  assert.equal(computed, 3);
  // A cut quarter, another unit or a new zone can return to earlier instants.
  for (const [ms, unit, name] of [[first, "day", zone], [first, "hour", zone], [first, "hour", "UTC"]] as const) {
    assert.equal(key(ms, unit, name), iso(bucketStartMsInZone(ms, unit, name)));
  }
});

test("a bare date that is not on any calendar is refused, never rolled into the next month", async () => {
  for (const day of ["2026-13-01", "2026-01-00", "2026-02-30", "2026-04-31", "2025-02-29"]) {
    assert.throws(() => startOfZoneDayMs(day, "UTC"), RangeError, `${day} has no start`);
    assert.throws(() => startOfNextZoneDayMs(day, LOS_ANGELES), RangeError, `${day} has no end`);
    for (const bound of ["since", "until"] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: few cases, ordered.
      await assert.rejects(
        executeExploreRecordBuckets({ granularity: "day", [bound]: day, now: "2026-12-06T00:00:00.000Z" }, { fetchBucketRows: () => [] }),
        (error) => error instanceof InvalidExploreRecordBucketsRequestError && error.code === "invalid_request",
        `${bound}=${day}`
      );
    }
  }
  // A real leap day and the last day of a month are accepted.
  assert.equal(iso(startOfZoneDayMs("2028-02-29", "UTC")), "2028-02-29T00:00:00.000Z");
  assert.equal(iso(startOfNextZoneDayMs("2026-12-31", "UTC")), "2027-01-01T00:00:00.000Z");
});

test("a calendar day that never happened has no start of its own, and the day walk steps over it", () => {
  const dec29 = bucketStartMsInZone(Date.parse("2011-12-29T20:00:00Z"), "day", APIA);
  assert.equal(iso(dec29), "2011-12-29T10:00:00.000Z");
  // The next day that exists is 31 Dec, which starts at the moment the clocks jumped.
  const next = nextBucketStartMsInZone(dec29, "day", APIA);
  assert.equal(iso(next), "2011-12-30T10:00:00.000Z");
  assert.ok(next > dec29);
  assert.equal(iso(bucketStartMsInZone(Date.parse("2011-12-31T05:00:00Z"), "day", APIA)), "2011-12-30T10:00:00.000Z");
  // The skipped date resolves to the first instant after the gap, never to the day before.
  assert.equal(iso(dayStartMsInZone("2011-12-30", APIA)), "2011-12-30T10:00:00.000Z");
  // Weeks and months across the skipped day still step forward.
  for (const granularity of ["week", "month", "quarter", "year"] as const) {
    const start = bucketStartMsInZone(Date.parse("2011-12-29T20:00:00Z"), granularity, APIA);
    assert.ok(nextBucketStartMsInZone(start, granularity, APIA) > start, granularity);
  }
});

// Lord Howe's clocks go back 30 minutes, not an hour: 02:00 (UTC+11) becomes 01:30 (UTC+10:30) on 5 Apr 2026,
// 15:00Z on the 4th. The wall hours 01:30 to 02:00 happen twice, and the local hours stop being an hour apart.
const LORD_HOWE = "Australia/Lord_Howe";

/** Sparse rows as the database gives them: one count per bucket the records fall in. */
function sparseFor(instants: readonly string[], timeZone: string) {
  const counts = new Map<string, number>();
  for (const instant of instants) {
    const key = iso(bucketStartMsInZone(Date.parse(instant), "hour", timeZone));
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const sorted = [...instants].sort();
  return [...counts.entries()].map(([bucketStart, count]) => ({
    bucketStart,
    count,
    extentCount: instants.length,
    extentEnd: sorted.at(-1) ?? null,
    extentStart: sorted[0] ?? null,
    granularity: "hour" as const,
  }));
}

async function hourFill(instants: readonly string[], timeZone: string) {
  const deps = { fetchBucketRows: () => sparseFor(instants, timeZone) };
  return await executeExploreRecordBuckets({ granularity: "hour", now: "2030-01-01T00:00:00.000Z", timeZone }, deps);
}

test("across Lord Howe's 30-minute fall-back no record is dropped from the hour fill", async () => {
  // 01:45 (UTC+11), 01:45 again (UTC+10:30), 02:15: three different local hours, not one hour apart.
  const instants = ["2026-04-04T14:45:00.000Z", "2026-04-04T15:15:00.000Z", "2026-04-04T15:45:00.000Z"];
  const result = await hourFill(instants, LORD_HOWE);
  assert.deepEqual(
    result.buckets.map((bucket) => [bucket.start, bucket.count]),
    [
      ["2026-04-04T14:00:00.000Z", 1],
      ["2026-04-04T15:00:00.000Z", 1],
      ["2026-04-04T15:30:00.000Z", 1],
    ]
  );
  assert.equal(
    result.buckets.reduce((sum, bucket) => sum + bucket.count, 0),
    instants.length
  );
  // The bounds are the true ones: the local hour is cut where the clocks change, so the buckets never overlap.
  assert.deepEqual(
    result.buckets.map((bucket) => bucket.end),
    ["2026-04-04T15:00:00.000Z", "2026-04-04T15:30:00.000Z", "2026-04-04T16:30:00.000Z"]
  );
  // Each bucket ends where the next one starts.
  assert.deepEqual(
    result.buckets.slice(1).map((bucket) => bucket.start),
    result.buckets.slice(0, -1).map((bucket) => bucket.end)
  );
});

const quarterHours = (from: string, count: number) =>
  Array.from({ length: count }, (_, index) => new Date(Date.parse(from) + index * 900_000).toISOString());

/** Ten hours of quarter-hour records starting at each clock change, in zones that move by 15, 30 or 60 minutes. */
const WIDE_VECTORS: readonly [string, string][] = [
  [LORD_HOWE, "2026-04-04T12:00:00.000Z"], // fall-back, 30 minutes
  [LORD_HOWE, "2026-10-03T13:00:00.000Z"], // spring-forward, 30 minutes
  ["Pacific/Chatham", "2026-04-04T12:00:00.000Z"], // UTC+13:45 to +12:45
  ["Pacific/Chatham", "2026-09-26T12:00:00.000Z"], // forward
  [LOS_ANGELES, "2026-11-01T06:00:00.000Z"], // an ordinary one-hour fall-back
  [LOS_ANGELES, "2026-03-08T07:00:00.000Z"], // an ordinary one-hour spring-forward
  ["Asia/Kolkata", "2026-12-05T00:00:00.000Z"], // no change, a half hour off UTC
  ["UTC", "2026-12-05T00:00:00.000Z"],
];

interface HourBucket {
  count: number;
  end: string;
  start: string;
}

/**
 * What a bucket list must be: every record counted once, each bucket's own bounds re-select exactly its count, and
 * the buckets tile time with no overlap and no gap (each ends where the next starts), so a selection made from the
 * bounds (a brushed bar, a date window) reproduces the number on the bar.
 */
function assertExactBuckets(instants: readonly string[], buckets: readonly HourBucket[], label: string) {
  assert.equal(
    buckets.reduce((sum, bucket) => sum + bucket.count, 0),
    instants.length,
    `${label}: every record counted once`
  );
  for (const [index, bucket] of buckets.entries()) {
    assert.ok(Date.parse(bucket.end) > Date.parse(bucket.start), `${label}: ${bucket.start} ends after it starts`);
    const selected = instants.filter(
      (instant) => Date.parse(instant) >= Date.parse(bucket.start) && Date.parse(instant) < Date.parse(bucket.end)
    );
    assert.equal(selected.length, bucket.count, `${label}: [${bucket.start}, ${bucket.end}) re-selects its count`);
    const following = buckets[index + 1];
    if (following) {
      assert.equal(bucket.end, following.start, `${label}: ${bucket.end} is where the next bucket starts`);
    }
  }
}

test("the hour fill keeps every record through a clock change, and in zones off UTC by part of an hour", async () => {
  for (const [timeZone, from] of WIDE_VECTORS) {
    const instants = quarterHours(from, 40);
    // biome-ignore lint/performance/noAwaitInLoops: few cases, ordered.
    const result = await hourFill(instants, timeZone);
    assertExactBuckets(instants, result.buckets, `${timeZone} ${from}`);
  }
});

test("the fill refuses to return fewer records than the database counted", async () => {
  // A bucket the walk cannot reach (its key is outside the extent) would be a lost count: it is an error.
  const deps = {
    fetchBucketRows: () => [
      {
        bucketStart: "2026-12-05T00:00:00.000Z",
        count: 1,
        extentCount: 2,
        extentEnd: "2026-12-05T01:00:00.000Z",
        extentStart: "2026-12-05T00:00:00.000Z",
        granularity: "hour" as const,
      },
      {
        bucketStart: "2026-12-09T00:00:00.000Z",
        count: 1,
        extentCount: 2,
        extentEnd: null,
        extentStart: null,
        granularity: "hour" as const,
      },
    ],
  };
  await assert.rejects(
    executeExploreRecordBuckets({ granularity: "hour", now: "2030-01-01T00:00:00.000Z" }, deps),
    /lost records/
  );
});

test("the server and the console cut days with one function", () => {
  // Both import @pdpp/display/zone: the same function, so a bar, a chip and a bucket cannot disagree.
  assert.equal(startOfZoneDayMs, dayStartMsInZone);
  const zones = [LOS_ANGELES, APIA, "America/Sao_Paulo", LORD_HOWE, "Asia/Kolkata", "UTC"];
  for (const timeZone of zones) {
    for (const day of ["2011-12-29", "2011-12-30", "2011-12-31", "2026-03-08", "2026-11-01", "2018-11-04", "2026-04-05"]) {
      assert.ok(startOfNextZoneDayMs(day, timeZone) >= startOfZoneDayMs(day, timeZone), `${timeZone} ${day}`);
    }
  }
});

test("the dense fill across a skipped day ends, with strictly increasing buckets and no 30 Dec", async () => {
  const deps = {
    fetchBucketRows: () => [
      {
        bucketStart: "2011-12-28T10:00:00.000Z",
        count: 1,
        extentCount: 1,
        extentEnd: "2011-12-31T20:00:00.000Z",
        extentStart: "2011-12-28T20:00:00.000Z",
        granularity: "day" as const,
      },
    ],
  };
  const result = await executeExploreRecordBuckets({ granularity: "day", now: "2012-01-02T00:00:00.000Z", timeZone: APIA }, deps);
  const starts = result.buckets.map((bucket) => bucket.start);
  assert.deepEqual(starts, [
    "2011-12-28T10:00:00.000Z",
    "2011-12-29T10:00:00.000Z",
    "2011-12-30T10:00:00.000Z",
    "2011-12-31T10:00:00.000Z",
  ]);
  for (const [index, bucket] of result.buckets.entries()) {
    assert.ok(Date.parse(bucket.end) > Date.parse(bucket.start));
    const following = result.buckets[index + 1];
    if (following) {
      assert.equal(bucket.end, following.start);
    }
  }
});

test("SQLite: a record at 23:30 on Dec 4 in Los Angeles is in the Dec 4 bucket, and the dense fill follows that zone", async () => {
  initDb(":memory:");
  try {
    const partition = { connectorId: "zone_connector", connectorInstanceId: "zone_instance" };
    const records = [
      { emitted_at: "2026-12-05T07:30:00.000Z", key: "late" }, // 23:30 Dec 4 in Los Angeles
      { emitted_at: "2026-12-03T20:00:00.000Z", key: "earlier" }, // 12:00 Dec 3 in Los Angeles
    ];
    for (const record of records) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered setup is intentionally sequential.
      await ingestRecord(partition, { data: { id: record.key }, emitted_at: record.emitted_at, key: record.key, stream: "alpha" });
    }
    const deps = buildSqliteExploreRecordBucketsDeps(personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } }));
    const result = await executeExploreRecordBuckets(
      { granularity: "day", now: "2026-12-06T00:00:00.000Z", timeZone: LOS_ANGELES },
      deps
    );
    assert.equal(result.time_zone, LOS_ANGELES);
    assert.deepEqual(
      result.buckets.map((bucket) => [bucket.start, bucket.count]),
      [
        ["2026-12-03T08:00:00.000Z", 1],
        ["2026-12-04T08:00:00.000Z", 1],
      ]
    );
    // The same two records in UTC: the late one belongs to Dec 5.
    const utc = await executeExploreRecordBuckets({ granularity: "day", now: "2026-12-06T00:00:00.000Z" }, deps);
    assert.deepEqual(
      utc.buckets.map((bucket) => [bucket.start, bucket.count]),
      [
        ["2026-12-03T00:00:00.000Z", 1],
        ["2026-12-04T00:00:00.000Z", 0],
        ["2026-12-05T00:00:00.000Z", 1],
      ]
    );
    // A bare date bound is a day in the caller's zone: Dec 4 in Los Angeles holds the late record only.
    const dec4 = await executeExploreRecordBuckets(
      { granularity: "day", since: "2026-12-04", timeZone: LOS_ANGELES, until: "2026-12-04" },
      deps
    );
    assert.equal(dec4.extent.count, 1);
  } finally {
    closeDb();
  }
});

test("SQLite: a record with an unreadable time is counted as a gap, and the other days still draw", async () => {
  initDb(":memory:");
  try {
    const partition = { connectorId: "zone_connector", connectorInstanceId: "zone_instance" };
    const records = [
      { emitted_at: "2026-12-03T20:00:00.000Z", key: "earlier" },
      { emitted_at: "2026-12-05T07:30:00.000Z", key: "later" },
      // Old data: a time that is not a time. It is stored as text and reads as none.
      { emitted_at: "2026-12-04T99:99:99.000Z", key: "garbled" },
    ];
    for (const record of records) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered setup is intentionally sequential.
      await ingestRecord(partition, { data: { id: record.key }, emitted_at: record.emitted_at, key: record.key, stream: "alpha" });
    }
    const result = await executeExploreRecordBuckets(
      { granularity: "day", now: "2026-12-06T00:00:00.000Z" },
      buildSqliteExploreRecordBucketsDeps(personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } }))
    );
    // The response is the one it always was: count 3 includes the garbled record, the buckets hold the other 2.
    assert.equal(result.extent.count, 3);
    assert.deepEqual(Object.keys(result.extent).sort(), ["count", "end", "start"]);
    assert.equal(
      result.buckets.reduce((sum, bucket) => sum + bucket.count, 0),
      2
    );
    // And the chart's own mapping of that response says one record has no usable date.
    const series = mapBucketsResponseToSeries(result as unknown as ExploreRecordBucketsResponse, false);
    assert.equal(series.unplaced, 1);
    assert.equal(series.total, 3);
  } finally {
    closeDb();
  }
});

// Records around local midnight, a daylight-saving change and a week boundary in Los Angeles.
const PARITY_RECORDS = [
  "2026-03-08T09:30:00.000Z", // 01:30 Mar 8, before the clocks go forward
  "2026-03-08T11:30:00.000Z", // 04:30 Mar 8, after
  "2026-11-01T08:30:00.000Z", // 01:30 Nov 1 (first)
  "2026-11-01T09:30:00.000Z", // 01:30 Nov 1 (second, clocks went back)
  "2026-12-05T07:30:00.000Z", // 23:30 Dec 4
  "2026-12-07T07:59:00.000Z", // 23:59 Sunday Dec 6: still the week of Nov 30
  "2026-12-07T08:01:00.000Z", // 00:01 Monday Dec 7
  "2026-04-04T14:45:00.000Z", // 01:45 Apr 5 in Lord Howe, before its clocks go back half an hour
  "2026-04-04T15:15:00.000Z", // 01:45 again, after
  "2026-04-04T15:45:00.000Z", // 02:15
];
const PARITY_CASES: readonly {
  granularity: "hour" | "day" | "week" | "month";
  since?: string;
  timeZone: string;
  until?: string;
}[] = [
  { granularity: "day", timeZone: LOS_ANGELES },
  { granularity: "week", timeZone: LOS_ANGELES },
  { granularity: "month", timeZone: LOS_ANGELES },
  { granularity: "hour", since: "2026-12-05T00:00:00.000Z", timeZone: "Asia/Kolkata" },
  { granularity: "day", timeZone: "UTC" },
  // The repeated hour: 01:30 happens twice on Nov 1, an hour apart. They are two hour buckets.
  { granularity: "hour", since: "2026-11-01T06:00:00.000Z", timeZone: LOS_ANGELES, until: "2026-11-01T12:00:00.000Z" },
  // A 30-minute fall-back: the hours are not an hour apart.
  { granularity: "hour", since: "2026-04-04T14:00:00.000Z", timeZone: LORD_HOWE, until: "2026-04-04T17:00:00.000Z" },
];

async function seedParity(partition: { connectorId: string; connectorInstanceId: string }) {
  for (const [index, emitted_at] of PARITY_RECORDS.entries()) {
    // biome-ignore lint/performance/noAwaitInLoops: ordered setup is intentionally sequential.
    await ingestRecord(partition, { data: { id: `r${index}` }, emitted_at, key: `r${index}`, stream: "alpha" });
  }
}

async function bucketsFor(deps: ReturnType<typeof buildSqliteExploreRecordBucketsDeps>) {
  const out: unknown[] = [];
  for (const options of PARITY_CASES) {
    // biome-ignore lint/performance/noAwaitInLoops: cases are few and ordered.
    const result = await executeExploreRecordBuckets({ ...options, now: "2027-01-01T00:00:00.000Z" }, deps);
    out.push(result.buckets.map((bucket) => [bucket.start, bucket.end, bucket.count]));
  }
  return out;
}

/** Seed each wide vector into the database, read its hour buckets back, and give them to `check`; each vector is isolated. */
async function readWideVectors(
  makeDeps: () => ReturnType<typeof buildSqliteExploreRecordBucketsDeps>,
  partition: { connectorId: string; connectorInstanceId: string },
  reset: () => Promise<void>
) {
  const out: { buckets: readonly HourBucket[]; instants: string[]; label: string }[] = [];
  for (const [timeZone, from] of WIDE_VECTORS) {
    const instants = quarterHours(from, 40);
    for (const [index, emitted_at] of instants.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered setup is intentionally sequential.
      await ingestRecord(partition, { data: { id: `w${index}` }, emitted_at, key: `w${index}`, stream: "alpha" });
    }
    // biome-ignore lint/performance/noAwaitInLoops: each vector reads its own records, then they are cleared.
    const result = await executeExploreRecordBuckets(
      { granularity: "hour", now: "2027-01-01T00:00:00.000Z", timeZone },
      makeDeps()
    );
    out.push({ buckets: result.buckets, instants, label: `${timeZone} ${from}` });
    await reset();
  }
  return out;
}

async function wideVectorsOnSqlite() {
  const partition = { connectorId: "zone_connector", connectorInstanceId: "zone_instance" };
  initDb(":memory:");
  try {
    return await readWideVectors(() => buildSqliteExploreRecordBucketsDeps(personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } })), partition, async () => {
      closeDb();
      initDb(":memory:");
    });
  } finally {
    closeDb();
  }
}

test("SQLite: the same clock-change vectors tile time exactly from the database's own rows", async () => {
  for (const { buckets, instants, label } of await wideVectorsOnSqlite()) {
    assertExactBuckets(instants, buckets, `SQLite ${label}`);
  }
});

test("SQLite buckets match the zone's calendar for day, week, month and a half-hour zone", async () => {
  initDb(":memory:");
  try {
    await seedParity({ connectorId: "zone_connector", connectorInstanceId: "zone_instance" });
    const results = await bucketsFor(buildSqliteExploreRecordBucketsDeps(personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } })));
    const [day] = results as [unknown[][]];
    // 01:30 and 01:30 on Nov 1 are two records in one 25-hour day.
    const nov1 = day.find((row) => row[0] === "2026-11-01T07:00:00.000Z");
    assert.deepEqual(nov1, ["2026-11-01T07:00:00.000Z", "2026-11-02T08:00:00.000Z", 2]);
    // Sunday 23:59 and Monday 00:01 fall in different Los Angeles weeks.
    const weeks = (results[1] as unknown[][]).filter((row) => Number(row[2]) > 0).map((row) => row[0]);
    assert.ok(weeks.includes("2026-11-30T08:00:00.000Z") && weeks.includes("2026-12-07T08:00:00.000Z"));
    // Both 01:30s of the repeated fall-back hour are kept apart: one in the 08:00Z hour, one in the 09:00Z hour.
    const hours = (results[5] as unknown[][]).filter((row) => Number(row[2]) > 0).map((row) => [row[0], row[2]]);
    assert.deepEqual(hours, [
      ["2026-11-01T08:00:00.000Z", 1],
      ["2026-11-01T09:00:00.000Z", 1],
    ]);
    const lordHowe = (results[6] as unknown[][]).filter((row) => Number(row[2]) > 0).map((row) => [row[0], row[2]]);
    assert.deepEqual(lordHowe, [
      ["2026-04-04T14:00:00.000Z", 1],
      ["2026-04-04T15:00:00.000Z", 1],
      ["2026-04-04T15:30:00.000Z", 1],
    ]);
  } finally {
    closeDb();
  }
});

if (configuredPostgresTestUrl) {
  test("Postgres tiles the same clock-change vectors exactly, and matches SQLite bucket for bucket", async () => {
    const sqlite = await wideVectorsOnSqlite();
    const partition = { connectorId: `zone_pg_wide_${Date.now()}`, connectorInstanceId: `zone_pg_wide_instance_${Date.now()}` };
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: String(configuredPostgresTestUrl) });
    try {
      const postgres = await readWideVectors(
        () => buildPostgresExploreRecordBucketsDeps(personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } })),
        partition,
        async () => {
          await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [partition.connectorInstanceId]);
        }
      );
      assert.equal(postgres.length, sqlite.length);
      for (const [index, vector] of postgres.entries()) {
        assertExactBuckets(vector.instants, vector.buckets, `Postgres ${vector.label}`);
        assert.deepEqual(vector.buckets, sqlite[index]?.buckets, `${vector.label}: Postgres equals SQLite`);
      }
    } finally {
      await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [partition.connectorInstanceId]).catch(
        // biome-ignore lint/suspicious/noEmptyBlockStatements: cleanup is best effort.
        () => {}
      );
      await closePostgresStorage();
      closeDb();
    }
  });

  test("Postgres and SQLite return identical buckets in the person's zone", async () => {
    const partition = { connectorId: `zone_pg_${Date.now()}`, connectorInstanceId: `zone_pg_instance_${Date.now()}` };
    initDb(":memory:");
    let sqlite: unknown[];
    try {
      await seedParity(partition);
      sqlite = await bucketsFor(buildSqliteExploreRecordBucketsDeps(personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } })));
    } finally {
      closeDb();
    }
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: String(configuredPostgresTestUrl) });
    try {
      await seedParity(partition);
      const postgres = await bucketsFor(buildPostgresExploreRecordBucketsDeps(personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } })));
      assert.deepEqual(postgres, sqlite);
    } finally {
      await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [partition.connectorInstanceId]).catch(
        // biome-ignore lint/suspicious/noEmptyBlockStatements: cleanup is best effort.
        () => {}
      );
      await closePostgresStorage();
      closeDb();
    }
  });
} else {
  test("Postgres and SQLite return identical buckets in the person's zone (skipped: PDPP_TEST_POSTGRES_URL unset)", {
    skip: "PDPP_TEST_POSTGRES_URL unset",
  });
}


for (const backend of ["sqlite", "postgres"] as const) {
  test(`${backend}: a written day and local 23:30 agree across the chart, ranges and paged past and future`, {
    skip: backend === "postgres" && !configuredPostgresTestUrl ? "PDPP_TEST_POSTGRES_URL unset" : false,
  }, async () => {
    const partition = { connectorId: "calendar", connectorInstanceId: "calendar-" + backend };
    initDb(":memory:");
    if (backend === "postgres") await initPostgresStorage({ backend, databaseUrl: configuredPostgresTestUrl! });
    try {
      const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });
      const chart = buildExploreRecordBucketsDeps(person);
      const timeline = buildExploreTimelineDeps(person);
      for (const [timeZone, instants] of [
        ["America/St_Johns", ["2009-11-01T02:30:00Z", "2009-11-01T02:45:00Z", "2009-11-01T03:30:00Z"]],
        ["America/Havana", ["2020-11-01T03:45:00Z", "2020-11-01T04:30:00Z", "2020-11-01T05:30:00Z"]],
      ] as const) {
        const stream = timeZone.split("/")[1]!;
        for (const [i, emitted_at] of instants.entries()) {
          await ingestRecord(partition, { data: { id: String(i) }, emitted_at, key: String(i), stream });
        }
        for (const granularity of ["day", "month"] as const) {
          const result = await executeExploreRecordBuckets({ streams: [stream], timeZone, granularity }, chart);
          const counts = new Map<string, number>();
          for (const instant of instants) {
            const key = iso(bucketStartMsInZone(Date.parse(instant), granularity, timeZone));
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
          assert.deepEqual(result.buckets.map(b => [b.start, b.count]), [...counts].sort(), timeZone + " " + granularity);
        }
      }
      for (const [index, timeZone] of ["UTC", "America/Chicago", "Asia/Tokyo", "+05:30", "Etc/GMT+6"].entries()) {
        const stream = "zone" + index;
        const day = "2026-03-08";
        const start = dayStartMsInZone(day, timeZone);
        const end = startOfNextZoneDayMs(day, timeZone);
        const values = ["2026-03-07", iso(start - 1_800_000), day, iso(start), iso(end - 1_800_000), "2026-03-09", iso(end)];
        for (const [i, emitted_at] of values.entries()) {
          await ingestRecord(partition, { data: { id: String(i) }, emitted_at, key: String(i), stream });
        }
        const scope = { streams: [stream], connectionIds: [partition.connectorInstanceId], timeZone };
        const run = (since: string, until: string) =>
          executeExploreRecordBuckets({ ...scope, granularity: "day", since, until }, chart);
        const full = await run("2026-03-07", "2026-03-09");
        assert.deepEqual(full.buckets.map(b => b.count), [2, 3, 2], timeZone);
        assert.equal(full.buckets[1]?.start, iso(start));
        assert.equal(full.buckets[1]?.end, iso(end));
        for (const bar of full.buckets) {
          const selected = await run(bar.start, bar.end);
          assert.equal(selected.extent.count, bar.count, timeZone);
        }
        assert.equal((await run(day, day)).extent.count, 3);
        const deps = { ...timeline, now: () => iso(end - 60_000) };
        for (const direction of ["asc", "desc"] as const) {
          const page = await executeExploreTimeline({ ...scope, direction, limit: 1, upcomingLimit: 1 }, deps);
          assert.ok(page.next_cursor && page.upcoming_next_cursor, timeZone);
          const past = page.data.map(r => r.record_key);
          let next: string | null = page.next_cursor;
          while (next && past.length <= values.length) {
            const more = await executeExploreTimeline({ ...scope, cursor: next, limit: 1 }, deps);
            past.push(...more.data.map(r => r.record_key));
            next = more.next_cursor;
          }
          assert.deepEqual(past.sort(), ["0", "1", "2", "3", "4"], timeZone);
          const more = await executeExploreUpcoming({ timeZone, upcomingCursor: page.upcoming_next_cursor, limit: 1 }, deps);
          assert.deepEqual([...page.upcoming, ...more.upcoming].map(r => r.record_key).sort(), ["5", "6"]);
          const changed = timeZone === "UTC" ? "Asia/Tokyo" : "UTC";
          await assert.rejects(executeExploreTimeline({ ...scope, timeZone: changed, cursor: page.next_cursor }, deps), { code: "invalid_cursor" });
          await assert.rejects(executeExploreUpcoming({ timeZone: changed, upcomingCursor: page.upcoming_next_cursor }, deps), { code: "invalid_cursor" });
        }
      }
      // In Monrovia and Paris the two instants straddle midnight within one
      // UTC minute. A whole quarter hour (or minute) cannot be assigned to one bar.
      for (const [timeZone, boundary] of [
        ["Africa/Monrovia", "1971-01-01T00:44:30Z"],
        ["Europe/Paris", "1887-12-31T23:50:39Z"],
        ["Asia/Kathmandu", "2199-01-01T18:15:00Z"],
        [LORD_HOWE, "2026-04-04T15:00:00Z"],
        ["America/Chicago", "2026-03-08T08:00:00Z"],
      ] as const) {
        const stream = timeZone.split("/")[1]!;
        const instants = [-1000, 0, 1000].map(offset => iso(Date.parse(boundary) + offset));
        for (const [i, instant] of instants.entries()) {
          const emitted_at = i === 2 ? instant.slice(0, -1) : instant;
          await ingestRecord(partition, { data: { id: String(i) }, emitted_at, key: String(i), stream });
        }
        for (const granularity of ["hour", "day", "week", "month", "quarter", "year"] as const) {
          const result = await executeExploreRecordBuckets({
            connectionIds: [partition.connectorInstanceId], streams: [stream], timeZone, granularity, until: "2200-01-01",
          }, chart);
          assertExactBuckets(instants, result.buckets, backend + " " + timeZone + " " + granularity);
        }
      }
    } finally {
      if (backend === "postgres") {
        await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [partition.connectorInstanceId]);
        await closePostgresStorage();
      }
      closeDb();
    }
  });
}
