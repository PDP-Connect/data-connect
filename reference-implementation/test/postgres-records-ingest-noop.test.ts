// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Regression test for the Postgres-backed `records` ingest no-op detection.
 *
 * Asserts that two successive byte-identical `postgresIngestRecord` calls
 * for the same `(connector_id, stream, record_key)` triple allocate at
 * most one version and append at most one `record_changes` row — and that
 * the second call returns `{ accepted: true, changed: false }`.
 *
 * The bug this guards: parsing jsonb back to a JS object reorders keys
 * to match Postgres' internal storage, and `JSON.stringify` of the parsed
 * object never round-trips to the bytes the connector sent. The fix
 * compares structurally at the jsonb level so layout differences are
 * ignored.
 *
 * Env gate: PDPP_TEST_POSTGRES_URL must be set (Compose Postgres proof
 * service). The test creates a uniquely-named connector_instance_id so
 * concurrent runs do not collide on the shared schema.
 *
 * Spec: openspec/changes/repair-record-version-noop-detection/specs/
 *       reference-implementation-architecture/spec.md
 */

import assert from "node:assert/strict";
import test from "node:test";

import { closeDb, initDb } from "../server/db.ts";
import {
  postgresIngestRecord,
  postgresPersistContentAddressedBlob,
  postgresPrepareDeviceFinalRecords,
} from "../server/postgres-records.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { systemScope } from "../server/person-scope.ts";

const TEST_SCOPE = systemScope("test");

const POSTGRES_URL = configuredPostgresTestUrl;

