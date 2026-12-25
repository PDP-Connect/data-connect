// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Single-connection list pagination across the null-cursor group (PDPP Core
 * §8 "Stable sort": records sort by `(cursor_field, primary_key)`, and null or
 * absent cursor values sort after present values).
 *
 * Each case pages one connection by `next_cursor` with small limits so that a
 * page boundary falls inside the null group, in both directions, and asserts
 * that every record is returned exactly once and in the order of an unpaged
 * read. The same cases run on SQLite (memory-default) and, when
 * PDPP_TEST_POSTGRES_URL is set, on a temporary PostgreSQL database.
 *
 * Two cursor shapes are covered: a nullable `date-time` string and a nullable
 * integer (single-digit values, since PostgreSQL compares `cursor_value` as
 * text). A third case mixes null, absent and empty-string cursor values and
 * also reads the stream through `changes_since`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { systemScope } from "../server/person-scope.ts";
import { postgresBackfillRecordCursorValuesForManifest } from "../server/postgres-records.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { queueOffsetSortValueRepairs, runRecordDerivedRepairRound } from "../server/record-derived-repair.ts";
import { ingestRecord, queryRecords } from "../server/records.ts";
import { sortInstant, utcSpelling, utcSpellingSql } from "../server/sort-instant.ts";
import {
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Json = Record<string, unknown>;
interface ListPage {
  data: Json[];
  has_more: boolean;
  next_changes_since?: string;
  next_cursor?: string | null;
}
type Order = "asc" | "desc";
type InstanceStore = { upsert: (input: never) => unknown };

const DATED = "dated";
const RANKED = "ranked";

function manifestFor(connectorId: string) {
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: connectorId,
      display_name: "Null cursor pagination",
      manifest_uri: `https://sources.example/${connectorId}`,
      protocol_version: "0.1.0",
      streams: [
        {
          cursor_field: "updated_at",
          name: DATED,
          primary_key: ["id"],
          schema: {
            properties: {
              id: { type: "string" },
              updated_at: { format: "date-time", type: ["string", "null"] },
            },
            required: ["id"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
        {
          cursor_field: "rank",
          name: RANKED,
          primary_key: ["id"],
          schema: {
            properties: { id: { type: "string" }, rank: { type: ["integer", "null"] } },
            required: ["id"],
            type: "object",
          },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "1.0.0",
    },
    { sourceId: `https://sources.example/${connectorId}` }
  );
}

const FIELDS: Record<string, string[]> = { [DATED]: ["id", "updated_at"], [RANKED]: ["id", "rank"] };

let caseCounter = 0;

async function seedConnection(store: InstanceStore, stream: string, rows: Json[]) {
  caseCounter += 1;
  const connectorId = `null-cursor-pagination-${caseCounter}`;
  const instanceId = `cin_null_cursor_pagination_${caseCounter}`;
  const manifest = manifestFor(connectorId);
  await registerConnector(manifest);
  const now = "2026-10-01T00:00:00.000Z";
  await store.upsert({
    connectorId,
    connectorInstanceId: instanceId,
    createdAt: now,
    displayName: "Account",
    ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    sourceBinding: { account: instanceId },
    sourceBindingKey: instanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  } as never);
  const binding = { connector_id: connectorId, connector_instance_id: instanceId };
  for (const data of rows) {
    await ingestRecord(binding, { data, emitted_at: now, key: String(data.id), stream } as never);
  }
  const sortField = stream === DATED ? "updated_at" : "rank";
  return (params: Json, keyOrder = false) => {
    const grant = { streams: [{
      fields: FIELDS[stream], instance_ids: [instanceId], name: stream, ...(keyOrder ? {} : { sort_field: sortField }),
    }] };
    // As the route does when no change of the sort field waits for its repair: the stored values are of this field.
    const oneSortField = new Set([instanceId]);
    return queryRecords(binding, stream, grant as never, params as never, manifest as never, oneSortField) as unknown as Promise<ListPage>;
  };
}

async function pageIds(read: (params: Json) => Promise<ListPage>, order: Order, limit: number): Promise<string[]> {
  const out: string[] = [];
  let params: Json = { limit, order };
  for (let page = 0; page < 50; page += 1) {
    const result = await read(params);
    out.push(...result.data.map((record) => String(record.id)));
    if (!result.has_more) {
      return out;
    }
    assert.equal(typeof result.next_cursor, "string", "has_more=true must carry next_cursor");
    params = { cursor: result.next_cursor, limit, order };
  }
  assert.fail(`${order} limit=${limit} pagination did not terminate`);
}

function assertExactlyOnce(actual: string[], all: string[], label: string): void {
  assert.equal(new Set(actual).size, actual.length, `${label}: no record repeats: ${JSON.stringify(actual)}`);
  assert.deepEqual([...actual].sort(), [...all].sort(), `${label}: every record is returned`);
}

// Present cursor values in ascending order, then null and absent values. The
// null group holds more rows than any tested limit, so pages end inside it.
const DATED_ROWS: Json[] = [
  { id: "d03", updated_at: "2026-01-03T00:00:00Z" },
  { id: "d07" },
  { id: "d01", updated_at: "2026-01-01T00:00:00Z" },
  { id: "d05", updated_at: null },
  { id: "d02", updated_at: "2026-01-02T00:00:00Z" },
  { id: "d04", updated_at: null },
  { id: "d06" },
  { id: "d08", updated_at: null },
];
const DATED_PRESENT_ASC = ["d01", "d02", "d03"];
const DATED_MISSING_ASC = ["d04", "d05", "d06", "d07", "d08"];

const RANKED_ROWS: Json[] = [
  { id: "r05", rank: null },
  { id: "r01", rank: 1 },
  { id: "r06" },
  { id: "r02", rank: 7 },
  { id: "r04" },
  { id: "r03", rank: 7 },
  { id: "r07", rank: null },
];
const RANKED_PRESENT_ASC = ["r01", "r02", "r03"];
const RANKED_MISSING_ASC = ["r04", "r05", "r06", "r07"];

// `order` reverses (cursor_field, primary_key) inside each group. The null
// group follows the present values in both directions (Core §8).
function acceptedOrders(present: string[], missing: string[], order: Order): string[][] {
  if (order === "asc") {
    return [[...present, ...missing]];
  }
  return [[...[...present].reverse(), ...[...missing].reverse()]];
}

const LIMITS = [1, 2, 3, 4];

type Case = (store: InstanceStore) => Promise<void>;
const CASES: Array<[string, Case]> = [];

for (const [stream, rows, present, missing] of [
  [DATED, DATED_ROWS, DATED_PRESENT_ASC, DATED_MISSING_ASC],
  [RANKED, RANKED_ROWS, RANKED_PRESENT_ASC, RANKED_MISSING_ASC],
] as const) {
  CASES.push([
    `${stream}: pages that end inside the null group lose no rows (asc and desc)`,
    async (store) => {
      const read = await seedConnection(store, stream, [...rows]);
      for (const order of ["asc", "desc"] as const) {
        const unpaged = await pageIds(read, order, 100);
        assert.ok(
          acceptedOrders(present, missing, order).some((accepted) => isDeepStrictEqual(unpaged, accepted)),
          `${order}: (cursor_field, primary_key) order with the null group whole: ${JSON.stringify(unpaged)}`
        );
        for (const limit of LIMITS) {
          const actual = await pageIds(read, order, limit);
          assertExactlyOnce(actual, [...present, ...missing], `${order} limit=${limit}`);
          assert.deepEqual(actual, unpaged, `${order} limit=${limit} equals the unpaged order`);
        }
      }
    },
  ]);
}

// Null, absent and empty-string cursor values together. Core §8 does not say
// where "" sorts (SQLite groups it with null, PostgreSQL treats it as a
// present value), so this case pins what a client relies on: each record
// once, the paged order equal to the unpaged order, and in asc null/absent
// values after every non-empty present value. `changes_since` must also
// return each record once.
const MIXED_ROWS: Json[] = [
  { id: "m01", updated_at: "2026-01-01T00:00:00Z" },
  { id: "m02", updated_at: "" },
  { id: "m03", updated_at: null },
  { id: "m04" },
  { id: "m05", updated_at: "" },
  { id: "m06", updated_at: "2026-01-06T00:00:00Z" },
  { id: "m07", updated_at: null },
  { id: "m08", updated_at: "" },
];
const MIXED_IDS = MIXED_ROWS.map((row) => String(row.id));
const MIXED_NON_EMPTY = new Set(["m01", "m06"]);
const MIXED_NULL_OR_ABSENT = new Set(["m03", "m04", "m07"]);

CASES.push([
  "dated: null, absent and empty-string cursors page without loss; changes_since returns each once",
  async (store) => {
    const read = await seedConnection(store, DATED, MIXED_ROWS);
    for (const order of ["asc", "desc"] as const) {
      const unpaged = await pageIds(read, order, 100);
      assertExactlyOnce(unpaged, MIXED_IDS, `${order} unpaged`);
      const lastNonEmpty = Math.max(...unpaged.flatMap((id, i) => (MIXED_NON_EMPTY.has(id) ? [i] : [])));
      const firstNullOrAbsent = Math.min(...unpaged.flatMap((id, i) => (MIXED_NULL_OR_ABSENT.has(id) ? [i] : [])));
      assert.ok(lastNonEmpty < firstNullOrAbsent, `${order}: null/absent values follow present values: ${unpaged}`);
      for (const limit of LIMITS) {
        const paged = await pageIds(read, order, limit);
        assert.deepEqual(paged, unpaged, `${order} limit=${limit} equals the unpaged order`);
      }
    }

    const changed: string[] = [];
    let params: Json = { changes_since: "beginning", limit: 2 };
    for (let page = 0; page < 50; page += 1) {
      const result = await read(params);
      changed.push(...result.data.map((record) => String(record.id)));
      if (!result.has_more) {
        assert.equal(typeof result.next_changes_since, "string", "terminal change page carries next_changes_since");
        break;
      }
      params = { cursor: result.next_cursor, limit: 2 };
    }
    assertExactlyOnce(changed, MIXED_IDS, "changes_since");
  },
]);

// The text order of these values is not their time order: offsets differ, one
// has a fraction, and two name no instant at all. A value that names no instant
// sorts after every one that does, like a missing value (Core §8).
const INSTANT_ROWS: Json[] = [
  { id: "i05", updated_at: "2026-01-02T00:00:00.5Z" },
  { id: "i04", updated_at: "2026-01-02T00:00:00Z" },
  { id: "i07" },
  { id: "i02", updated_at: "2026-01-02T01:00:00+05:00" },
  { id: "i08", updated_at: "sometime" },
  { id: "i01", updated_at: "2026-01-01T18:00:00Z" },
  { id: "i06", updated_at: "2026-01-01T23:30:00-05:00" },
  { id: "i03", updated_at: "2026-01-02T03:00:00+03:00" },
  { id: "i09", updated_at: "2026-02-30T00:00:00Z" },
];
const INSTANT_PRESENT_ASC = ["i01", "i02", "i03", "i04", "i05", "i06"];
const INSTANT_MISSING_ASC = ["i07", "i08", "i09"];

CASES.push([
  "client without a sort field pages by canonical key, rejects an old field-order cursor",
  async (store) => {
    const ids = ["10", "9", "\uE000", "\u{10000}"];
    const rows = ids.map((id, index) => ({ id, updated_at: `2026-01-0${4-index}T00:00:00Z` }));
    const read = await seedConnection(store, DATED, rows);
    const noSort = (params: Json) => read(params, true);
    assert.deepEqual(await pageIds(noSort, "asc", 2), ids);
    assert.deepEqual(await pageIds(noSort, "desc", 2), [...ids].reverse());
    assert.deepEqual((await noSort({ limit: 100 })).data.map(row => String(row.id)), [...ids].reverse());
    assert.deepEqual(await pageIds(read, "asc", 2), [...ids].reverse());
    const old = await read({ limit: 2, order: "asc" });
    assert.equal(typeof old.next_cursor, "string");
    await assert.rejects(noSort({ limit: 2, order: "asc", cursor: old.next_cursor }), { code: "invalid_cursor" });
  },
]);

// Times written with an offset, among times in UTC. Their text order is not their time order.
const OFFSET_ROWS: Json[] = [
  { id: "o3", updated_at: "2026-04-01T09:00:00-08:00" },
  { id: "o1", updated_at: "2026-04-01T23:59:00+14:00" },
  { id: "o2", updated_at: "2026-04-01T16:30:00Z" },
  { id: "o5", updated_at: "2026-04-01T19:30:00.250-08:00" },
  { id: "o4", updated_at: "2026-04-01T18:00:00Z" },
  { id: "o6" },
];
const OFFSET_ASC = ["o1", "o2", "o3", "o4", "o5"];

async function assertOffsetOrder(read: (params: Json) => Promise<ListPage>): Promise<void> {
  for (const order of ["asc", "desc"] as const) {
    const [expected] = acceptedOrders(OFFSET_ASC, ["o6"], order);
    for (const limit of [100, ...LIMITS]) {
      assert.deepEqual(await pageIds(read, order, limit), expected, `${order} limit=${limit}`);
    }
  }
}

CASES.push([
  "dated: times with a UTC offset sort by time among times in UTC, and records keep their own spelling",
  async (store) => {
    const read = await seedConnection(store, DATED, OFFSET_ROWS);
    await assertOffsetOrder(read);
    const { data } = await read({ limit: 100, order: "asc" });
    assert.equal((data[2]?.data as Json).updated_at, "2026-04-01T09:00:00-08:00");
  },
]);

const POSTGRES_CASES: Array<[string, Case]> = [
  [
    "dated: sort values that an older version stored with their offset are found once and repaired",
    async (store) => {
      const read = await seedConnection(store, DATED, OFFSET_ROWS);
      const asStoredBefore = "UPDATE records SET cursor_value = record_json ->> 'updated_at' WHERE record_key LIKE 'o%'";
      await postgresQuery(asStoredBefore);
      const system = systemScope("test offset sort values");
      await queueOffsetSortValueRepairs(system);
      const { completed, failed } = await runRecordDerivedRepairRound(system);
      assert.ok(completed > 0);
      assert.equal(failed, 0);
      await assertOffsetOrder(read);
      await postgresQuery(asStoredBefore);
      await queueOffsetSortValueRepairs(system);
      assert.equal((await runRecordDerivedRepairRound(system)).attempted, 0, "the search runs once per database");
    },
  ],
  [
    "dated: a page token from before the repair works until its record is repaired, then asks to start again",
    async (store) => {
      const read = await seedConnection(store, DATED, OFFSET_ROWS);
      const mine = `record_key LIKE 'o%' AND connector_instance_id = 'cin_null_cursor_pagination_${caseCounter}'`;
      await postgresQuery(`UPDATE records SET cursor_value = record_json ->> 'updated_at' WHERE ${mine}`);
      for (const order of ["asc", "desc"] as const) {
        assertExactlyOnce(await pageIds(read, order, 1), [...OFFSET_ASC, "o6"], `${order} before the repair`);
      }
      const first = await read({ limit: 1, order: "asc" });
      assert.equal(first.data[0]?.id, "o3", "the older order is by text");
      const next = { cursor: first.next_cursor, limit: 100, order: "asc" };
      assert.equal((await read(next)).data.length, 5);
      await postgresQuery(`UPDATE records SET cursor_value = ${utcSpellingSql("(record_json ->> 'updated_at')")} WHERE ${mine}`);
      await assert.rejects(read(next), { code: "invalid_cursor", message: /Start again/ });
      await assertOffsetOrder(read);
    },
  ],
  [
    "dated: a refresh of the connector's description keeps the time order",
    async (store) => {
      const read = await seedConnection(store, DATED, OFFSET_ROWS);
      const manifest = manifestFor(`null-cursor-pagination-${caseCounter}`);
      assert.deepEqual(await postgresBackfillRecordCursorValuesForManifest(manifest as never), { updated: 0 });
      await postgresQuery("UPDATE records SET cursor_value = NULL WHERE record_key LIKE 'o%'");
      await postgresBackfillRecordCursorValuesForManifest(manifest as never);
      await assertOffsetOrder(read);
    },
  ],
  [
    "dated: a refresh repairs a long stream in pages, and leaves records that a sync holds to the background repair",
    async (store) => {
      const read = await seedConnection(store, DATED, OFFSET_ROWS);
      const manifest = manifestFor(`null-cursor-pagination-${caseCounter}`);
      const instanceId = `cin_null_cursor_pagination_${caseCounter}`;
      await postgresQuery(
        `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, semantic_time, version, primary_key_text)
         SELECT connector_id, connector_instance_id, stream, 'a' || lpad(n::text, 4, '0'),
                jsonb_build_object('id', 'a' || lpad(n::text, 4, '0'), 'updated_at', '2026-03-01T09:00:00-08:00'),
                emitted_at, semantic_time, 100 + n, 'a' || lpad(n::text, 4, '0')
           FROM records, generate_series(1, 600) AS n WHERE connector_instance_id = $1 AND record_key = 'o1'`,
        [instanceId]
      );
      await postgresQuery("UPDATE records SET cursor_value = record_json ->> 'updated_at' WHERE connector_instance_id = $1", [instanceId]);
      const wrong = async () => {
        const { rows } = await postgresQuery<{ n: string }>(
          "SELECT count(*) AS n FROM records WHERE connector_instance_id = $1 AND cursor_value LIKE '%-08:00'",
          [instanceId]
        );
        return Number(rows[0]?.n);
      };
      assert.equal(await wrong(), 602);
      const sync = await getPostgresPool().connect();
      try {
        await sync.query("BEGIN");
        await sync.query("SELECT 1 FROM records WHERE connector_instance_id = $1 AND record_key = 'o5' FOR UPDATE", [instanceId]);
        await postgresBackfillRecordCursorValuesForManifest(manifest as never);
        assert.equal(await wrong(), 90, "512 records are repaired beside the one that the sync holds");
      } finally {
        await sync.query("ROLLBACK");
        sync.release();
      }
      const { completed, failed } = await runRecordDerivedRepairRound(systemScope("test busy sort values"));
      assert.deepEqual([completed, failed, await wrong()], [1, 0, 0]);
      assert.equal((await read({ limit: 1, order: "desc" })).data[0]?.id, "o5");
    },
  ],
  [
    "dated: a connection too large to search in time is repaired too, and does not stop the ones after it",
    async (store) => {
      const reads = [await seedConnection(store, DATED, OFFSET_ROWS), await seedConnection(store, DATED, OFFSET_ROWS)];
      const [large, after] = [`cin_null_cursor_pagination_${caseCounter - 1}`, `cin_null_cursor_pagination_${caseCounter}`];
      await postgresQuery(
        "UPDATE records SET cursor_value = record_json ->> 'updated_at' WHERE connector_instance_id IN ($1, $2)",
        [large, after]
      );
      await postgresQuery("DELETE FROM record_derived_repair_pending");
      // Search again from just before the large one.
      await postgresQuery(
        `UPDATE storage_migration_ledger SET status = 'running', cursor =
           (SELECT max(connector_instance_id) FROM connector_instances WHERE connector_instance_id < $1)
          WHERE migration_id = 'record_sort_values_in_utc_v1'`,
        [large]
      );
      const system = systemScope("test large connection");
      const configured = process.env.PDPP_POSTGRES_BULK_STATEMENT_TIMEOUT_MS;
      process.env.PDPP_POSTGRES_BULK_STATEMENT_TIMEOUT_MS = "1500";
      const holder = await getPostgresPool().connect();
      try {
        // While this lock is held, a read of `records` lasts longer than the limit, as it does on a very large one.
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE records IN ACCESS EXCLUSIVE MODE");
        await queueOffsetSortValueRepairs(system, { maxDurationMs: 1 });
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        if (configured === undefined) {
          delete process.env.PDPP_POSTGRES_BULK_STATEMENT_TIMEOUT_MS;
        } else {
          process.env.PDPP_POSTGRES_BULK_STATEMENT_TIMEOUT_MS = configured;
        }
      }
      const queued = await postgresQuery<{ stream: string }>(
        "SELECT stream FROM record_derived_repair_pending WHERE connector_instance_id = $1 ORDER BY stream",
        [large]
      );
      assert.deepEqual(queued.rows.map((row) => row.stream), [DATED, RANKED].sort());
      await queueOffsetSortValueRepairs(system);
      assert.equal((await runRecordDerivedRepairRound(system)).failed, 0);
      for (const read of reads) {
        await assertOffsetOrder(read);
      }
    },
  ],
  [
    "the UTC spelling is the same in a statement as in an ingest",
    async () => {
      const values = [
        ...OFFSET_ROWS.flatMap((row) => (row.updated_at ? [String(row.updated_at)] : [])),
        "2026-04-01T09:00:00+00:00",
        "2026-04-01t09:00:00.123456789-03:30",
        "2024-02-29T23:30:00-01:00",
        "2026-02-30T09:00:00-08:00",
        "2026-04-01T09:00:60-08:00",
        "2026-04-01T24:00:00-08:00",
        "2026-04-01T09:00:00+15:00",
        "2026-04-01",
        "2026-04-01T09:00:00",
        "-08:00",
        "",
      ];
      for (const value of values) {
        const { rows } = await postgresQuery<{ at: string }>(`SELECT ${utcSpellingSql("$1::text")} AS at`, [value]);
        assert.equal(rows[0]?.at, utcSpelling(value), value);
      }
      assert.equal(utcSpelling("2026-04-01T19:30:00.250-08:00"), "2026-04-02T03:30:00.250Z");
      assert.equal(utcSpelling("2026-02-30T09:00:00-08:00"), "2026-02-30T09:00:00-08:00");
    },
  ],
];

const SQLITE_CASES: Array<[string, Case]> = [
  [
    "dated: records sort by the instant their value names, and pages agree with the unpaged order",
    async (store) => {
      const read = await seedConnection(store, DATED, INSTANT_ROWS);
      for (const order of ["asc", "desc"] as const) {
        const [expected] = acceptedOrders(INSTANT_PRESENT_ASC, INSTANT_MISSING_ASC, order);
        for (const limit of [100, ...LIMITS]) {
          assert.deepEqual(await pageIds(read, order, limit), expected, `${order} limit=${limit}`);
        }
      }
    },
  ],
];

test("single-connection list pages through the null-cursor group on SQLite (memory-default)", async (t) => {
  initDb(":memory:");
  try {
    for (const [name, run] of [...CASES, ...SQLITE_CASES]) {
      await t.test(name, () => run(createSqliteConnectorInstanceStore()));
    }
  } finally {
    closeDb();
  }
});

const POSTGRES_URL = configuredPostgresTestUrl;
if (POSTGRES_URL) {
  test("single-connection list pages through the null-cursor group on PostgreSQL", async (t) => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: POSTGRES_URL,
        databaseName: `pdpp_test_null_cursor_pages_${process.pid}_${Date.now().toString(36)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          for (const [name, run] of [...CASES, ...POSTGRES_CASES]) {
            await t.test(name, () => run(createPostgresConnectorInstanceStore()));
          }
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
} else {
  test("single-connection list pages through the null-cursor group on PostgreSQL", {
    skip: "PDPP_TEST_POSTGRES_URL is unset; run with PDPP_TEST_PROFILE=postgres to cover the PostgreSQL backend",
  }, () => {
    // skipped: no PostgreSQL test database in this profile
  });
}

test("a page in date order computes each record's date key once on SQLite", async () => {
  // Every page reads the whole stream, so a key computed at each use makes a large stream several times slower.
  initDb(":memory:");
  try {
    const rows = Array.from({ length: 40 }, (_, index) => ({
      id: `r${String(index).padStart(2, "0")}`,
      updated_at: `2026-09-01T00:${String(index % 20).padStart(2, "0")}:00+0${index % 3}:00`,
    }));
    const read = await seedConnection(createSqliteConnectorInstanceStore() as unknown as InstanceStore, DATED, rows);
    let computed = 0;
    getDb().function("pdpp_sort_instant", { deterministic: true }, (at: unknown) => {
      computed += 1;
      return sortInstant(at) ?? null;
    });
    const first = await read({ limit: 10, order: "desc" });
    assert.equal(computed, rows.length, "first page");
    computed = 0;
    const second = await read({ cursor: first.next_cursor, limit: 10, order: "desc" });
    assert.equal(computed, rows.length, "page after a cursor");
    const expected = [...rows].sort((left, right) => {
      const byDate = Date.parse(right.updated_at) - Date.parse(left.updated_at);
      return byDate || (left.id < right.id ? 1 : -1);
    });
    assert.deepEqual([...first.data, ...second.data].map(({ id }) => id), expected.slice(0, 20).map(({ id }) => id));
  } finally {
    closeDb();
  }
});
