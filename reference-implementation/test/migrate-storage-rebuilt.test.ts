// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The tables whose rows stay behind when a server moves from SQLite to PostgreSQL: the server's own code makes the
 * rows again, with the same counts, or lives without them. All data is invented.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "pg";
import { ROWS_LEFT_ON_PURPOSE, TABLE_TREATMENTS } from "../scripts/migrate-storage/table-treatment.ts";
import { withConnectorLifecycleLock } from "../server/connector-lifecycle-lock.ts";
import { reconcileDirtyConnectorSummaryEvidence } from "../server/connector-summary-read-model.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeForConnectionOwner, systemScope } from "../server/person-scope.ts";
import { createAlreadyAdmittedTestDatabaseChildAttachment } from "../server/postgres-test-database-guard.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage } from "../server/postgres-storage.ts";
import { runRecordLiveCountSeedRound } from "../server/record-live-count-seeding.ts";
import { readPostgresRecordLiveCounts, readSqliteRecordLiveCounts } from "../server/record-live-counts.ts";
import { reconcileDirtyRetainedSize, reconcilePersonalRetainedSize } from "../server/retained-size-read-model.ts";
import { issueRsCursor, resolveRsCursor } from "../server/rs-opaque-cursors.ts";
import { createConnectorMaintenanceCursorStore } from "../server/stores/connector-maintenance-cursor-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CLI = join(import.meta.dirname, "../scripts/migrate-storage/cli.ts");
const AT = "2026-05-01T00:00:00.000Z";
const SYSTEM = systemScope("test of the tables a move leaves behind");
const OWNER = personScopeForConnectionOwner(SYSTEM, "owner");
const STREAMS = [
  { live: 3, name: "messages", removed: 1 },
  { live: 2, name: "🧑‍🚀\u200bnotes", removed: 0 },
];
const LIVE = STREAMS.map(({ live, name }) => ({ liveCount: live, stream: name })).sort((a, b) => (a.stream < b.stream ? -1 : 1));
const CONTEXT = { reader: "invented" };

interface Figures { evidence: unknown; streams: unknown }

/** What a server's background work leaves: checked counts, measured sizes and one summary for each connection. */
async function runBackgroundWork(): Promise<void> {
  await runRecordLiveCountSeedRound();
  await reconcilePersonalRetainedSize(OWNER);
  await reconcileDirtyRetainedSize(SYSTEM);
  await reconcileDirtyConnectorSummaryEvidence(SYSTEM);
}

const STREAM_COUNTS = "SELECT stream, CAST(record_count AS INTEGER) AS n FROM retained_size_stream ORDER BY n DESC";
const EVIDENCE = "SELECT connector_instance_id AS id, CAST(total_records AS INTEGER) AS n FROM connector_summary_evidence";

