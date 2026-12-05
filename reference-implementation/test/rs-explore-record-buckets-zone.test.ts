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
import { startOfNextZoneDayMs, startOfZoneDayMs } from "../vendor/operator-ui/src/explore/zone-day.ts";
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

// Samoa skipped 30 Dec 2011: the clocks went from 23:59:59 on 29 Dec (UTC-10) to 00:00:00 on 31 Dec (UTC+14).
const APIA = "Pacific/Apia";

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

test("the server's day start and the console's day start are one function across clock changes", () => {
  const zones = [LOS_ANGELES, APIA, "America/Sao_Paulo", "Australia/Lord_Howe", "Asia/Kolkata", "UTC"];
  const windows = [
    ["2011-12-25", 12],
    ["2026-03-05", 8],
    ["2026-10-30", 5],
    ["2018-11-02", 4],
    ["2018-02-16", 4],
    ["2026-10-02", 4],
    ["2026-04-02", 4],
  ] as const;
  for (const timeZone of zones) {
    for (const [from, days] of windows) {
      for (let index = 0; index < days; index += 1) {
        const day = new Date(Date.parse(`${from}T00:00:00Z`) + index * 86_400_000).toISOString().slice(0, 10);
        const server = dayStartMsInZone(day, timeZone);
        assert.equal(startOfZoneDayMs(day, timeZone), server, `${timeZone} ${day}`);
        // The next day starts strictly later, and is the server's own step from this day's start. A date the zone
        // skipped is empty: it starts and ends at the moment the clocks jumped, and has no step of its own.
        const next = startOfNextZoneDayMs(day, timeZone);
        const skipped = timeZone === APIA && day === "2011-12-30";
        assert.ok(skipped ? next === server : next > server, `${timeZone} ${day} next`);
        if (!skipped) {
          assert.equal(next, nextBucketStartMsInZone(bucketStartMsInZone(server, "day", timeZone), "day", timeZone), `${timeZone} ${day} step`);
        }
      }
    }
  }
});

test("the dense fill across a skipped day ends, with strictly increasing buckets and no 30 Dec", async () => {
  const deps = {
    fetchBucketRows: () => [
      {
        bucketStart: "2011-12-28T10:00:00.000Z",
        count: 1,
        extentCount: 2,
        extentEnd: "2011-12-31T20:00:00.000Z",
        extentStart: "2011-12-28T20:00:00.000Z",
        granularity: "day",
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
    // Both 01:30s of the repeated fall-back hour are kept apart: one in the 08:00Z hour, one in the 09:00Z hour.
    const hours = (results[5] as unknown[][]).filter((row) => Number(row[2]) > 0).map((row) => [row[0], row[2]]);
    assert.deepEqual(hours, [
      ["2026-11-01T08:00:00.000Z", 1],
      ["2026-11-01T09:00:00.000Z", 1],
    ]);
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
