// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The server before this one kept the record counts and the source revision with row triggers on `records`; this one
// uses statement triggers. A server can be updated, put back and updated again on one database.
//
// Protected risk: after one of these steps both kinds of trigger count a write, or none does, so a source shows a wrong
// number of records; or each step throws the saved counts away and counts every record again.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import pg from "pg";
import { closeDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  ensurePostgresConnectorSummarySourceRevisionPrimitive,
  initPostgresStorage,
} from "../server/postgres-storage.ts";
import {
  countPostgresLiveRecords,
  installPostgresRecordLiveCounts,
  readPostgresRecordLiveCounts,
  seedPostgresRecordLiveCounts,
} from "../server/record-live-counts.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const SCOPE = systemScope("save trigger version change test");
const SOURCE = "conn-a";
const NOW = "2026-12-07T12:00:00.000Z";
const GO_BACK = readFileSync(new URL("../scripts/restore-row-save-triggers.sql", import.meta.url), "utf8");
/** What the older server itself does when it finds the newer triggers: its own bodies and row triggers, nothing removed. */
const OLDER_SERVER_STARTS = GO_BACK.replace(/^DROP (?:TRIGGER|FUNCTION) IF EXISTS \w+_(?:insert|update|delete|truncate|records)(?:\(\))?(?: ON records)?;$/gm, "");

async function triggersOnRecords(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ tgname: string }>(
    `SELECT tgname FROM pg_trigger WHERE tgrelid = 'records'::regclass AND NOT tgisinternal
        AND (starts_with(tgname, 'pdpp_record_live_counts') OR starts_with(tgname, 'pdpp_source_revision_')) ORDER BY 1`
  );
  return rows.map((row) => row.tgname);
}

const ROW_TRIGGERS = ["pdpp_record_live_counts", "pdpp_record_live_counts_truncate", "pdpp_source_revision_records"];
const STATEMENT_TRIGGERS = ["pdpp_record_live_counts", "pdpp_source_revision_records"].flatMap((name) =>
  ["delete", "insert", "truncate", "update"].map((event) => `${name}_${event}`)
);

/** The two steps of a start of this server that look at these triggers. */
async function startThisServer(client: pg.Client): Promise<void> {
  const connection = client as unknown as pg.PoolClient;
  await ensurePostgresConnectorSummarySourceRevisionPrimitive(SCOPE, connection);
  await installPostgresRecordLiveCounts(SCOPE, connection);
}

const insertRecords = (prefix: string, from: number, to: number) => `INSERT INTO records
      (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, version, deleted)
    SELECT 'probe', '${SOURCE}', 'messages', '${prefix}' || i, '${prefix}' || i, '{}'::jsonb, '${NOW}', 1, FALSE
      FROM generate_series(${from}, ${to}) AS i`;

