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
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { __buildPostgresGrantVisibilityForTest, postgresGrantTimeExpr } from "../server/postgres-records.ts";
import { passesTimeConstraint, passesTimeRange } from "../server/record-filters.ts";
import { ingestRecord, queryRecords as queryRecordsUntyped } from "../server/records.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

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
};

const manifest = withFixtureSourceDeclaration(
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
          properties: { at: { format: "date-time", type: ["string", "number"] }, id: { type: "string" } },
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

test("the in-memory readers take a numeric epoch as seconds or milliseconds", () => {
  const constraint = { field: "at", since: SINCE, until: UNTIL };
  for (const [id, at] of Object.entries(ROWS)) {
    const inside = ["msInside", "secondsInside", "msAtSince", "secondsAtSince", "textInside"].includes(id);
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
    await registerConnector(manifest);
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
      "msAtSince",
      "msInside",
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
    await registerConnector(manifest);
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
