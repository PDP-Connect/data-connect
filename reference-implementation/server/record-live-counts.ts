// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-source live record counts kept by the database in the same transaction
 * as every record write.
 *
 * `record_live_counts` holds, per connection and stream, the number of records
 * with `deleted = false`. Row triggers on `records` apply each write's change:
 * a new or revived live record adds one, a live record tombstoned, deleted or
 * moved away subtracts one, and an update that keeps a record live and in place
 * changes nothing. Because the database applies the change, every writer that
 * touches `records` keeps the count exact, including repairs and scripts.
 *
 * A count is trusted only for a connection listed in `record_live_count_seeds`.
 * Seeding replaces the connection's counts with a grouped count of its live
 * records. Install compares the triggers and functions it finds with the ones
 * it creates. Anything missing, disabled or different (a fresh install, a
 * restore, a rebuilt table, a hand edit) drops every seed, so counts are never
 * trusted across a gap.
 *
 * Seeding is safe beside concurrent writers. On SQLite, writes are serialized.
 * On PostgreSQL, the row trigger takes a shared transaction lock on the
 * connection and the seed takes it exclusively. The seed therefore waits for
 * every writer of that connection already in flight, and any later writer waits
 * in its trigger until the seed commits. Each write is either inside the seed's
 * grouped count or applied once on top of it. The PostgreSQL race tests in
 * `test/record-live-counts.test.ts` exercise both orders.
 *
 * Counting is install-wide maintenance keyed by connection, so every entry
 * point takes a `SystemScope`. Phase 1 only maintains and seeds the counts;
 * nothing displays them yet.
 */

import type { PoolClient } from "pg";

import type { SystemScope } from "./person-scope.ts";

/** The SQLite calls this module needs (better-sqlite3 compatible). */
export interface RecordLiveCountsSqlite {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
}

/** A SQLite connection that reports whether a transaction is open, for seeding. */
export interface RecordLiveCountsSqliteSeeder extends RecordLiveCountsSqlite {
  readonly inTransaction: boolean;
}

/** Minimal PostgreSQL client surface (a pool client or `pg.Client`). */
export type RecordLiveCountsPostgres = Pick<PoolClient, "query">;

export interface StreamLiveCount {
  liveCount: number;
  stream: string;
}

const TRIGGER_NAMES_SQLITE = [
  "pdpp_record_live_counts_insert",
  "pdpp_record_live_counts_update",
  "pdpp_record_live_counts_delete",
] as const;

/**
 * Creates the count tables and triggers. Run inside the caller's write
 * transaction, after any rebuild of `records`.
 */
export function installSqliteRecordLiveCounts(_scope: SystemScope, raw: RecordLiveCountsSqlite): void {
  const sqliteDelta = (instanceSql: string, streamSql: string, delta: 1 | -1, liveSql: string): string => `
        INSERT INTO record_live_counts (connector_instance_id, stream, live_count)
          SELECT ${instanceSql}, ${streamSql}, ${delta} WHERE ${liveSql}
          ON CONFLICT (connector_instance_id, stream) DO UPDATE SET live_count = live_count + (${delta});`;
  raw.exec(`
    CREATE TABLE IF NOT EXISTS record_live_counts (
      connector_instance_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      live_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (connector_instance_id, stream)
    );
    CREATE TABLE IF NOT EXISTS record_live_count_seeds (
      connector_instance_id TEXT PRIMARY KEY,
      seeded_at TEXT NOT NULL
    );
  `);
  const before = sqliteTriggerFingerprint(raw);
  raw.exec(`
    DROP TRIGGER IF EXISTS pdpp_record_live_counts_insert;
    DROP TRIGGER IF EXISTS pdpp_record_live_counts_update;
    DROP TRIGGER IF EXISTS pdpp_record_live_counts_delete;
    CREATE TRIGGER pdpp_record_live_counts_insert
      AFTER INSERT ON records
      WHEN NEW.deleted = 0
      BEGIN
        ${sqliteDelta("NEW.connector_instance_id", "NEW.stream", 1, "1")}
      END;
    CREATE TRIGGER pdpp_record_live_counts_update
      AFTER UPDATE OF deleted, connector_instance_id, stream ON records
      WHEN OLD.deleted IS NOT NEW.deleted
        OR OLD.connector_instance_id IS NOT NEW.connector_instance_id
        OR OLD.stream IS NOT NEW.stream
      BEGIN
        ${sqliteDelta("OLD.connector_instance_id", "OLD.stream", -1, "OLD.deleted = 0")}
        ${sqliteDelta("NEW.connector_instance_id", "NEW.stream", 1, "NEW.deleted = 0")}
      END;
    CREATE TRIGGER pdpp_record_live_counts_delete
      AFTER DELETE ON records
      WHEN OLD.deleted = 0
      BEGIN
        ${sqliteDelta("OLD.connector_instance_id", "OLD.stream", -1, "1")}
      END;
  `);
  if (sqliteTriggerFingerprint(raw) !== before) {
    // The triggers were missing or different, so writes may have been missed.
    raw.exec("DELETE FROM record_live_count_seeds; DELETE FROM record_live_counts;");
  }
}

