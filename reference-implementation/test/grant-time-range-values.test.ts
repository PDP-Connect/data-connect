// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A grant limited to a time range still shows the records in that range when
 * the record's time field is a number — epoch seconds or epoch milliseconds,
 * read the way ingest reads a numeric semantic time — and withholds the ones
 * outside it, on the in-memory reader and in SQLite alike. At a far-future
 * boundary, where the instant key exceeds what a JS number holds exactly,
 * SQLite and the Postgres bound agree on the record exactly at the bound.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { __passesTimeRangeForTest, __validateStartScopeTimeRangeForTest } from "../runtime/index.ts";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { __buildPostgresGrantVisibilityForTest, postgresGrantTimeExpr } from "../server/postgres-records.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { passesTimeConstraint, passesTimeRange } from "../server/record-filters.ts";
import { ingestRecord, queryRecords as queryRecordsUntyped } from "../server/records.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type QueryRecordsFn = (
  storageTarget: unknown,
  stream: string,
  grant: unknown,
  requestParams: Record<string, unknown>,
  manifest: unknown
) => Promise<{ data: { id: string }[] }>;
const queryRecords = queryRecordsUntyped as QueryRecordsFn;

const CONNECTOR_ID = "grant-time-range-values";
const STREAM = "moments";
const SINCE = "2026-03-03T00:00:00Z";
const UNTIL = "2026-03-04T00:00:00Z";
const sinceMs = Date.parse(SINCE);
const untilMs = Date.parse(UNTIL);

const ROWS: Record<string, number | string> = {
  msInside: sinceMs + 60_000,
  secondsInside: (sinceMs + 120_000) / 1000,
  msAtSince: sinceMs,
  secondsAtSince: sinceMs / 1000,
  msBefore: sinceMs - 1,
  secondsBefore: sinceMs / 1000 - 1,
  msAtUntil: untilMs,
  msAfter: untilMs + 60_000,
  sentinelZero: 0,
  textInside: "2026-03-03T12:00:00Z",
  // A nanosecond-scale epoch: outside the window, and its instant key exceeds SQLite's int64 — the read must
  // withhold it, not fail the whole query.
  nanosecondsOutside: 1770000000000000000,
  numericStringSecondsInside: String((sinceMs + 180_000) / 1000),
  numericStringMsInside: String(sinceMs + 240_000),
  numericStringBefore: String(sinceMs / 1000 - 1),
  negative: -1,
  fractionalSecondsInside: (sinceMs + 300_000) / 1000 + 0.0009,
  // Within double rounding of the since bound in seconds: every reader truncates a double, so this is at the bound.
  fractionalRoundsToSince: sinceMs / 1000 - 1e-10,
  // A millisecond just below the bound: truncates below it in every reader, though 15-digit decimal rounding
  // of the double would land on it.
  justBelowSinceSeconds: (sinceMs - 0.001) / 1000,
};

