// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Live-Postgres test for the steady-state bootstrap DDL work (slices 1-3):
 * the shared catalog-first helpers (ensurePostgresColumns,
 * ensurePostgresCheckConstraint, ensurePostgresColumnNullability,
 * ensurePostgresFunction, ensurePostgresTrigger) and the full acceptance
 * criterion: a second full bootstrap against a database that already
 * matches the current schema issues zero DDL of any command tag, captured
 * with a ddl_command_start event trigger, and a hand-altered catalog (a
 * dropped column, a re-added NOT NULL, an altered function body, a dropped
 * trigger, a widened or dropped CHECK, a dropped index) is repaired by
 * the next bootstrap and steady again after it. The last test puts the
 * tables in a non-public schema on search_path.
 *
 * Skips locally without a database; CI provides one through
 * configuredPostgresTestUrl, like the other *-live-postgres tests.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client, type PoolClient } from "pg";

import { systemScope } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  ensurePostgresCheckConstraint,
  ensurePostgresColumns,
  ensurePostgresIndexDefinition,
  getPostgresPool,
  initPostgresStorage,
  migratePostgresClientEventSubscriptionAuthority,
  migratePostgresRecordRejectionBytePayload,
  migratePostgresRetainedSizeRejectionColumns,
  migratePostgresRetainedSizeStoredFigureColumns,
  migratePostgresStreamEvidenceRunRegistry,
  postgresQuery,
  runPostgresRunHistoryIndexMaintenance,
  withoutExistingPostgresIndexes,
} from "../server/postgres-storage.ts";
import { seedPostgresRecordLiveCounts } from "../server/record-live-counts.ts";
import { TEST_DATABASE_SENTINEL_SCHEMA } from "../server/postgres-test-database-guard.ts";
import { createPostgresConnectorDetailGapStore } from "../server/stores/connector-detail-gap-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const TEST_SCOPE = systemScope("bootstrap steady-state DDL slice 1 test");
const POSTGRES_URL = configuredPostgresTestUrl;

/** Run a bootstrap helper on a real client while recording its statements. */
async function recorded(run: (client: PoolClient) => Promise<void>): Promise<string[]> {
  const client = await getPostgresPool().connect();
  const statements: string[] = [];
  try {
    const recording = {
      query: (sql: string, params?: unknown[]) => {
        statements.push(sql.trim().replace(/\s+/g, " "));
        return client.query(sql, params as never);
      },
    };
    await run(recording as unknown as PoolClient);
  } finally {
    client.release();
  }
  return statements;
}

function assertNoAlterTable(statements: string[], label: string): void {
  assert.ok(
    !statements.some((sql) => /\bALTER TABLE\b/.test(sql)),
    `${label}: expected no ALTER TABLE on a current catalog, got ${statements.join(" | ")}`
  );
}

function assertNoRetainedSizeInsert(statements: string[], label: string): void {
  assert.ok(
    !statements.some((sql) => /\bINSERT INTO retained_size_(stream|connection)\b/.test(sql)),
    `${label}: expected no retained_size INSERT, got ${statements.join(" | ")}`
  );
}

async function constraintDefinition(table: string, name: string): Promise<string | undefined> {
  const result = await postgresQuery<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid = $1::regclass AND conname = $2`,
    [table, name]
  );
  return result.rows[0]?.definition;
}

async function columnAttnotnull(table: string, column: string): Promise<boolean | undefined> {
  const result = await postgresQuery<{ attnotnull: boolean }>(
    `SELECT attnotnull FROM pg_attribute
      WHERE attrelid = $1::regclass AND attname = $2 AND NOT attisdropped`,
    [table, column]
  );
  return result.rows[0]?.attnotnull;
}

async function columnExists(table: string, column: string): Promise<boolean> {
  const result = await postgresQuery(
    `SELECT 1 FROM pg_attribute
      WHERE attrelid = $1::regclass AND attname = $2 AND NOT attisdropped`,
    [table, column]
  );
  return (result.rowCount ?? 0) > 0;
}

async function constraintExists(table: string, name: string): Promise<boolean> {
  const result = await postgresQuery(
    `SELECT 1 FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2`,
    [table, name]
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Second full bootstrap under a ddl_command_start capture; returns every DDL
 * command it issued except CREATE TABLE IF NOT EXISTS on a table that
 * already existed before the bootstrap (snapshotted below, so a bootstrap
 * that creates a missing table is not invisible). That statement only reads
 * the catalog: it takes no lock on the table, so it cannot wait behind a
 * sync's open write (the open-writes test below proves the whole restart
 * finishes while syncs hold writes). Every other tag counts, including
 * CREATE INDEX IF NOT EXISTS, which locks its table before it checks the
 * name, and any CREATE TABLE without IF NOT EXISTS or on a new table.
 */
async function captureBootstrapDdl(databaseUrl: string): Promise<string[]> {
  await postgresQuery("CREATE TABLE IF NOT EXISTS ddl_capture (command_tag TEXT NOT NULL, query_text TEXT NOT NULL)");
  await postgresQuery("DELETE FROM ddl_capture");
  const before = await postgresQuery<{ name: string; schema: string }>(
    `SELECT n.nspname AS schema, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')`
  );
  const existingTables = new Set(before.rows.map((row) => `${row.schema}.${row.name}`));
  await postgresQuery(
    `CREATE OR REPLACE FUNCTION capture_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ddl_capture VALUES (tg_tag, current_query()); END; $$`
  );
  await postgresQuery("CREATE EVENT TRIGGER capture_ddl_trigger ON ddl_command_start EXECUTE FUNCTION capture_ddl()");
  try {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
  } finally {
    await postgresQuery("DROP EVENT TRIGGER capture_ddl_trigger");
    await postgresQuery("DROP FUNCTION capture_ddl()");
  }
  const captured = await postgresQuery<{ command_tag: string; query_text: string }>(
    "SELECT command_tag, query_text FROM ddl_capture"
  );
  // current_query() is the whole multi-statement batch, so a CREATE TABLE
  // cannot be matched to its table from the text. Instead every CREATE TABLE
  // tag is ignored and any table that did not exist before the bootstrap is
  // reported: CREATE TABLE IF NOT EXISTS on an existing table creates nothing
  // and takes no table lock.
  const after = await postgresQuery<{ name: string; schema: string }>(
    `SELECT n.nspname AS schema, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')`
  );
  const createdTables = after.rows
    .map((row) => `${row.schema}.${row.name}`)
    .filter((name) => !existingTables.has(name))
    .map((name) => `CREATE TABLE: created ${name}`);
  return [
    ...captured.rows
      .filter((row) => row.command_tag !== "CREATE TABLE")
      .map((row) => `${row.command_tag}: ${row.query_text}`),
    ...createdTables,
  ];
}

async function functionBody(name: string): Promise<string | undefined> {
  const result = await postgresQuery<{ prosrc: string }>(
    `SELECT p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.proname = $1 AND n.nspname = ANY(current_schemas(false))`,
    [name]
  );
  return result.rows[0]?.prosrc;
}