function sqliteTriggerFingerprint(raw: RecordLiveCountsSqlite): string {
  const rows = raw
    .prepare(
      `SELECT name, sql FROM sqlite_master
        WHERE type = 'trigger' AND tbl_name = 'records' AND name IN (${TRIGGER_NAMES_SQLITE.map(() => "?").join(", ")})
        ORDER BY name`
    )
    .all(...TRIGGER_NAMES_SQLITE);
  return JSON.stringify(rows);
}

/** Replaces one connection's counts with a grouped count. Run in a write transaction. */
export function seedSqliteRecordLiveCounts(
  _scope: SystemScope,
  raw: RecordLiveCountsSqliteSeeder,
  connectorInstanceId: string,
  now: string
): void {
  if (!raw.inTransaction) {
    throw new Error("seedSqliteRecordLiveCounts must run inside a write transaction");
  }
  raw.prepare("DELETE FROM record_live_counts WHERE connector_instance_id = ?").run(connectorInstanceId);
  raw
    .prepare(
      `INSERT INTO record_live_counts (connector_instance_id, stream, live_count)
         SELECT connector_instance_id, stream, SUM(CASE WHEN deleted = 0 THEN 1 ELSE 0 END)
           FROM records WHERE connector_instance_id = ? GROUP BY connector_instance_id, stream`
    )
    .run(connectorInstanceId);
  raw
    .prepare(
      `INSERT INTO record_live_count_seeds (connector_instance_id, seeded_at) VALUES (?, ?)
         ON CONFLICT (connector_instance_id) DO UPDATE SET seeded_at = excluded.seeded_at`
    )
    .run(connectorInstanceId, now);
}

/** The maintained counts for a seeded connection, or null when not seeded. */
export function readSqliteRecordLiveCounts(
  _scope: SystemScope,
  raw: RecordLiveCountsSqlite,
  connectorInstanceId: string
): StreamLiveCount[] | null {
  if (!raw.prepare("SELECT 1 FROM record_live_count_seeds WHERE connector_instance_id = ?").get(connectorInstanceId)) {
    return null;
  }
  const rows = raw
    .prepare(
      "SELECT stream, live_count FROM record_live_counts WHERE connector_instance_id = ? AND live_count <> 0 ORDER BY stream"
    )
    .all(connectorInstanceId) as Array<{ stream: string; live_count: number }>;
  return rows.map((row) => ({
    stream: row.stream,
    liveCount: Number(row.live_count),
  }));
}

/** The canonical grouped count, for comparison with the maintained counts. */
export function countSqliteLiveRecords(
  _scope: SystemScope,
  raw: RecordLiveCountsSqlite,
  connectorInstanceId: string
): StreamLiveCount[] {
  const rows = raw
    .prepare(
      `SELECT stream, COUNT(*) AS live_count FROM records
        WHERE connector_instance_id = ? AND deleted = 0 GROUP BY stream ORDER BY stream`
    )
    .all(connectorInstanceId) as Array<{ stream: string; live_count: number }>;
  return rows.map((row) => ({
    stream: row.stream,
    liveCount: Number(row.live_count),
  }));
}

const POSTGRES_TRIGGER = "pdpp_record_live_counts";
/**
 * Advisory lock class for the seed fence (two-key form: class, hashtext(id)).
 * A hash collision only makes two connections' seeds and writes wait on each
 * other; it never changes a count.
 */
const SEED_LOCK_CLASS = 74_201;
const POSTGRES_TRUNCATE_TRIGGER = "pdpp_record_live_counts_truncate";
const POSTGRES_FUNCTIONS = [
  "pdpp_record_live_count_apply",
  "pdpp_record_live_count_row",
  "pdpp_record_live_count_truncate",
] as const;

