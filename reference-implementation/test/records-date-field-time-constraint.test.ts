// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the read side returns for a grant limited by time on a plain-date field.
 *
 * Core, "Time constraint semantics": a record is visible when
 * `record[field] >= since` and `record[field] < until`. `until` is exclusive, so
 * with `until: 2026-03-03` the records dated 2026-03-03 are not visible and the
 * last visible day is 2026-03-02. A full-date bound is compared by calendar day
 * (a date value carries no zone, and the instant at the start of the day in UTC
 * orders dates the same way).
 *
 * A grant stored before bounds were held to the field's type can carry date-time
 * bounds on a date field. Those still read, with the same rows as before:
 * the bound is the instant it names, so a bound that falls mid-day excludes the
 * start of that day.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { ingestRecord, queryRecords as queryRecordsUntyped } from "../server/records.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

type QueryRecordsFn = (
  storageTarget: unknown,
  stream: string,
  grant: unknown,
  requestParams: Record<string, unknown>,
  manifest: unknown
) => Promise<{ data: { id: string }[] }>;
const queryRecords = queryRecordsUntyped as QueryRecordsFn;

const CONNECTOR_ID = "date-field-window";
const STREAM = "days";
const INSTANCE = "cin_date_field_a";
const DAYS = ["2026-02-28", "2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"];

const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR_ID,
    display_name: "Date field test connector",
    manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    streams: [
      {
        consent_time_field: "day",
        cursor_field: "day",
        name: STREAM,
        primary_key: ["id"],
        query: { range_filters: { day: ["gte", "lte"] } },
        schema: {
          properties: { day: { format: "date", type: "string" }, id: { type: "string" } },
          required: ["id", "day"],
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

const target = { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE };

async function withDays(testFn: () => Promise<void>): Promise<void> {
  initDb();
  try {
    await registerConnector(manifest);
    const now = new Date().toISOString();
    await createSqliteConnectorInstanceStore().upsert({
      connectorId: CONNECTOR_ID,
      connectorInstanceId: INSTANCE,
      createdAt: now,
      displayName: "Account",
      ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
      sourceBinding: { account: "a@example.com" },
      sourceBindingKey: "a@example.com",
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });
    for (const day of DAYS) {
      // biome-ignore lint/performance/noAwaitInLoops: seeding keeps a fixed order.
      await ingestRecord(target, { data: { day, id: day }, emitted_at: `${day}T12:00:00.000Z`, key: day, stream: STREAM });
    }
    await testFn();
  } finally {
    closeDb();
  }
}

async function visibleDays(timeConstraint: Record<string, string>): Promise<string[]> {
  const grant = { streams: [{ fields: ["id", "day"], name: STREAM, time_constraint: { field: "day", ...timeConstraint } }] };
  const response = await queryRecords(target, STREAM, grant, { order: "asc" }, manifest);
  return response.data.map((row) => row.id).sort();
}

test("a full-date range includes the since day and excludes the until day", async () => {
  await withDays(async () => {
    assert.deepEqual(await visibleDays({ since: "2026-03-01", until: "2026-03-03" }), [
      "2026-03-01",
      "2026-03-02",
    ]);
    assert.deepEqual(await visibleDays({ since: "2026-03-02", until: "2026-03-03" }), ["2026-03-02"]);
    assert.deepEqual(await visibleDays({ since: "2026-03-03" }), ["2026-03-03", "2026-03-04"]);
    assert.deepEqual(await visibleDays({ until: "2026-03-01" }), ["2026-02-28"]);
  });
});

test("a stored grant with date-time bounds on a date field reads as before", async () => {
  await withDays(async () => {
    // Whole-day instants give the same rows as the full-dates.
    assert.deepEqual(await visibleDays({ since: "2026-03-01T00:00:00Z", until: "2026-03-03T00:00:00Z" }), [
      "2026-03-01",
      "2026-03-02",
    ]);
    // A mid-day bound is the instant it names: the start of that day is before it.
    assert.deepEqual(await visibleDays({ since: "2026-03-01T12:00:00Z", until: "2026-03-03T12:00:00Z" }), [
      "2026-03-02",
      "2026-03-03",
    ]);
  });
});

test("a grant that carries the field's date type reads the same rows", async () => {
  await withDays(async () => {
    assert.deepEqual(await visibleDays({ since: "2026-03-01", type: "date", until: "2026-03-03" }), [
      "2026-03-01",
      "2026-03-02",
    ]);
  });
});