let nextKey = 0;
/** New records, an upsert that revives and adds, tombstones and deletes: each statement must be counted once. */
async function writeAndCheck(client: pg.Client, label: string): Promise<void> {
  const first = nextKey;
  nextKey += 10;
  const insert = (from: number, to: number) => insertRecords("k", from, to);
  const revision = async () =>
    BigInt((await client.query("SELECT source_revision::text AS r FROM connector_instances")).rows[0].r);
  for (const sql of [
    insert(first, first + 5),
    `UPDATE records SET deleted = TRUE WHERE record_key IN ('k${first}', 'k${first + 1}')`,
    `${insert(first, first + 8)} ON CONFLICT (connector_instance_id, stream, record_key) DO UPDATE SET deleted = FALSE`,
    `DELETE FROM records WHERE record_key = 'k${first + 2}'`,
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: each write is checked before the next.
    const before = await revision();
    await client.query(sql);
    assert.ok((await revision()) > before, `${label}: the source revision moves`);
    assert.deepEqual(
      await readPostgresRecordLiveCounts(SCOPE, client, SOURCE),
      await countPostgresLiveRecords(SCOPE, client, SOURCE),
      `${label}: ${sql.slice(0, 6)} is counted once`
    );
  }
}

async function seededAt(client: pg.Client): Promise<unknown> {
  return (await client.query("SELECT seeded_at, generation FROM record_live_count_seeds")).rows;
}

test("the save triggers go forward, back and forward again, with and without the script, and count each write once", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase(
    { connectionString: configuredPostgresTestUrl as string, databaseName: "save-triggers-version-change" },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await closePostgresStorage();
      closeDb();
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      try {
        await client.query("INSERT INTO connectors (connector_id, manifest, created_at) VALUES ('probe', '{}', $1)", [NOW]);
        await client.query(
          `INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name, status,
             source_kind, source_binding_key, source_binding_json, created_at, updated_at)
           VALUES ($1, 'owner_local', 'probe', 'probe', 'active', 'account', $1, '{}', $2, $2)`,
          [SOURCE, NOW]
        );
        // Records from before the counts: the seed keeps them as an offset.
        await client.query("ALTER TABLE records DISABLE TRIGGER pdpp_record_live_counts_insert");
        await client.query(insertRecords("early", 1, 3));
        await client.query("ALTER TABLE records ENABLE TRIGGER pdpp_record_live_counts_insert");
        const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
        assert.equal(await seedPostgresRecordLiveCounts(SCOPE, pool, SOURCE, NOW), "seeded");
        await pool.end();
        const seeds = await seededAt(client);
        assert.deepEqual((await client.query("SELECT stream, delta::int AS delta FROM record_live_count_offsets")).rows, [
          { delta: 3, stream: "messages" },
        ]);
        assert.deepEqual(await triggersOnRecords(client), STATEMENT_TRIGGERS);
        await writeAndCheck(client, "this version");

        await client.query(GO_BACK);
        assert.deepEqual(await triggersOnRecords(client), ROW_TRIGGERS, "exactly the older server's triggers");
        await writeAndCheck(client, "back with the script");
        assert.deepEqual(await seededAt(client), seeds, "going back keeps the saved counts");
        await client.query(GO_BACK);
        assert.deepEqual(await triggersOnRecords(client), ROW_TRIGGERS, "a second run of the script changes nothing");

        // Somebody still reads one of the last tables that the update locks: it gives up, and nothing is half changed.
        const reader = new pg.Client({ connectionString: databaseUrl });
        await reader.connect();
        try {
          await reader.query("BEGIN");
          await reader.query("SELECT count(*) FROM manifest_write_violations");
          await assert.rejects(startThisServer(client), (error: Error) => {
            assert.match(error.message, /source-revision primitive timed out after 3 attempts \(lock_timeout;/);
            assert.equal((error.cause as { code?: string }).code, "55P03");
            return true;
          });
          assert.deepEqual(await triggersOnRecords(client), ROW_TRIGGERS);
          await writeAndCheck(client, "after an update that could not get its locks");
        } finally {
          await reader.end();
        }

        // A start that stops between its two steps leaves one kind of trigger for each of the two facts.
        await ensurePostgresConnectorSummarySourceRevisionPrimitive(SCOPE, client as unknown as pg.PoolClient);
        await writeAndCheck(client, "between the two steps");

        await startThisServer(client);
        assert.deepEqual(await triggersOnRecords(client), STATEMENT_TRIGGERS);
        await writeAndCheck(client, "forward again");
        assert.deepEqual(await seededAt(client), seeds, "going forward keeps the saved counts");

        // Somebody starts the older server without the script: both kinds of trigger are there, one of them counts.
        assert.notEqual(OLDER_SERVER_STARTS, GO_BACK);
        await client.query(OLDER_SERVER_STARTS);
        assert.deepEqual(await triggersOnRecords(client), [...new Set([...ROW_TRIGGERS, ...STATEMENT_TRIGGERS])].sort());
        await writeAndCheck(client, "back without the script");

        await startThisServer(client);
        assert.deepEqual(await triggersOnRecords(client), STATEMENT_TRIGGERS);
        await writeAndCheck(client, "forward after that");
      } finally {
        await client.end();
      }
    }
  );
});

test("a change at or below the boundary of a part-finished repair ends it, and a change above it does not", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase(
    { connectionString: configuredPostgresTestUrl as string, databaseName: "save-triggers-repair-boundary" },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await closePostgresStorage();
      closeDb();
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      try {
        await client.query("INSERT INTO connectors (connector_id, manifest, created_at) VALUES ('probe', '{}', $1)", [NOW]);
        await client.query(
          `INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name, status,
             source_kind, source_binding_key, source_binding_json, created_at, updated_at)
           VALUES ($1, 'owner_local', 'probe', 'probe', 'active', 'account', $1, '{}', $2, $2)`,
          [SOURCE, NOW]
        );
        const upsert = "ON CONFLICT (connector_instance_id, stream, record_key) DO UPDATE SET version = records.version + 1";
        const chunks = async () => Number((await client.query("SELECT count(*) AS n FROM connector_summary_evidence_repair_chunk")).rows[0].n);
        for (const [name, sql, kept] of [
          ["new records", insertRecords("new", 1, 2), 1],
          ["a change above the boundary", "UPDATE records SET version = version + 1 WHERE record_key = 'r3'", 1],
          ["a change at the boundary", "UPDATE records SET version = version + 1 WHERE record_key = 'r2'", 0],
          ["changes on both sides", "UPDATE records SET version = version + 1", 0],
          ["an upsert of new and repaired records", `${insertRecords("r", 1, 4)} ${upsert}`, 0],
          ["a delete above the boundary", "DELETE FROM records WHERE record_key = 'r3'", 1],
          ["a delete below the boundary", "DELETE FROM records WHERE record_key = 'r1'", 0],
          ["a change that matches nothing", "DELETE FROM records WHERE record_key = 'absent'", 1],
          ["TRUNCATE", "TRUNCATE records", 0],
        ] as const) {
          // biome-ignore lint/performance/noAwaitInLoops: each change starts from the same rows and is undone.
          await client.query("BEGIN");
          await client.query(insertRecords("r", 1, 3));
          await client.query(
            `INSERT INTO connector_summary_evidence_repair_chunk(connector_instance_id, resume_after_id, accumulator_json,
               source_revision, started_at, updated_at)
             SELECT $1, id, '{}', '0', $2, $2 FROM records WHERE record_key = 'r2'`,
            [SOURCE, NOW]
          );
          assert.equal(await chunks(), 1);
          await client.query(sql);
          assert.equal(await chunks(), kept, name);
          await client.query("ROLLBACK");
        }
      } finally {
        await client.end();
      }
    }
  );
});