async function triggerExists(table: string, name: string): Promise<boolean> {
  const result = await postgresQuery(
    "SELECT 1 FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2 AND NOT tgisinternal",
    [table, name]
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Unit shapes for the bootstrap index filter, no database needed: only the
 * known top-level batch shape is stripped or repaired; every other shape is
 * left byte-for-byte untouched rather than mangled.
 */
test("withoutExistingPostgresIndexes restricts itself to known batch shapes", async () => {
  const presentRow = {
    index_name: "idx_x",
    index_oid: "2",
    index_table_oid: "1",
    ready: true,
    schema: "public",
    table_name: "t",
    table_oid: "1",
    valid: true,
  };
  const fakeClient = (rows: unknown[]) => {
    const queries: string[] = [];
    return {
      queries,
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: sql.startsWith("DROP INDEX") ? [] : rows };
      },
    };
  };

  // A semicolon inside a string literal does not split the statement: the
  // whole CREATE is stripped and the following statement survives intact.
  const literal = fakeClient([presentRow]);
  assert.equal(
    await withoutExistingPostgresIndexes(
      literal as never,
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_x ON t(a) WHERE a <> 'x;y'; CREATE TABLE IF NOT EXISTS u (a TEXT);"
    ),
    " CREATE TABLE IF NOT EXISTS u (a TEXT);"
  );

  // CREATE INDEX text inside a comment or a DO body is not a batch statement.
  for (const sql of [
    "-- CREATE INDEX IF NOT EXISTS idx_x ON t(a);\nCREATE TABLE IF NOT EXISTS u (a TEXT);",
    "DO $$ BEGIN CREATE INDEX IF NOT EXISTS idx_x ON t(a); END $$;",
    "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_x ON t(a);",
    'CREATE INDEX IF NOT EXISTS "idx_x" ON t(a);',
    "CREATE INDEX IF NOT EXISTS idx_x ON public.t(a);",
    "CREATE INDEX IF NOT EXISTS public.idx_x ON t(a);",
  ]) {
    const fake = fakeClient([presentRow]);
    assert.equal(await withoutExistingPostgresIndexes(fake as never, sql), sql, `left untouched: ${sql}`);
    assert.deepEqual(fake.queries, [], `no catalog query for: ${sql}`);
  }

  // Each statement is decided by its own table and schema: the same index
  // name present for t1 (schema app) is stripped, and still created for t2
  // (schema other), where it is missing.
  const twoSchemas = fakeClient([
    { ...presentRow, schema: "app", table_name: "t1" },
    {
      ...presentRow,
      index_oid: null,
      index_table_oid: null,
      ready: null,
      schema: "other",
      table_name: "t2",
      table_oid: "9",
      valid: null,
    },
  ]);
  assert.equal(
    await withoutExistingPostgresIndexes(
      twoSchemas as never,
      "CREATE INDEX IF NOT EXISTS idx_x ON t1(a); CREATE INDEX IF NOT EXISTS idx_x ON t2(a);"
    ),
    " CREATE INDEX IF NOT EXISTS idx_x ON t2(a);"
  );

  // Presence is name + resolved table + valid + ready only, never the
  // definition: a later boot step may deliberately redefine the index, so
  // a valid, ready same-name index on the resolved table is stripped
  // whatever its uniqueness, key columns or predicate, and nothing is
  // dropped. (The catalog row carries no definition to compare against.)
  const present = fakeClient([presentRow]);
  const createUnique = "CREATE UNIQUE INDEX IF NOT EXISTS idx_x ON t(a) WHERE a <> 'x;y';";
  assert.equal(await withoutExistingPostgresIndexes(present as never, createUnique), "");
  assert.ok(!present.queries.some((sql) => sql.startsWith("DROP INDEX")), "present index not dropped");

  // An invalid or not-ready same-name index on the resolved table is
  // dropped (qualified) and the CREATE stays, so it is rebuilt.
  for (const row of [{ ...presentRow, valid: false }, { ...presentRow, ready: false }]) {
    const invalid = fakeClient([row]);
    assert.equal(await withoutExistingPostgresIndexes(invalid as never, createUnique), createUnique);
    assert.ok(
      invalid.queries.some((sql) => sql.startsWith('DROP INDEX "public"."idx_x"')),
      "invalid/not-ready index dropped for rebuild"
    );
  }

  // A same-name index on another table gets another name, so the statement
  // builds ours, and is never dropped, even invalid.
  const otherTable = fakeClient([{ ...presentRow, index_table_oid: "7", valid: false }]);
  assert.equal(await withoutExistingPostgresIndexes(otherTable as never, createUnique), createUnique);
  assert.ok(!otherTable.queries.some((sql) => sql.startsWith("DROP INDEX")), "other table's index not dropped");
  assert.equal(otherTable.queries.at(-1), 'ALTER INDEX "public"."idx_x" RENAME TO "old_idx_x"');

  // A nested block comment ends at its outer close, not the first */:
  // the CREATE INDEX after it is still a batch statement and is stripped
  // when the index already exists.
  const nestedComment = fakeClient([presentRow]);
  assert.equal(
    await withoutExistingPostgresIndexes(
      nestedComment as never,
      "/* outer /* inner */ still comment */ CREATE INDEX IF NOT EXISTS idx_x ON t(a);"
    ),
    "/* outer /* inner */ still comment */ "
  );
});

test("ensurePostgresIndexDefinition leaves an index another session is still building", async () => {
  const queries: string[] = [];
  const logs: string[] = [];
  const fake = {
    query: async (sql: string) => {
      queries.push(sql);
      // Building only when the catalog query really probes the concurrent-
      // build progress view for this index, so a broken subquery (wrong
      // view or wrong join) reads as not building and fails this test.
      if (
        sql.includes("pg_get_indexdef") &&
        sql.includes("pg_stat_progress_create_index") &&
        sql.includes("index_relid = idx.oid")
      ) {
        return {
          rows: [
            {
              building: true,
              definition: "CREATE INDEX idx_x ON public.t USING btree (a)",
              ready: false,
              valid: false,
            },
          ],
        };
      }
      return { rows: [{ name: "t", oid: "1", schema: "public" }] };
    },
  };
  await ensurePostgresIndexDefinition(
    fake as never,
    {
      createSql: "CREATE INDEX IF NOT EXISTS idx_x ON t(a)",
      expectedFragments: ["t USING btree (a)"],
      name: "idx_x",
    },
    (message) => logs.push(message)
  );
  assert.ok(!queries.some((sql) => sql.startsWith("DROP INDEX")), "building index not dropped");
  assert.ok(!queries.some((sql) => sql.startsWith("CREATE INDEX")), "building index not re-created");
  assert.equal(logs.length, 1, "building index leaves exactly one warning");
  assert.match(logs[0] ?? "", /public\.idx_x/);
  assert.match(logs[0] ?? "", /still being built by another session/);
  assert.match(logs[0] ?? "", /next restart will re-check it/);
  assert.match(logs[0] ?? "", /already matches the expected fragments/);
});

