// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient, QueryResult } from "pg";
import { registerConnector } from "../server/auth.ts";
import { __setSqlitePrepareObserverForTest, closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import { ingestRecord, queryRecords } from "../server/records.ts";
import { systemScope } from "../server/person-scope.ts";
import { runRecordDerivedRepairRound } from "../server/record-derived-repair.ts";
import { postgresInstantExpr } from "../server/postgres-records.ts";
import { compileRequestFilters, passesRequestFilters } from "../server/record-filters.ts";
import { recordEventTimeForStorage } from "../server/semantic-time-coercion.ts";
import { markRecordDerivedRepairPendingPostgres, markRecordDerivedRepairPendingSqlite } from "../server/stores/record-derived-repair-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const SOURCE = "garden-notes-range";
const STREAM = "observations";
const COPIED = "2034-02-03T12:00:00Z";
const HISTORY = 12_000;
const FROM = "2031-06-19T00:00:00Z";
const BEFORE = "2031-06-20T00:00:00Z";
const SCAN_SQL = /\bSELECT record_key, record_json\s+FROM records\b/iu;
const OLDER_EVENT = "2030-05-01T11:00:00Z";
const scope = systemScope("test record event range repair");
const dateTime = { type: "string", format: "date-time" };

const gardenManifest = (eventField: "noted_at" | "written_at", version: string) => withFixtureSourceDeclaration({
  capabilities: { human_interaction: [] },
  connector_id: SOURCE,
  display_name: "Garden notes",
  manifest_uri: `https://sources.example/${SOURCE}`,
  protocol_version: "0.1.0",
  streams: [{
    name: STREAM,
    primary_key: ["id"],
    query: { range_filters: { noted_at: ["gte", "lt"], written_at: ["gte", "lt"] } },
    schema: {
      properties: {
        id: { type: "string" },
        noted_at: { ...dateTime, ...(eventField === "noted_at" && { x_pdpp_role: "event-time" }) },
        written_at: { ...dateTime, ...(eventField === "written_at" && { x_pdpp_role: "event-time" }) },
      },
      required: ["id"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  }],
  version,
}, { sourceId: `https://sources.example/${SOURCE}` });
const manifest = gardenManifest("noted_at", "1.0.0");
const legacyGrant = { streams: [{ name: STREAM }] };
const appGrant: Parameters<typeof queryRecords>[2] = {
  streams: [{
    name: STREAM,
    fields: ["id", "noted_at"],
    filter_fields: { noted_at: { type: "date-time", range: ["gte", "lt"] } },
  }],
};
const params = { filter: { noted_at: { gte: FROM, lt: BEFORE } }, limit: 1, count: "exact" };
const specimens = [
  ["one", "2031-06-18T23:20:00-01:00", ""],
  ["two", "2031-06-20T00:20:00+01:00", "2028-11-05"],
  ["three", "2031-06-19T23:59:59.999999999Z", ""],
  ["four", "2031-06-19", ""],
  ["five", " \t2031-06-18 23:55-01 \r", ""],
  ["outside", "2031-06-19T23:00:00-02:00", "2031-06-19"],
];

const eventForms = [
  ["2004-01-02", true, true, "2004-01-02", "date"],
  ["2004-01-02T12:05Z", true, false, "2004-01-02T12:05:00.000Z"],
  ["2004-01-02T12:05:00.123456Z", true, true, "2004-01-02T12:05:00.123Z"],
  ["2004-01-02t12:05:00z", true, true, "2004-01-02T12:05:00.000Z"],
  ["2004-01-02T12:05:00+02:30", true, true, "2004-01-02T09:35:00.000Z"],
  ["2004-01-02T12:05:00+0230", true, false, "2004-01-02T09:35:00.000Z"],
  ["2004-01-02T12:05:00+02", true, false, ""],
  ["2004-01-02T24:00:00Z", false, false, "2004-01-03T00:00:00.000Z"],
  ["2016-12-31T23:59:60Z", true, true, ""],
  [" \t2004-01-02T12:05:00Z \r", true, false, "2004-01-02T12:05:00.000Z"],
  ["0000-06-02T12:05:00Z", false, true, ""],
  ["0001-01-01T12:05:00Z", true, true, ""],
  ["1970-01-01T12:05:00Z", true, true, ""],
] as const;

test("date filters can accept records that have no stored event placement even after repair", () => {
  for (const [at, legacy, frozen, placement, format = "date-time"] of eventForms) {
    const stream = {
      query: { range_filters: { at: ["lt"] } },
      schema: { properties: { at: { type: "string", format } } },
    };
    const query = { at: { lt: format === "date" ? "2099-01-01" : "2099-01-01T00:00:00Z" } };
    const app: Parameters<typeof compileRequestFilters>[1] = {
      fields: ["at"],
      filter_fields: { at: { type: format, range: ["lt"] } },
    };
    assert.equal(recordEventTimeForStorage({ at }, "at"), placement, at);
    assert.equal(passesRequestFilters({ at }, compileRequestFilters(query, {}, stream)), legacy, at);
    assert.equal(passesRequestFilters({ at }, compileRequestFilters(query, app, stream)), frozen, at);
  }
});

async function seed() {
  await registerConnector(manifest);
  await ingestRecord(SOURCE, { key: "seed", stream: STREAM, data: { id: "seed", noted_at: COPIED, written_at: FROM } });
}

async function pages(grant: Parameters<typeof queryRecords>[2]) {
  const first = await queryRecords(SOURCE, STREAM, grant, params, manifest);
  assert.ok(first.next_cursor);
  const second = await queryRecords(SOURCE, STREAM, grant, { ...params, cursor: first.next_cursor }, manifest);
  return [first, second];
}

function checkCounts(legacy: Awaited<ReturnType<typeof pages>>, app: Awaited<ReturnType<typeof pages>>) {
  assert.equal(legacy[0]?.meta?.count?.value, 5);
  assert.equal(app[0]?.meta?.count?.value, 3);
}

async function checkChangedEventField() {
  const changed = gardenManifest("written_at", "1.1.0");
  await registerConnector(changed, { skipDerivedRepair: true });
  const page = await queryRecords(SOURCE, STREAM, legacyGrant, {
    filter: { written_at: { gte: FROM, lt: BEFORE } }, count: "exact",
  }, changed);
  assert.deepEqual(page.data.map((record) => record.id), ["seed"]);
  assert.equal(page.meta?.count?.value, 1);
}

test("SQLite ranges retain records while repair is pending, after repair, and after a field change", async (t) => {
  initDb(":memory:");
  t.after(() => {
    __setSqlitePrepareObserverForTest(null);
    closeDb();
  });
  await seed();
  const db = getDb();
  const insert = db.prepare(`INSERT INTO records
        (connector_id, connector_instance_id, stream, record_key, record_json, semantic_time, first_copied_at, emitted_at)
        SELECT connector_id, connector_instance_id, stream, ?, ?, ?, ?, emitted_at
          FROM records WHERE connector_id = ? AND record_key = 'seed'`);
  db.transaction(() => {
    for (const [id, notedAt, placement] of specimens) {
      insert.run(id, JSON.stringify({ id, noted_at: notedAt }), placement, COPIED, SOURCE);
    }
    for (let i = 0; i < HISTORY; i++) {
      const id = `older-${i}`;
      insert.run(id, JSON.stringify({ id, noted_at: OLDER_EVENT }), "2030-05-01T11:00:00.000Z", COPIED, SOURCE);
    }
  })();
  const binding = db.prepare("SELECT connector_instance_id AS id FROM records WHERE record_key = 'seed'").get<{ id: string }>();
  assert.ok(binding);
  const repair = { connectorId: SOURCE, connectorInstanceId: binding.id, stream: STREAM };
  markRecordDerivedRepairPendingSqlite(repair, COPIED);
  let countScan: string | undefined;
  __setSqlitePrepareObserverForTest((sql) => {
    if (SCAN_SQL.test(sql)) countScan = sql;
  });
  const legacy = await pages(legacyGrant);
  const app = await pages(appGrant);
  checkCounts(legacy, app);
  assert.ok(countScan);
  const before = db.prepare(countScan).all(binding.id, STREAM).length;
  assert.equal(before, HISTORY + specimens.length + 1);
  assert.equal((await runRecordDerivedRepairRound(scope, { connectorId: SOURCE, nowIso: COPIED })).completed, 1);
  const placement = db.prepare("SELECT semantic_time FROM records WHERE record_key = ?");
  assert.equal(placement.get<{ semantic_time: string }>("two")?.semantic_time, "2031-06-19T23:20:00.000Z");
  assert.equal(placement.get<{ semantic_time: string }>("five")?.semantic_time, "");
  assert.equal(db.prepare("SELECT count(*) AS n FROM record_derived_repair_pending").get<{ n: number }>()?.n, 0);
  assert.deepEqual(await pages(appGrant), app);
  assert.deepEqual(await pages(legacyGrant), legacy);
  __setSqlitePrepareObserverForTest(null);
  assert.equal(db.prepare(countScan).all(binding.id, STREAM).length, before);
  await checkChangedEventField();
  t.diagnostic(`The SQLite count visited ${before} records both before and after repair.`);
});

interface PgScan {
  "Actual Loops": number;
  "Actual Rows": number;
  "Relation Name"?: string;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: PgScan[];
}

function recordVisits(node: PgScan): number {
  const rows = node["Relation Name"] === "records"
    ? node["Actual Loops"] * (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) +
      (node["Rows Removed by Index Recheck"] ?? 0))
    : 0;
  return rows + (node.Plans ?? []).reduce((total, child) => total + recordVisits(child), 0);
}

async function queryWithRecordVisits() {
  const captured: { sql: string; values: unknown[] }[] = [];
  const pool = getPostgresPool();
  const originalConnect = pool.connect;
  const wrapped = new Map<PoolClient, PoolClient["query"]>();
  // Observe the real page and count statements without changing the query path.
  (pool as { connect: unknown }).connect = (callback?: unknown) => {
    if (typeof callback === "function") return Reflect.apply(originalConnect, pool, [callback]);
    return (Reflect.apply(originalConnect, pool, []) as Promise<PoolClient>).then((client) => {
      if (wrapped.has(client)) return client;
      const query = client.query;
      wrapped.set(client, query);
      (client as { query: unknown }).query = (...args: unknown[]) => {
        const [sql, values] = args;
        if (typeof sql === "string" && Array.isArray(values) && sql.includes("FROM records")) {
          captured.push({ sql, values });
          const setting = Reflect.apply(query, client, ["SHOW max_parallel_workers_per_gather"]) as
            Promise<QueryResult<{ max_parallel_workers_per_gather: string }>>;
          return setting.then((result) => {
            assert.equal(result.rows[0]?.max_parallel_workers_per_gather, "0");
            return Reflect.apply(query, client, args);
          });
        }
        return Reflect.apply(query, client, args);
      };
      return client;
    });
  };
  let app: Awaited<ReturnType<typeof pages>>;
  try {
    app = await pages(appGrant);
  } finally {
    pool.connect = originalConnect;
    for (const [client, query] of wrapped) (client as { query: unknown }).query = query;
  }
  assert.ok(captured.length > 0);
  let visits = 0;
  for (const { sql, values } of captured) {
    // biome-ignore lint/performance/noAwaitInLoops: one plan at a time on the disposable database.
    const { rows } = await postgresQuery<{ "QUERY PLAN": [{ Plan: PgScan }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, values);
    const plan = rows[0]?.["QUERY PLAN"][0].Plan;
    assert.ok(plan);
    visits += recordVisits(plan);
  }
  return { app, visits };
}

test("PostgreSQL ranges fall back with one worker before and after repair", { skip: !configuredPostgresTestUrl }, async (t) => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl,
    databaseName: "event_day_index",
    closeConnections: closePostgresStorage,
  }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      // The legacy PostgreSQL list rejects leap seconds, unlike both frozen readers and the legacy SQLite list.
      const storedForms = await postgresQuery<{ accepted: boolean }>(
        `SELECT ${postgresInstantExpr("value")} IS NOT NULL AS accepted
           FROM unnest($1::text[]) WITH ORDINALITY AS sample(value, ordinal) ORDER BY ordinal`,
        [eventForms.map(([value]) => value)],
      );
      assert.deepEqual(storedForms.rows.map(({ accepted }) => accepted),
        eventForms.map(([value, legacy]) => legacy && !value.includes(":60")));
      await seed();
      await postgresQuery(`INSERT INTO records
        (connector_id, connector_instance_id, stream, record_key, record_json, semantic_time, first_copied_at,
         emitted_at, version, primary_key_text)
        SELECT r.connector_id, r.connector_instance_id, r.stream, 'older-' || n,
               jsonb_build_object('id', 'older-' || n, 'noted_at', $4::text),
               '2030-05-01T11:00:00.000Z', $3, r.emitted_at, 1, 'older-' || n
          FROM records r CROSS JOIN generate_series(1, $2::int) n
         WHERE r.connector_id = $1 AND r.record_key = 'seed'`, [SOURCE, HISTORY, COPIED, OLDER_EVENT]);
      await postgresQuery(`INSERT INTO records
        (connector_id, connector_instance_id, stream, record_key, record_json, semantic_time, first_copied_at,
         emitted_at, version, primary_key_text)
        SELECT r.connector_id, r.connector_instance_id, r.stream, s.id,
               jsonb_build_object('id', s.id, 'noted_at', s.noted_at), s.placement, $5, r.emitted_at, 1, s.id
          FROM records r CROSS JOIN unnest($2::text[], $3::text[], $4::text[]) s(id, noted_at, placement)
         WHERE r.connector_id = $1 AND r.record_key = 'seed'`, [SOURCE,
        specimens.map((row) => row[0]), specimens.map((row) => row[1]), specimens.map((row) => row[2]), COPIED]);
      const binding = await postgresQuery<{ id: string }>("SELECT connector_instance_id AS id FROM records WHERE record_key = 'seed'");
      const connection = binding.rows[0]?.id;
      assert.ok(connection);
      await withPostgresTransaction((client) => markRecordDerivedRepairPendingPostgres(client, {
        connectorId: SOURCE, connectorInstanceId: connection, stream: STREAM,
      }, COPIED));
      const legacy = await pages(legacyGrant);
      const before = await queryWithRecordVisits();
      checkCounts(legacy, before.app);
      assert.ok(before.visits >= HISTORY, `before repair visited ${before.visits} rows`);
      assert.equal((await runRecordDerivedRepairRound(scope, { connectorId: SOURCE, nowIso: COPIED })).completed, 1);
      const repaired = await postgresQuery("SELECT semantic_time FROM records WHERE record_key = 'five'");
      assert.equal(repaired.rows[0]?.semantic_time, "");
      assert.equal((await postgresQuery("SELECT 1 FROM record_derived_repair_pending WHERE connector_id = $1", [SOURCE])).rowCount, 0);
      const after = await queryWithRecordVisits();
      assert.deepEqual(after.app, before.app);
      assert.deepEqual(await pages(legacyGrant), legacy);
      assert.ok(after.visits >= HISTORY, `after repair visited ${after.visits} rows`);
      await checkChangedEventField();
      t.diagnostic(`Two pages and their counts visited ${before.visits} records before repair and ${after.visits} after it.`);
    } finally {
      closeDb();
    }
  });
});