function fillSource(): void {
  const db = getDb();
  const manifest = { connector_id: "invented", streams: STREAMS.map(({ name }) => ({ name, primary_key: ["id"] })) };
  db.prepare("INSERT INTO connectors(connector_id, manifest) VALUES ('invented', ?)").run(JSON.stringify(manifest));
  db.prepare(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
       source_binding_key, source_binding_json, created_at, updated_at)
     VALUES ('inst', 'owner', 'invented', 'Invented', 'active', 'manual', 'key', '{}', ?, ?)`
  ).run(AT, AT);
  const insert = db.prepare(
    `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, deleted)
     VALUES ('invented', 'inst', ?, ?, ?, ?, ?)`
  );
  for (const { live, name, removed } of STREAMS) {
    for (let i = 0; i < live + removed; i += 1) insert.run(name, `key_${i}`, `{"id":"key_${i}", "n":1.50}`, AT, i < live ? 0 : 1);
  }
}

/** One row in every table that stays behind and that the server's own work above left empty. */
function fillTheRest(): void {
  const db = getDb();
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON");
  // The server makes this one only when it is used; the move must still know it.
  db.exec("CREATE TABLE IF NOT EXISTS explore_cursor_store(handle TEXT)");
  for (const table of Object.keys(ROWS_LEFT_ON_PURPOSE)) {
    if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) continue;
    const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name);
    db.prepare(`INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "1").join(",")})`).run();
  }
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
    if (TABLE_TREATMENTS[name] === "NOT YET") db.prepare(`DELETE FROM ${name}`).run();
  }
}

const options = { skip: configuredPostgresTestUrl ? false : "requires the dedicated PostgreSQL test runner", timeout: 300_000 };

test("a moved server makes the left-out rows again with the same counts, and a sync goes on where it stopped", options, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-move-rebuilt-"));
  const path = join(dir, "pdpp.sqlite");
  try {
    initDb(path);
    fillSource();
    await runBackgroundWork();
    const before: Figures = { evidence: getDb().prepare(EVIDENCE).all(), streams: getDb().prepare(STREAM_COUNTS).all() };
    assert.deepEqual(readSqliteRecordLiveCounts(SYSTEM, getDb(), "inst"), LIVE);
    const issue = (kind: "changes_since" | "page", internalCursor: string) => issueRsCursor({ context: CONTEXT, internalCursor, kind, scope: CONTEXT });
    const syncPosition = '{"since":[{"epoch":"0","version":9007199254740993,"note":"🧑‍🚀\u200b"}]}';
    const sync = await issue("changes_since", syncPosition);
    const page = await issue("page", '{"after":[{"primary_key":["key_1"]}],"at":null}');
    fillTheRest();
    closeDb();

    await withTemporaryPostgresDatabase(
      { connectionString: configuredPostgresTestUrl ?? "", databaseName: `pdpp_test_move_rebuilt_${process.pid}`, templateName: null },
      async (databaseUrl) => {
        // Asked for while the database is empty: the move fills it, and the server is started on it afterwards.
        const attachment = await createAlreadyAdmittedTestDatabaseChildAttachment(databaseUrl);
        const run = await promisify(execFile)(process.execPath, ["--import", "tsx", CLI, "execute", "--from", path, "--to", databaseUrl, "--json"]);
        assert.match(run.stdout, /"kind":"execute-summary"/);

        const client = new Client({ connectionString: databaseUrl });
        await client.connect();
        try {
          const counted = await client.query("SELECT stream, live_count::int AS n FROM record_live_counts ORDER BY n DESC");
          assert.deepEqual(counted.rows, STREAMS.map(({ live, name }) => ({ n: live, stream: name })), "counted as the records arrived");
          for (const table of ["connector_lifecycle_locks", "connector_maintenance_cursor", "connector_summary_evidence", "retained_size_connection", "search_index_dirty"]) {
            assert.deepEqual((await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows, [{ n: 0 }], `${table} did not come along`);
          }
        } finally {
          await client.end();
        }

        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl }, { testOnlyAlreadyAdmittedChildAttachment: attachment });
          const pool = getPostgresPool();
          await runBackgroundWork();
          assert.deepEqual(await readPostgresRecordLiveCounts(SYSTEM, pool, "inst"), LIVE);
          assert.deepEqual({ evidence: (await pool.query(EVIDENCE)).rows, streams: (await pool.query(STREAM_COUNTS)).rows }, before);
          assert.ok(((await pool.query("SELECT count(*)::int AS n FROM retained_size_top_rows")).rows[0]?.n ?? 0) > 0);

          assert.deepEqual(await resolveRsCursor({ accept: ["changes_since"], context: CONTEXT, param: "changes_since", token: sync }), {
            internalCursor: syncPosition, kind: "changes_since",
          });
          await assert.rejects(resolveRsCursor({ accept: ["page"], context: CONTEXT, param: "cursor", token: page }), { code: "invalid_cursor" });

          const lease = await createConnectorMaintenanceCursorStore().acquire({ leaseDurationMs: 1000, nowIso: AT });
          assert.equal(lease?.resumeAfterId, null, "the background pass starts at the beginning");
          assert.equal(await withConnectorLifecycleLock(dir, "invented", async () => "ran"), "ran", "the old lock holds nobody up");
        } finally {
          await closePostgresStorage();
        }
      }
    );
  } finally {
    closeDb();
    await closePostgresStorage();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a live count that differs from the moved records ends the move with the table's name and undoes it", options, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-move-counts-"));
  const path = join(dir, "pdpp.sqlite");
  try {
    initDb(path);
    fillSource();
    for (const { name } of getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
      if (TABLE_TREATMENTS[name] === "NOT YET") getDb().prepare(`DELETE FROM ${name}`).run();
    }
    closeDb();
    await withTemporaryPostgresDatabase(
      { connectionString: configuredPostgresTestUrl ?? "", databaseName: `pdpp_test_move_counts_${process.pid}`, templateName: null },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        // A count left from something else stands in for any fault in the counting.
        await getPostgresPool().query("INSERT INTO record_live_counts(connector_instance_id, stream, live_count) VALUES ('inst', 'messages', 1)");
        await closePostgresStorage();
        await assert.rejects(
          promisify(execFile)(process.execPath, ["--import", "tsx", CLI, "execute", "--from", path, "--to", databaseUrl]),
          /record_live_counts: 1 counts differ from the number of moved records\. The move was undone/
        );
        const client = new Client({ connectionString: databaseUrl });
        await client.connect();
        try {
          assert.deepEqual((await client.query("SELECT count(*)::int AS n FROM records")).rows, [{ n: 0 }]);
        } finally {
          await client.end();
        }
      }
    );
  } finally {
    closeDb();
    await closePostgresStorage();
    rmSync(dir, { force: true, recursive: true });
  }
});
