// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { systemScope } from "../server/person-scope.ts";
import { postgresDeleteCurrentDerivedRows } from "../server/postgres-search.ts";
import type { PostgresTransactionClient } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const url = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

test("1,000 planned deletes use three SQL statements per chunk and preserve a rewritten row", { skip: url ? false : "PDPP_TEST_POSTGRES_URL is not set" }, async () => {
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`CREATE TEMP TABLE records (connector_instance_id text, stream text, record_key text, version bigint, deleted boolean);
      CREATE TEMP TABLE lexical_search_index (connector_instance_id text, stream text, record_key text);
      CREATE TEMP TABLE semantic_search_blob (connector_instance_id text, scope_key text, record_key text, PRIMARY KEY(connector_instance_id,scope_key,record_key))`);
    await client.query(`INSERT INTO records SELECT 'a','stream',n::text,CASE WHEN n=306 THEN 2 ELSE 1 END,n<>306 FROM generate_series(1,1000) n;
      INSERT INTO lexical_search_index SELECT 'a','stream',n::text FROM generate_series(1,1000) n;
      INSERT INTO lexical_search_index VALUES ('a','other','1'), ('b','stream','1');
      INSERT INTO semantic_search_blob SELECT 'a','["stream","legacy"]',n::text FROM generate_series(1,1000) n;
      INSERT INTO semantic_search_blob VALUES ('a','["other","legacy"]','1'), ('b','["stream","legacy"]','1')`);
    const statements: string[] = [];
    const logged = { query: (sql: string, params: unknown[]) => { statements.push(sql); return client.query(sql, params); } } as unknown as PostgresTransactionClient;
    for (const start of [1, 501]) {
      await postgresDeleteCurrentDerivedRows(systemScope("test"), logged, "a", "stream",
        Array.from({length: 500}, (_, index) => ({recordKey: String(index + start), version: 1})));
    }
    assert.equal(statements.length, 6);
    const writer = await client.query("SELECT current_setting('pdpp.semantic_index_writer', true) AS mark");
    assert.equal(writer.rows[0].mark, "on", "without the mark the triggers would drop the saved search positions");
    const lexical = await client.query("SELECT connector_instance_id, stream, record_key FROM lexical_search_index ORDER BY 1,2,3");
    assert.deepEqual(lexical.rows, [
      {connector_instance_id:"a", stream:"other", record_key:"1"},
      {connector_instance_id:"a", stream:"stream", record_key:"306"},
      {connector_instance_id:"b", stream:"stream", record_key:"1"},
    ]);
    const semantic = await client.query("SELECT connector_instance_id, scope_key, record_key FROM semantic_search_blob ORDER BY 1,2,3");
    assert.deepEqual(semantic.rows, [
      {connector_instance_id:"a", scope_key:'["other","legacy"]', record_key:"1"},
      {connector_instance_id:"a", scope_key:'["stream","legacy"]', record_key:"306"},
      {connector_instance_id:"b", scope_key:'["stream","legacy"]', record_key:"1"},
    ]);
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});
