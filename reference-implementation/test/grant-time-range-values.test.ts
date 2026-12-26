// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A grant limited to a time range shows a record only when its time field is a valid RFC 3339 value of the grant's
 * type (Core, "Time constraint semantics"). An epoch number, or text that only some readers can place in time, is left
 * out, and it never refuses the page. The in-memory reader, SQLite and Postgres give one answer. The gate on what a
 * connector may send during a run is a separate reader and still takes an epoch.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { __passesTimeRangeForTest, __validateStartScopeTimeRangeForTest } from "../runtime/index.ts";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { __buildPostgresGrantVisibilityForTest, postgresGrantTimeExpr } from "../server/postgres-records.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  compareRecordBounds,
  parseRecordInstantKeyBigInt,
  passesTimeConstraint,
  readBoundOfType,
} from "../server/record-filters.ts";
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

const ROWS: Record<string, number | string> = {
  textInside: "2026-03-03T12:00:00Z",
  textAtSince: "2026-03-03T00:00:00Z",
  textAtUntil: "2026-03-04T00:00:00Z",
  eastInside: "2026-03-03T23:00:00+23:00", // 2026-03-03T00:00Z
  eastOutside: "2026-03-03T10:00:00+16:00", // 2026-03-02T18:00Z
  noOffset: "2026-03-03T12:00:00",
  noSeconds: "2026-03-03T12:00Z",
  hourOffset: "2026-03-03T12:00:00+05",
  noColonOffset: "2026-03-03T12:00:00+0500",
  spaceForT: "2026-03-03 12:00:00Z",
  spaceAround: " 2026-03-03T12:00:00Z ",
  milliseconds: sinceMs + 60_000,
  seconds: (sinceMs + 120_000) / 1000,
  nanoseconds: 1770000000000000000,
  digits: String(sinceMs + 240_000),
};
const INSIDE = ["eastInside", "textAtSince", "textInside"];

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

test("the in-memory reader leaves out every value that is not a valid date-time", () => {
  const constraint = { field: "at", since: SINCE, until: UNTIL } as const;
  for (const [id, at] of Object.entries(ROWS)) {
    for (const type of ["date-time", undefined] as const) {
      assert.equal(passesTimeConstraint({ at }, { ...constraint, type }), INSIDE.includes(id), `${id} ${type}`);
    }
  }
  // A plain date is valid for a `date` grant, and for a grant from before types were frozen; never for a `date-time`.
  assert.equal(passesTimeConstraint({ at: "2026-03-03" }, { ...constraint, type: "date-time" }), false);
  assert.equal(passesTimeConstraint({ at: "2026-03-03" }, constraint), true);
  const days = { field: "at", since: "2026-03-03", until: "2026-03-04", type: "date" };
  assert.equal(passesTimeConstraint({ at: "2026-03-03" }, days), true, "full-date inside");
  assert.equal(passesTimeConstraint({ at: "2026-03-04" }, days), false, "full-date at until");
  assert.equal(passesTimeConstraint({ at: "2026-03-03T12:00:00Z" }, days), false, "date-time under date type");
  assert.equal(passesTimeConstraint({ at: sinceMs }, days), false, "number under date type");
});

test("a bound may have an offset up to 23:59", () => {
  assert.equal(readBoundOfType("2026-03-03T00:00:00+23:59", "date-time") === null, false);
  assert.equal(readBoundOfType("2026-03-03T00:00:00+24:00", "date-time"), null);
  assert.equal(compareRecordBounds("2026-03-03T16:00:00+16:00", SINCE, "date-time"), 0);
});

test("SQLite returns the valid records inside the grant range and refuses no page", async () => {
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
    assert.deepEqual(response.data.map((row) => row.id).sort(), INSIDE);
    // Without a time limit nothing is left out.
    const unlimited = { streams: [{ fields: ["id", "at"], name: STREAM }] };
    const all = await queryRecords(CONNECTOR_ID, STREAM, unlimited, { limit: 100, order: "asc" }, manifest);
    assert.equal(all.data.length, Object.keys(ROWS).length);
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
  const beforeBound = "3000-01-01T00:00:00.000Z";
  const constraint = { field: "at", since: bound };
  assert.equal(passesTimeConstraint({ at: bound }, constraint), true, "exactly at since is inside");
  assert.equal(passesTimeConstraint({ at: beforeBound }, constraint), false, "1ms before since is outside");
  assert.equal(passesTimeConstraint({ at: bound }, { field: "at", until: bound }), false, "exactly at until is outside");

  // The Postgres path compares against this exact key; SQLite must match it.
  const postgres = __buildPostgresGrantVisibilityForTest({
    name: STREAM,
    time_constraint: constraint,
  } as never);
  assert.deepEqual(postgres.params, [(BigInt(boundMs) * 1001n).toString()]);

  initDb(":memory:");
  try {
    await keepConnectorOfEarlierRelease();
    for (const [id, at] of Object.entries({ atBound: bound, beforeBound })) {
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

// The Postgres expression, executed against a real Postgres (skipped locally when none is configured, as in
// records-time-constraint-session-zone.test.ts; CI provides one): the same rows, the same answers.
const postgresTestUrl = configuredPostgresTestUrl;
if (postgresTestUrl) {
  test("Postgres gives the in-memory answer for every value", async () => {
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: postgresTestUrl });
    try {
      const keyFor = async (at: unknown, type?: "date" | "date-time"): Promise<string | null> => {
        const result = await postgresQuery(
          `SELECT ${postgresGrantTimeExpr("at", type)} AS key FROM (SELECT $1::jsonb AS record_json) AS s`,
          [JSON.stringify({ at })]
        );
        const key = result.rows[0]?.key;
        return key === null || key === undefined ? null : String(Number(key));
      };
      const values = [
        ...Object.values(ROWS), "2026-03-03", "2026-02-29", "0000-06-01", "2026-03-03T12:00:00+24:00",
        "2026-03-03T12:00:00-23:59", "2026-03-03T12:00:00.1239+16:30", "v2026-03-03T12:00:00Zv", "infinity",
        `1${"0".repeat(200000)}`, null,
      ];
      for (const at of values) {
        for (const type of ["date", "date-time", undefined] as const) {
          const expected = parseRecordInstantKeyBigInt(at, type);
          // biome-ignore lint/performance/noAwaitInLoops: one value at a time keeps the failing one in the message.
          assert.equal(await keyFor(at, type), expected === null ? null : String(expected), `${String(at).slice(0, 40)} ${type}`);
        }
      }
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
} else {
  test("Postgres time expression (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => undefined);
}
