// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
/**
 * SQLite pending-teardown fence: a stale teardown interleaved with a
 * newer generation's checkpoint + search rebuild must not delete the
 * newer generation's search rows or clear its marker. Mirror of the
 * Postgres fence test; the fence check and deletes must be atomic
 * across processes (one immediate write transaction), not just under
 * the in-process instance gate.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector as registerConnectorUntyped } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  __setPendingTeardownChunkHookForTest,
  __setPendingTeardownPauseHookForTest,
  drainConnectorInstanceIndexWorkForTests,
  ingestRecord as ingestRecordUntyped,
  reconcileInstanceRecordIdentity,
} from "../server/records.ts";
import { SqliteDriver } from "../server/sqlite-driver.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

const CONNECTOR_ID = "teardown-fence-sqlite";
const INSTANCE = "cin_teardown_fence_sqlite";
const registerConnector = registerConnectorUntyped as (manifest: never) => Promise<unknown>;
const ingestRecordNow = ingestRecordUntyped as (
  target: { connector_id: string; connector_instance_id: string },
  record: { stream: string; key: string; data: Record<string, unknown>; emitted_at: string }
) => Promise<unknown>;
// Search indexing runs after the ingest returns. Wait for it, so a teardown
// under test never races the seed record's own search rows.
async function ingestRecord(...args: Parameters<typeof ingestRecordNow>): Promise<void> {
  await ingestRecordNow(...args);
  await drainConnectorInstanceIndexWorkForTests();
}

function withFixture(fn: () => Promise<void>, dbPath = ":memory:"): () => Promise<void> {
  return async () => {
    initDb(dbPath);
    try {
      const manifest = withFixtureSourceDeclaration({
        connector_id: CONNECTOR_ID,
        connector_key: CONNECTOR_ID,
        display_name: "Teardown fence fixture",
        manifest_uri: `https://registry.pdpp.dev/connectors/${CONNECTOR_ID}`,
        protocol_version: "0.1.0",
        runtime_requirements: { bindings: { filesystem: { required: true } } },
        streams: [
          {
            name: "items",
            primary_key: ["id"],
            query: { search: { lexical_fields: ["content"] } },
            schema: {
              properties: { content: { type: "string" }, id: { type: "string" } },
              required: ["id"],
              type: "object",
            },
            selection: { fields: true, resources: true },
            semantics: "append_only",
          },
        ],
        version: "0.1.0",
      });
      await registerConnector(manifest as never);
      await createSqliteConnectorInstanceStore().upsert({
        connectorId: CONNECTOR_ID,
        connectorInstanceId: INSTANCE,
        createdAt: "2026-06-01T00:00:00Z",
        displayName: INSTANCE,
        ownerSubjectId: "owner-teardown-fence",
        sourceBinding: { account_hint: "fence@example.com" },
        sourceBindingKey: "fence@example.com",
        sourceKind: "account",
        status: "active",
        updatedAt: "2026-06-01T00:00:00Z",
      });
      await fn();
    } finally {
      __setPendingTeardownChunkHookForTest(null);
      __setPendingTeardownPauseHookForTest(null);
      closeDb();
    }
  };
}

function seedProjection(stream: string, key: string): void {
  getDb()
    .prepare(
      `INSERT INTO lexical_search_index (connector_id, connector_instance_id, stream, record_key, field, text)
       SELECT ?, ?, ?, ?, 'content', 'newer'
       WHERE NOT EXISTS (
         SELECT 1 FROM lexical_search_index
         WHERE connector_instance_id = ? AND stream = ? AND record_key = ? AND field = 'content'
       )`
    )
    .run(CONNECTOR_ID, INSTANCE, stream, key, INSTANCE, stream, key);
  getDb()
    .prepare(
      "INSERT INTO semantic_search_meta (connector_id, connector_instance_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at) VALUES (?, ?, ?, 'fp', 'model', 3, 'cosine', '2026-06-01T00:00:00Z') ON CONFLICT DO NOTHING"
    )
    .run(CONNECTOR_ID, INSTANCE, stream);
}

function marker(): string | null {
  const row = getDb()
    .prepare("SELECT record_identity_pending_teardown AS m FROM connector_instances WHERE connector_instance_id = ?")
    .get(INSTANCE) as { m: string | null };
  return row.m;
}

test(
  "[sqlite] stale teardown interleaved with a newer generation leaves its search rows and marker intact",
  withFixture(async () => {
    await ingestRecord(
      { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE },
      { data: { content: "old", id: "old:0" }, emitted_at: "2026-06-05T09:15:22Z", key: "old:0", stream: "items" }
    );
    // Pause process A after its generation-1 checkpoint commit; process B
    // then really advances to generation 2 and crashes after its own
    // checkpoint, leaving its marker and the newer projection rows a
    // reconciler rebuilt for generation 2.
    __setPendingTeardownPauseHookForTest(async () => {
      seedProjection("items", "new:0");
      __setPendingTeardownPauseHookForTest(async () => {
        __setPendingTeardownPauseHookForTest(null);
        throw new Error("simulated crash after newer checkpoint");
      });
      await assert.rejects(reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 2), /simulated crash/);
      // The newer generation's rebuild lands after B's checkpoint.
      seedProjection("items", "new:0");
    });
    const stale = await reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 1);
    assert.equal(stale.deletedCount, 0, "stale teardown reports deletedCount 0 so reconcile counting stays right");
    assert.deepEqual(
      getDb()
        .prepare(
          `SELECT (SELECT COUNT(*) FROM lexical_search_index
                    WHERE connector_instance_id = ? AND stream = 'items' AND record_key = 'new:0') AS lexical,
                  (SELECT COUNT(*) FROM semantic_search_meta
                    WHERE connector_instance_id = ? AND stream = 'items') AS semantic`
        )
        .get(INSTANCE, INSTANCE),
      { lexical: 1, semantic: 1 },
      "newer generation's lexical+semantic rows survive the stale teardown"
    );
    const surviving = marker();
    assert.notEqual(surviving, null, "newer generation's marker is not cleared by the stale teardown");
    assert.deepEqual((JSON.parse(surviving as string) as { streams: string[] }).streams, ["items"]);
    const generation = getDb()
      .prepare("SELECT record_identity_generation AS g FROM connector_instances WHERE connector_instance_id = ?")
      .get(INSTANCE) as { g: number };
    assert.equal(generation.g, 2, "checkpoint stays at the newer generation");
  })
);

test(
  "[sqlite] counter-only stream (no live records) is discovered and its projections cleared",
  withFixture(async () => {
    // Live records already pruned; only a version counter and projection
    // rows remain for this stream. Union discovery must surface it, or
    // the checkpoint advances past it and nothing ever retries it.
    getDb()
      .prepare(
        "INSERT INTO version_counter (connector_id, connector_instance_id, stream, max_version, changes_floor) VALUES (?, ?, 'counter_only', 7, 3)"
      )
      .run(CONNECTOR_ID, INSTANCE);
    seedProjection("counter_only", "gone:0");
    const result = await reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 1);
    assert.equal(result.advanced, true);
    assert.ok(result.streams.includes("counter_only"), "counter-only stream is in the teardown set");
    assert.deepEqual(
      getDb()
        .prepare(
          `SELECT (SELECT COUNT(*) FROM version_counter
                    WHERE connector_instance_id = ? AND stream = 'counter_only') AS counter,
                  (SELECT COUNT(*) FROM lexical_search_index
                    WHERE connector_instance_id = ? AND stream = 'counter_only') AS lexical,
                  (SELECT COUNT(*) FROM semantic_search_meta
                    WHERE connector_instance_id = ? AND stream = 'counter_only') AS semantic,
                  (SELECT record_reset_generation FROM connector_instances
                    WHERE connector_instance_id = ?) AS reset_generation`
        )
        .get(INSTANCE, INSTANCE, INSTANCE, INSTANCE),
      { counter: 0, lexical: 0, semantic: 0, reset_generation: 1 },
      "counter and projections cleared (semantic even with no embedding backend), reset generation advanced"
    );
    assert.equal(marker(), null, "teardown marker retired after projections are gone");
  })
);

test(
  "[sqlite] teardown chunk holds its write lock against a second connection",
  async () => {
    // File-backed, so a second connection can open the same database. The
    // chunk hook runs inside the teardown's immediate write transaction
    // after the fence re-read; contending synchronously from there (no
    // timer — the hook returning is the release) must fail with
    // SQLITE_BUSY. If a later change drops the fence transaction, the
    // second connection's BEGIN IMMEDIATE succeeds and this test fails.
    // The second connection goes through server/sqlite-driver.ts, never
    // the better-sqlite3 package: two SQLite builds in one process keep
    // separate inode lock tables and do not contend.
    const dir = mkdtempSync(join(tmpdir(), "teardown-contention-sqlite-"));
    const dbPath = join(dir, "teardown.db");
    try {
      await withFixture(async () => {
        await ingestRecord(
          { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE },
          { data: { content: "old", id: "old:0" }, emitted_at: "2026-06-05T09:15:22Z", key: "old:0", stream: "items" }
        );
        const chunks: Array<{ backend: string; stream: string }> = [];
        let busyError: (Error & { code?: string }) | null = null;
        __setPendingTeardownChunkHookForTest((chunk) => {
          chunks.push({ backend: chunk.backend, stream: chunk.stream });
          const second = new SqliteDriver(dbPath, { timeout: 0 });
          try {
            second.pragma("busy_timeout = 0");
            second.exec("BEGIN IMMEDIATE");
            second.exec("ROLLBACK");
          } catch (error) {
            busyError = error as Error & { code?: string };
          } finally {
            second.close();
          }
        });
        const result = await reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 1);
        assert.equal(result.advanced, true);
        assert.deepEqual(chunks, [{ backend: "sqlite", stream: "items" }], "hook ran once, inside the fenced chunk");
        assert.ok(busyError, "second connection's BEGIN IMMEDIATE must not succeed inside the fenced chunk");
        assert.equal(
          (busyError as Error & { code?: string }).code,
          "SQLITE_BUSY",
          `expected SQLITE_BUSY, got: ${(busyError as Error).message}`
        );
        assert.equal(marker(), null, "teardown still completes and clears the marker");
      }, dbPath)();
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  }
);
