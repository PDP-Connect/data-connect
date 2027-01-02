// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-source live record counts kept by the database in the same transaction
 * as every record write.
 *
 * `record_live_counts` holds, per connection and stream, the number of records
 * with `deleted = false`. Triggers on `records` apply each write's change:
 * a new or revived live record adds one, a live record tombstoned, deleted or
 * moved away subtracts one, and an update that keeps a record live and in place
 * changes nothing. On PostgreSQL they run once for each statement, so a save of
 * many records updates a count once: every update leaves an old row version
 * behind, and while a backup runs none of them can be removed. SQLite has row
 * triggers only, and keeps no old versions. Because the database applies the change, every writer that
 * touches `records` keeps the count exact, including repairs and scripts.
 *
 * A count is trusted only for a connection whose `record_live_count_seeds`
 * row has a `seeded_at`. Seeding corrects the connection's counts to a grouped
 * count of its live records. On PostgreSQL the correction is kept apart, in
 * `record_live_count_offsets`, and a read adds it to the maintained count. Install compares the triggers and functions it finds with the ones
 * it creates. Anything missing, disabled or different (a fresh install, a
 * restore, a rebuilt table, a hand edit) drops every seed, so counts are never
 * trusted across a gap.
 *
 * Seeding is safe beside concurrent writers. On SQLite, writes are serialized.
 * On PostgreSQL a seed never writes or locks a row a writer uses: see
 * `seedPostgresRecordLiveCounts`. The PostgreSQL race tests in
 * `test/record-live-counts.test.ts` exercise writers and seeds in every order.
 *
 * Counting is install-wide maintenance keyed by connection, so every entry
 * point takes a `SystemScope`. The Sources summary page and the list of a
 * connection's streams show them.
 */

import type { Pool, PoolClient } from "pg";

import { requireSystemScope, type SystemScope } from "./person-scope.ts";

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

/** A PostgreSQL pool: the seed runs its own transactions on one connection. */
export type RecordLiveCountsPostgresPool = Pick<Pool, "connect">;

export interface StreamLiveCount {
  liveCount: number;
  stream: string;
}

/**
 * Turns a read's rows into counts. Reads check trust and counts in one
 * statement, so a reset cannot commit between the two: no row means not
 * seeded, and one row with a null stream means seeded with no live records.
 */
function seededCounts(rows: ReadonlyArray<{ stream: string | null; live_count: number | string | null }>) {
  if (rows.length === 0) {
    return null;
  }
  return rows.flatMap((row) =>
    row.stream === null ? [] : [{ liveCount: Number(row.live_count), stream: row.stream }]
  );
}

type BatchLiveCountRow = {
  connector_instance_id: string;
  stream: string | null;
  live_count: number | string | null;
};

function indexSeededCounts(
  ids: readonly string[],
  rows: readonly BatchLiveCountRow[]
): Map<string, StreamLiveCount[] | null> {
  const counts = new Map<string, StreamLiveCount[] | null>(ids.map((id) => [id, null]));
  for (const row of rows) {
    const streams = counts.get(row.connector_instance_id) ?? [];
    counts.set(row.connector_instance_id, streams);
    if (row.stream !== null) {
      streams.push({ liveCount: Number(row.live_count), stream: row.stream });
    }
  }
  return counts;
}