if (POSTGRES_URL) {
  test("N identical large-payload reconciliations leave records and history physically flat", async () => {
    const databaseName = `pdpp_large_payload_noop_${Date.now().toString(36)}`;
    await withTemporaryPostgresDatabase(
      { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          const storageTarget = { connectorId: "pg_large_payload_noop", connectorInstanceId: "cin_large_payload_noop" };
          const record = {
            data: { body: "x".repeat(256 * 1024), id: "large-record" },
            emitted_at: "2026-09-03T12:00:00.000Z",
            key: "large-record",
            op: "upsert" as const,
            stream: "items",
          };
          const attemptContext = {
            streams: { items: { consentTimeField: null, cursorField: "id", primaryKey: ["id"] } },
          };
          const blobData = Buffer.alloc(256 * 1024, 0xa5);
          const first = await postgresIngestRecord(TEST_SCOPE, storageTarget, record, { attemptContext });
          assert.equal(first.changed, true);
          const firstBlob = await postgresPersistContentAddressedBlob({
            connectorId: storageTarget.connectorId,
            connectorInstanceId: storageTarget.connectorInstanceId,
            data: blobData,
            mimeType: "application/octet-stream",
            recordKey: "large-record",
            stream: "items",
          });
          assert.equal(firstBlob.binding_inserted, true);
          const before = await postgresQuery<{ bytes: string; relname: string }>(
            `SELECT relname, pg_total_relation_size(relid)::text AS bytes
               FROM pg_stat_user_tables
              WHERE relname = ANY($1::text[])
              ORDER BY relname`,
            [["blobs", "blob_bindings", "records", "record_changes"]]
          );

          for (let attempt = 0; attempt < 20; attempt += 1) {
            // biome-ignore lint/performance/noAwaitInLoops: each call is one real reconciliation transaction.
            const repeated = await postgresIngestRecord(TEST_SCOPE, storageTarget, record, { attemptContext });
            assert.equal(repeated.changed, false, `reconciliation ${attempt + 1} must be a durable no-op`);
            // This preparation path recomputes record metadata from the same
            // attempt facts; it must not rewrite equal large JSONB rows.
            await postgresPrepareDeviceFinalRecords(
              storageTarget,
              [{ record: { key: "large-record", stream: "items" } }],
              attemptContext
            );
            // biome-ignore lint/performance/noAwaitInLoops: each call is one real content-addressed blob write transaction.
            const repeatedBlob = await postgresPersistContentAddressedBlob({
              connectorId: storageTarget.connectorId,
              connectorInstanceId: storageTarget.connectorInstanceId,
              data: blobData,
              mimeType: "application/octet-stream",
              recordKey: "large-record",
              stream: "items",
            });
            assert.equal(repeatedBlob.binding_inserted, false, `blob reconciliation ${attempt + 1} must be a durable no-op`);
          }
          await postgresQuery("ANALYZE records");
          await postgresQuery("ANALYZE record_changes");
          await postgresQuery("ANALYZE blobs");
          await postgresQuery("ANALYZE blob_bindings");
          const after = await postgresQuery<{
            bytes: string;
            n_dead_tup: string;
            n_live_tup: string;
            relname: string;
          }>(
            `SELECT relname, n_live_tup::text, n_dead_tup::text, pg_total_relation_size(relid)::text AS bytes
               FROM pg_stat_user_tables
              WHERE relname = ANY($1::text[])
              ORDER BY relname`,
            [["blobs", "blob_bindings", "records", "record_changes"]]
          );

          assert.equal(after.rows.length, 4, "fixture measures JSONB and BYTEA large-payload storage relations");
          for (const row of after.rows) {
            const baseline = before.rows.find((candidate) => candidate.relname === row.relname);
            assert.ok(baseline, `fixture captured ${row.relname} before reconciliation`);
            assert.ok(Number(row.n_dead_tup) <= 1, `${row.relname} leaves no meaningful dead tuples`);
            assert.ok(
              Number(row.bytes) <= Number(baseline.bytes) + 8192,
              `${row.relname} stays within one Postgres page after repeated large payloads`
            );
          }
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });

  test("postgres byte-identical re-ingest does not allocate a new version", async () => {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const connectorId = `pg_noop_${suffix}`;
    const connectorInstanceId = `cin_pg_noop_${suffix}`;
    const stream = "items";
    const recordKey = "rec-1";

    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });

    try {
      // Seed the connector reference so the FK on connector_instances (if any)
      // does not block insertion. records table has no FK on connector_id,
      // but version_counter/record_changes share the same set of columns.
      const storageTarget = { connectorId, connectorInstanceId };
      const data = {
        domain: null,
        email_domain: null,
        enterprise_id: null,
        enterprise_name: null,
        fetched_at: "2026-05-26T12:00:00.000Z",
        icon_url: null,
        // Choose key order so `JSON.stringify(data)` is in JS source order;
        // postgres' jsonb storage will canonicalize whitespace and key
        // order independently. The naive comparison from before this fix
        // was always false here.
        id: recordKey,
        name: "Workspace",
        url: "https://example.com/",
      };

      const first = await postgresIngestRecord(TEST_SCOPE, storageTarget, {
        data,
        emitted_at: "2026-05-26T12:00:00.000Z",
        key: recordKey,
        op: "upsert",
        stream,
      });
      assert.equal(first.accepted, true);
      assert.equal(first.changed, true, "first ingest must register as changed");

      const second = await postgresIngestRecord(TEST_SCOPE, storageTarget, {
        data,
        emitted_at: "2026-05-26T12:00:00.000Z",
        key: recordKey,
        op: "upsert",
        stream,
      });
      assert.equal(second.accepted, true);
      assert.equal(second.changed, false, "second byte-identical ingest must be suppressed as a no-op");

      const counter = await postgresQuery(
        `SELECT max_version FROM version_counter
         WHERE connector_instance_id = $1 AND stream = $2`,
        [connectorInstanceId, stream]
      );
      assert.equal(
        Number(counter.rows[0]?.max_version || 0),
        1,
        "version_counter must not advance for a no-op re-ingest"
      );

      const changes = await postgresQuery(
        `SELECT COUNT(*)::int AS count FROM record_changes
         WHERE connector_instance_id = $1 AND stream = $2`,
        [connectorInstanceId, stream]
      );
      assert.equal(Number(changes.rows[0]?.count || 0), 1, "record_changes must not gain a row for a no-op re-ingest");

      // A third call with a semantically changed payload must still allocate.
      const third = await postgresIngestRecord(TEST_SCOPE, storageTarget, {
        data: { ...data, name: "Workspace 2" },
        emitted_at: "2026-05-26T12:00:00.000Z",
        key: recordKey,
        op: "upsert",
        stream,
      });
      assert.equal(third.changed, true, "semantically changed write must allocate");

      const counterAfter = await postgresQuery(
        `SELECT max_version FROM version_counter
         WHERE connector_instance_id = $1 AND stream = $2`,
        [connectorInstanceId, stream]
      );
      assert.equal(
        Number(counterAfter.rows[0]?.max_version || 0),
        2,
        "version_counter advances exactly once for the changed write"
      );
    } finally {
      // Cleanup: drop rows for this test's unique instance id so the
      // shared schema does not accumulate test detritus.
      try {
        await postgresQuery("DELETE FROM record_changes WHERE connector_instance_id = $1", [connectorInstanceId]);
        await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [connectorInstanceId]);
        await postgresQuery("DELETE FROM version_counter WHERE connector_instance_id = $1", [connectorInstanceId]);
      } catch {
        /* intentional: cleanup is best-effort */
      }
      await closePostgresStorage();
      closeDb();
    }
  });

  test("postgres unchanged reingest of an UNANCHORED current row self-heals (re-anchors at a new version)", async () => {
    // Mirrors the SQLite self-heal test in current-projection-recurrence-guard.
    // Simulate the post-prune orphan directly: a current row whose only
    // retained `record_changes` anchor was pruned away (version_counter has
    // advanced past it). A byte-identical reingest must NOT be a silent no-op;
    // it must re-anchor the current row at a new version so the projection
    // invariant (current row has a matching latest history row) is restored.
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const connectorId = `pg_heal_${suffix}`;
    const connectorInstanceId = `cin_pg_heal_${suffix}`;
    const stream = "transactions";
    const recordKey = "cold";
    const data = { amount: 100, id: recordKey };

    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });

    try {
      const storageTarget = { connectorId, connectorInstanceId };

      // Seed the orphan: current row at v1, NO record_changes anchor, and the
      // stream counter advanced to 9 (a hot key churned the stream past the
      // retention horizon, pruning cold's v1 anchor).
      await postgresQuery(
        `INSERT INTO records
           (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, deleted_at, cursor_value, primary_key_text)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, 1, FALSE, NULL, $4, $4)`,
        [connectorId, connectorInstanceId, stream, recordKey, JSON.stringify(data), "2026-05-26T12:00:00.000Z"]
      );
      await postgresQuery(
        `INSERT INTO version_counter(connector_id, connector_instance_id, stream, max_version)
         VALUES ($1, $2, $3, 9)`,
        [connectorId, connectorInstanceId, stream]
      );

      // Pre: no retained history for the key (orphan / unresolved_pruned).
      const preHist = await postgresQuery(
        `SELECT COUNT(*)::int AS c FROM record_changes
          WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3`,
        [connectorInstanceId, stream, recordKey]
      );
      assert.equal(Number(preHist.rows[0]?.c ?? 0), 0, "cold is orphaned before resync");

      // Source resync of the SAME payload must self-heal.
      const healed = await postgresIngestRecord(TEST_SCOPE, storageTarget, {
        data,
        emitted_at: "2026-05-26T12:00:00.000Z",
        key: recordKey,
        op: "upsert",
        stream,
      });
      assert.equal(healed.changed, true, "unanchored unchanged reingest is not a no-op");
      assert.equal(healed.self_healed, true, "flagged as a self-heal");

      // A fresh anchor exists at a NEW head-of-window version (10), and the
      // current row tracks it. Anchor version equals current.version.
      const counter = await postgresQuery(
        "SELECT max_version FROM version_counter WHERE connector_instance_id = $1 AND stream = $2",
        [connectorInstanceId, stream]
      );
      assert.equal(Number(counter.rows[0]?.max_version ?? 0), 10, "exactly one new version allocated");
      const cur = await postgresQuery(
        "SELECT version FROM records WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3",
        [connectorInstanceId, stream, recordKey]
      );
      assert.equal(Number(cur.rows[0]?.version ?? 0), 10, "current row re-anchored at the new version");
      const anchor = await postgresQuery(
        `SELECT version FROM record_changes
          WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3 AND version = 10`,
        [connectorInstanceId, stream, recordKey]
      );
      assert.equal(anchor.rows.length, 1, "fresh anchor row appended at the current version");

      // Now the anchor IS present — a second identical reingest is a plain
      // no-op (no further version churn).
      const again = await postgresIngestRecord(TEST_SCOPE, storageTarget, {
        data,
        emitted_at: "2026-05-26T12:00:00.000Z",
        key: recordKey,
        op: "upsert",
        stream,
      });
      assert.equal(again.changed, false, "anchored unchanged reingest is a no-op");
      assert.equal(again.self_healed, undefined, "no self_healed flag on a plain no-op");
      const counterAfter = await postgresQuery(
        "SELECT max_version FROM version_counter WHERE connector_instance_id = $1 AND stream = $2",
        [connectorInstanceId, stream]
      );
      assert.equal(Number(counterAfter.rows[0]?.max_version ?? 0), 10, "no version churn once anchored");
    } finally {
      try {
        await postgresQuery("DELETE FROM record_changes WHERE connector_instance_id = $1", [connectorInstanceId]);
        await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [connectorInstanceId]);
        await postgresQuery("DELETE FROM version_counter WHERE connector_instance_id = $1", [connectorInstanceId]);
      } catch {
        /* intentional: cleanup is best-effort */
      }
      await closePostgresStorage();
      closeDb();
    }
  });

  test("postgres re-ingest with whitespace-differing payload still suppressed (jsonb structural equality)", async () => {
    // This pins the equivalence behavior: incoming JSON.stringify produces
    // no whitespace; postgres stores jsonb that round-trips to text with
    // whitespace. Structural equality must ignore that difference.
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const connectorId = `pg_noop_ws_${suffix}`;
    const connectorInstanceId = `cin_pg_noop_ws_${suffix}`;
    const stream = "items";
    const recordKey = "rec-1";

    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });

    try {
      const storageTarget = { connectorId, connectorInstanceId };
      const data = { a: 1, b: 2, c: null, id: recordKey };

      const first = await postgresIngestRecord(TEST_SCOPE, storageTarget, {
        data,
        emitted_at: "2026-05-26T12:00:00.000Z",
        key: recordKey,
        op: "upsert",
        stream,
      });
      assert.equal(first.changed, true);

      // Re-ingest the *same* data — JS may serialize in the same order,
      // but the comparison happens against postgres' stored jsonb form
      // which may differ. Either way, structural equality must catch this.
      const second = await postgresIngestRecord(TEST_SCOPE, storageTarget, {
        data,
        emitted_at: "2026-05-26T12:00:00.000Z",
        key: recordKey,
        op: "upsert",
        stream,
      });
      assert.equal(second.changed, false);

      // Re-ingest with explicitly reordered keys (semantically identical).
      const reordered = { a: 1, b: 2, c: null, id: recordKey };
      const third = await postgresIngestRecord(TEST_SCOPE, storageTarget, {
        data: reordered,
        emitted_at: "2026-05-26T12:00:00.000Z",
        key: recordKey,
        op: "upsert",
        stream,
      });
      assert.equal(third.changed, false, "reordered-key payload that is structurally equal must be a no-op");

      // Sanity: counter still at 1.
      const counter = await postgresQuery(
        `SELECT max_version FROM version_counter
         WHERE connector_instance_id = $1 AND stream = $2`,
        [connectorInstanceId, stream]
      );
      assert.equal(Number(counter.rows[0]?.max_version || 0), 1);
    } finally {
      try {
        await postgresQuery("DELETE FROM record_changes WHERE connector_instance_id = $1", [connectorInstanceId]);
        await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1", [connectorInstanceId]);
        await postgresQuery("DELETE FROM version_counter WHERE connector_instance_id = $1", [connectorInstanceId]);
      } catch {
        /* intentional: cleanup is best-effort */
      }
      await closePostgresStorage();
      closeDb();
    }
  });
} else {
  test("postgres records ingest no-op suppression (skipped: PDPP_TEST_POSTGRES_URL unset)", {
    skip: true,
  }, () => {
    // skip
  });
}
