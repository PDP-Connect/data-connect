// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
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
  nextBucketStartMsInZone,
} from "../operations/rs-explore-record-buckets/zone.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
  buildPostgresExploreRecordBucketsDeps,
  buildSqliteExploreRecordBucketsDeps,
} from "../server/explore-timeline-substrate.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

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
    const deps = buildSqliteExploreRecordBucketsDeps(personScopeFromOwnerToken({}));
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

// Records around local midnight, a daylight-saving change and a week boundary in Los Angeles.
const PARITY_RECORDS = [
  "2026-03-08T09:30:00.000Z", // 01:30 Mar 8, before the clocks go forward
  "2026-03-08T11:30:00.000Z", // 04:30 Mar 8, after
  "2026-11-01T08:30:00.000Z", // 01:30 Nov 1 (first)
  "2026-11-01T09:30:00.000Z", // 01:30 Nov 1 (second, clocks went back)
  "2026-12-05T07:30:00.000Z", // 23:30 Dec 4
  "2026-12-07T07:59:00.000Z", // 23:59 Sunday Dec 6: still the week of Nov 30
  "2026-12-07T08:01:00.000Z", // 00:01 Monday Dec 7
];
const PARITY_CASES: readonly { granularity: "hour" | "day" | "week" | "month"; since?: string; timeZone: string }[] = [
  { granularity: "day", timeZone: LOS_ANGELES },
  { granularity: "week", timeZone: LOS_ANGELES },
  { granularity: "month", timeZone: LOS_ANGELES },
  { granularity: "hour", since: "2026-12-05T00:00:00.000Z", timeZone: "Asia/Kolkata" },
  { granularity: "day", timeZone: "UTC" },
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

test("SQLite buckets match the zone's calendar for day, week, month and a half-hour zone", async () => {
  initDb(":memory:");
  try {
    await seedParity({ connectorId: "zone_connector", connectorInstanceId: "zone_instance" });
    const results = await bucketsFor(buildSqliteExploreRecordBucketsDeps(personScopeFromOwnerToken({})));
    const [day] = results as [unknown[][]];
    // 01:30 and 01:30 on Nov 1 are two records in one 25-hour day.
    const nov1 = day.find((row) => row[0] === "2026-11-01T07:00:00.000Z");
    assert.deepEqual(nov1, ["2026-11-01T07:00:00.000Z", "2026-11-02T08:00:00.000Z", 2]);
    // Sunday 23:59 and Monday 00:01 fall in different Los Angeles weeks.
    const weeks = (results[1] as unknown[][]).filter((row) => Number(row[2]) > 0).map((row) => row[0]);
    assert.ok(weeks.includes("2026-11-30T08:00:00.000Z") && weeks.includes("2026-12-07T08:00:00.000Z"));
  } finally {
    closeDb();
  }
});

if (configuredPostgresTestUrl) {
  test("Postgres and SQLite return identical buckets in the person's zone", async () => {
    const partition = { connectorId: `zone_pg_${Date.now()}`, connectorInstanceId: `zone_pg_instance_${Date.now()}` };
    initDb(":memory:");
    let sqlite: unknown[];
    try {
      await seedParity(partition);
      sqlite = await bucketsFor(buildSqliteExploreRecordBucketsDeps(personScopeFromOwnerToken({})));
    } finally {
      closeDb();
    }
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: configuredPostgresTestUrl });
    try {
      await seedParity(partition);
      const postgres = await bucketsFor(buildPostgresExploreRecordBucketsDeps(personScopeFromOwnerToken({})));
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
