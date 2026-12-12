// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import {
  migratePostgresSemanticCKeys,
  SEMANTIC_C_KEY_INDEX,
  SEMANTIC_KEY_CONFLICT_TARGET,
  semanticScopeByteBounds,
} from "../server/postgres-semantic-key-index.ts";
import { POSTGRES_SEMANTIC_EXACT_DELETE_SQL } from "../server/postgres-search.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const url = configuredPostgresTestUrl;
const names = async (client: pg.Client) => (await client.query<{ name: string; oid: string }>(
  `SELECT i.relname AS name, i.oid::text AS oid FROM pg_index x
     JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_am a ON a.oid = i.relam
    WHERE x.indrelid = 'semantic_search_blob'::regclass AND a.amname = 'btree' ORDER BY i.relname`
)).rows;
const oldNames = ["idx_pg_semantic_search_scope_c", "semantic_search_blob_pkey"];
const plan = async (client: pg.Client, sql: string, args: unknown[]) => JSON.stringify(
  (await client.query(`EXPLAIN (FORMAT JSON) ${sql}`, args)).rows[0]
);
/** Every "Index Cond" in a JSON plan, unescaped, so a quote inside a literal cannot cut one short. */
const indexConds = (explain: string): string[] => {
  const conds: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") {
      for (const [field, value] of Object.entries(node)) {
        if (field === "Index Cond" && typeof value === "string") conds.push(value);
        else walk(value);
      }
    }
  };
  walk(JSON.parse(explain));
  return conds;
};