/** Creates the count tables, functions and triggers in one transaction. */
export async function installPostgresRecordLiveCounts(
  scope: SystemScope,
  client: RecordLiveCountsPostgres
): Promise<void> {
  await client.query("BEGIN");
  try {
    await installPostgresRecordLiveCountsInTransaction(scope, client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function installPostgresRecordLiveCountsInTransaction(
  _scope: SystemScope,
  client: RecordLiveCountsPostgres
): Promise<void> {
  // Hold off record writes while the triggers are replaced, so none is missed.
  await client.query("LOCK TABLE records IN SHARE ROW EXCLUSIVE MODE");
  await client.query(`
    CREATE TABLE IF NOT EXISTS record_live_counts (
      connector_instance_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      live_count BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (connector_instance_id, stream)
    );
    CREATE TABLE IF NOT EXISTS record_live_count_seeds (
      connector_instance_id TEXT PRIMARY KEY,
      seeded_at TEXT NOT NULL
    );
  `);
  const before = await postgresTriggerFingerprint(client);
  await client.query(`
    CREATE OR REPLACE FUNCTION pdpp_record_live_count_apply(instance_id TEXT, stream_name TEXT, delta BIGINT)
    RETURNS VOID
    LANGUAGE sql
    AS $function$
      INSERT INTO record_live_counts AS c (connector_instance_id, stream, live_count)
      VALUES (instance_id, stream_name, delta)
      ON CONFLICT (connector_instance_id, stream) DO UPDATE SET live_count = c.live_count + EXCLUDED.live_count;
    $function$;

    CREATE OR REPLACE FUNCTION pdpp_record_live_count_row()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF TG_OP = 'UPDATE'
         AND OLD.deleted IS NOT DISTINCT FROM NEW.deleted
         AND OLD.connector_instance_id IS NOT DISTINCT FROM NEW.connector_instance_id
         AND OLD.stream IS NOT DISTINCT FROM NEW.stream THEN
        RETURN NULL;
      END IF;
      IF TG_OP <> 'INSERT' AND NOT OLD.deleted THEN
        PERFORM pg_advisory_xact_lock_shared(${SEED_LOCK_CLASS}, hashtext(OLD.connector_instance_id));
        PERFORM pdpp_record_live_count_apply(OLD.connector_instance_id, OLD.stream, -1);
      END IF;
      IF TG_OP <> 'DELETE' AND NOT NEW.deleted THEN
        PERFORM pg_advisory_xact_lock_shared(${SEED_LOCK_CLASS}, hashtext(NEW.connector_instance_id));
        PERFORM pdpp_record_live_count_apply(NEW.connector_instance_id, NEW.stream, 1);
      END IF;
      RETURN NULL;
    END;
    $function$;

    CREATE OR REPLACE FUNCTION pdpp_record_live_count_truncate()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      DELETE FROM record_live_count_seeds;
      DELETE FROM record_live_counts;
      RETURN NULL;
    END;
    $function$;

    DROP TRIGGER IF EXISTS ${POSTGRES_TRIGGER} ON records;
    CREATE TRIGGER ${POSTGRES_TRIGGER}
      AFTER INSERT OR DELETE OR UPDATE OF deleted, connector_instance_id, stream ON records
      FOR EACH ROW EXECUTE FUNCTION pdpp_record_live_count_row();
    DROP TRIGGER IF EXISTS ${POSTGRES_TRUNCATE_TRIGGER} ON records;
    CREATE TRIGGER ${POSTGRES_TRUNCATE_TRIGGER}
      AFTER TRUNCATE ON records
      FOR EACH STATEMENT EXECUTE FUNCTION pdpp_record_live_count_truncate();
  `);
  if ((await postgresTriggerFingerprint(client)) !== before) {
    // The triggers or functions were missing, disabled or different, so writes
    // may have been missed.
    await client.query("DELETE FROM record_live_count_seeds; DELETE FROM record_live_counts;");
  }
}

/** Definition and enabled state of every trigger and function the counts rely on. */
async function postgresTriggerFingerprint(client: RecordLiveCountsPostgres): Promise<string> {
  const result = await client.query<{ fingerprint: string }>(
    `SELECT COALESCE(json_agg(item ORDER BY item.kind, item.name, item.def), '[]')::text AS fingerprint FROM (
       SELECT 'trigger' AS kind, t.tgname::text AS name, t.tgenabled::text AS state, pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t
        WHERE t.tgrelid = 'records'::regclass AND t.tgname = ANY($1::text[]) AND NOT t.tgisinternal
       UNION ALL
       SELECT 'function', p.proname::text, NULL, pg_get_functiondef(p.oid)
         FROM pg_proc p
        WHERE p.proname = ANY($2::text[]) AND p.pronamespace = to_regnamespace(current_schema())
     ) item`,
    [[POSTGRES_TRIGGER, POSTGRES_TRUNCATE_TRIGGER], [...POSTGRES_FUNCTIONS]]
  );
  return result.rows[0]?.fingerprint ?? "[]";
}

/**
 * Replaces one connection's counts with a grouped count. Run inside a
 * READ COMMITTED transaction, and commit soon after: the grouped count is a
 * statement after the exclusive lock, so it sees every writer the lock waited
 * for. Rejects any other calling context.
 */
export async function seedPostgresRecordLiveCounts(
  _scope: SystemScope,
  client: RecordLiveCountsPostgres,
  connectorInstanceId: string,
  now: string
): Promise<void> {
  // SAVEPOINT fails outside a transaction block, where the lock would release
  // after its own statement.
  await client.query("SAVEPOINT pdpp_record_live_count_seed; RELEASE SAVEPOINT pdpp_record_live_count_seed");
  const isolation = await client.query<{ level: string }>("SELECT current_setting('transaction_isolation') AS level");
  if (isolation.rows[0]?.level !== "read committed") {
    // A snapshot taken before the lock could miss a writer the lock waited for.
    throw new Error("seedPostgresRecordLiveCounts must run in a READ COMMITTED transaction");
  }
  // A queued exclusive request also holds back new writers of this connection,
  // so give up quickly rather than stall ingest; the caller retries later. The
  // caller's own timeout is restored once the lock is held.
  const previous = await client.query<{ value: string }>("SELECT current_setting('lock_timeout') AS value");
  await client.query("SELECT set_config('lock_timeout', '2s', true)");
  await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [SEED_LOCK_CLASS, connectorInstanceId]);
  await client.query("SELECT set_config('lock_timeout', $1, true)", [previous.rows[0]?.value ?? "0"]);
  await client.query("DELETE FROM record_live_counts WHERE connector_instance_id = $1", [connectorInstanceId]);
  await client.query(
    `INSERT INTO record_live_counts (connector_instance_id, stream, live_count)
       SELECT connector_instance_id, stream, COUNT(*) FILTER (WHERE NOT deleted)
         FROM records WHERE connector_instance_id = $1 GROUP BY connector_instance_id, stream`,
    [connectorInstanceId]
  );
  await client.query(
    `INSERT INTO record_live_count_seeds (connector_instance_id, seeded_at) VALUES ($1, $2)
       ON CONFLICT (connector_instance_id) DO UPDATE SET seeded_at = EXCLUDED.seeded_at`,
    [connectorInstanceId, now]
  );
}

/** The maintained counts for a seeded connection, or null when not seeded. */
export async function readPostgresRecordLiveCounts(
  _scope: SystemScope,
  client: RecordLiveCountsPostgres,
  connectorInstanceId: string
): Promise<StreamLiveCount[] | null> {
  const seeded = await client.query("SELECT 1 FROM record_live_count_seeds WHERE connector_instance_id = $1", [
    connectorInstanceId,
  ]);
  if (seeded.rowCount === 0) {
    return null;
  }
  const rows = await client.query<{ stream: string; live_count: string }>(
    `SELECT stream, live_count FROM record_live_counts
      WHERE connector_instance_id = $1 AND live_count <> 0 ORDER BY stream`,
    [connectorInstanceId]
  );
  return rows.rows.map((row) => ({
    stream: row.stream,
    liveCount: Number(row.live_count),
  }));
}

/** The canonical grouped count, for comparison with the maintained counts. */
export async function countPostgresLiveRecords(
  _scope: SystemScope,
  client: RecordLiveCountsPostgres,
  connectorInstanceId: string
): Promise<StreamLiveCount[]> {
  const rows = await client.query<{ stream: string; live_count: string }>(
    `SELECT stream, COUNT(*) AS live_count FROM records
      WHERE connector_instance_id = $1 AND NOT deleted GROUP BY stream ORDER BY stream`,
    [connectorInstanceId]
  );
  return rows.rows.map((row) => ({
    stream: row.stream,
    liveCount: Number(row.live_count),
  }));
}