if (POSTGRES_URL) {
  test("slice 1 named-table migrations issue no ALTER TABLE on a current catalog and restore dropped objects", async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL,
        databaseName: "boot_steady_slice1",
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });

        // Second run over the catalog the first bootstrap left: the real
        // pg_get_constraintdef renderings must be recognised as unchanged.
        assertNoAlterTable(
          await recorded((client) => migratePostgresStreamEvidenceRunRegistry(client)),
          "stream_evidence_run_registry"
        );
        assertNoAlterTable(
          await recorded((client) => migratePostgresRetainedSizeStoredFigureColumns(client)),
          "retained_size stored-figure columns"
        );
        const retainedCurrent = await recorded((client) =>
          migratePostgresRetainedSizeRejectionColumns(TEST_SCOPE, client)
        );
        assertNoAlterTable(retainedCurrent, "retained_size rejection columns");
        assertNoRetainedSizeInsert(retainedCurrent, "retained_size rejection columns current catalog");
        assertNoAlterTable(
          await recorded((client) => migratePostgresRecordRejectionBytePayload(TEST_SCOPE, client)),
          "record_rejections"
        );
        assertNoAlterTable(
          await recorded((client) => migratePostgresClientEventSubscriptionAuthority(TEST_SCOPE, client)),
          "client_event_subscriptions"
        );

        const expectedKindCheck = await constraintDefinition(
          "client_event_subscriptions",
          "client_event_subscriptions_authority_kind_check"
        );
        const expectedGrantCheck = await constraintDefinition(
          "client_event_subscriptions",
          "client_event_subscriptions_authority_grant_check"
        );
        assert.ok(expectedKindCheck, "authority_kind check installed by bootstrap");
        assert.ok(expectedGrantCheck, "authority_grant check installed by bootstrap");

        // Seed one rejection so the first_run_id backfill and the
        // retained-size dirty-marking backfill have a row to work on.
        await postgresQuery(
          "INSERT INTO connectors (connector_id, manifest) VALUES ('steady-connector', '{}'::jsonb)"
        );
        await postgresQuery(
          `INSERT INTO connector_instances
             (connector_instance_id, owner_subject_id, connector_id, display_name,
              source_kind, source_binding_key, created_at, updated_at)
           VALUES ('cin-steady', 'owner-steady', 'steady-connector', 'Steady',
                   'account', 'steady-binding', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')`
        );
        await postgresQuery("INSERT INTO record_rejection_quota (owner_subject_id) VALUES ('owner-steady')");
        await postgresQuery(
          `INSERT INTO record_rejections
             (receipt_id, owner_subject_id, connector_instance_id, connector_id, stream, run_id,
              first_input_index, latest_input_index, reason_code, payload, payload_sha256,
              payload_bytes, replay_key, created_at, last_seen_at)
           VALUES ('receipt-steady', 'owner-steady', 'cin-steady', 'steady-connector', 'steady-stream',
                   'run-steady-1', 0, 0, 'steady_reason', '\\x00'::bytea, 'steady-sha', 1,
                   'replay-steady', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')`
        );

        // An old-schema database gets the changes back: drop one column
        // and the CHECKs, then re-run the same migrations.
        await postgresQuery("ALTER TABLE stream_evidence_run_registry DROP COLUMN payload_digest");
        await postgresQuery("ALTER TABLE retained_size_stream DROP COLUMN bounds_dirty");
        await postgresQuery("ALTER TABLE record_rejections DROP COLUMN first_run_id");
        await postgresQuery("ALTER TABLE record_rejections DROP CONSTRAINT record_rejections_status_check");
        await postgresQuery("ALTER TABLE record_rejections ALTER COLUMN payload DROP NOT NULL");
        // A widened same-name CHECK and a regrouped same-name CHECK (same
        // token sequence as the expected one, different grouping) must
        // both be recognised as differing and restored, not skipped.
        await postgresQuery(
          "ALTER TABLE client_event_subscriptions DROP CONSTRAINT client_event_subscriptions_authority_kind_check"
        );
        await postgresQuery(
          `ALTER TABLE client_event_subscriptions
             ADD CONSTRAINT client_event_subscriptions_authority_kind_check
             CHECK (authority_kind IN ('client_grant', 'trusted_owner_agent', 'widened_kind'))`
        );
        await postgresQuery(
          "ALTER TABLE client_event_subscriptions DROP CONSTRAINT client_event_subscriptions_authority_grant_check"
        );
        await postgresQuery(
          `ALTER TABLE client_event_subscriptions
             ADD CONSTRAINT client_event_subscriptions_authority_grant_check
             CHECK (authority_kind = 'client_grant'
                    AND (grant_id IS NOT NULL OR authority_kind = 'trusted_owner_agent')
                    AND grant_id IS NULL)`
        );

        await recorded((client) => migratePostgresStreamEvidenceRunRegistry(client));
        await recorded((client) => migratePostgresRetainedSizeStoredFigureColumns(client));
        await recorded((client) => migratePostgresRecordRejectionBytePayload(TEST_SCOPE, client));
        await recorded((client) => migratePostgresClientEventSubscriptionAuthority(TEST_SCOPE, client));

        assert.equal(await columnExists("stream_evidence_run_registry", "payload_digest"), true);
        assert.equal(await columnExists("retained_size_stream", "bounds_dirty"), true);
        assert.equal(await columnExists("record_rejections", "first_run_id"), true);
        assert.equal(await constraintExists("record_rejections", "record_rejections_status_check"), true);
        assert.equal(
          await constraintExists(
            "client_event_subscriptions",
            "client_event_subscriptions_authority_kind_check"
          ),
          true
        );
        const payload = await postgresQuery<{ attnotnull: boolean }>(
          `SELECT attnotnull FROM pg_attribute
            WHERE attrelid = 'record_rejections'::regclass AND attname = 'payload'`
        );
        assert.equal(payload.rows[0]?.attnotnull, true, "payload NOT NULL restored");
        assert.equal(
          await constraintDefinition(
            "client_event_subscriptions",
            "client_event_subscriptions_authority_kind_check"
          ),
          expectedKindCheck,
          "widened authority_kind check restored to expected definition"
        );
        assert.equal(
          await constraintDefinition(
            "client_event_subscriptions",
            "client_event_subscriptions_authority_grant_check"
          ),
          expectedGrantCheck,
          "regrouped authority_grant check restored to expected definition"
        );
        const boundsDirty = await postgresQuery<{ attnotnull: boolean; default_expr: string | null }>(
          `SELECT a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default_expr
             FROM pg_attribute a
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
            WHERE a.attrelid = 'retained_size_stream'::regclass AND a.attname = 'bounds_dirty'`
        );
        assert.equal(boundsDirty.rows[0]?.attnotnull, true, "bounds_dirty NOT NULL restored");
        assert.match(boundsDirty.rows[0]?.default_expr ?? "", /^1\b/, "bounds_dirty DEFAULT 1 restored");
        const firstRun = await postgresQuery<{ first_run_id: string | null }>(
          "SELECT first_run_id FROM record_rejections WHERE receipt_id = 'receipt-steady'"
        );
        assert.equal(firstRun.rows[0]?.first_run_id, "run-steady-1", "first_run_id backfilled from run_id");

        // A dropped authority_grant check and grant_id set back to NOT NULL
        // are both repaired.
        await postgresQuery(
          "ALTER TABLE client_event_subscriptions DROP CONSTRAINT client_event_subscriptions_authority_grant_check"
        );
        await postgresQuery("ALTER TABLE client_event_subscriptions ALTER COLUMN grant_id SET NOT NULL");
        await recorded((client) => migratePostgresClientEventSubscriptionAuthority(TEST_SCOPE, client));
        assert.equal(
          await constraintDefinition(
            "client_event_subscriptions",
            "client_event_subscriptions_authority_grant_check"
          ),
          expectedGrantCheck,
          "dropped authority_grant check restored"
        );
        assert.equal(
          await columnAttnotnull("client_event_subscriptions", "grant_id"),
          false,
          "grant_id NOT NULL dropped again"
        );

        // Retained-size backfill: dropping record_rejection_payload_bytes
        // from retained_size_connection and re-running inserts the dirty
        // rows exactly once; a further current-catalog run inserts nothing.
        await postgresQuery("DELETE FROM retained_size_stream WHERE connector_instance_id = 'cin-steady'");
        await postgresQuery("DELETE FROM retained_size_connection WHERE connector_instance_id = 'cin-steady'");
        await postgresQuery(
          "ALTER TABLE retained_size_connection DROP COLUMN record_rejection_payload_bytes"
        );
        await recorded((client) => migratePostgresRetainedSizeRejectionColumns(TEST_SCOPE, client));
        const dirtyStream = await postgresQuery<{ dirty: number }>(
          "SELECT dirty FROM retained_size_stream WHERE connector_instance_id = 'cin-steady'"
        );
        assert.equal(dirtyStream.rows.length, 1, "one retained_size_stream dirty row inserted");
        assert.equal(dirtyStream.rows[0]?.dirty, 1, "retained_size_stream row marked dirty");
        const dirtyConnection = await postgresQuery<{ dirty: number }>(
          "SELECT dirty FROM retained_size_connection WHERE connector_instance_id = 'cin-steady'"
        );
        assert.equal(dirtyConnection.rows.length, 1, "one retained_size_connection dirty row inserted");
        assert.equal(dirtyConnection.rows[0]?.dirty, 1, "retained_size_connection row marked dirty");
        const retainedAgain = await recorded((client) =>
          migratePostgresRetainedSizeRejectionColumns(TEST_SCOPE, client)
        );
        assertNoAlterTable(retainedAgain, "retained_size rejection columns after backfill");
        assertNoRetainedSizeInsert(retainedAgain, "retained_size backfill runs exactly once");
        const dirtyStreamAgain = await postgresQuery(
          "SELECT 1 FROM retained_size_stream WHERE connector_instance_id = 'cin-steady'"
        );
        assert.equal(dirtyStreamAgain.rows.length, 1, "still exactly one retained_size_stream dirty row");

        // And the repaired catalog is steady-state again.
        assertNoAlterTable(
          await recorded((client) => migratePostgresRecordRejectionBytePayload(TEST_SCOPE, client)),
          "record_rejections after repair"
        );
        assertNoAlterTable(
          await recorded((client) => migratePostgresClientEventSubscriptionAuthority(TEST_SCOPE, client)),
          "client_event_subscriptions after repair"
        );
      }
    );
  });

  test("a same-name CHECK is kept only on exact text, validated in place, and never replaces another constraint type", async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL,
        databaseName: "boot_steady_checks",
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const kindName = "client_event_subscriptions_authority_kind_check";
        const expected = await constraintDefinition("client_event_subscriptions", kindName);
        const ensureKind = (client: PoolClient): Promise<boolean> =>
          ensurePostgresCheckConstraint(
            client,
            "client_event_subscriptions",
            kindName,
            "CHECK (authority_kind IN ('client_grant', 'trusted_owner_agent'))",
            "CHECK ((authority_kind = ANY (ARRAY['client_grant'::text, 'trusted_owner_agent'::text])))",
            () => undefined
          );

        // The same values compared as bpchar ignore trailing spaces: a different check, so it is replaced.
        await postgresQuery(`ALTER TABLE client_event_subscriptions DROP CONSTRAINT ${kindName}`);
        await postgresQuery(
          `ALTER TABLE client_event_subscriptions ADD CONSTRAINT ${kindName}
             CHECK ((authority_kind)::bpchar IN ('client_grant', 'trusted_owner_agent'))`
        );
        assert.notEqual(await constraintDefinition("client_event_subscriptions", kindName), expected);
        await recorded(async (client) => void (await ensureKind(client)));
        assert.equal(await constraintDefinition("client_event_subscriptions", kindName), expected, "bpchar cast check replaced");

        // A matching NOT VALID check is validated, not dropped and re-added.
        await postgresQuery(`ALTER TABLE client_event_subscriptions DROP CONSTRAINT ${kindName}`);
        await postgresQuery(
          `ALTER TABLE client_event_subscriptions ADD CONSTRAINT ${kindName}
             CHECK (authority_kind IN ('client_grant', 'trusted_owner_agent')) NOT VALID`
        );
        const validating = await recorded(async (client) => void (await ensureKind(client)));
        assert.ok(validating.some((sql) => /\bVALIDATE CONSTRAINT\b/.test(sql)), "NOT VALID check validated");
        assert.ok(!validating.some((sql) => /\bDROP CONSTRAINT\b/.test(sql)), "NOT VALID check not dropped");
        assert.equal(await constraintDefinition("client_event_subscriptions", kindName), expected);
        assertNoAlterTable(
          await recorded(async (client) => void (await ensureKind(client))),
          "validated matching check"
        );

        // A same-name UNIQUE constraint is a blocker, not something to drop.
        await postgresQuery(`ALTER TABLE client_event_subscriptions DROP CONSTRAINT ${kindName}`);
        await postgresQuery(`ALTER TABLE client_event_subscriptions ADD CONSTRAINT ${kindName} UNIQUE (authority_kind, grant_id)`);
        const client = await getPostgresPool().connect();
        try {
          await assert.rejects(ensureKind(client), /not a CHECK; refusing to replace it/);
        } finally {
          client.release();
        }
        assert.match(
          (await constraintDefinition("client_event_subscriptions", kindName)) ?? "",
          /^UNIQUE /,
          "same-name UNIQUE constraint left in place"
        );
      }
    );
  });

  test("a start after a newer version keeps a check that a stored row needs, and restores it once the row is gone", async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL,
        databaseName: "boot_steady_newer_rows",
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const table = "connector_maintenance_cursor";
        const name = "connector_maintenance_cursor_name_check";
        const own = await constraintDefinition(table, name);
        await postgresQuery(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
        await postgresQuery(
          `ALTER TABLE ${table} ADD CONSTRAINT ${name}
             CHECK (name IN ('connector_summary_evidence', 'run_history_backfill', 'newer_job'))`
        );
        const newer = await constraintDefinition(table, name);
        await postgresQuery(`INSERT INTO ${table} (name, updated_at) VALUES ('newer_job', '2026-12-18T00:00:00Z')`);

        const lines: string[] = [];
        await initPostgresStorage({ backend: "postgres", databaseUrl }, { log: (line) => lines.push(line) });
        assert.equal(await constraintDefinition(table, name), newer, "the newer check stays");
        assert.equal(lines.filter((line) => line.includes(name)).length, 1, "one warning names the check");

        await postgresQuery(`DELETE FROM ${table} WHERE name = 'newer_job'`);
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(await constraintDefinition(table, name), own, "this version's check is back");

        // The same with no check at all: one bad row does not stop the start.
        await postgresQuery(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
        await postgresQuery(`INSERT INTO ${table} (name, updated_at) VALUES ('newer_job', '2026-12-18T00:00:00Z')`);
        lines.length = 0;
        await initPostgresStorage({ backend: "postgres", databaseUrl }, { log: (line) => lines.push(line) });
        assert.equal(await constraintDefinition(table, name), undefined, "no check while the row is there");
        assert.equal(lines.filter((line) => line.includes(name)).length, 1, "one warning names the missing check");
        await postgresQuery(`DELETE FROM ${table} WHERE name = 'newer_job'`);
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(await constraintDefinition(table, name), own, "the missing check is added");
      }
    );
  });

  // A person renames tables to keep a backup and makes new ones: PostgreSQL leaves the index names with the backup.
  for (const made of ["by the start", "by hand"] as const) {
    test(`renamed tables keep their indexes and the new tables, made ${made}, get ours`, async () => {
      await withTemporaryPostgresDatabase(
        {
          connectionString: POSTGRES_URL,
          databaseName: made === "by hand" ? "boot_steady_renamed_hand" : "boot_steady_renamed_start",
          closeConnections: closePostgresStorage,
        },
        async (databaseUrl) => {
          const start = async () => {
            const lines: string[] = [];
            await initPostgresStorage({ backend: "postgres", databaseUrl }, { log: (line) => lines.push(line) });
            await runPostgresRunHistoryIndexMaintenance();
            return lines.filter((line) => line.includes("belongs to another table"));
          };
          const indexes = async () =>
            (
              await postgresQuery<{ definition: string; name: string; oid: string; own: boolean; table: string; valid: boolean }>(
                `SELECT i.oid::text AS oid, i.relname AS name, t.relname AS table, x.indisvalid AS valid,
                        split_part(pg_get_indexdef(i.oid), ' USING ', 2) || x.indisunique AS definition,
                        NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid AND c.contype IN ('p', 'u')) AS own
                   FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
                  WHERE i.relnamespace = 'public'::regnamespace ORDER BY i.relname`
              )
            ).rows;

          await start();
          const ours = (await indexes()).filter((index) => index.own);
          assert.ok(ours.length > 100, `the start built its indexes, got ${ours.length}`);
          // A name of 63 bytes, the same free name already taken, and an index that a constraint uses.
          const hot = `idx_pg_semantic_hnsw_hot_${"0".repeat(38)}`;
          await postgresQuery(`CREATE INDEX ${hot} ON semantic_search_blob(record_key)`);
          await postgresQuery("CREATE TABLE taken (id INTEGER)");
          await postgresQuery("CREATE INDEX old_idx_pg_records_stream_version ON taken(id)");
          await postgresQuery("DROP INDEX idx_pg_records_stream_version");
          await postgresQuery(
            "ALTER TABLE records ADD CONSTRAINT idx_pg_records_stream_version UNIQUE (connector_instance_id, stream, version)"
          );
          const kept = await indexes();
          const tables = [...new Set(ours.map((index) => index.table))];
          for (const table of tables) {
            // biome-ignore lint/performance/noAwaitInLoops: sequential DDL.
            await postgresQuery(`ALTER TABLE ${table} RENAME TO ${table.slice(0, 55)}_backup`);
            if (made === "by hand") {
              await postgresQuery(`CREATE TABLE ${table} (LIKE ${table.slice(0, 55)}_backup INCLUDING ALL)`);
            }
          }

          const renamed = await start();
          assert.equal(
            renamed.filter((line) => /Index idx_pg_records_stream_version .* to old2_idx_pg_records_stream_version /.test(line)).length,
            1,
            "one line with both names, and the free name that was not taken"
          );
          const ddl = await captureBootstrapDdl(databaseUrl);
          assert.deepEqual(ddl, [], "the second start changes nothing");
          assert.deepEqual(await start(), [], "and renames nothing");

          const after = await indexes();
          const byOid = new Map(after.map((index) => [index.oid, index]));
          for (const before of kept) {
            const now = byOid.get(before.oid);
            assert.ok(now, `${before.table} still has its index ${before.name}`);
            assert.equal(now.valid, true);
            assert.equal(now.definition, before.definition);
            assert.equal(now.own, before.own, "a constraint still has its index");
          }
          const byName = new Map(after.map((index) => [index.name, index]));
          for (const own of ours) {
            // Only a start that creates semantic_search_blob builds this index; the copy has the same key under its own name.
            if (made === "by hand" && own.name === "idx_pg_semantic_search_key_unique_c") continue;
            const now = byName.get(own.name);
            assert.equal(now?.table, own.table, `${own.name} is on ${own.table}`);
            assert.equal(now?.definition, own.definition, own.name);
            assert.equal(now?.valid, true, own.name);
          }

          await postgresQuery("INSERT INTO connectors (connector_id, manifest) VALUES ('gap-connector', '{}'::jsonb)");
          await postgresQuery(
            `INSERT INTO connector_instances
               (connector_instance_id, owner_subject_id, connector_id, display_name,
                source_kind, source_binding_key, created_at, updated_at)
             VALUES ('cin-gap', 'owner-gap', 'gap-connector', 'Gap',
                     'account', 'gap-binding', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')`
          );
          const gap = { connectorId: "gap-connector", connectorInstanceId: "cin-gap", recordKey: "r1", stream: "s", reason: "rate_limited" };
          const store = createPostgresConnectorDetailGapStore();
          await store.upsertPendingGap({ ...gap, detailLocator: { page: 1 } });
          await store.upsertPendingGap({ ...gap, detailLocator: { page: 2 } });
          const gaps = await postgresQuery("SELECT 1 FROM connector_detail_gaps");
          assert.equal(gaps.rows.length, 1, "the same gap saved twice is one row");
        }
      );
    });
  }

  test("slice 3 second full bootstrap issues no table-locking DDL and repairs a hand-altered catalog", async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL,
        databaseName: "boot_steady_slice3",
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });

        const steady = await captureBootstrapDdl(databaseUrl);
        assert.deepEqual(steady, [], `second bootstrap issued DDL: ${steady.join(" | ")}`);

        // Repair: a dropped column (blob table and the lock-timeout site).
        await postgresQuery("ALTER TABLE connectors DROP COLUMN definition_incarnation");
        await postgresQuery("ALTER TABLE owner_device_auth DROP COLUMN wrong_attempts");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(await columnExists("connectors", "definition_incarnation"), true, "blob column restored");
        assert.equal(await columnExists("owner_device_auth", "wrong_attempts"), true, "wrong_attempts restored");

        // Repair: a re-added NOT NULL the nullability helper must drop again.
        await postgresQuery("ALTER TABLE device_ingest_batch_outcomes ALTER COLUMN http_status SET NOT NULL");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(
          await columnAttnotnull("device_ingest_batch_outcomes", "http_status"),
          false,
          "http_status NOT NULL dropped again"
        );

        // Repair: altered function bodies are replaced with the installed ones.
        await postgresQuery(
          "CREATE OR REPLACE FUNCTION pdpp_invalidate_semantic_proof() RETURNS trigger AS $$ BEGIN RETURN NULL; END; $$ LANGUAGE plpgsql"
        );
        await postgresQuery(
          "CREATE OR REPLACE FUNCTION stamp_terminal_manifest_generation() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql"
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.match(
          (await functionBody("pdpp_invalidate_semantic_proof")) ?? "",
          /semantic_search_meta/,
          "semantic proof function body restored"
        );
        assert.match(
          (await functionBody("stamp_terminal_manifest_generation")) ?? "",
          /manifest_generation/,
          "stamp function body restored"
        );

        // Repair: dropped triggers are recreated.
        await postgresQuery("DROP TRIGGER stamp_terminal_manifest_generation ON spine_events");
        await postgresQuery("DROP TRIGGER semantic_proof_after_insert ON semantic_search_blob");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(await triggerExists("spine_events", "stamp_terminal_manifest_generation"), true, "stamp trigger restored");
        assert.equal(
          await triggerExists("semantic_search_blob", "semantic_proof_after_insert"),
          true,
          "semantic proof trigger restored"
        );

        // Repair: a widened CHECK is replaced with the exact installed text,
        // and a dropped CHECK is re-added.
        await postgresQuery(
          "ALTER TABLE device_ingest_batch_outcomes DROP CONSTRAINT device_ingest_batch_outcomes_state_check"
        );
        await postgresQuery(
          `ALTER TABLE device_ingest_batch_outcomes ADD CONSTRAINT device_ingest_batch_outcomes_state_check
             CHECK (status IN ('processing', 'accepted', 'extra'))`
        );
        await postgresQuery("ALTER TABLE blob_bindings DROP CONSTRAINT blob_bindings_json_path_shape");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(
          await constraintDefinition("device_ingest_batch_outcomes", "device_ingest_batch_outcomes_state_check"),
          "CHECK ((status = ANY (ARRAY['processing'::text, 'accepted'::text])))",
          "widened check restored to exact text"
        );
        assert.equal(
          await constraintExists("blob_bindings", "blob_bindings_json_path_shape"),
          true,
          "dropped check restored"
        );

        // Repair: a widened source_kind CHECK goes through the legacy gate.
        await postgresQuery("ALTER TABLE connector_instances DROP CONSTRAINT connector_instances_source_kind_check");
        await postgresQuery(
          `ALTER TABLE connector_instances ADD CONSTRAINT connector_instances_source_kind_check
             CHECK (source_kind IN ('account', 'local_device', 'browser_collector', 'manual', 'extra'))`
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(
          await constraintDefinition("connector_instances", "connector_instances_source_kind_check"),
          "CHECK ((source_kind = ANY (ARRAY['account'::text, 'local_device'::text, 'browser_collector'::text, 'manual'::text])))",
          "widened source_kind check restored"
        );

        // Repair: a dropped detail-gap identity index is recreated.
        await postgresQuery("DROP INDEX uniq_pg_connector_detail_gaps_identity");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const identity = await postgresQuery(
          "SELECT 1 FROM pg_class WHERE relname = 'uniq_pg_connector_detail_gaps_identity' AND relkind = 'i'"
        );
        assert.equal((identity.rowCount ?? 0) > 0, true, "detail-gap identity index restored");
        assert.equal((identity.rowCount ?? 0) > 0, true, "detail-gap identity index restored");

        // A same-name index on another table is not dropped by the
        // legacy-index drop (it is that table's index).
        await postgresQuery("CREATE TABLE steady_other (id INTEGER)");
        await postgresQuery("CREATE INDEX idx_manual_import_sets_active_hash ON steady_other(id)");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const otherIndex = await postgresQuery(
          `SELECT 1 FROM pg_class idx JOIN pg_index ix ON ix.indexrelid = idx.oid
            WHERE idx.relname = 'idx_manual_import_sets_active_hash'
              AND ix.indrelid = 'steady_other'::regclass`
        );
        assert.equal((otherIndex.rowCount ?? 0) > 0, true, "other table's same-name index left alone");

        // Repair: an INVALID same-name index on the resolved table is
        // dropped and rebuilt by the CREATE that stays, not stripped by
        // name. (Presence is name + table + valid + ready only; a valid
        // index is never dropped for its definition, because a later boot
        // step may deliberately redefine it.)
        await postgresQuery("DROP INDEX uniq_blobs_sha256");
        await postgresQuery("CREATE UNIQUE INDEX uniq_blobs_sha256 ON blobs(sha256)");
        await postgresQuery(
          `UPDATE pg_index SET indisvalid = false
            WHERE indexrelid = 'uniq_blobs_sha256'::regclass`
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const blobsIndexAgain = await postgresQuery<{ is_unique: boolean; predicate: string | null; valid: boolean }>(
          `SELECT ix.indisunique AS is_unique, ix.indisvalid AS valid,
                  pg_get_expr(ix.indpred, ix.indrelid) AS predicate
             FROM pg_class idx JOIN pg_index ix ON ix.indexrelid = idx.oid
            WHERE idx.relname = 'uniq_blobs_sha256' AND ix.indrelid = 'blobs'::regclass`
        );
        assert.equal(blobsIndexAgain.rows[0]?.valid, true, "invalid uniq_blobs_sha256 rebuilt valid");
        assert.equal(blobsIndexAgain.rows[0]?.is_unique, true, "uniq_blobs_sha256 rebuilt as unique");
        assert.equal(blobsIndexAgain.rows[0]?.predicate, null, "uniq_blobs_sha256 rebuilt without a predicate");

        // Repair: a trigger bound to a same-name function in another schema
        // is rebound to the maintained current_schema() copy.
        await postgresQuery("CREATE SCHEMA steady_evil");
        await postgresQuery(
          "CREATE FUNCTION steady_evil.stamp_terminal_manifest_generation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$"
        );
        await postgresQuery("DROP TRIGGER stamp_terminal_manifest_generation ON spine_events");
        await postgresQuery(
          `CREATE TRIGGER stamp_terminal_manifest_generation BEFORE INSERT ON spine_events
             FOR EACH ROW EXECUTE FUNCTION steady_evil.stamp_terminal_manifest_generation()`
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const triggerFunctionSchema = await postgresQuery<{ schema: string }>(
          `SELECT n.nspname AS schema FROM pg_trigger t
             JOIN pg_proc p ON p.oid = t.tgfoid
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE t.tgrelid = 'spine_events'::regclass
              AND t.tgname = 'stamp_terminal_manifest_generation'`
        );
        assert.equal(triggerFunctionSchema.rows[0]?.schema, "public", "stamp trigger rebound to public function");

        // Repair: an extra function overload is dropped once, so the next
        // bootstrap is steady instead of re-running CREATE FUNCTION forever.
        await postgresQuery(
          "CREATE FUNCTION stamp_terminal_manifest_generation(integer) RETURNS integer LANGUAGE sql AS $$ SELECT $1 $$"
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const overloads = await postgresQuery<{ count: number }>(
          `SELECT count(*)::integer AS count FROM pg_proc
            WHERE proname = 'stamp_terminal_manifest_generation'
              AND pronamespace = 'public'::regnamespace`
        );
        assert.equal(overloads.rows[0]?.count, 1, "extra stamp function overload dropped");

        // Repair: a partial detail-gap identity index does not pass as
        // current; the exact non-partial definition is restored.
        await postgresQuery("DROP INDEX uniq_pg_connector_detail_gaps_identity");
        await postgresQuery(
          `CREATE UNIQUE INDEX uniq_pg_connector_detail_gaps_identity
             ON connector_detail_gaps(connector_instance_id, COALESCE(grant_id, ''), stream, COALESCE(parent_stream, ''), (CASE WHEN NULLIF(record_key, '') IS NOT NULL THEN 'key:' || record_key ELSE 'loc:' || COALESCE(detail_locator_json::text, '') END))
             WHERE status = 'pending'`
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const identityDefinition = await postgresQuery<{ definition: string }>(
          `SELECT pg_get_indexdef(idx.oid) AS definition FROM pg_class idx
             JOIN pg_index ix ON ix.indexrelid = idx.oid
            WHERE idx.relname = 'uniq_pg_connector_detail_gaps_identity'
              AND ix.indrelid = 'connector_detail_gaps'::regclass`
        );
        assert.doesNotMatch(identityDefinition.rows[0]?.definition ?? "", /WHERE/iu, "partial identity index repaired");

        // Repair: a differently-named legacy narrower CHECK on the same
        // column is dropped beside the widened named check.
        await postgresQuery(
          `ALTER TABLE connector_maintenance_cursor
             ADD CONSTRAINT steady_legacy_name_check
             CHECK (name IN ('connector_summary_evidence')) NOT VALID`
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(
          await constraintExists("connector_maintenance_cursor", "steady_legacy_name_check"),
          false,
          "legacy narrower name check dropped"
        );
        assert.equal(
          await constraintExists("connector_maintenance_cursor", "connector_maintenance_cursor_name_check"),
          true,
          "widened name check kept"
        );

        // Any other CHECK on the same column is a different invariant and is
        // kept: only the two exact legacy renderings are dropped.
        await postgresQuery(
          `ALTER TABLE connector_maintenance_cursor
             ADD CONSTRAINT steady_operator_name_check CHECK (length(name) > 0)`
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(
          await constraintExists("connector_maintenance_cursor", "steady_operator_name_check"),
          true,
          "an operator check on the name column is kept"
        );
        await postgresQuery("ALTER TABLE connector_maintenance_cursor DROP CONSTRAINT steady_operator_name_check");

        // An aggregate that shares a maintained function's name was not made
        // by the bootstrap and is left alone; only plain-function overloads go.
        await postgresQuery(
          "CREATE AGGREGATE pdpp_gap_instant(integer) (SFUNC = int4pl, STYPE = integer, INITCOND = '0')"
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const aggregate = await postgresQuery(
          `SELECT 1 FROM pg_proc WHERE proname = 'pdpp_gap_instant' AND prokind = 'a'`
        );
        assert.equal(aggregate.rowCount, 1, "same-name aggregate kept");
        await postgresQuery("DROP AGGREGATE pdpp_gap_instant(integer)");

        // Repair: a dropped seeded_at is re-added and a nullable generation
        // is restored to NOT NULL.
        await postgresQuery("ALTER TABLE record_live_count_seeds DROP COLUMN seeded_at");
        await postgresQuery("ALTER TABLE record_live_count_seeds ALTER COLUMN generation DROP NOT NULL");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(await columnExists("record_live_count_seeds", "seeded_at"), true, "seeded_at restored");
        assert.equal(
          await columnAttnotnull("record_live_count_seeds", "seeded_at"),
          false,
          "seeded_at restored nullable"
        );
        assert.equal(
          await columnAttnotnull("record_live_count_seeds", "generation"),
          true,
          "generation NOT NULL restored"
        );

        // Repair: a wrong-typed (nullable integer) seeded_at is not
        // current, so a restart restores it to text and seeding succeeds.
        await postgresQuery(
          "ALTER TABLE record_live_count_seeds ALTER COLUMN seeded_at TYPE integer USING NULL"
        );
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const seededAtType = await postgresQuery<{ data_type: string }>(
          `SELECT data_type FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'record_live_count_seeds'
              AND column_name = 'seeded_at'`
        );
        assert.equal(seededAtType.rows[0]?.data_type, "text", "seeded_at restored to text");
        assert.equal(
          await seedPostgresRecordLiveCounts(
            TEST_SCOPE,
            getPostgresPool(),
            "cin-steady-seeded-at",
            "2026-12-18T00:00:00Z"
          ),
          "seeded",
          "seeding succeeds after seeded_at repair"
        );
        const seeded = await postgresQuery<{ seeded_at: string | null }>(
          "SELECT seeded_at FROM record_live_count_seeds WHERE connector_instance_id = 'cin-steady-seeded-at'"
        );
        assert.equal(seeded.rows[0]?.seeded_at, "2026-12-18T00:00:00Z");

        // Repair: a records lookup index on a stale records table in a later
        // search_path schema does not satisfy the resolved table's index.
        await postgresQuery("CREATE SCHEMA steady_stale");
        await postgresQuery(
          "CREATE TABLE steady_stale.records (connector_instance_id TEXT, stream TEXT, record_key TEXT, version BIGINT)"
        );
        await postgresQuery(
          "CREATE INDEX idx_pg_records_stream_version ON steady_stale.records(connector_instance_id, stream, version)"
        );
        await postgresQuery("DROP INDEX idx_pg_records_stream_version");
        const slice3Database = new URL(databaseUrl).pathname.slice(1);
        await postgresQuery(`ALTER DATABASE "${slice3Database}" SET search_path = public, steady_stale`);
        await closePostgresStorage();
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const lookupIndex = await postgresQuery(
          `SELECT 1 FROM pg_class idx JOIN pg_index ix ON ix.indexrelid = idx.oid
            WHERE idx.relname = 'idx_pg_records_stream_version' AND ix.indrelid = 'public.records'::regclass`
        );
        assert.equal((lookupIndex.rowCount ?? 0) > 0, true, "records version index restored on resolved table");
        await postgresQuery(`ALTER DATABASE "${slice3Database}" SET search_path = public`);
        await closePostgresStorage();
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery("DROP SCHEMA steady_stale CASCADE");
        await postgresQuery("DROP SCHEMA steady_evil CASCADE");
        await postgresQuery("DROP TABLE steady_other");

        // And the repaired catalog is steady-state again: zero DDL of any tag.
        await postgresQuery("DROP TABLE ddl_capture");
        const repaired = await captureBootstrapDdl(databaseUrl);
        assert.deepEqual(repaired, [], `bootstrap after repairs issued DDL: ${repaired.join(" | ")}`);
        await postgresQuery("DROP TABLE ddl_capture");
      }
    );
  });

  // A database administrator often owns the backup. The server may then not rename its indexes.
  test("a backup that another database user owns does not stop the start, except where a unique index is needed", async () => {
    await withTemporaryPostgresDatabase(
      { connectionString: POSTGRES_URL, databaseName: "boot_steady_foreign_backup", closeConnections: closePostgresStorage },
      async (databaseUrl) => {
        const admin = new Client({ connectionString: databaseUrl });
        await admin.connect();
        const role = `dc_boot_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
        const database = new URL(databaseUrl).pathname.slice(1);
        const lines: string[] = [];
        const start = async () => {
          lines.length = 0;
          await closePostgresStorage();
          await initPostgresStorage({ backend: "postgres", databaseUrl }, { log: (line) => lines.push(line) });
        };
        const tableOf = async (index: string) =>
          (
            await admin.query<{ name: string }>(
              "SELECT indrelid::regclass::text AS name FROM pg_index WHERE indexrelid = to_regclass($1)",
              [index]
            )
          ).rows[0]?.name;
        const steps = (text: string) => [...text.matchAll(/run: (ALTER INDEX [^;]+);/g)].map((match) => match[1] as string);
        const backUp = async (table: string) => {
          await admin.query(`ALTER TABLE ${table} RENAME TO ${table}_backup`);
          await admin.query(`ALTER TABLE ${table}_backup OWNER TO CURRENT_USER`);
        };
        try {
          // The test address allows only the user postgres, so the server's connections to this database take on a role
          // without its rights. `admin` was open before and keeps them.
          await admin.query(`CREATE ROLE ${role}`);
          await admin.query(`GRANT USAGE ON SCHEMA ${TEST_DATABASE_SENTINEL_SCHEMA} TO ${role}`);
          await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${TEST_DATABASE_SENTINEL_SCHEMA} TO ${role}`);
          await admin.query(`ALTER ROLE CURRENT_USER IN DATABASE "${database}" SET role = '${role}'`);
          await admin.query(`GRANT ALL ON DATABASE "${database}" TO ${role}`);
          await admin.query(`GRANT ALL ON SCHEMA public TO ${role}`);
          await start();

          // Indexes that only make reads faster: the server starts, and says what is missing and what to do.
          await backUp("records");
          await start();
          const warnings = lines.filter((line) => line.includes("may not rename it"));
          assert.ok(
            warnings.some((line) => /Warning: index idx_pg_records_stream_version belongs to table records_backup of database user /.test(line)),
            warnings.join("\n")
          );
          assert.equal(await tableOf("idx_pg_records_stream_version"), "records_backup", "the backup keeps its index");
          assert.equal((await postgresQuery("SELECT 1 FROM records")).rows.length, 0, "the server has its own table");

          for (const step of new Set(steps(warnings.join("\n")))) {
            // biome-ignore lint/performance/noAwaitInLoops: sequential DDL.
            await admin.query(step);
          }
          await start();
          assert.deepEqual(lines.filter((line) => line.includes("may not rename it")), []);
          assert.equal(await tableOf("idx_pg_records_stream_version"), "records", "after the step the server has its own index");
          assert.equal(await tableOf("old_idx_pg_records_stream_version"), "records_backup");

          // An index that keeps rows from being saved twice: no start without it, and the message has the step.
          await backUp("blobs");
          const refused = await start().then(() => null, (error: unknown) => String(error));
          assert.match(refused ?? "started", /cannot start: index uniq_blobs_sha256 belongs to table blobs_backup of database user /);
          for (const step of new Set(steps([refused, ...lines].join("\n")))) {
            // biome-ignore lint/performance/noAwaitInLoops: sequential DDL.
            await admin.query(step);
          }
          await start();
          assert.equal(await tableOf("uniq_blobs_sha256"), "blobs");
        } finally {
          await closePostgresStorage();
          await admin.query(`ALTER ROLE CURRENT_USER IN DATABASE "${database}" RESET role`).catch(() => undefined);
          await admin.query(`DROP OWNED BY ${role} CASCADE`).catch(() => undefined);
          await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
          await admin.end();
        }
      }
    );
  });

  test("a start that finds the same row twice names the table, the unique index and the step", async () => {
    await withTemporaryPostgresDatabase(
      { connectionString: POSTGRES_URL, databaseName: "boot_steady_duplicate_rows", closeConnections: closePostgresStorage },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery("DROP INDEX uniq_blobs_sha256");
        await postgresQuery("CREATE TABLE plain (LIKE blobs)");
        await postgresQuery("ALTER TABLE blobs RENAME TO blobs_kept");
        await postgresQuery("ALTER TABLE plain RENAME TO blobs");
        const columns = await postgresQuery<{ name: string }>(
          `SELECT attname AS name FROM pg_attribute WHERE attrelid = 'blobs'::regclass AND attnum > 0
              AND attname NOT IN ('blob_id', 'sha256')`
        );
        for (const { name } of columns.rows) {
          // biome-ignore lint/performance/noAwaitInLoops: sequential DDL.
          await postgresQuery(`ALTER TABLE blobs ALTER COLUMN ${name} DROP NOT NULL`);
        }
        await postgresQuery("INSERT INTO blobs (blob_id, sha256) VALUES ('one', 'private-value'), ('two', 'private-value')");
        await closePostgresStorage();

        await assert.rejects(initPostgresStorage({ backend: "postgres", databaseUrl }), (error: Error) => {
          assert.match(error.message, /cannot start: table blobs holds rows .* unique index uniq_blobs_sha256 /);
          assert.match(error.message, /Make a backup, delete the extra rows, then start this server again/);
          assert.match(error.message, /ON blobs\(sha256\)$/);
          assert.doesNotMatch(error.message, /private-value/);
          return true;
        });
        await closePostgresStorage();

        const admin = new Client({ connectionString: databaseUrl });
        await admin.connect();
        await admin.query("DELETE FROM blobs WHERE blob_id = 'two'").finally(() => admin.end());
        await initPostgresStorage({ backend: "postgres", databaseUrl });
      }
    );
  });

  test("a start finishes the connection of old gaps that a crash left without one", async () => {
    await withTemporaryPostgresDatabase(
      { connectionString: POSTGRES_URL, databaseName: "boot_steady_gap_connection", closeConnections: closePostgresStorage },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery("INSERT INTO connectors (connector_id, manifest) VALUES ('gap-connector', '{}'::jsonb)");
        await postgresQuery(
          `INSERT INTO connector_instances
             (connector_instance_id, owner_subject_id, connector_id, display_name,
              source_kind, source_binding_key, created_at, updated_at)
           VALUES ('cin-gap', 'owner-gap', 'gap-connector', 'Gap',
                   'account', 'gap-binding', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')`
        );
        // What the crash left: the column is there, some rows are filled. One gap was saved again since then.
        await postgresQuery("ALTER TABLE connector_detail_gaps ALTER COLUMN connector_instance_id DROP NOT NULL");
        await postgresQuery(
          `INSERT INTO connector_detail_gaps
             (gap_id, connector_id, connector_instance_id, source_json, stream, record_key, status, created_at, updated_at)
           VALUES ('filled', 'gap-connector', 'cin-gap', '{}', 's', 'a', 'pending', '2026-12-18', '2026-12-18'),
                  ('empty', 'gap-connector', NULL, '{}', 's', 'b', 'pending', '2026-12-18', '2026-12-18'),
                  ('empty-old', 'gap-connector', NULL, '{}', 's', 'c', 'pending', '2026-12-18', '2026-12-18'),
                  ('saved-again', 'gap-connector', 'cin-gap', '{}', 's', 'c', 'recovered', '2026-12-19', '2026-12-19')`
        );
        await closePostgresStorage();

        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const gaps = await postgresQuery("SELECT gap_id, connector_instance_id FROM connector_detail_gaps ORDER BY gap_id");
        assert.deepEqual(
          gaps.rows,
          ["empty", "filled", "saved-again"].map((gap) => ({ connector_instance_id: "cin-gap", gap_id: gap }))
        );
        await assert.rejects(postgresQuery("UPDATE connector_detail_gaps SET connector_instance_id = NULL"), { code: "23502" });
        assert.deepEqual(await captureBootstrapDdl(databaseUrl), [], "the next start changes nothing");
      }
    );
  });

  test("an older database whose upgrade keeps getting stopped still ends at the current schema, with its data filled in", async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL,
        databaseName: "boot_steady_interrupted",
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        // Columns later versions added: some inside the base-schema
        // transaction, some in the steps after it that commit on their own.
        const addedLater = [
          ["connectors", "definition_incarnation"],
          ["connector_detail_gaps", "connector_instance_id"],
          ["connector_instances", "records_renamed_at"],
          ["grants", "grant_digest"],
          ["people", "known_browser_revision"],
          ["pdpp_lifecycle_grants", "ended_by"],
          ["pdpp_lifecycle_grants", "ended_reason"],
          ["pdpp_lifecycle_grants", "owner_kept_at"],
          ["retained_size_connection", "record_rejection_payload_bytes"],
          ["retained_size_connection", "record_rejection_count"],
          ["retained_size_stream", "record_rejection_payload_bytes"],
          ["owner_device_auth", "wrong_attempts"],
          ["run_history", "actor_type"],
          ["search_index_dirty", "marks_since_full_check"],
          ["semantic_search_backfill_progress", "indexed_through_version"],
          ["semantic_search_meta", "indexed_identity"],
        ] as const;
        const schema = async () =>
          (
            await postgresQuery<{ line: string }>(
              `SELECT concat_ws(' ', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                                pg_get_expr(d.adbin, d.adrelid)) AS line
                 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
                 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
               UNION ALL
               SELECT concat_ws(' ', conrelid::regclass, pg_get_constraintdef(oid)) FROM pg_constraint
                WHERE connamespace = 'public'::regnamespace AND contype <> 'n'
               UNION ALL
               SELECT concat_ws(' ', pg_get_indexdef(indexrelid), indisvalid) FROM pg_index
                WHERE indrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
               UNION ALL
               SELECT concat_ws(' ', tgrelid::regclass, pg_get_triggerdef(t.oid), p.prosrc)
                 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                WHERE NOT tgisinternal
               ORDER BY line`
            )
          ).rows.map((row) => row.line);

        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const current = await schema();
        await postgresQuery("INSERT INTO connectors (connector_id, manifest) VALUES ('old-connector', '{}'::jsonb)");
        await postgresQuery(
          `INSERT INTO connector_instances
             (connector_instance_id, owner_subject_id, connector_id, display_name,
              source_kind, source_binding_key, created_at, updated_at)
           VALUES ('cin-old', 'owner-old', 'old-connector', 'Old',
                   'account', 'old-binding', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')`
        );
        await postgresQuery("INSERT INTO record_rejection_quota (owner_subject_id) VALUES ('owner-old')");
        await postgresQuery(
          `INSERT INTO record_rejections
             (receipt_id, owner_subject_id, connector_instance_id, connector_id, stream, run_id,
              first_input_index, latest_input_index, reason_code, payload, payload_sha256,
              payload_bytes, replay_key, created_at, last_seen_at)
           VALUES ('receipt-old', 'owner-old', 'cin-old', 'old-connector', 'old-stream',
                   'run-old', 0, 0, 'old_reason', '\\x00'::bytea, 'old-sha', 1,
                   'replay-old', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')`
        );
        await postgresQuery("DELETE FROM retained_size_stream");
        await postgresQuery("DELETE FROM retained_size_connection");
        for (const [table, column] of addedLater) {
          // biome-ignore lint/performance/noAwaitInLoops: each ALTER waits for the previous one's lock.
          await postgresQuery(`ALTER TABLE ${table} DROP COLUMN ${column} CASCADE`);
        }
        await closePostgresStorage();

        // Stop the start at its nth schema change, or at the write that marks
        // stored-size totals for a recount. A sequence is not rolled back, so
        // it counts steps across the failed transactions.
        const admin = new Client({ connectionString: databaseUrl });
        await admin.connect();
        const missing = async () => {
          const found = await admin.query<{ name: string }>(
            `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
              WHERE table_schema = 'public'`
          );
          const names = new Set(found.rows.map((row) => row.name));
          return addedLater.filter(([table, column]) => !names.has(`${table}.${column}`)).length;
        };
        let stops = 0;
        try {
          await admin.query("CREATE SCHEMA stopper");
          await admin.query("CREATE SEQUENCE stopper.steps");
          await admin.query("CREATE TABLE stopper.stop_at (n BIGINT NOT NULL)");
          await admin.query("INSERT INTO stopper.stop_at VALUES (1)");
          await admin.query(
            `CREATE FUNCTION stopper.on_write() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
               IF nextval('stopper.steps') = (SELECT n FROM stopper.stop_at) THEN RAISE EXCEPTION 'stopped by test'; END IF;
               RETURN NULL;
             END; $$`
          );
          await admin.query(
            `CREATE FUNCTION stopper.on_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
             BEGIN
               IF tg_tag <> 'CREATE TABLE' AND nextval('stopper.steps') = (SELECT n FROM stopper.stop_at) THEN
                 RAISE EXCEPTION 'stopped by test';
               END IF;
             END; $$`
          );
          await admin.query(
            `CREATE TRIGGER stop_write BEFORE INSERT ON retained_size_stream
               FOR EACH STATEMENT EXECUTE FUNCTION stopper.on_write()`
          );
          await admin.query("CREATE EVENT TRIGGER stop_ddl ON ddl_command_start EXECUTE FUNCTION stopper.on_ddl()");
          let stopAt = 1;
          for (;;) {
            assert.ok(stops < 200, "the upgrade must make progress");
            // biome-ignore lint/performance/noAwaitInLoops: every start continues from what the previous one left.
            const before = await missing();
            await admin.query("UPDATE stopper.stop_at SET n = $1", [stopAt]);
            await admin.query("SELECT setval('stopper.steps', 1, false)");
            const error = await initPostgresStorage({ backend: "postgres", databaseUrl }).then(
              () => null,
              (reason: unknown) => reason
            );
            await closePostgresStorage();
            if (error === null) break;
            assert.match(String(error), /stopped by test/);
            stops += 1;
            // A committed step no longer counts, so begin again at the first step left.
            stopAt = (await missing()) < before ? 1 : stopAt + 1;
          }
          await admin.query("DROP EVENT TRIGGER stop_ddl");
          await admin.query("DROP TRIGGER stop_write ON retained_size_stream");
          await admin.query("DROP SCHEMA stopper CASCADE");
        } finally {
          await admin.end();
        }
        assert.ok(stops >= addedLater.length, `every added column was interrupted at least once, got ${stops} stops`);

        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.deepEqual(await schema(), current, "same columns, constraints, indexes and triggers as a fresh database");
        const marked = await postgresQuery<{ dirty: number; stream: string }>(
          "SELECT stream, dirty FROM retained_size_stream WHERE connector_instance_id = 'cin-old'"
        );
        assert.deepEqual(marked.rows, [{ dirty: 1, stream: "old-stream" }], "stored-size totals marked for a recount");
      }
    );
  });

  test("a restart over a current database finishes while syncs hold open writes on every table", async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL,
        databaseName: "boot_steady_open_writes",
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        // Tables live in the non-public app schema, so the lock proof covers
        // a restart that resolves tables outside public, not only public.
        const setup = new Client({ connectionString: databaseUrl });
        await setup.connect();
        try {
          await setup.query("CREATE SCHEMA app");
          const setupDatabase = new URL(databaseUrl).pathname.slice(1);
          await setup.query(`ALTER DATABASE "${setupDatabase}" SET search_path = app, public`);
        } finally {
          await setup.end();
        }
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery(
          "INSERT INTO connectors (connector_id, manifest) VALUES ('open-writes-connector', '{}'::jsonb)"
        );
        await postgresQuery(
          `INSERT INTO connector_instances
             (connector_instance_id, owner_subject_id, connector_id, display_name,
              source_kind, source_binding_key, created_at, updated_at)
           VALUES ('cin-open', 'owner-open', 'open-writes-connector', 'Open',
                   'account', 'open-binding', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')`
        );
        await postgresQuery("INSERT INTO record_rejection_quota (owner_subject_id) VALUES ('owner-open')");
        await postgresQuery(
          `INSERT INTO record_rejections
             (receipt_id, owner_subject_id, connector_instance_id, connector_id, stream, run_id,
              first_run_id, latest_run_id, first_input_index, latest_input_index, reason_code, payload,
              payload_sha256, payload_bytes, replay_key, created_at, last_seen_at)
           VALUES ('receipt-open', 'owner-open', 'cin-open', 'open-writes-connector', 'open-stream',
                   'run-open', 'run-open', 'run-open', 0, 0, 'open_reason', '\\x00'::bytea, 'open-sha', 1,
                   'replay-open', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')`
        );
        // The first start after a write settles the quota's receipt count; the restart under test finds it settled.
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await closePostgresStorage();
        // A second session takes ROW EXCLUSIVE on every table in the app and
        // public schemas, the lock an INSERT, UPDATE or DELETE holds until
        // its transaction ends, and a row lock on a seeded connector row and
        // a rejected record, as an open sync UPDATE would. New sessions on this database give up on
        // any lock after 2 s, so a restart statement that would wait fails
        // the restart instead.
        const sync = new Client({ connectionString: databaseUrl });
        await sync.connect();
        try {
          const databaseName = new URL(databaseUrl).pathname.slice(1);
          await sync.query(`ALTER DATABASE "${databaseName}" SET lock_timeout = '2s'`);
          const tables = await sync.query<{ names: string }>(
            `SELECT string_agg(quote_ident(n.nspname) || '.' || quote_ident(c.relname), ', ') AS names
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('app', 'public')`
          );
          await sync.query("BEGIN");
          await sync.query(`LOCK TABLE ${tables.rows[0]?.names ?? ""} IN ROW EXCLUSIVE MODE`);
          await sync.query(
            "SELECT connector_id FROM app.connectors WHERE connector_id = 'open-writes-connector' FOR UPDATE"
          );
          const rejected = await sync.query("SELECT receipt_id FROM app.record_rejections FOR UPDATE");
          assert.equal(rejected.rowCount, 1, "the sync holds a rejected record");
          await initPostgresStorage({ backend: "postgres", databaseUrl });
        } finally {
          await sync.query("ROLLBACK").catch(() => undefined);
          await sync.end();
        }
      }
    );
  });

  test("tables in a non-public schema on search_path bootstrap steady and resolve by identity", async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL,
        databaseName: "boot_steady_schema",
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        const setup = new Client({ connectionString: databaseUrl });
        await setup.connect();
        try {
          await setup.query("CREATE SCHEMA app");
          // The test-database guard refuses URLs with a query string, so the
          // search_path goes on the database instead of in connection options.
          const databaseName = new URL(databaseUrl).pathname.slice(1);
          await setup.query(`ALTER DATABASE "${databaseName}" SET search_path = app, public`);
        } finally {
          await setup.end();
        }
        const appUrl = databaseUrl;
        await initPostgresStorage({ backend: "postgres", databaseUrl: appUrl });
        const inApp = await postgresQuery(
          `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'app' AND c.relname = 'connectors'`
        );
        assert.equal((inApp.rowCount ?? 0) > 0, true, "connectors created in the app schema");

        const steady = await captureBootstrapDdl(appUrl);
        assert.deepEqual(steady, [], `second app-schema bootstrap issued DDL: ${steady.join(" | ")}`);
        await postgresQuery("DROP TABLE ddl_capture");

        // With public first on search_path, current_schema() is public but the
        // resolved table is still app.connectors: the helper reads and alters
        // that relation, and a present column adds nothing.
        const client = await getPostgresPool().connect();
        try {
          await client.query("SET search_path = public, app");
          const added = await ensurePostgresColumns(client, "connectors", [
            { definition: "TEXT NOT NULL DEFAULT gen_random_uuid()::text", name: "definition_incarnation" },
          ]);
          assert.deepEqual(added, [], "present column on the resolved app table adds nothing");
          const probe = await ensurePostgresColumns(client, "connectors", [
            { definition: "TEXT", name: "steady_state_probe" },
          ]);
          assert.deepEqual(probe, ["steady_state_probe"]);
        } finally {
          client.release();
        }
        const probeInApp = await postgresQuery(
          `SELECT 1 FROM pg_attribute a
             JOIN pg_class c ON c.oid = a.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'app' AND c.relname = 'connectors' AND a.attname = 'steady_state_probe'`
        );
        assert.equal((probeInApp.rowCount ?? 0) > 0, true, "probe column landed on app.connectors");
        await postgresQuery("ALTER TABLE app.connectors DROP COLUMN steady_state_probe");
      }
    );
  });


  test("ensurePostgresIndexDefinition detects a live CREATE INDEX CONCURRENTLY build and leaves it alone", async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL,
        databaseName: "boot_steady_building_index",
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery("DROP INDEX idx_pg_records_stream_version");

        const blocker = new Client({ connectionString: databaseUrl });
        const builder = new Client({ connectionString: databaseUrl });
        try {
          await blocker.connect();
          await builder.connect();
          // An open transaction on the table makes CREATE INDEX
          // CONCURRENTLY wait (for old snapshots / validation) instead of
          // finishing, so the build is genuinely in progress below.
          await blocker.query("BEGIN");
          await blocker.query("LOCK TABLE records IN ROW EXCLUSIVE MODE");
          const building = builder.query(
            "CREATE INDEX CONCURRENTLY idx_pg_records_stream_version ON records(connector_instance_id, stream, version)"
          );
          building.catch(() => undefined);

          // Poll against a deadline; each probe waits 20 ms in the server
          // (pg_sleep), so a loaded host gets time to start the build.
          const deadline = Date.now() + 20_000;
          let buildingSeen = false;
          while (!buildingSeen && Date.now() < deadline) {
            // biome-ignore lint/performance/noAwaitInLoops: polling the progress view until the build registers.
            const progress = await postgresQuery<{ seen: boolean }>(
              `SELECT EXISTS (SELECT 1 FROM pg_stat_progress_create_index p
                                JOIN pg_class idx ON idx.oid = p.index_relid
                               WHERE idx.relname = 'idx_pg_records_stream_version') AS seen,
                      pg_sleep(0.02) IS NULL AS slept`
            );
            buildingSeen = progress.rows[0]?.seen === true;
          }
          assert.ok(buildingSeen, "concurrent build registered in pg_stat_progress_create_index");

          const logs: string[] = [];
          // A regression that drops the building index would wait on the
          // build, which waits on the blocker this test holds: fail fast.
          const statements = await recorded(async (client) => {
            await client.query("SET lock_timeout = '2s'");
            await ensurePostgresIndexDefinition(
              client,
              {
                createSql:
                  "CREATE INDEX IF NOT EXISTS idx_pg_records_stream_version ON records(connector_instance_id, stream, version)",
                expectedFragments: ["records USING btree (connector_instance_id, stream, version)"],
                name: "idx_pg_records_stream_version",
              },
              (message) => logs.push(message)
            ).finally(() => client.query("RESET lock_timeout").catch(() => undefined));
          });
          assert.ok(
            !statements.some((sql) => /\b(DROP|CREATE) INDEX\b/.test(sql) && sql.includes("idx_pg_records_stream_version")),
            `building index left alone, got ${statements.join(" | ")}`
          );
          assert.equal(logs.length, 1, "building index leaves exactly one warning");
          assert.match(logs[0] ?? "", /idx_pg_records_stream_version/);
          assert.match(logs[0] ?? "", /still being built by another session/);
          assert.match(logs[0] ?? "", /next restart will re-check it/);
          assert.match(logs[0] ?? "", /already matches the expected fragments/);

          await blocker.query("COMMIT");
          await building;
          const finished = await postgresQuery<{ ready: boolean; valid: boolean }>(
            `SELECT ix.indisvalid AS valid, ix.indisready AS ready
               FROM pg_index ix JOIN pg_class idx ON idx.oid = ix.indexrelid
              WHERE idx.relname = 'idx_pg_records_stream_version'`
          );
          assert.deepEqual(finished.rows[0], { ready: true, valid: true }, "concurrent build finished valid");
        } finally {
          await blocker.query("ROLLBACK").catch(() => undefined);
          await blocker.end().catch(() => undefined);
          await builder.end().catch(() => undefined);
        }
      }
    );
  });

}
