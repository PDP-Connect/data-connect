// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
/**
 * Postgres pending-teardown fence: a stale teardown redo must not delete a
 * newer generation's search projections or clear its marker, and
 * projection-only streams are cleared before the marker is.
 * Env-gated on PDPP_TEST_POSTGRES_URL, like the other PG reconcile tests.
 */
import { FIXTURE_PUBLISHER } from "./helpers/fixture-source-declaration.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector as registerConnectorUntyped } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  __setPendingTeardownChunkHookForTest,
  __setPendingTeardownPauseHookForTest,
  drainConnectorInstanceIndexWorkForTests,
  ingestRecord as ingestRecordUntyped,
  listRecordIdentityGenerationsByConnector,
  reconcileInstanceRecordIdentity,
} from "../server/records.ts";
import { reconcileConnectorSearchIndexScopes } from "../server/search-index-reconcile.ts";
import { snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest } from "../server/source-declaration-legacy-collection.ts";
import { createPostgresConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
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

if (POSTGRES_URL) {
  const databaseUrl: string = POSTGRES_URL;
  const CONNECTOR_ID = "teardown-fence-pg";
  const MANIFEST_URI = "https://registry.pdpp.dev/connectors/teardown-fence-pg";
  const INSTANCE = "cin_teardown_fence";

  async function cleanup(): Promise<void> {
    for (const table of [
      "lexical_search_index", "lexical_search_meta", "semantic_search_blob",
      "semantic_search_meta", "semantic_search_backfill_progress", "records",
      "record_changes", "blob_bindings", "version_counter", "search_index_dirty",
      "connector_instances", "connectors",
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered fixture cleanup.
      await postgresQuery(`DELETE FROM ${table} WHERE connector_id = $1`, [CONNECTOR_ID]);
    }
  }

  function withFixture(fn: () => Promise<void>): () => Promise<void> {
    return async () => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      try {
        await cleanup();
        const manifest = {
          connector_id: CONNECTOR_ID, connector_key: CONNECTOR_ID, manifest_uri: MANIFEST_URI,
          display_name: "Teardown fence fixture", protocol_version: "0.1.0",
          runtime_requirements: { bindings: { filesystem: { required: true } } },
          streams: [{ name: "items", primary_key: ["id"],
            query: { search: { lexical_fields: ["content"] } },
            schema: { properties: { content: { type: "string" }, id: { type: "string" } },
              required: ["id"], type: "object" },
            selection: { fields: true, resources: true }, semantics: "append_only" }],
          version: "0.1.0",
        };
        await registerConnector({
          ...manifest,
          source_declaration: snapshotContentAddressedSourceDeclarationFromLegacyConnectorManifest(manifest as never, {
            connectorImplementationId: MANIFEST_URI, publisherId: FIXTURE_PUBLISHER, sourceId: MANIFEST_URI,
          }),
        } as never);
        await createPostgresConnectorInstanceStore().upsert({
          connectorId: CONNECTOR_ID, connectorInstanceId: INSTANCE,
          createdAt: "2026-06-01T00:00:00Z", displayName: INSTANCE,
          ownerSubjectId: "owner-teardown-fence", sourceBinding: { account_hint: "fence@example.com" },
          sourceBindingKey: "fence@example.com", sourceKind: "account", status: "active",
          updatedAt: "2026-06-01T00:00:00Z",
        });
        await fn();
      } finally {
        __setPendingTeardownChunkHookForTest(null);
        __setPendingTeardownPauseHookForTest(null);
        await cleanup();
        await closePostgresStorage();
        closeDb();
      }
    };
  }

  async function seedProjection(stream: string, key: string): Promise<void> {
    await postgresQuery(
      "INSERT INTO lexical_search_index (connector_id, connector_instance_id, stream, record_key, field, value) VALUES ($1,$2,$3,$4,'content','newer') ON CONFLICT DO NOTHING",
      [CONNECTOR_ID, INSTANCE, stream, key]
    );
    await postgresQuery(
      "INSERT INTO semantic_search_meta (connector_id, connector_instance_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at) VALUES ($1,$2,$3,'fp','model',3,'cosine','2026-06-01T00:00:00Z') ON CONFLICT DO NOTHING",
      [CONNECTOR_ID, INSTANCE, stream]
    );
  }

  async function projectionCount(stream: string): Promise<number> {
    const row = (await postgresQuery<{ n: string }>(
      "SELECT (SELECT COUNT(*) FROM lexical_search_index WHERE connector_instance_id=$1 AND stream=$2) + (SELECT COUNT(*) FROM semantic_search_meta WHERE connector_instance_id=$1 AND stream=$2) AS n",
      [INSTANCE, stream]
    )).rows[0];
    return Number(row?.n ?? 0);
  }

  async function marker(): Promise<string | null> {
    const row = (await postgresQuery<{ m: string | null }>(
      "SELECT record_identity_pending_teardown AS m FROM connector_instances WHERE connector_instance_id=$1",
      [INSTANCE]
    )).rows[0];
    return row?.m ?? null;
  }

  test("[postgres] stale teardown interleaved with a newer generation leaves its search rows and marker intact",
    withFixture(async () => {
      await ingestRecord(
        { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE },
        { data: { content: "old", id: "old:0" }, emitted_at: "2026-06-05T09:15:22Z", key: "old:0", stream: "items" }
      );
      // Pause process A after its checkpoint commit; process B then really
      // advances to generation 2 (not a raw UPDATE) and crashes after its
      // own checkpoint, leaving its marker and newer projection rows.
      __setPendingTeardownPauseHookForTest(async () => {
        await seedProjection("items", "new:0");
        __setPendingTeardownPauseHookForTest(async () => {
          __setPendingTeardownPauseHookForTest(null);
          throw new Error("simulated crash after newer checkpoint");
        });
        await assert.rejects(
          reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 2),
          /simulated crash after newer checkpoint/
        );
      });
      const stale = await reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 1);
      assert.equal(stale.deletedCount, 0, "stale teardown reports deletedCount 0 so reconcile counting stays right");
      const newer = (await postgresQuery<{ lexical: string; semantic: string }>(
        `SELECT (SELECT COUNT(*) FROM lexical_search_index
                  WHERE connector_instance_id=$1 AND stream='items' AND record_key='new:0')::text AS lexical,
                (SELECT COUNT(*) FROM semantic_search_meta
                  WHERE connector_instance_id=$1 AND stream='items')::text AS semantic`,
        [INSTANCE]
      )).rows[0];
      assert.deepEqual(newer, { lexical: "1", semantic: "1" }, "newer generation's lexical+semantic rows survive the stale teardown");
      const survivingMarker = await marker();
      assert.notEqual(survivingMarker, null, "newer generation's marker is not cleared by the stale teardown");
      assert.deepEqual(
        (JSON.parse(survivingMarker as string) as { streams: string[] }).streams,
        ["items"],
        "surviving marker is the newer generation's checkpoint marker"
      );
      const listed = await listRecordIdentityGenerationsByConnector(CONNECTOR_ID);
      assert.equal(listed.find((r) => r.connectorInstanceId === INSTANCE)?.pendingTeardown, true);
    }));

  test("[postgres] completed redo clears projection-only streams before clearing the marker",
    withFixture(async () => {
      await postgresQuery(
        "UPDATE connector_instances SET record_identity_generation=1, record_identity_pending_teardown=$1 WHERE connector_instance_id=$2",
        [JSON.stringify({ streams: ["items"], deletedCount: 3 }), INSTANCE]
      );
      await seedProjection("ghost", "ghost:0");
      const redo = await reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 1);
      assert.equal(redo.deletedCount, 3, "completed redo reports the durable deletedCount");
      assert.equal(await projectionCount("ghost"), 0, "projection-only stream is enumerated and cleared");
      assert.equal(await marker(), null, "marker cleared only after teardown completes");
    }));

  test("[postgres] redo tears down blob-only and backfill-progress-only streams",
    withFixture(async () => {
      await postgresQuery(
        "UPDATE connector_instances SET record_identity_generation=1, record_identity_pending_teardown=$1 WHERE connector_instance_id=$2",
        [JSON.stringify({ streams: ["items"], deletedCount: 0 }), INSTANCE]
      );
      await postgresQuery(
        "INSERT INTO semantic_search_blob (connector_id, connector_instance_id, scope_key, record_key, embedding) VALUES ($1,$2,$3,'blob:0','[0,0,0]')",
        [CONNECTOR_ID, INSTANCE, JSON.stringify(["blobonly", "content"])]
      );
      await postgresQuery(
        "INSERT INTO semantic_search_backfill_progress (connector_id, connector_instance_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at) VALUES ($1,$2,'backfillonly','fp','model',3,'cosine','2026-06-01T00:00:00Z')",
        [CONNECTOR_ID, INSTANCE]
      );
      await reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 1);
      const left = (await postgresQuery<{ n: string }>(
        "SELECT (SELECT COUNT(*) FROM semantic_search_blob WHERE connector_instance_id=$1) + (SELECT COUNT(*) FROM semantic_search_backfill_progress WHERE connector_instance_id=$1 AND stream='backfillonly') AS n",
        [INSTANCE]
      )).rows[0];
      assert.equal(Number(left?.n ?? 0), 0, "blob-only and backfill-only streams are enumerated and torn down");
      assert.equal(await marker(), null);
    }));

  test("[postgres] same-generation ingest after the checkpoint defers publish and stays dirty",
    withFixture(async () => {
      await ingestRecord(
        { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE },
        { data: { content: "old", id: "old:0" }, emitted_at: "2026-06-05T09:15:22Z", key: "old:0", stream: "items" }
      );
      __setPendingTeardownPauseHookForTest(async () => {
        __setPendingTeardownPauseHookForTest(null);
        await ingestRecord(
          { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE },
          { data: { content: "fresh", id: "fresh:0" }, emitted_at: "2026-06-05T09:16:22Z", key: "fresh:0", stream: "items" }
        );
      });
      await reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 1);
      assert.equal(await marker(), null, "teardown completes and clears the marker");
      const kept = (await postgresQuery<{ n: string }>(
        "SELECT COUNT(*) AS n FROM records WHERE connector_instance_id=$1 AND record_key='fresh:0'",
        [INSTANCE]
      )).rows[0];
      assert.equal(Number(kept?.n ?? 0), 1, "same-generation record written after the checkpoint survives");
      const dirty = (await postgresQuery<{ n: string }>(
        "SELECT COUNT(*) AS n FROM search_index_dirty WHERE connector_instance_id=$1 AND stream='items' AND dirty=1",
        [INSTANCE]
      )).rows[0];
      assert.equal(Number(dirty?.n ?? 0), 1, "deferred publish leaves the scope dirty so rebuild publishes it after the marker clears");
    }));

  test("[postgres] reconciler in the teardown gap cannot strand a surviving record out of search",
    withFixture(async () => {
      await ingestRecord(
        { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE },
        { data: { content: "old", id: "old:0" }, emitted_at: "2026-06-05T09:15:22Z", key: "old:0", stream: "items" }
      );
      // Maintenance interleaving: after the checkpoint (marker pending,
      // write gate released) a same-generation save lands and the periodic
      // dirty-scope reconciler runs before teardown finishes. It must not
      // consume the dirty revision, and teardown must not delete the
      // rebuilt rows without re-dirtying the scope.
      __setPendingTeardownPauseHookForTest(async () => {
        __setPendingTeardownPauseHookForTest(null);
        await ingestRecord(
          { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE },
          { data: { content: "fresh", id: "fresh:0" }, emitted_at: "2026-06-05T09:16:22Z", key: "fresh:0", stream: "items" }
        );
        const during = await reconcileConnectorSearchIndexScopes(CONNECTOR_ID);
        assert.equal(
          during.find((r) => r.stream === "items")?.outcome, "recontended",
          "reconciler selects the scope but must not consume its dirty revision while teardown is pending"
        );
      });
      await reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 1);
      assert.equal(await marker(), null, "teardown completes and clears the marker");
      const kept = (await postgresQuery<{ n: string }>(
        "SELECT COUNT(*) AS n FROM records WHERE connector_instance_id=$1 AND record_key='fresh:0'",
        [INSTANCE]
      )).rows[0];
      assert.equal(Number(kept?.n ?? 0), 1, "durable same-generation record survives teardown");
      const dirty = (await postgresQuery<{ n: string }>(
        "SELECT COUNT(*) AS n FROM search_index_dirty WHERE connector_instance_id=$1 AND stream='items' AND dirty=1",
        [INSTANCE]
      )).rows[0];
      assert.equal(Number(dirty?.n ?? 0), 1, "scope is dirty after teardown so search converges");
      await reconcileConnectorSearchIndexScopes(CONNECTOR_ID);
      const indexed = (await postgresQuery<{ n: string }>(
        "SELECT COUNT(*) AS n FROM lexical_search_index WHERE connector_instance_id=$1 AND stream='items' AND record_key='fresh:0'",
        [INSTANCE]
      )).rows[0];
      assert.equal(Number(indexed?.n ?? 0), 1, "one reconcile pass after teardown makes search return the surviving record");
    }));

  test("[postgres] teardown chunk holds its row lock against a second pool client",
    withFixture(async () => {
      await ingestRecord(
        { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE },
        { data: { content: "old", id: "old:0" }, emitted_at: "2026-06-05T09:15:22Z", key: "old:0", stream: "items" }
      );
      // The chunk hook is awaited inside the teardown's fenced
      // transaction after the FOR UPDATE fence re-read, so contending
      // from a second pool client here proves the chunk really holds
      // the row lock: SELECT ... FOR UPDATE NOWAIT must fail with
      // 55P03 (lock_not_available). Release is by event — the hook
      // returning after the attempt settles — never a timer. If a
      // later change drops the fence, the NOWAIT select succeeds and
      // this test fails.
      const chunks: Array<{ backend: string; stream: string }> = [];
      let lockError: (Error & { code?: string }) | null = null;
      __setPendingTeardownChunkHookForTest(async (chunk) => {
        chunks.push({ backend: chunk.backend, stream: chunk.stream });
        const second = await getPostgresPool().connect();
        try {
          await second.query(
            "SELECT connector_instance_id FROM connector_instances WHERE connector_instance_id = $1 FOR UPDATE NOWAIT",
            [INSTANCE]
          );
        } catch (error) {
          lockError = error as Error & { code?: string };
        } finally {
          second.release();
        }
      });
      const result = await reconcileInstanceRecordIdentity(CONNECTOR_ID, INSTANCE, 1);
      assert.equal(result.advanced, true);
      assert.deepEqual(chunks, [{ backend: "postgres", stream: "items" }], "hook ran once, inside the fenced chunk");
      assert.ok(lockError, "second client's FOR UPDATE NOWAIT must not succeed inside the fenced chunk");
      assert.equal(
        (lockError as Error & { code?: string }).code,
        "55P03",
        `expected lock_not_available (55P03), got: ${(lockError as Error).message}`
      );
      assert.equal(await marker(), null, "teardown still completes and clears the marker");
    }));
}
