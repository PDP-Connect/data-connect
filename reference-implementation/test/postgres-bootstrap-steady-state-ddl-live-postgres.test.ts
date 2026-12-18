// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Live-Postgres test for slices 1-2 of the steady-state bootstrap DDL work:
 * the shared catalog-first helpers (ensurePostgresColumns,
 * ensurePostgresCheckConstraint, ensurePostgresColumnNullability) applied
 * to the named tables whose sites live outside the bootstrap blob
 * (record_rejections, retained_size_connection/_stream/_record_family/
 * _top_rows, stream_evidence_run_registry, client_event_subscriptions;
 * run_history actor_type and semantic_hnsw_index_build use the same helper
 * on paths this test does not drive directly).
 *
 * Scope note: this does NOT yet assert the full acceptance criterion
 * (zero ALTER TABLE / CREATE|DROP TRIGGER / CREATE|ALTER FUNCTION / LOCK
 * on a second full bootstrap). The blob's remaining ADD COLUMNs are
 * slice 2 and its functions/trigger/CHECKs are slice 3; when those land,
 * extend this file with a ddl_command_start capture over a second
 * initPostgresStorage. CREATE TABLE / CREATE INDEX IF NOT EXISTS still
 * run on every bootstrap and are not asserted here.
 *
 * Skips locally without a database; CI provides one through
 * configuredPostgresTestUrl, like the other *-live-postgres tests.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";

import { systemScope } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  ensurePostgresCheckConstraint,
  getPostgresPool,
  initPostgresStorage,
  migratePostgresClientEventSubscriptionAuthority,
  migratePostgresRecordRejectionBytePayload,
  migratePostgresRetainedSizeRejectionColumns,
  migratePostgresRetainedSizeStoredFigureColumns,
  migratePostgresStreamEvidenceRunRegistry,
  postgresQuery,
} from "../server/postgres-storage.ts";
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
            "CHECK ((authority_kind = ANY (ARRAY['client_grant'::text, 'trusted_owner_agent'::text])))"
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

  test("slice 2 second full bootstrap issues no ADD COLUMN and restores a dropped blob column", async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: POSTGRES_URL,
        databaseName: "boot_steady_slice2",
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery("CREATE TABLE ddl_capture (command_tag TEXT NOT NULL, query_text TEXT NOT NULL)");
        await postgresQuery(
          `CREATE FUNCTION capture_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ddl_capture VALUES (tg_tag, current_query()); END; $$`
        );
        await postgresQuery(
          "CREATE EVENT TRIGGER capture_ddl_trigger ON ddl_command_start EXECUTE FUNCTION capture_ddl()"
        );
        try {
          await initPostgresStorage({ backend: "postgres", databaseUrl });
        } finally {
          await postgresQuery("DROP EVENT TRIGGER capture_ddl_trigger");
          await postgresQuery("DROP FUNCTION capture_ddl()");
        }
        // A multi-statement query is captured whole, so filter on the command
        // that fired: a CREATE TABLE IF NOT EXISTS in a query that also holds a
        // guarded ADD COLUMN must not count.
        const captured = await postgresQuery<{ query_text: string }>(
          "SELECT query_text FROM ddl_capture WHERE command_tag = 'ALTER TABLE'"
        );
        const addColumns = captured.rows
          .map((row) => row.query_text)
          .filter((sql) => /\bALTER TABLE\b[\s\S]*\bADD COLUMN\b/i.test(sql));
        assert.deepEqual(addColumns, [], `second bootstrap issued ADD COLUMN: ${addColumns.join(" | ")}`);
        await postgresQuery("DROP TABLE ddl_capture");

        await postgresQuery("ALTER TABLE connectors DROP COLUMN definition_incarnation");
        assert.equal(await columnExists("connectors", "definition_incarnation"), false);
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        assert.equal(await columnExists("connectors", "definition_incarnation"), true);
      }
    );
  });
}
