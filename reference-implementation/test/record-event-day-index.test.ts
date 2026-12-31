// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { registerConnector } from "../server/auth.ts";
import { __setSqlitePrepareObserverForTest, closeDb, getDb, initDb } from "../server/db.ts";
import { createRelationKeyIndexSql } from "../server/postgres-relation-key-indexes.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord, queryRecords } from "../server/records.ts";
import { declaredRelationKeyIndexes } from "../server/relation-key-index-declarations.ts";
import { systemScope } from "../server/person-scope.ts";
import { settleSqliteRelationKeyIndexes } from "../server/sqlite-relation-key-indexes.ts";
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
const manifest = withFixtureSourceDeclaration({
  capabilities: { human_interaction: [] },
  connector_id: SOURCE,
  display_name: "Garden notes",
  manifest_uri: `https://sources.example/${SOURCE}`,
  protocol_version: "0.1.0",
  streams: [{
    name: STREAM,
    primary_key: ["id"],
    query: { range_filters: { noted_at: ["gte", "lt"] } },
    schema: {
      properties: {
        id: { type: "string" },
        noted_at: { type: "string", format: "date-time", x_pdpp_role: "event-time" },
      },
      required: ["id"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  }],
  version: "1.0.0",
}, { sourceId: `https://sources.example/${SOURCE}` });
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

async function seed() {
  await registerConnector(manifest);
  await ingestRecord(SOURCE, { key: "seed", stream: STREAM, data: { id: "seed", noted_at: COPIED } });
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

test("SQLite event ranges seek to a few payloads even when stored placement is missing or stale", async (t) => {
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
      insert.run(id, JSON.stringify({ id, noted_at: "2030-05-01T11:00:00Z" }), "", COPIED, SOURCE);
    }
  })();
  const scans: string[] = [];
  __setSqlitePrepareObserverForTest((sql) => {
    if (SCAN_SQL.test(sql)) scans.push(sql);
  });
  const legacy = await pages(legacyGrant);
  const app = await pages(appGrant);
  checkCounts(legacy, app);
  const binding = db.prepare("SELECT connector_instance_id AS id FROM records WHERE record_key = 'seed'").get() as { id: string };
  const [fullScan] = scans;
  assert.ok(fullScan);
  const before = db.prepare(fullScan).all(binding.id, STREAM).length;
  assert.equal(before, HISTORY + specimens.length + 1);
  const built = settleSqliteRelationKeyIndexes(db, {
    scope: systemScope("build test event-day index"), phase: "start", log() {},
  });
  assert.equal(built.built.length, 1);
  scans.length = 0;
  assert.deepEqual(await pages(appGrant), app);
  assert.deepEqual(await pages(legacyGrant), legacy);
  __setSqlitePrepareObserverForTest(null);
  const [countScan] = scans;
  const binds = countScan ? [binding.id, STREAM, "2031-06-18", "2031-06-22"] : [binding.id, STREAM];
  const after = db.prepare(countScan ?? fullScan).all(...binds).length;
  assert.equal(after, specimens.length, `with the index visited ${after} records`);
  assert.ok(countScan);
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${countScan}`).all(...binds) as { detail: string }[];
  assert.ok(plan.some(({ detail }) => detail.includes("<expr>>? AND <expr><?")), JSON.stringify(plan));
  t.diagnostic(`Count query visited ${before} records without the index and ${after} with it.`);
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

test("PostgreSQL event ranges visit a small fraction of the stream", { skip: !configuredPostgresTestUrl }, async (t) => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl,
    databaseName: "event_day_index",
    closeConnections: closePostgresStorage,
  }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await seed();
      await postgresQuery(`INSERT INTO records
        (connector_id, connector_instance_id, stream, record_key, record_json, semantic_time, first_copied_at,
         emitted_at, version, primary_key_text)
        SELECT r.connector_id, r.connector_instance_id, r.stream, 'older-' || n,
               jsonb_build_object('id', 'older-' || n, 'noted_at', '2030-05-01T11:00:00Z'),
               '', $3, r.emitted_at, 1, 'older-' || n
          FROM records r CROSS JOIN generate_series(1, $2::int) n
         WHERE r.connector_id = $1 AND r.record_key = 'seed'`, [SOURCE, HISTORY, COPIED]);
      await postgresQuery(`INSERT INTO records
        (connector_id, connector_instance_id, stream, record_key, record_json, semantic_time, first_copied_at,
         emitted_at, version, primary_key_text)
        SELECT r.connector_id, r.connector_instance_id, r.stream, s.id,
               jsonb_build_object('id', s.id, 'noted_at', s.noted_at), s.placement, $5, r.emitted_at, 1, s.id
          FROM records r CROSS JOIN unnest($2::text[], $3::text[], $4::text[]) s(id, noted_at, placement)
         WHERE r.connector_id = $1 AND r.record_key = 'seed'`, [SOURCE,
        specimens.map((row) => row[0]), specimens.map((row) => row[1]), specimens.map((row) => row[2]), COPIED]);
      const legacy = await pages(legacyGrant);
      const before = await queryWithRecordVisits();
      checkCounts(legacy, before.app);
      assert.ok(before.visits >= HISTORY, `without the index visited ${before.visits} rows`);
      const [index] = declaredRelationKeyIndexes([manifest]);
      assert.ok(index);
      await postgresQuery(createRelationKeyIndexSql(index, { concurrently: false }));
      await postgresQuery("ANALYZE records");
      const after = await queryWithRecordVisits();
      assert.deepEqual(after.app, before.app);
      assert.deepEqual(await pages(legacyGrant), legacy);
      assert.ok(after.visits <= 80, `with the index visited ${after.visits} rows`);
      t.diagnostic(`Two pages and their counts visited ${before.visits} records without the index and ${after.visits} with it.`);
    } finally {
      closeDb();
    }
  });
});