test("semantic C keys: fresh bootstrap, busy legacy cutover, reboot, uniqueness and query plans", {
  skip: url ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(url);
  await initPostgresStorage({ backend: "postgres", databaseUrl: url });
  const client = new pg.Client({ connectionString: url });
  const writer = new pg.Client({ connectionString: url });
  await client.connect();
  await writer.connect();
  try {
    assert.deepEqual((await names(client)).map(r => r.name), [SEMANTIC_C_KEY_INDEX]);

    // Put the isolated runner's empty test table back into the legacy shape.
    // Explicit deterministic non-C collation keeps this test meaningful even
    // when initdb used C.UTF-8. The test requires a build with ICU available.
    await client.query(`
      ALTER TABLE semantic_search_blob REPLICA IDENTITY DEFAULT;
      DROP INDEX ${SEMANTIC_C_KEY_INDEX};
      CREATE COLLATION semantic_test_enu (provider = icu, locale = 'en-US', deterministic = true);
      ALTER TABLE semantic_search_blob
        ALTER COLUMN scope_key TYPE text COLLATE semantic_test_enu,
        ALTER COLUMN record_key TYPE text COLLATE semantic_test_enu;
      ALTER TABLE semantic_search_blob ADD CONSTRAINT semantic_search_blob_pkey
        PRIMARY KEY (connector_instance_id, scope_key, record_key);
      CREATE INDEX idx_pg_semantic_search_scope_c
        ON semantic_search_blob (connector_instance_id, scope_key COLLATE "C", record_key COLLATE "C");
    `);
    assert.deepEqual((await names(client)).map(r => r.name), oldNames);

    const seed = `INSERT INTO semantic_search_blob
      (connector_id, connector_instance_id, scope_key, record_key, embedding)
      VALUES ('music', 'inst', $1, $2, '[0.1, 0.2]')`;
    const upsert = `${seed} ON CONFLICT ${SEMANTIC_KEY_CONFLICT_TARGET}
      DO UPDATE SET embedding = excluded.embedding`;
    const key = JSON.stringify(["track_%", "normal"]);
    const neighbor = JSON.stringify(["track_%x", "normal"]);
    for (const rec of ["Ab", "a-b", "ab", "é", "e\u0301"]) await client.query(seed, [key, rec]);
    await client.query(seed, [neighbor, "a-b"]);
    assert.equal((await client.query(upsert, [key, "a-b"])).rowCount, 1, "legacy writer still works");

    // Stage the replacement to test the metadata transition rather than
    // holding a writer open during the index-build snapshot waits.
    await client.query(`CREATE UNIQUE INDEX CONCURRENTLY ${SEMANTIC_C_KEY_INDEX}
      ON semantic_search_blob (connector_instance_id, scope_key COLLATE "C", record_key COLLATE "C")`);
    await writer.query("BEGIN");
    await writer.query("LOCK TABLE semantic_search_blob IN ROW EXCLUSIVE MODE");
    try {
      let pauses = 0;
      const busy = await migratePostgresSemanticCKeys(client, { swapAttempts: 3, swapPause: async () => { pauses += 1; } });
      assert.deepEqual({ busy, pauses }, { busy: "lock-busy", pauses: 2 });
      assert.deepEqual((await names(client)).map(r => r.name), [...oldNames, SEMANTIC_C_KEY_INDEX].sort());
    } finally {
      await writer.query("ROLLBACK");
    }
    // A writer that ends while the swap is retrying does not cost the run: the next try converts.
    // The default pause runs on the session, so a bootstrap's cancel can reach it; the writer ends there.
    await writer.query("BEGIN");
    await writer.query("LOCK TABLE semantic_search_blob IN ROW EXCLUSIVE MODE");
    const sleeps: string[] = [];
    const pausing = Object.assign(Object.create(client), {
      query: async (text: unknown, ...rest: unknown[]) => {
        if (typeof text === "string" && text.includes("pg_sleep")) {
          sleeps.push(text);
          await writer.query("ROLLBACK");
          return client.query("SELECT 1");
        }
        return Reflect.apply(client.query, client, [text, ...rest]);
      },
    }) as typeof client;
    assert.equal(await migratePostgresSemanticCKeys(pausing, { swapAttempts: 3 }), "converted");
    assert.deepEqual(sleeps, ["SELECT pg_sleep(5)"]);
    const converted = await names(client);
    assert.deepEqual(converted.map(r => r.name), [SEMANTIC_C_KEY_INDEX]);
    assert.equal(await migratePostgresSemanticCKeys(client), "unchanged");
    await closePostgresStorage();
    await initPostgresStorage({ backend: "postgres", databaseUrl: url });
    assert.deepEqual(await names(client), converted, "restart neither replaces nor restores either old index");
    assert.deepEqual((await client.query(`SELECT i.relname AS identity
      FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
      WHERE x.indrelid = 'semantic_search_blob'::regclass AND x.indisreplident`)).rows,
    [{ identity: SEMANTIC_C_KEY_INDEX }]);

    // Plan against analyzed data under the default planner. The planned connection must hold many
    // rows in other streams: when PostgreSQL 16 expects about one row for the connection, the scope and record
    // conditions save nothing and it keeps only connector_instance_id in the Index Cond.
    await client.query(`INSERT INTO semantic_search_blob
      (connector_id, connector_instance_id, scope_key, record_key, embedding)
      SELECT 'music', 'inst', $1, 'r' || n, '[0.1, 0.2]' FROM generate_series(1, 2000) n`,
    [JSON.stringify(["albums", "normal"])]); // another stream, outside the planned scope ranges
    await client.query("ANALYZE semantic_search_blob");
    const point = `SELECT record_key FROM semantic_search_blob WHERE connector_instance_id = $1
      AND scope_key COLLATE "C" = ANY($2::text[]) AND record_key COLLATE "C" = ANY($3::text[])`;
    const [lower, upper] = semanticScopeByteBounds("track_%");
    const repair = `SELECT scope_key, record_key FROM semantic_search_blob WHERE connector_instance_id = $1
      AND scope_key COLLATE "C" >= $2 AND scope_key COLLATE "C" < $3
      AND (scope_key COLLATE "C", record_key COLLATE "C") > ($4::text, $5::text)
      ORDER BY scope_key COLLATE "C", record_key COLLATE "C" LIMIT 500`;
    const rangeDelete = `DELETE FROM semantic_search_blob WHERE connector_instance_id = $1
      AND scope_key COLLATE "C" >= $2 AND scope_key COLLATE "C" < $3`;
    // The columns use a non-C collation, so the byte-ordered index can serve these conditions only
    // through their explicit C collation. EXPLAIN on PostgreSQL 18 prints them without COLLATE.
    const scopeAndRecord = /connector_instance_id.*scope_key.*record_key/;
    for (const [sql, args, indexCond] of [
      [point, ["inst", [key], ["a-b"]], scopeAndRecord],
      [repair, ["inst", lower, upper, key, "Ab"], /connector_instance_id.*ROW\([^)]*scope_key[^)]*record_key/],
      [POSTGRES_SEMANTIC_EXACT_DELETE_SQL, ["inst", lower, upper, ["a-b"], []], scopeAndRecord],
      [rangeDelete, ["inst", lower, upper], /connector_instance_id.*scope_key/],
    ] as const) {
      const explain = await plan(client, sql, [...args]);
      assert.match(explain, new RegExp(`"Index Name":"${SEMANTIC_C_KEY_INDEX}"`));
      assert.ok(indexConds(explain).some((cond) => indexCond.test(cond)), `no Index Cond matches ${indexCond}: ${explain}`);
    }
    assert.match(await plan(client, upsert, [key, "a-b"]),
      new RegExp(`"Conflict Arbiter Indexes":\\["${SEMANTIC_C_KEY_INDEX}"\\]`));
    assert.equal((await client.query(upsert, [key, "a-b"])).rowCount, 1);
    assert.deepEqual((await client.query(point, ["inst", [key], ["a-b"]])).rows, [{ record_key: "a-b" }]);
    await assert.rejects(client.query(seed, [key, "a-b"]), { code: "23505" });
    assert.equal((await client.query(POSTGRES_SEMANTIC_EXACT_DELETE_SQL,
      ["inst", lower, upper, ["a-b"], []])).rowCount, 1);
    assert.deepEqual((await client.query(point, ["inst", [neighbor], ["a-b"]])).rows, [{ record_key: "a-b" }]);

    // Exercise the concurrent build stage separately from the writer-lock case.
    await client.query(`
      ALTER TABLE semantic_search_blob REPLICA IDENTITY DEFAULT;
      DROP INDEX ${SEMANTIC_C_KEY_INDEX};
      ALTER TABLE semantic_search_blob ADD CONSTRAINT semantic_search_blob_pkey
        PRIMARY KEY (connector_instance_id, scope_key, record_key);
    `);
    assert.equal(await migratePostgresSemanticCKeys(client), "converted");
    assert.deepEqual((await names(client)).map(r => r.name), [SEMANTIC_C_KEY_INDEX]);
  } finally {
    await writer.end();
    await client.end();
    await closePostgresStorage();
  }
});
