// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two reads that were slow with five million records, against a real PostgreSQL.
 *
 * A search with a date range asks the database for the records that hold the words and lie near the range. The
 * server's own rule still decides about each of them, so the keys must be the ones it picks from all records.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { postgresLexicalIndexUpsert } from "../server/postgres-search.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { compileRequestFilters, passesRequestFilters } from "../server/record-filters.ts";
import { buildPostgresCandidateRecordKeys } from "../server/search.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;

const CONNECTOR_ID = "search-date-range-fixture";
const INSTANCE_ID = "cin_search_date_range_fixture";
const STREAM = "messages";
const MANIFEST_STREAM = {
  name: STREAM,
  query: {
    range_filters: { sent_at: ["gte", "gt", "lte", "lt"] },
    search: { lexical_fields: ["text"] },
  },
  schema: {
    properties: { sent_at: { format: "date-time", type: "string" }, text: { type: "string" } },
  },
};
const GRANT = { name: STREAM, resources: [] };

/** Times on both sides of a bound in far time zones, two equal ones, older loose spellings and values that are no date. */
const TIMES: unknown[] = [
  "2024-03-01T00:00:00Z",
  "2024-03-01T00:00:00Z",
  "2024-03-01T00:00:00.0001Z",
  "2024-03-01T13:59:59+14:00",
  "2024-03-01T14:00:00+14:00",
  "2024-02-29T12:00:00-12:00",
  "2024-02-29T11:59:59-12:00",
  "2024-02-29T00:10:00-23:59",
  "2024-03-01T23:50:00+23:59",
  " 2024-03-01 00:00:00\n",
  "2024-03-01",
  "2024-02-30T00:00:00Z",
  "2016-12-31T23:59:60Z",
  "0001-01-01T00:00:00Z",
  "9999-12-31T23:59:59Z",
  "soon",
  "",
  20_240_301,
  null,
];
const RANGES: Record<string, string>[] = [
  { gte: "2024-03-01T00:00:00Z", lt: "2024-03-02T00:00:00Z" },
  { gt: "2024-03-01T00:00:00Z" },
  { lte: "2024-03-01T00:00:00+14:00" },
  { gte: "0001-01-01T00:00:00Z", lte: "9999-12-31T23:59:59Z" },
  { gte: "1999-01-01T00:00:00Z", lt: "2000-01-01T00:00:00Z" },
];

async function reset(): Promise<void> {
  await postgresQuery("DELETE FROM lexical_search_index WHERE connector_instance_id = $1", [INSTANCE_ID]);
  await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [INSTANCE_ID]);
}

async function addRecord(recordKey: string, data: Record<string, unknown>, version: number): Promise<void> {
  await postgresQuery(
    `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, primary_key_text)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, FALSE, $4)`,
    [CONNECTOR_ID, INSTANCE_ID, STREAM, recordKey, JSON.stringify(data), "2026-06-01T00:00:00.000Z", version]
  );
  await postgresLexicalIndexUpsert({
    connectorId: CONNECTOR_ID,
    connectorInstanceId: INSTANCE_ID,
    fields: { text: data.text },
    recordKey,
    stream: STREAM,
  });
}

if (POSTGRES_URL) {
  test("a search with a date range looks among the matching records the filter lets through", async (t) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    t.after(async () => {
      await reset();
      await closePostgresStorage();
    });
    await reset();
    const matching = TIMES.map((sent_at, index) => ({ data: { sent_at, text: "a salamander" }, key: `match-${index}` }));
    for (const [index, { data, key }] of matching.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: a few fixture rows.
      await addRecord(key, data, index + 1);
    }
    await addRecord("other-words", { sent_at: "2024-03-01T00:00:00Z", text: "a newt" }, matching.length + 1);

    for (const range of RANGES) {
      const compiledFilters = compileRequestFilters({ sent_at: range }, GRANT, MANIFEST_STREAM);
      const candidates = (streamName: string, q: string) =>
        buildPostgresCandidateRecordKeys({
          compiledFilters,
          connectorInstanceId: INSTANCE_ID,
          manifestStream: MANIFEST_STREAM,
          oldWords: false,
          q,
          searchableFields: ["text"],
          streamGrant: GRANT,
          streamName,
        });
      const expected = matching.filter(({ data }) => passesRequestFilters(data, compiledFilters)).map(({ key }) => key);
      // biome-ignore lint/performance/noAwaitInLoops: one range at a time keeps a failure readable.
      const found = await candidates(STREAM, "salamander");
      assert.deepEqual([...(found ?? [])].sort(), [...expected].sort(), JSON.stringify(range));
      assert.deepEqual(await candidates(STREAM, "axolotl"), [], "a word nobody wrote has no candidates");
      assert.deepEqual(await candidates("empty", "salamander"), [], "an empty stream has no candidates");
    }
  });

  test("the start tells PostgreSQL how the times Explore orders by are spread", async (t) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    t.after(async () => {
      await closePostgresStorage();
    });
    const { rows } = await postgresQuery<{ definition: string }>(
      `SELECT pg_get_statisticsobjdef(oid) AS definition FROM pg_statistic_ext
        WHERE stxnamespace = current_schema()::regnamespace AND stxname = 'records_placement_time_stats'`
    );
    // The planner uses it only for exactly the expression Explore reads by.
    assert.match(
      rows[0]?.definition ?? "",
      /COALESCE\(NULLIF\(semantic_time, ''::text\), first_copied_at\)/,
      "without it the count of upcoming records reads the whole table"
    );
  });
} else {
  test("search in a large library (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => {
    /* intentionally empty */
  });
}
