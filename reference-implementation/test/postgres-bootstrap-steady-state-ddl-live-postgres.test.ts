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
        assertNoAlterTable(
          await recorded((client) => migratePostgresRetainedSizeRejectionColumns(TEST_SCOPE, client)),
          "retained_size rejection columns"
        );
        assertNoAlterTable(
          await recorded((client) => migratePostgresRecordRejectionBytePayload(TEST_SCOPE, client)),
          "record_rejections"
        );
        assertNoAlterTable(
          await recorded((client) => migratePostgresClientEventSubscriptionAuthority(TEST_SCOPE, client)),
          "client_event_subscriptions"
        );

        // An old-schema database gets the changes back: drop one column
        // and the CHECKs, then re-run the same migrations.
        await postgresQuery("ALTER TABLE stream_evidence_run_registry DROP COLUMN payload_digest");
        await postgresQuery("ALTER TABLE retained_size_stream DROP COLUMN bounds_dirty");
        await postgresQuery("ALTER TABLE record_rejections DROP COLUMN first_run_id");
        await postgresQuery("ALTER TABLE record_rejections DROP CONSTRAINT record_rejections_status_check");
        await postgresQuery("ALTER TABLE record_rejections ALTER COLUMN payload DROP NOT NULL");
        await postgresQuery(
          "ALTER TABLE client_event_subscriptions DROP CONSTRAINT client_event_subscriptions_authority_kind_check"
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
