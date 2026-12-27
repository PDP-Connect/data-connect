// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { PoolClient } from "pg";
import {
  alignCopiedIdCounters,
  discoverCopiedIdCounters,
  type IdCounter,
} from "../scripts/migrate-storage/id-counters.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const ident = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const key = (table: string, column: string) => JSON.stringify([table, column]);

// Offline arithmetic/control-flow check. The catalog and SQL behavior are
// separately checked against PostgreSQL below, not inferred from this double.
test("counter math is exact above 2^53; untouched counters are not written", async () => {
  const schema = 'counter "fixture';
  const make = (name: string): IdCounter => ({
    table_schema: schema, table_name: name, column_name: 'row "id',
    sequence_schema: schema, sequence_name: name + '"seq',
    increment_by: "1", max_value: "9223372036854775807", cycles: false,
  });
  const counters = ["behind", "equal", "ahead", "empty"].map(make);
  const current = new Map([
    ["behind", { last_value: "9007199254740992", is_called: true }],
    ["equal", { last_value: "9007199254740993", is_called: false }],
    ["ahead", { last_value: "9007199254740994", is_called: false }],
    ["empty", { last_value: "1", is_called: false }],
  ]);
  const written: string[][] = [];
  let mayTouchEmpty = false;
  const query = async (sql: string, values?: readonly string[]) => {
    if (sql.includes("pg_catalog.pg_get_serial_sequence")) return { rows: counters };
    if (sql.includes("pg_catalog.pg_class")) return { rows: counters.map(c => ({ table_name: c.table_name })) };
    if (sql.includes("SELECT max(")) {
      const name = counters.find(c => sql.includes(ident(c.table_name)))!.table_name;
      assert.match(sql, /"counter ""fixture"\./);
      assert.match(sql, /max\("row ""id"\)/);
      return { rows: [{ max_id: name === "empty" ? null : "9007199254740993" }] };
    }
    if (sql.includes("SELECT last_value")) {
      const name = counters.find(c => sql.includes(ident(c.sequence_name)))!.table_name;
      assert.ok(mayTouchEmpty || name !== "empty", "do not touch an empty counter");
      return { rows: [current.get(name)!] };
    }
    assert.match(sql, /setval\(\$1::pg_catalog\.regclass, \$2::bigint, true\)/);
    const [qualified, value] = values!;
    const name = counters.find(c => qualified === ident(schema) + "." + ident(c.sequence_name))!.table_name;
    written.push([qualified!, value!]);
    current.set(name, { last_value: value!, is_called: true });
    return { rows: [] };
  };
  const client = { query } as unknown as Pick<PoolClient, "query">;
  assert.deepEqual(await alignCopiedIdCounters(client, counters.map(c => c.table_name)), [
    { schema, table: "behind", column: 'row "id' },
    { schema, table: "equal", column: 'row "id' },
  ]);
  assert.deepEqual(written.map(w => w[1]), ["9007199254740993", "9007199254740993"]);
  assert.deepEqual(await alignCopiedIdCounters(client, counters.map(c => c.table_name)), []);
  assert.equal(written.length, 2);

  // The source gave out higher numbers than the rows it still has: they are not given out again.
  const givenOut = new Map([["behind", 9007199254740999n], ["ahead", 3n], ["empty", 8n]]);
  mayTouchEmpty = true;
  await alignCopiedIdCounters(client, counters.map(c => c.table_name), givenOut);
  assert.deepEqual(written.slice(2).map(w => w[1]), ["9007199254740999", "8"]);
});

test("an unowned nextval generator fails before any sequence is modified", async () => {
  const query = async (sql: string) => {
    if (sql.includes("pg_catalog.pg_get_serial_sequence")) return { rows: [{
      table_schema: "fixture", table_name: "copied", column_name: "id",
      sequence_schema: null, sequence_name: null, increment_by: null, max_value: null, cycles: null,
    }] };
    if (sql.includes("pg_catalog.pg_class")) return { rows: [{ table_name: "copied" }] };
    assert.fail("cannot read or mutate any counter after discovering an unowned default");
  };
  const client = { query } as unknown as Pick<PoolClient, "query">;
  assert.deepEqual(await alignCopiedIdCounters(client, []), []);
  await assert.rejects(alignCopiedIdCounters(client, ["copied"]), /No owned sequence found/);
});

const postgresSkip = configuredPostgresTestUrl
  ? false : "requires the dedicated PostgreSQL test runner";

function testUrl(): string {
  assert.ok(configuredPostgresTestUrl, "verified dedicated test database");
  return configuredPostgresTestUrl;
}

