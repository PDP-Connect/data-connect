// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const url = configuredPostgresTestUrl();

test("prove byte collation changes preserve the heap and expose the btree plan in a private fixture", {skip: !url}, async () => {
  const db = new pg.Client({connectionString:url!});
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query(`CREATE TEMP TABLE semantic_c_fixture (
      connector_instance_id text NOT NULL, scope_key text COLLATE "en_US.utf8" NOT NULL,
      record_key text COLLATE "en_US.utf8" NOT NULL, value integer,
      CONSTRAINT semantic_c_fixture_pkey PRIMARY KEY(connector_instance_id, scope_key, record_key)
    );
    CREATE INDEX semantic_c_fixture_alt ON semantic_c_fixture(connector_instance_id, scope_key COLLATE "C", record_key COLLATE "C");
    INSERT INTO semantic_c_fixture SELECT 'a', '["stream",' || lpad((n % 13)::text,2,'0') || ']',
      n::text, n FROM generate_series(1,1000000) n`);
    const heapBefore = await db.query("SELECT pg_relation_filenode('semantic_c_fixture') AS node, pg_indexes_size('semantic_c_fixture')::text AS bytes");
    const start = performance.now();
    await db.query(`ALTER TABLE semantic_c_fixture
      ALTER COLUMN scope_key TYPE text COLLATE "C",
      ALTER COLUMN record_key TYPE text COLLATE "C"`);
    const elapsedMs = performance.now() - start;
    await db.query("DROP INDEX semantic_c_fixture_alt");
    const heapAfter = await db.query("SELECT pg_relation_filenode('semantic_c_fixture') AS node, pg_indexes_size('semantic_c_fixture')::text AS bytes");
    assert.equal(heapAfter.rows[0].node, heapBefore.rows[0].node, "no heap rewrite");
    const cols = await db.query(`SELECT a.attname, c.collname FROM pg_attribute a JOIN pg_collation c ON a.attcollation=c.oid
      WHERE a.attrelid='semantic_c_fixture'::regclass AND a.attname IN ('scope_key','record_key') ORDER BY a.attname`);
    assert.deepEqual(cols.rows, [{attname:"record_key",collname:"C"},{attname:"scope_key",collname:"C"}]);
    const plans = await db.query(`EXPLAIN (FORMAT TEXT) SELECT value FROM semantic_c_fixture
      WHERE connector_instance_id='a' AND scope_key='["stream",01]' AND record_key='1'`);
    const planText=plans.rows.map(r=>r["QUERY PLAN"]).join("\n");
    assert.match(planText, /semantic_c_fixture_pkey/);
    assert.match(planText, /Index Cond:.*scope_key.*record_key/);
    await db.query(`INSERT INTO semantic_c_fixture VALUES ('a','["stream",01]','1',42)
      ON CONFLICT (connector_instance_id,scope_key,record_key) DO UPDATE SET value=EXCLUDED.value`);
    const afterUpsert=await db.query(`SELECT value FROM semantic_c_fixture WHERE connector_instance_id='a' AND scope_key='["stream",01]' AND record_key='1'`);
    assert.deepEqual(afterUpsert.rows,[{value:42}]);
    console.info(JSON.stringify({metric:"semantic-c-fixture-alter",rows:1_000_000,elapsedMs,beforeIndexBytes:heapBefore.rows[0].bytes,afterIndexBytes:heapAfter.rows[0].bytes}));
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