/** One statement for an already authorized, bounded connection page. A seed with no nonzero rows returns []. */
export function readSqliteRecordLiveCountsBatch(
  _scope: SystemScope,
  raw: RecordLiveCountsSqlite,
  ids: readonly string[]
): Map<string, StreamLiveCount[] | null> {
  if (ids.length === 0) return new Map();
  const rows = raw.prepare(
    `SELECT s.connector_instance_id, c.stream, c.live_count
      FROM record_live_count_seeds s
      LEFT JOIN record_live_counts c ON c.connector_instance_id = s.connector_instance_id AND c.live_count <> 0
      WHERE s.connector_instance_id IN (SELECT value FROM json_each(?)) AND s.seeded_at IS NOT NULL
      ORDER BY s.connector_instance_id, c.stream`
  ).all(JSON.stringify(ids)) as BatchLiveCountRow[];
  return indexSeededCounts(ids, rows);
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
  const rows = raw
    .prepare(
      `SELECT c.stream, c.live_count FROM record_live_count_seeds s
        LEFT JOIN record_live_counts c ON c.connector_instance_id = s.connector_instance_id AND c.live_count <> 0
        WHERE s.connector_instance_id = ? AND s.seeded_at IS NOT NULL
        ORDER BY c.stream`
    )
    .all(connectorInstanceId) as Array<{ stream: string | null; live_count: number | null }>;
  return seededCounts(rows);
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

/** The trigger of the version before statement triggers. */
const POSTGRES_ROW_TRIGGER = "pdpp_record_live_counts";
const POSTGRES_INSERT_TRIGGER = "pdpp_record_live_counts_insert";
const POSTGRES_UPDATE_TRIGGER = "pdpp_record_live_counts_update";
const POSTGRES_DELETE_TRIGGER = "pdpp_record_live_counts_delete";
const POSTGRES_TRUNCATE_TRIGGER = "pdpp_record_live_counts_truncate";
const POSTGRES_TRIGGERS = [
  POSTGRES_INSERT_TRIGGER,
  POSTGRES_UPDATE_TRIGGER,
  POSTGRES_DELETE_TRIGGER,
  POSTGRES_TRUNCATE_TRIGGER,
] as const;
/** As a SQL list: this module's own triggers, which a repair of a drifted function may drop. */
const OWN_TRIGGERS_SQL = [POSTGRES_ROW_TRIGGER, ...POSTGRES_TRIGGERS].map((name) => `('records', '${name}')`).join(", ");
const POSTGRES_FUNCTIONS = [
  "pdpp_record_live_count_apply",
  "pdpp_record_live_count_row",
  "pdpp_record_live_count_truncate",
] as const;

// Exact function bodies this release installs; the steady-state check
// compares pg_proc.prosrc to these verbatim, so any older or partly
// upgraded body is replaced rather than reported current.
/** The exact bodies, behind a SystemScope: these trigger functions count every person's records. */
function postgresFunctionBodies(scope: SystemScope) {
  requireSystemScope(scope);
  return {
    apply: `
      INSERT INTO record_live_counts AS c (connector_instance_id, stream, live_count)
      VALUES (instance_id, stream_name, delta)
      ON CONFLICT (connector_instance_id, stream) DO UPDATE SET live_count = c.live_count + EXCLUDED.live_count;
    `,
    // The name says "row" because an older version of the server must find it. When one starts on this database, it
    // replaces this body with its row body and adds its row trigger. The statement triggers below then run that row
    // body, which finds no row and changes nothing, so a write is never counted twice
    // (test/save-triggers-version-change.postgres.test.ts).
    row: `
    BEGIN
      IF TG_OP = 'INSERT' THEN
        PERFORM pdpp_record_live_count_apply(d.connector_instance_id, d.stream, d.delta) FROM (
          SELECT connector_instance_id, stream, COUNT(*) AS delta FROM new_rows WHERE NOT deleted
           GROUP BY connector_instance_id, stream ORDER BY connector_instance_id, stream
        ) d;
      ELSIF TG_OP = 'DELETE' THEN
        PERFORM pdpp_record_live_count_apply(d.connector_instance_id, d.stream, d.delta) FROM (
          SELECT connector_instance_id, stream, -COUNT(*) AS delta FROM old_rows WHERE NOT deleted
           GROUP BY connector_instance_id, stream ORDER BY connector_instance_id, stream
        ) d;
      ELSIF TG_OP = 'UPDATE' THEN
        PERFORM pdpp_record_live_count_apply(d.connector_instance_id, d.stream, d.delta) FROM (
          SELECT connector_instance_id, stream, SUM(one)::bigint AS delta FROM (
            SELECT connector_instance_id, stream, 1 AS one FROM new_rows WHERE NOT deleted
            UNION ALL
            SELECT connector_instance_id, stream, -1 FROM old_rows WHERE NOT deleted
          ) moved
           GROUP BY connector_instance_id, stream HAVING SUM(one) <> 0 ORDER BY connector_instance_id, stream
        ) d;
      END IF;
      RETURN NULL;
    END;
    `,
    truncate: `
    BEGIN
      DELETE FROM record_live_count_seeds;
      DELETE FROM record_live_count_offsets;
      DELETE FROM record_live_counts;
      RETURN NULL;
    END;
    `,
  };
}

/** Creates the count tables, functions and triggers in one transaction. */
export async function installPostgresRecordLiveCounts(
  scope: SystemScope,
  client: RecordLiveCountsPostgres
): Promise<void> {
  await inTransaction(client, "BEGIN", () => installPostgresRecordLiveCountsInTransaction(scope, client));
}

async function inTransaction<T>(client: RecordLiveCountsPostgres, begin: string, fn: () => Promise<T>): Promise<T> {
  await client.query(begin);
  try {
    const value = await fn();
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function installPostgresRecordLiveCountsInTransaction(
  scope: SystemScope,
  client: RecordLiveCountsPostgres
): Promise<void> {
  const bodies = postgresFunctionBodies(scope);
  // Steady state: if tables/sequence/triggers/functions are already current,
  // issue no LOCK and no DDL on records (or the count tables) at boot.
  if (await postgresRecordLiveCountsCurrent(scope, client)) return;
  await client.query("SET LOCAL lock_timeout = '5s'");
  await client.query("SET LOCAL statement_timeout = '30min'");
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
      seeded_at TEXT,
      generation BIGINT NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS record_live_count_offsets (
      connector_instance_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      delta BIGINT NOT NULL,
      PRIMARY KEY (connector_instance_id, stream)
    );
    -- Seed generations are never reused, even after a TRUNCATE or reset
    -- deletes the seed rows.
    CREATE SEQUENCE IF NOT EXISTS record_live_count_seed_generation;
  `);
  // Catalog-first repair of the seeds table shape, on the resolved table:
  // a hand-dropped seeded_at is re-added, a still-NOT-NULL or wrong-typed
  // seeded_at is repaired, and a missing, wrong-typed or nullable generation
  // is restored to BIGINT NOT NULL. The current-check above detects each of
  // these, so leaving any unrepaired would re-enter this locked install (and
  // fail seeding later) on every restart.
  const seedColumns = await client.query<{ attname: string; attnotnull: boolean; type: string }>(
    `SELECT attname, attnotnull, format_type(atttypid, atttypmod) AS type FROM pg_attribute
      WHERE attrelid = to_regclass('record_live_count_seeds') AND attnum > 0 AND NOT attisdropped`
  );
  const seedColumnByName = new Map(seedColumns.rows.map((row) => [row.attname, row]));
  const seededAt = seedColumnByName.get("seeded_at");
  if (!seededAt) {
    await client.query("ALTER TABLE record_live_count_seeds ADD COLUMN seeded_at TEXT");
  } else {
    if (seededAt.type !== "text") {
      await client.query(
        "ALTER TABLE record_live_count_seeds ALTER COLUMN seeded_at TYPE TEXT USING seeded_at::text"
      );
    }
    if (seededAt.attnotnull) {
      await client.query("ALTER TABLE record_live_count_seeds ALTER COLUMN seeded_at DROP NOT NULL");
    }
  }
  const generation = seedColumnByName.get("generation");
  if (!generation) {
    await client.query(
      "ALTER TABLE record_live_count_seeds ADD COLUMN generation BIGINT NOT NULL DEFAULT 0"
    );
  } else {
    if (generation.type !== "bigint") {
      await client.query(
        "ALTER TABLE record_live_count_seeds ALTER COLUMN generation TYPE BIGINT USING generation::bigint"
      );
    }
    if (!generation.attnotnull) {
      await client.query("UPDATE record_live_count_seeds SET generation = 0 WHERE generation IS NULL");
      await client.query("ALTER TABLE record_live_count_seeds ALTER COLUMN generation SET NOT NULL");
    }
  }
  const before = await postgresTriggerFingerprint(client);
  // The row triggers of the version before this one counted every write, and the lock above lets none in between: the
  // seeds stay, and no source is counted again.
  const countedByRowTriggers = await postgresRowTriggersCounted(client);
  await client.query(`
    DO $do$
    DECLARE
      extra record;
      dependent text;
      drop_kind text;
      trig record;
    BEGIN
      -- Repair every pg_proc row carrying an expected name. Extra overloads
      -- are dropped by prokind; an expected-signature row whose argument
      -- names/defaults/modes or return type drifted cannot be repaired by
      -- CREATE OR REPLACE, so it is dropped (after this install's own
      -- dependent triggers, recreated below) and created fresh. No CASCADE:
      -- any other dependent object fails the install naming that object.
      FOR extra IN
        SELECT p.oid, p.proname, p.prokind,
               pg_catalog.oidvectortypes(p.proargtypes) AS args,
               pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
               (pg_catalog.oidvectortypes(p.proargtypes) = expected.args) AS is_expected_signature,
               (p.prokind <> 'f'
                OR p.prorettype <> to_regtype(expected.return_type)
                OR p.proretset
                OR p.proargnames IS DISTINCT FROM expected.arg_names
                OR p.proargmodes IS NOT NULL
                OR p.proargdefaults IS NOT NULL
                OR p.pronargdefaults <> 0) AS signature_drifted
          FROM pg_proc p
          JOIN (VALUES
            ('pdpp_record_live_count_apply', 'text, text, bigint', 'void', ARRAY['instance_id','stream_name','delta']::text[]),
            ('pdpp_record_live_count_row', '', 'trigger', NULL::text[]),
            ('pdpp_record_live_count_truncate', '', 'trigger', NULL::text[])
          ) AS expected(name, args, return_type, arg_names) ON expected.name = p.proname
         WHERE p.pronamespace = to_regnamespace(current_schema())
           AND (pg_catalog.oidvectortypes(p.proargtypes) <> expected.args
                OR p.prokind <> 'f'
                OR p.prorettype <> to_regtype(expected.return_type)
                OR p.proretset
                OR p.proargnames IS DISTINCT FROM expected.arg_names
                OR p.proargmodes IS NOT NULL
                OR p.proargdefaults IS NOT NULL
                OR p.pronargdefaults <> 0)
      LOOP
        SELECT found.dependent INTO dependent FROM (
          SELECT pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid) AS dependent
            FROM pg_depend d
           WHERE d.refclassid = 'pg_proc'::regclass
             AND d.refobjid = extra.oid
             AND d.deptype IN ('n', 'e', 'a')
             AND NOT (d.classid = 'pg_proc'::regclass AND d.objid = extra.oid)
             AND NOT (d.classid = 'pg_trigger'::regclass AND EXISTS (
               SELECT 1 FROM pg_trigger t
                 JOIN pg_class c ON c.oid = t.tgrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE t.oid = d.objid AND n.nspname = current_schema()
                  AND (c.relname, t.tgname) IN (${OWN_TRIGGERS_SQL})))
          UNION ALL
          SELECT 'extension ' || e.extname
            FROM pg_depend d
            JOIN pg_extension e ON e.oid = d.refobjid
           WHERE d.classid = 'pg_proc'::regclass AND d.objid = extra.oid
             AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
        ) found
         LIMIT 1;
        IF dependent IS NOT NULL THEN
          RAISE EXCEPTION 'cannot repair drifted function %(%) in schema %: dependent object % must be removed first',
            extra.proname, extra.args, current_schema(), dependent;
        END IF;
        IF extra.is_expected_signature AND extra.signature_drifted THEN
          -- Drop only this install's own triggers on the drifted function;
          -- they are recreated below in this same transaction.
          BEGIN
            FOR trig IN
              SELECT t.tgname, c.relname, n.nspname AS schema_name
                FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE t.tgfoid = extra.oid AND NOT t.tgisinternal
                 AND n.nspname = current_schema()
                 AND (c.relname, t.tgname) IN (${OWN_TRIGGERS_SQL})
            LOOP
              EXECUTE format('DROP TRIGGER %I ON %I.%I', trig.tgname, trig.schema_name, trig.relname);
            END LOOP;
          END;
        END IF;
        drop_kind := CASE extra.prokind
          WHEN 'a' THEN 'AGGREGATE'
          WHEN 'p' THEN 'PROCEDURE'
          ELSE 'FUNCTION'
        END;
        EXECUTE format('DROP %s %I.%I(%s)', drop_kind, current_schema(), extra.proname,
          -- A zero-argument aggregate has an empty identity, and DROP AGGREGATE spells it (*).
          CASE WHEN extra.prokind = 'a' AND extra.identity_args = '' THEN '*' ELSE extra.identity_args END);
      END LOOP;
    END
    $do$;

    CREATE OR REPLACE FUNCTION pdpp_record_live_count_apply(instance_id TEXT, stream_name TEXT, delta BIGINT)
    RETURNS VOID
    LANGUAGE sql
    AS $function$${bodies.apply}$function$;

    CREATE OR REPLACE FUNCTION pdpp_record_live_count_row()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $function$${bodies.row}$function$;

    CREATE OR REPLACE FUNCTION pdpp_record_live_count_truncate()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $function$${bodies.truncate}$function$;

    ALTER FUNCTION pdpp_record_live_count_apply(TEXT, TEXT, BIGINT) VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE COST 100 NOT LEAKPROOF;
    ALTER FUNCTION pdpp_record_live_count_apply(TEXT, TEXT, BIGINT) RESET ALL;
    ALTER FUNCTION pdpp_record_live_count_row() VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE COST 100 NOT LEAKPROOF;
    ALTER FUNCTION pdpp_record_live_count_row() RESET ALL;
    ALTER FUNCTION pdpp_record_live_count_truncate() VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE COST 100 NOT LEAKPROOF;
    ALTER FUNCTION pdpp_record_live_count_truncate() RESET ALL;

    DROP TRIGGER IF EXISTS ${POSTGRES_ROW_TRIGGER} ON records;
    DROP TRIGGER IF EXISTS ${POSTGRES_INSERT_TRIGGER} ON records;
    CREATE TRIGGER ${POSTGRES_INSERT_TRIGGER}
      AFTER INSERT ON records REFERENCING NEW TABLE AS new_rows
      FOR EACH STATEMENT EXECUTE FUNCTION pdpp_record_live_count_row();
    DROP TRIGGER IF EXISTS ${POSTGRES_UPDATE_TRIGGER} ON records;
    CREATE TRIGGER ${POSTGRES_UPDATE_TRIGGER}
      AFTER UPDATE ON records REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
      FOR EACH STATEMENT EXECUTE FUNCTION pdpp_record_live_count_row();
    DROP TRIGGER IF EXISTS ${POSTGRES_DELETE_TRIGGER} ON records;
    CREATE TRIGGER ${POSTGRES_DELETE_TRIGGER}
      AFTER DELETE ON records REFERENCING OLD TABLE AS old_rows
      FOR EACH STATEMENT EXECUTE FUNCTION pdpp_record_live_count_row();
    DROP TRIGGER IF EXISTS ${POSTGRES_TRUNCATE_TRIGGER} ON records;
    CREATE TRIGGER ${POSTGRES_TRUNCATE_TRIGGER}
      AFTER TRUNCATE ON records
      FOR EACH STATEMENT EXECUTE FUNCTION pdpp_record_live_count_truncate();
  `);
  if (!countedByRowTriggers && (await postgresTriggerFingerprint(client)) !== before) {
    // The triggers or functions were missing, disabled or different, so writes
    // may have been missed.
    await client.query(
      "DELETE FROM record_live_count_seeds; DELETE FROM record_live_count_offsets; DELETE FROM record_live_counts;"
    );
  }
}

/**
 * Catalog-only steady-state check: true only when every object install would
 * create already exists in its current shape, both triggers are enabled and
 * bound to the expected functions, and every function body is exactly the
 * body this release installs. Function ACL, owner and support function
 * (proacl/proowner/prosupport) are intentionally out of scope for this
 * check and for install. Any doubt -> false,
 * and the caller falls through to the locked install + fingerprint reset.
 */
async function postgresRecordLiveCountsCurrent(scope: SystemScope, client: RecordLiveCountsPostgres): Promise<boolean> {
  const bodies = postgresFunctionBodies(scope);
  const result = await client.query<{ current: boolean }>(`
    SELECT (
      to_regclass('record_live_counts') IS NOT NULL
      AND to_regclass('record_live_count_seeds') IS NOT NULL
      AND to_regclass('record_live_count_offsets') IS NOT NULL
      AND to_regclass('record_live_count_seed_generation') IS NOT NULL
      AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'record_live_count_seeds'
                     AND column_name = 'generation' AND data_type = 'bigint' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'record_live_count_seeds'
                     AND column_name = 'seeded_at' AND data_type = 'text' AND is_nullable = 'YES')
      AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ($1::text, 'pdpp_record_live_count_row', 4, NULL::text, 'new_rows'),
          ($2::text, 'pdpp_record_live_count_row', 16, 'old_rows', 'new_rows'),
          ($3::text, 'pdpp_record_live_count_row', 8, 'old_rows', NULL),
          ($4::text, 'pdpp_record_live_count_truncate', 32, NULL, NULL)
        ) AS expected(name, function_name, trigger_type, old_table, new_table)
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE c.relnamespace = to_regnamespace(current_schema()) AND c.relname = 'records'
            AND t.tgname = expected.name AND NOT t.tgisinternal AND t.tgenabled = 'O'
            AND t.tgtype = expected.trigger_type AND t.tgqual IS NULL AND t.tgnargs = 0
            AND t.tgconstraint = 0 AND t.tgattr::text = ''
            AND t.tgoldtable IS NOT DISTINCT FROM expected.old_table
            AND t.tgnewtable IS NOT DISTINCT FROM expected.new_table
            AND p.pronamespace = c.relnamespace AND p.proname = expected.function_name AND p.pronargs = 0
        )
      )
      AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'records'::regclass AND tgname = $8::text)
      AND (SELECT count(*) FROM pg_proc p
            WHERE p.pronamespace = to_regnamespace(current_schema())
              AND p.proname IN ('pdpp_record_live_count_apply', 'pdpp_record_live_count_row',
                                'pdpp_record_live_count_truncate')) = 3
      AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('pdpp_record_live_count_apply', 'text, text, bigint', 'void', 'sql',
            ARRAY['instance_id','stream_name','delta']::text[], $5::text),
          ('pdpp_record_live_count_row', '', 'trigger', 'plpgsql', NULL::text[], $6::text),
          ('pdpp_record_live_count_truncate', '', 'trigger', 'plpgsql', NULL::text[], $7::text)
        ) AS expected(name, args, return_type, language, arg_names, body)
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_proc p
          WHERE p.pronamespace = to_regnamespace(current_schema()) AND p.proname = expected.name
            AND pg_catalog.oidvectortypes(p.proargtypes) = expected.args
            AND p.prorettype = to_regtype(expected.return_type)
            AND p.prosrc = expected.body
            AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = expected.language)
            AND p.proconfig IS NULL AND NOT p.prosecdef AND p.provolatile = 'v' AND NOT p.proisstrict
            AND p.proargnames IS NOT DISTINCT FROM expected.arg_names
            AND p.proargdefaults IS NULL AND p.pronargdefaults = 0
            AND p.prokind = 'f' AND NOT p.proretset AND p.proargmodes IS NULL
            AND p.proparallel = 'u' AND p.procost = 100 AND p.prorows = 0 AND NOT p.proleakproof
        )
      )
    ) AS current`, [...POSTGRES_TRIGGERS, bodies.apply, bodies.row, bodies.truncate, POSTGRES_ROW_TRIGGER]);
  return result.rows[0]?.current === true;
}

/**
 * Whether the row triggers of the version before this one are in place and complete, so that the counts are right.
 * The digests are of the function bodies and trigger definitions of that version, which are also in
 * `scripts/restore-row-save-triggers.sql`.
 */
async function postgresRowTriggersCounted(client: RecordLiveCountsPostgres): Promise<boolean> {
  const { rows } = await client.query<{ counted: boolean }>(
    `SELECT (
       (SELECT count(*) FROM pg_trigger t
         WHERE t.tgrelid = 'records'::regclass AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NULL
           AND (t.tgname, t.tgtype, t.tgfoid) IN (
             ($1, 29, to_regprocedure('pdpp_record_live_count_row()')),
             ($2, 32, to_regprocedure('pdpp_record_live_count_truncate()')))) = 2
       AND (SELECT array_agg(a.attname::text ORDER BY a.attname::text COLLATE "C") FROM pg_trigger t
              JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = ANY(t.tgattr::smallint[])
             WHERE t.tgrelid = 'records'::regclass AND t.tgname = $1)
           = ARRAY['connector_instance_id', 'deleted', 'stream']
       AND (SELECT count(*) FROM pg_proc p
             WHERE p.pronamespace = to_regnamespace(current_schema())
               AND (p.proname, md5(p.prosrc)) IN (
                 ('pdpp_record_live_count_apply', '7ebc9a96d9a38b45c88298ffa854f804'),
                 ('pdpp_record_live_count_row', 'ebbfe3a6694432aba41bc53102f45cc4'),
                 ('pdpp_record_live_count_truncate', '5065528f99bfd4151c1cca6754daa6b6'))) = 3
     ) AS counted`,
    [POSTGRES_ROW_TRIGGER, POSTGRES_TRUNCATE_TRIGGER]
  );
  return rows[0]?.counted === true;
}

/** Definition and enabled state of every trigger and function the counts rely on. */
async function postgresTriggerFingerprint(client: RecordLiveCountsPostgres): Promise<string> {
  const result = await client.query<{ fingerprint: string }>(
    `SELECT COALESCE(json_agg(item ORDER BY item.kind, item.name, item.def), '[]')::text AS fingerprint FROM (
       SELECT 'trigger' AS kind, t.tgname::text AS name, t.tgenabled::text AS state, pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t
        WHERE t.tgrelid = 'records'::regclass AND t.tgname = ANY($1::text[]) AND NOT t.tgisinternal
       UNION ALL
       -- pg_get_functiondef rejects aggregates, so a same-name aggregate is fingerprinted by its kind and arguments.
       SELECT 'function', p.proname::text, NULL,
              CASE WHEN p.prokind = 'a' THEN 'aggregate(' || pg_catalog.oidvectortypes(p.proargtypes) || ')'
                   ELSE pg_get_functiondef(p.oid) END
         FROM pg_proc p
        WHERE p.proname = ANY($2::text[]) AND p.pronamespace = to_regnamespace(current_schema())
     ) item`,
    [[POSTGRES_ROW_TRIGGER, ...POSTGRES_TRIGGERS], [...POSTGRES_FUNCTIONS]]
  );
  return result.rows[0]?.fingerprint ?? "[]";
}

export type PostgresSeedOutcome = "seeded" | "raced";

/**
 * Makes one connection's counts exact and trusted without blocking any writer.
 *
 * 1. Claim: give the connection's seed row a new generation, and commit.
 * 2. Snapshot: in one REPEATABLE READ snapshot, count the live records per
 *    stream and read the maintained counts.
 * 3. Finish: lock the seed row, check the generation is still the claimed one,
 *    replace the connection's offsets with (grouped count - maintained count)
 *    from the snapshot, and mark the connection seeded.
 *
 * A record write and its count change commit together, so a write is in both
 * snapshot numbers or in neither, and the difference is the same in every
 * snapshot until a reset. A read adds the offset to the maintained count, which
 * already includes writes after the snapshot. The seed writes only its own
 * seed and offset rows, never a count row, so it cannot wait on a writer or
 * deadlock with one. Another seed, a TRUNCATE or an install reset after the
 * claim changes or removes the seed row, and this seed returns "raced" and
 * writes nothing; the caller tries again later. Generations come from a
 * sequence, so a seed row recreated after a reset never matches an old claim.
 */
export async function seedPostgresRecordLiveCounts(
  _scope: SystemScope,
  pool: RecordLiveCountsPostgresPool,
  connectorInstanceId: string,
  now: string,
  hooks: { readonly afterSnapshot?: () => Promise<void> } = {}
): Promise<PostgresSeedOutcome> {
  const client = await pool.connect();
  try {
    const claimed = await client.query<{ generation: string }>(
      `INSERT INTO record_live_count_seeds (connector_instance_id, seeded_at, generation)
         VALUES ($1, NULL, nextval('record_live_count_seed_generation'))
         ON CONFLICT (connector_instance_id) DO UPDATE SET generation = EXCLUDED.generation
         RETURNING generation`,
      [connectorInstanceId]
    );
    const generation = claimed.rows[0]?.generation;
    const offsets = await inTransaction(client, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", async () => {
      const grouped = await client.query<{ stream: string; n: string }>(
        `SELECT stream, COUNT(*) FILTER (WHERE NOT deleted) AS n FROM records
          WHERE connector_instance_id = $1 GROUP BY stream`,
        [connectorInstanceId]
      );
      const maintained = await client.query<{ stream: string; n: string }>(
        "SELECT stream, live_count AS n FROM record_live_counts WHERE connector_instance_id = $1",
        [connectorInstanceId]
      );
      const difference = new Map<string, bigint>();
      for (const row of grouped.rows) {
        difference.set(row.stream, BigInt(row.n));
      }
      for (const row of maintained.rows) {
        difference.set(row.stream, (difference.get(row.stream) ?? BigInt(0)) - BigInt(row.n));
      }
      return [...difference].filter(([, delta]) => delta !== BigInt(0));
    });
    await hooks.afterSnapshot?.();
    return await inTransaction(client, "BEGIN", async () => {
      const current = await client.query<{ generation: string }>(
        "SELECT generation FROM record_live_count_seeds WHERE connector_instance_id = $1 FOR UPDATE",
        [connectorInstanceId]
      );
      if (current.rows[0]?.generation !== generation) {
        return "raced";
      }
      await client.query("DELETE FROM record_live_count_offsets WHERE connector_instance_id = $1", [
        connectorInstanceId,
      ]);
      if (offsets.length > 0) {
        await client.query(
          `INSERT INTO record_live_count_offsets (connector_instance_id, stream, delta)
             SELECT $1, o.stream, o.delta FROM unnest($2::text[], $3::bigint[]) AS o(stream, delta)`,
          [connectorInstanceId, offsets.map(([stream]) => stream), offsets.map(([, delta]) => delta.toString())]
        );
      }
      await client.query("UPDATE record_live_count_seeds SET seeded_at = $2 WHERE connector_instance_id = $1", [
        connectorInstanceId,
        now,
      ]);
      return "seeded";
    });
  } finally {
    client.release();
  }
}

/** The maintained counts for a seeded connection, or null when not seeded. */
export async function readPostgresRecordLiveCounts(
  _scope: SystemScope,
  client: RecordLiveCountsPostgres,
  connectorInstanceId: string
): Promise<StreamLiveCount[] | null> {
  // Each count is the maintained count plus the seed's offset.
  const result = await client.query<{ stream: string | null; live_count: string | null }>(
    `SELECT t.stream, t.live_count FROM record_live_count_seeds s
      LEFT JOIN (
        SELECT u.stream, SUM(u.n) AS live_count FROM (
          SELECT stream, live_count AS n FROM record_live_counts WHERE connector_instance_id = $1
          UNION ALL
          SELECT stream, delta FROM record_live_count_offsets WHERE connector_instance_id = $1
        ) u GROUP BY u.stream HAVING SUM(u.n) <> 0
      ) t ON TRUE
      WHERE s.connector_instance_id = $1 AND s.seeded_at IS NOT NULL
      ORDER BY t.stream`,
    [connectorInstanceId]
  );
  return seededCounts(result.rows);
}

/** Seed status, maintained counts and the seed offset share a PostgreSQL statement snapshot. */
export async function readPostgresRecordLiveCountsBatch(
  _scope: SystemScope,
  client: RecordLiveCountsPostgres,
  ids: readonly string[]
): Promise<Map<string, StreamLiveCount[] | null>> {
  if (ids.length === 0) return new Map();
  const { rows } = await client.query<BatchLiveCountRow>(
    `SELECT s.connector_instance_id, t.stream, t.live_count FROM record_live_count_seeds s
      LEFT JOIN (
        SELECT u.connector_instance_id, u.stream, SUM(u.n) AS live_count FROM (
          SELECT connector_instance_id, stream, live_count AS n FROM record_live_counts
           WHERE connector_instance_id = ANY($1::text[])
          UNION ALL
          SELECT connector_instance_id, stream, delta FROM record_live_count_offsets
           WHERE connector_instance_id = ANY($1::text[])
        ) u GROUP BY u.connector_instance_id, u.stream HAVING SUM(u.n) <> 0
      ) t ON t.connector_instance_id = s.connector_instance_id
      WHERE s.connector_instance_id = ANY($1::text[]) AND s.seeded_at IS NOT NULL
      ORDER BY s.connector_instance_id, t.stream`,
    [ids]
  );
  return indexSeededCounts(ids, rows);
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