const manifestWithTime = (type: "string" | readonly string[]) => withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR_ID,
    display_name: "Grant time range values test connector",
    manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    streams: [
      {
        consent_time_field: "at",
        name: STREAM,
        primary_key: ["id"],
        schema: {
          properties: { at: { format: "date-time", type }, id: { type: "string" } },
          required: ["id", "at"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  },
  { sourceId: `https://sources.example/${CONNECTOR_ID}` }
);
const manifest = manifestWithTime(["string", "number"]);

/** A connector an earlier release accepted with a time field that also holds numbers; one offered now is refused for it. */
async function keepConnectorOfEarlierRelease() {
  await registerConnector(manifestWithTime("string"));
  getDb().prepare("UPDATE connectors SET manifest = ? WHERE connector_id = ?").run(JSON.stringify(manifest), CONNECTOR_ID);
}

test("the in-memory readers take a numeric epoch as seconds or milliseconds", () => {
  const constraint = { field: "at", since: SINCE, until: UNTIL };
  for (const [id, at] of Object.entries(ROWS)) {
    const inside = [
      "msInside",
      "secondsInside",
      "msAtSince",
      "secondsAtSince",
      "textInside",
      "numericStringSecondsInside",
      "numericStringMsInside",
      "fractionalSecondsInside",
      "fractionalRoundsToSince",
    ].includes(id);
    assert.equal(passesTimeConstraint({ at }, constraint), inside, id);
    assert.equal(passesTimeRange({ at }, { since: SINCE, until: UNTIL }, "at"), inside, id);
  }
  // A number is an instant, never a `date` full-date.
  assert.equal(passesTimeConstraint({ at: sinceMs }, { ...constraint, type: "date" }), false);
  assert.equal(passesTimeConstraint({ at: sinceMs }, { ...constraint, type: "date-time" }), true);
});

test("SQLite returns the numeric-time records inside the grant range only", async () => {
  initDb(":memory:");
  try {
    await keepConnectorOfEarlierRelease();
    for (const [id, at] of Object.entries(ROWS)) {
      // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
      await ingestRecord(CONNECTOR_ID, {
        data: { at, id },
        emitted_at: "2026-03-05T00:00:00.000Z",
        key: id,
        stream: STREAM,
      });
    }
    const grant = {
      streams: [{ fields: ["id", "at"], name: STREAM, time_constraint: { field: "at", since: SINCE, until: UNTIL } }],
    };
    const response = await queryRecords(CONNECTOR_ID, STREAM, grant, { order: "asc" }, manifest);
    assert.deepEqual(response.data.map((row) => row.id).sort(), [
      "fractionalRoundsToSince",
      "fractionalSecondsInside",
      "msAtSince",
      "msInside",
      "numericStringMsInside",
      "numericStringSecondsInside",
      "secondsAtSince",
      "secondsInside",
      "textInside",
    ]);
  } finally {
    closeDb();
  }
});

test("at a far-future boundary SQLite and the Postgres bound give the same answer", async () => {
  // Year 3000: the instant key (ms * 1001) is past 2^53, where a JS number
  // key rounds — the record 1ms before the bound and the one on it must not
  // collapse into one key.
  const bound = "3000-01-01T00:00:00.001Z";
  const boundMs = Date.parse(bound);
  assert.ok(BigInt(boundMs) * 1001n > 2n ** 53n);
  const constraint = { field: "at", since: bound };
  assert.equal(passesTimeConstraint({ at: boundMs }, constraint), true, "exactly at since is inside");
  assert.equal(passesTimeConstraint({ at: boundMs - 1 }, constraint), false, "1ms before since is outside");
  assert.equal(
    passesTimeConstraint({ at: boundMs }, { field: "at", until: bound }),
    false,
    "exactly at until is outside"
  );

  // The Postgres path compares against this exact key; SQLite must match it.
  const postgres = __buildPostgresGrantVisibilityForTest({
    name: STREAM,
    time_constraint: constraint,
  } as never);
  assert.deepEqual(postgres.params, [(BigInt(boundMs) * 1001n).toString()]);
  assert.match(postgresGrantTimeExpr("at", "date-time"), /jsonb_typeof\(record_json->'at'\) = 'number'/);

  initDb(":memory:");
  try {
    await keepConnectorOfEarlierRelease();
    for (const [id, at] of Object.entries({ atBound: boundMs, beforeBound: boundMs - 1 })) {
      // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
      await ingestRecord(CONNECTOR_ID, {
        data: { at, id },
        emitted_at: "2026-03-05T00:00:00.000Z",
        key: id,
        stream: STREAM,
      });
    }
    const grant = { streams: [{ fields: ["id", "at"], name: STREAM, time_constraint: constraint }] };
    const response = await queryRecords(CONNECTOR_ID, STREAM, grant, { order: "asc" }, manifest);
    assert.deepEqual(
      response.data.map((row) => row.id),
      ["atBound"]
    );
  } finally {
    closeDb();
  }
});

test("the 1e12 threshold, the sentinel edge and a date-typed constraint read the same way", () => {
  // At 1e12 the value is milliseconds (2001-09-09T01:46:40Z); one less is seconds, far in the future.
  const thresholdWindow = { field: "at", since: "2001-09-09T00:00:00Z", until: "2001-09-10T00:00:00Z" };
  assert.equal(passesTimeConstraint({ at: 1e12 }, thresholdWindow), true, "1e12 is milliseconds");
  assert.equal(passesTimeConstraint({ at: String(1e12) }, thresholdWindow), true, "numeric string 1e12");
  assert.equal(passesTimeConstraint({ at: 1e12 - 1 }, thresholdWindow), false, "below 1e12 is seconds");
  // Within a day of the epoch is the sentinel; one second past it is a moment. A value below 1e12 always
  // reads as seconds, so 86400000 is 1000 days after the epoch, not the millisecond sentinel edge.
  const epochWindow = { field: "at", since: "1970-01-02T00:00:00Z", until: "1970-01-03T00:00:00Z" };
  assert.equal(passesTimeConstraint({ at: 86_400 }, epochWindow), false, "86400s is the sentinel edge");
  assert.equal(passesTimeConstraint({ at: 86_401 }, epochWindow), true, "86401s is a moment");
  assert.equal(passesTimeConstraint({ at: 86_400_000 }, epochWindow), false, "86400000 reads as seconds");
  assert.equal(
    passesTimeConstraint({ at: 86_400_000 }, { field: "at", since: "1972-09-27T00:00:00Z", until: "1972-09-28T00:00:00Z" }),
    true,
    "86400000s is 1000 days after the epoch"
  );
  assert.equal(passesTimeConstraint({ at: "86401" }, epochWindow), true, "numeric string past the sentinel");
  // A `date` constraint takes a full-date only: numbers and numeric strings are never a date.
  const dateWindow = { field: "at", since: "2026-03-03", until: "2026-03-04", type: "date" } as const;
  assert.equal(passesTimeConstraint({ at: "2026-03-03" }, dateWindow), true, "full-date inside");
  assert.equal(passesTimeConstraint({ at: "2026-03-04" }, dateWindow), false, "full-date at until");
  assert.equal(passesTimeConstraint({ at: sinceMs }, dateWindow), false, "number under date type");
  assert.equal(passesTimeConstraint({ at: String(sinceMs) }, dateWindow), false, "numeric string under date type");
  // An unreadable bound fails closed in the in-memory reader.
  assert.equal(passesTimeRange({ at: sinceMs }, { since: "not-a-date" }, "at"), false, "unparseable since");
  assert.equal(passesTimeRange({ at: String(sinceMs) }, { until: "not-a-date" }, "at"), false, "unparseable until");
});

test("the runtime reader reads numeric strings and fails closed on an unparseable bound", () => {
  const range = { since: SINCE, until: UNTIL };
  assert.equal(__passesTimeRangeForTest({ at: String(sinceMs / 1000) }, range, "at"), true, "numeric string inside");
  assert.equal(__passesTimeRangeForTest({ at: String(sinceMs) }, range, "at"), true, "numeric string ms inside");
  assert.equal(__passesTimeRangeForTest({ at: String(sinceMs / 1000 - 1) }, range, "at"), false, "numeric string before");
  assert.equal(__passesTimeRangeForTest({ at: sinceMs }, { since: "not-a-date" }, "at"), false, "unparseable since");
  assert.equal(__passesTimeRangeForTest({ at: String(sinceMs) }, { until: "not-a-date" }, "at"), false, "unparseable until");
  assert.throws(
    () => __validateStartScopeTimeRangeForTest({ name: "s", time_range: { since: "not-a-date" } } as never),
    /parseable/
  );
  __validateStartScopeTimeRangeForTest({ name: "s", time_range: range } as never);
});

// The Postgres numeric branch, executed against a real Postgres (skipped locally when none is configured, as in
// records-time-constraint-session-zone.test.ts; CI provides one): the same boundary rows, the same answers.
const postgresTestUrl = configuredPostgresTestUrl;
if (postgresTestUrl) {
  test("Postgres executes the numeric branch with the same boundary answers", async () => {
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: postgresTestUrl });
    try {
      const keyFor = async (at: unknown, type?: "date" | "date-time"): Promise<string | null> => {
        const result = await postgresQuery(
          `SELECT ${postgresGrantTimeExpr("at", type)} AS key FROM (SELECT $1::jsonb AS record_json) AS s`,
          [JSON.stringify({ at })]
        );
        const key = result.rows[0]?.key;
        return key === null || key === undefined ? null : String(key);
      };
      const sinceKey = BigInt(sinceMs) * 1001n;
      const untilKey = BigInt(untilMs) * 1001n;
      for (const [id, at] of Object.entries(ROWS)) {
        // biome-ignore lint/performance/noAwaitInLoops: one row at a time keeps the failing id in the message.
        const key = await keyFor(at, "date-time");
        const inside = key !== null && BigInt(key) >= sinceKey && BigInt(key) < untilKey;
        assert.equal(inside, passesTimeConstraint({ at }, { field: "at", since: SINCE, until: UNTIL }), id);
      }
      assert.equal(await keyFor(1e12), String(1000000000000n * 1001n), "1e12 is milliseconds");
      assert.equal(await keyFor(1e12 - 1), String(999999999999n * 1000n * 1001n), "below 1e12 is seconds");
      assert.equal(await keyFor(86_400), null, "86400s sentinel");
      assert.equal(await keyFor(86_401), String(86401000n * 1001n), "86401s moment");
      assert.equal(await keyFor(86_400_000), String(86400000n * 1000n * 1001n), "86400000 reads as seconds");
      assert.equal(await keyFor("86401"), String(86401000n * 1001n), "numeric string past sentinel");
      assert.equal(await keyFor(sinceMs / 1000 - 1e-10), String(sinceKey), "fractional double-rounds to since");
      assert.equal(await keyFor(`1${"0".repeat(400)}`), null, "magnitude a double cannot hold is withheld");
      assert.equal(await keyFor(`1${"0".repeat(200000)}`), null, "a string past numeric's range is withheld, not an error");
      assert.equal(await keyFor(`0.${"0".repeat(400)}1`), null, "a value that would underflow a double is withheld");
      assert.equal(await keyFor(`${sinceMs / 1000 + 60}v`), null, "a letter v at the edge is not whitespace");
      assert.equal(await keyFor("v2026-03-03T12:00:00Zv"), null, "an ISO time wrapped in v is withheld");
      assert.equal(await keyFor(`\u000b${sinceMs / 1000 + 60}\u000b`), String(BigInt(sinceMs + 60_000) * 1001n), "a vertical tab is trimmed");
      assert.equal(await keyFor("2026-03-03", "date"), String(sinceKey), "full-date under date type");
      assert.equal(await keyFor(sinceMs, "date"), null, "number under date type");
      assert.equal(await keyFor(String(sinceMs), "date"), null, "numeric string under date type");
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
} else {
  test("Postgres numeric branch (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => undefined);
}