test("real PostgreSQL: copied serial and identities, quoted schemas, high/empty counter, retry", { skip: postgresSkip }, async () => {
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: testUrl() });
  const client = await pool.connect();
  const schema = 'counter "fixture ' + randomUUID();
  const other = 'untouched "fixture ' + randomUUID();
  const table = 'copied "books';
  const tableName = ident(schema) + "." + ident(table);
  const otherTable = ident(other) + "." + ident(table);
  const serial = 'row "id';
  const columns = [serial, "always id", "default id"];
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${ident(schema)}; CREATE SCHEMA ${ident(other)}`);
    await client.query(`SET LOCAL search_path TO ${ident(schema)}, pg_catalog`);
    await client.query(`CREATE TABLE ${tableName} (
      ${ident(serial)} BIGSERIAL PRIMARY KEY,
      "always id" BIGINT GENERATED ALWAYS AS IDENTITY,
      "default id" BIGINT GENERATED BY DEFAULT AS IDENTITY
    )`);
    await client.query(`CREATE TABLE ${otherTable} (${ident(serial)} BIGSERIAL PRIMARY KEY)`);
    await client.query(`CREATE TABLE ${ident(schema)}."already high"(id BIGSERIAL PRIMARY KEY);
      CREATE TABLE ${ident(schema)}."empty"(id BIGSERIAL PRIMARY KEY);
      CREATE TABLE ${ident(schema)}."no counter"(id BIGINT PRIMARY KEY)`);
    await client.query(`INSERT INTO ${tableName} (${columns.map(ident).join(",")})
      OVERRIDING SYSTEM VALUE VALUES (5,7,9),(9007199254740993,47,55)`);
    await client.query(`INSERT INTO ${otherTable} VALUES (81);
      INSERT INTO ${ident(schema)}."already high" VALUES (12);
      INSERT INTO ${ident(schema)}."no counter" VALUES (120)`);
    const sequence = async (qualifiedTable: string, column: string) => {
      const result = await client.query<{ seq: string }>(
        "SELECT pg_catalog.pg_get_serial_sequence($1,$2) AS seq", [qualifiedTable, column],
      );
      assert.ok(result.rows[0]?.seq);
      return result.rows[0]!.seq;
    };
    const serialSequence = await sequence(tableName, serial);
    const highSequence = await sequence(ident(schema) + '."already high"', "id");
    const emptySequence = await sequence(ident(schema) + '."empty"', "id");
    const otherSequence = await sequence(otherTable, serial);
    // Equal but not yet called must still advance past the highest copied ID.
    await client.query("SELECT setval($1::regclass,$2::bigint,false)", [serialSequence, "9007199254740993"]);
    await client.query("SELECT setval($1::regclass,$2::bigint,true)", [highSequence, "100"]);
    // These names come from PostgreSQL's own quoted regclass representation.
    const state = async (name: string) => (await client.query(`SELECT last_value::text, is_called FROM ${name}`)).rows[0];
    const emptyBefore = await state(emptySequence);
    const otherBefore = await state(otherSequence);
    const highBefore = await state(highSequence);

    const copied = [table, "already high", "empty", "no counter"];
    const inventory = await discoverCopiedIdCounters(client, copied);
    assert.deepEqual(inventory.map(c => key(c.table_name, c.column_name)).sort(), [
      ...columns.map(column => key(table, column)), key("already high", "id"), key("empty", "id"),
    ].sort());
    assert.deepEqual(await alignCopiedIdCounters(client, copied), columns.map(column => ({
      schema, table, column,
    })));
    assert.deepEqual(await alignCopiedIdCounters(client, copied), [], "idempotent");
    assert.deepEqual(await state(emptySequence), emptyBefore);
    assert.deepEqual(await state(otherSequence), otherBefore, "same table name in another schema is untouched");
    assert.deepEqual(await state(highSequence), highBefore, "do not rewind a higher sequence");

    const inserted = await client.query(
      `INSERT INTO ${tableName} DEFAULT VALUES RETURNING ${columns.map(c => ident(c) + "::text").join(",")}`,
    );
    assert.deepEqual(inserted.rows[0], { [serial]: "9007199254740994", "always id": "48", "default id": "56" });
    assert.equal((await client.query(`INSERT INTO ${ident(schema)}."empty" DEFAULT VALUES RETURNING id::text`)).rows[0]?.id, "1");
    assert.equal((await client.query(`INSERT INTO ${ident(schema)}."already high" DEFAULT VALUES RETURNING id::text`)).rows[0]?.id, "101");
  } finally {
    // Only these newly created synthetic relations exist in the transaction.
    try { await client.query("ROLLBACK"); } finally { client.release(); await pool.end(); }
  }
});

test("real created DataConnect schema: catalog discovery covers every serial/default-nextval and identity column", { skip: postgresSkip }, async () => {
  const url = testUrl();
  // Use the repository's canonical schema bootstrap on the verified dedicated
  // test database. Only read catalog metadata; never reset its actual counters.
  const { initDb, closeDb } = await import("../server/db.ts");
  const { initPostgresStorage, getPostgresPool, closePostgresStorage } = await import("../server/postgres-storage.ts");
  initDb(":memory:");
  try {
    await initPostgresStorage({ backend: "postgres", databaseUrl: url });
    const client = await getPostgresPool().connect();
    try {
      const tables = await client.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'",
      );
      const independentlyGenerated = await client.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND (is_identity = 'YES' OR column_default LIKE 'nextval(%')`,
      );
      const expected = independentlyGenerated.rows.map(r => key(r.table_name, r.column_name)).sort();
      assert.ok(expected.length >= 7, "canonical schema has serial and identity generators");
      assert.ok(expected.includes(key("provider_invalidation_proofs", "seq")), "GENERATED ALWAYS identity");
      const actual = await discoverCopiedIdCounters(client, tables.rows.map(r => r.table_name));
      assert.deepEqual(actual.map(r => key(r.table_name, r.column_name)).sort(), expected);
    } finally {
      client.release();
    }
  } finally {
    await closePostgresStorage();
    closeDb();
  }
});
