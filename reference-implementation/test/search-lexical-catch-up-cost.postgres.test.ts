// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Catch-up cost of the lexical search index on PostgreSQL; same scenarios as
// search-lexical-catch-up-cost.test.ts (test/helpers/lexical-catch-up-cost.ts).
// The first two fail until catching up costs the new records only.
//
// Run: PDPP_TEST_POSTGRES_URL=postgresql://... \
//   node --test --import tsx test/search-lexical-catch-up-cost.postgres.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { bootstrapPostgresSchema, closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import { markSearchIndexDirtyPostgres } from "../server/stores/search-index-dirty-store.ts";
import {
  defineLexicalCatchUpCostTests,
  ingestOne,
  CONNECTOR_ID,
  dirtyScope,
  INSTANCE_ID,
  lexicalPass,
  manifest,
  reconcileCounting,
} from "./helpers/lexical-catch-up-cost.ts";

// Index writes wait until a source was not saved to for a while. No test here is about that wait.
process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "1";

const POSTGRES_URL = configuredPostgresTestUrl;
let databaseCount = 0;

async function withStorage(body: () => Promise<void>): Promise<void> {
  databaseCount += 1;
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: POSTGRES_URL as string,
      databaseName: `pdpp_test_lexical_catch_up_${process.pid.toString(16).padStart(8, "0").slice(-8)}_${databaseCount}`,
    },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      configureSemanticBackend(null);
      try {
        await registerConnector(manifest());
        // The connection row carries the record-reset generation a stream reset advances.
        await postgresQuery(
          `INSERT INTO connector_instances(
             connector_instance_id, owner_subject_id, connector_id, display_name, status,
             source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
           ) VALUES($1, $2, $3, 'fixture', 'active', 'account', $1, '{}'::jsonb, $4, $4, NULL)`,
          [INSTANCE_ID, OWNER_AUTH_DEFAULT_SUBJECT_ID, CONNECTOR_ID, "2026-07-16T00:00:00.000Z"]
        );
        await body();
      } finally {
        __setLexicalBackfillPhaseHookForTest(null);
        configureSemanticBackend(null);
        await closePostgresStorage();
        closeDb();
      }
    }
  );
}

if (POSTGRES_URL) {
  test("PostgreSQL migration preserves pre-existing dirty debt", async () => {
    await withStorage(async () => {
      await ingestOne("old", "old");
      await postgresQuery("ALTER TABLE search_index_dirty DROP COLUMN needs_full_check");
      await bootstrapPostgresSchema();
      const result = await postgresQuery<{ needs_full_check: number }>("SELECT needs_full_check FROM search_index_dirty WHERE connector_instance_id = $1", [INSTANCE_ID]);
      assert.equal(result.rows[0]?.needs_full_check, 1);
    });
  });
  defineLexicalCatchUpCostTests({
    markFullCheck: async () => {
      await markSearchIndexDirtyPostgres(getPostgresPool(), { connectorId: CONNECTOR_ID, connectorInstanceId: INSTANCE_ID, stream: "items" }, new Date().toISOString(), true);
    },
    hitsFor: async (recordKeys) =>
      Number(
        (
          await postgresQuery<{ n: string }>(
            "SELECT COUNT(DISTINCT record_key)::text AS n FROM lexical_search_index WHERE connector_instance_id = $1 AND record_key = ANY($2)",
            [INSTANCE_ID, recordKeys]
          )
        ).rows[0]?.n
      ),
    indexDump: async () =>
      (
        await postgresQuery<{ field: string; record_key: string; value: string }>(
          "SELECT record_key, field, value FROM lexical_search_index WHERE connector_instance_id = $1",
          [INSTANCE_ID]
        )
      ).rows
        .map((row) => `${row.record_key}|${row.field}|${row.value}`)
        .sort(),
    indexedFieldCounts: async () =>
      Object.fromEntries(
        (
          await postgresQuery<{ field: string; n: string }>(
            "SELECT field, COUNT(*)::text AS n FROM lexical_search_index WHERE connector_instance_id = $1 GROUP BY field",
            [INSTANCE_ID]
          )
        ).rows.map((row) => [row.field, Number(row.n)])
      ),
    indexedRows: async () =>
      Number(
        (
          await postgresQuery<{ n: string }>(
            "SELECT COUNT(*)::text AS n FROM lexical_search_index WHERE connector_instance_id = $1",
            [INSTANCE_ID]
          )
        ).rows[0]?.n
      ),
    indexedText: async (recordKey) =>
      (
        await postgresQuery<{ value: string }>(
          "SELECT value FROM lexical_search_index WHERE connector_instance_id = $1 AND record_key = $2 ORDER BY field",
          [INSTANCE_ID, recordKey]
        )
      ).rows.map((row) => row.value),
    removeRecordsWithoutTombstone: async (throughVersion) => {
      await postgresQuery("DELETE FROM records WHERE connector_instance_id = $1 AND stream = 'items' AND version <= $2", [
        INSTANCE_ID,
        throughVersion,
      ]);
    },
    renameIndexedKey: async (from, to) => {
      await postgresQuery("UPDATE lexical_search_index SET record_key = $3 WHERE connector_instance_id = $1 AND record_key = $2", [
        INSTANCE_ID,
        from,
        to,
      ]);
    },
    savedPosition: async () => {
      const row = (
        await postgresQuery<{ position: string | null }>(
          "SELECT indexed_through_version::text AS position FROM lexical_search_meta WHERE connector_instance_id = $1 AND stream = 'items'",
          [INSTANCE_ID]
        )
      ).rows[0];
      return row?.position === null || row?.position === undefined ? null : Number(row.position);
    },
    setSavedPosition: async (position) => {
      await postgresQuery("UPDATE lexical_search_meta SET indexed_through_version = $2 WHERE connector_instance_id = $1", [
        INSTANCE_ID,
        position,
      ]);
    },
    tieVersions: async (afterVersion, version) => {
      await postgresQuery("UPDATE records SET version = $3 WHERE connector_instance_id = $1 AND stream = 'items' AND version > $2", [
        INSTANCE_ID,
        afterVersion,
        version,
      ]);
    },
    withStorage,
  });

  // Writers on one stream take the stream's version counter row lock until they
  // commit, so numbers commit in order; page writes wait behind an in-flight writer's
  // connector-instance lock. Either way a catch-up never saves a position past a
  // write that has not committed. Interleave passes with two writers many times.
  test("catch-up passes running while two writers commit skip no record", { concurrency: false, timeout: 240_000 }, async () => {
    await withStorage(async () => {
      const rounds = 8;
      const keys: string[] = [];
      for (let round = 0; round < rounds; round += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: each round starts from a dirty scope the previous round left.
        await ingestOne(`s${round}`, `seed ${round}`);
        // biome-ignore lint/performance/noAwaitInLoops: rounds are sequential by construction.
        await Promise.all([ingestOne(`a${round}`, `writer a ${round}`), ingestOne(`b${round}`, `writer b ${round}`), reconcileCounting()]);
        keys.push(`s${round}`, `a${round}`, `b${round}`);
      }
      await ingestOne("z", "last");
      keys.push("z");
      assert.equal((await reconcileCounting()).outcome, "converged");
      // A scope the last pass found already clean is cleared; any scope still dirty gets a final pass.
      const missing: string[] = [];
      for (const key of keys) {
        // biome-ignore lint/performance/noAwaitInLoops: one small query per key.
        if ((await textFor(key)) !== 1) {
          missing.push(key);
        }
      }
      assert.deepEqual(missing, [], "every committed record is indexed after the final pass");
    });
  });

  // The ordering proof. The test plays writer A: it takes the next stream version with the
  // statement ingest uses (postgres-records.ts allocateNextVersion; the version_counter
  // upsert) and holds its transaction open. Real ingest B on the same stream must wait
  // on the version_counter row, so B cannot commit a higher version before A commits.
  // Hence a pass run now sees neither write and saves no position past the last
  // committed version, and once A and B commit, the next pass indexes both.
  test("an uncommitted lower version holds back later writers and the saved position", { concurrency: false, timeout: 60_000 }, async () => {
    await withStorage(async () => {
      await ingestOne("s0", "seed 0");
      await ingestOne("s1", "seed 1");
      assert.equal((await reconcileCounting()).outcome, "converged");
      const committed = await savedPosition();
      assert.equal(committed, 2, "both seed versions are indexed and saved");

      // B waits on A's row inside a lock_timeout of PDPP_INGEST_LOCK_WAIT_MS (default 2s); let it outlive the pass.
      const previousLockWait = process.env.PDPP_INGEST_LOCK_WAIT_MS;
      process.env.PDPP_INGEST_LOCK_WAIT_MS = "30000";
      const a = await getPostgresPool().connect();
      let aOpen = true;
      try {
        await a.query("BEGIN");
        const allocated = Number(
          (
            await a.query<{ max_version: string }>(
              `INSERT INTO version_counter (connector_id, connector_instance_id, stream, max_version)
               VALUES (
                 $1, $2, $3,
                 GREATEST(
                   1,
                   COALESCE((SELECT MAX(version) FROM record_changes
                              WHERE connector_instance_id = $2 AND stream = $3), 0) + 1,
                   COALESCE((SELECT MAX(version) FROM records
                              WHERE connector_instance_id = $2 AND stream = $3), 0) + 1
                 )
               )
               ON CONFLICT (connector_instance_id, stream) DO UPDATE
                 SET max_version = GREATEST(
                       version_counter.max_version,
                       COALESCE((SELECT MAX(version) FROM record_changes
                                  WHERE connector_instance_id = version_counter.connector_instance_id
                                    AND stream = version_counter.stream), 0),
                       COALESCE((SELECT MAX(version) FROM records
                                  WHERE connector_instance_id = version_counter.connector_instance_id
                                    AND stream = version_counter.stream), 0)
                     ) + 1
               RETURNING max_version`,
              [CONNECTOR_ID, INSTANCE_ID, "items"]
            )
          ).rows[0]?.max_version
        );
        assert.equal(allocated, committed + 1, "A holds the next version");

        let bDone = false;
        const b = ingestOne("b", "writer b").then(() => {
          bDone = true;
        });
        await waitUntilBlockedOnVersionCounter();
        assert.equal(bDone, false, "B waits on the version counter row A holds");

        const during = await indexPass();
        assert.equal(during, 0, "the pass reads nothing: neither write is committed");
        assert.equal(await savedPosition(), committed, "the pass saves no position past the last committed version");
        assert.equal(await indexRowCount(), 2);
        assert.equal(bDone, false, "B still waits");

        const emittedAt = "2026-07-16T00:00:00.000Z";
        const recordJson = JSON.stringify({ id: "a", subject: "writer a" });
        await a.query(
          `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, primary_key_text)
           VALUES ($1, $2, 'items', 'a', $3::jsonb, $4, $5, FALSE, 'a')`,
          [CONNECTOR_ID, INSTANCE_ID, recordJson, emittedAt, allocated]
        );
        await a.query(
          `INSERT INTO record_changes (connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at, deleted)
           VALUES ($1, $2, 'items', 'a', $3, $4::jsonb, $5, FALSE)`,
          [CONNECTOR_ID, INSTANCE_ID, allocated, recordJson, emittedAt]
        );
        await a.query("COMMIT");
        aOpen = false;
        await b;
        assert.equal(await maxRecordVersion(), allocated + 1, "B committed after A, with the next version");

        const afterScope = await dirtyScope();
        const after = await reconcileCounting(undefined, afterScope);
        assert.equal(after.outcome, "converged");
        assert.equal(after.pages, 1);
        assert.equal(await savedPosition(), allocated + 1);
        assert.equal(await textFor("a"), 1);
        assert.equal(await textFor("b"), 1);
      } finally {
        if (previousLockWait === undefined) {
          delete process.env.PDPP_INGEST_LOCK_WAIT_MS;
        } else {
          process.env.PDPP_INGEST_LOCK_WAIT_MS = previousLockWait;
        }
        if (aOpen) {
          await a.query("ROLLBACK");
        }
        a.release();
      }
    });
  });
}

/** Wait until some backend is waiting on a lock inside the version counter statement; fail after a bounded time. */
async function waitUntilBlockedOnVersionCounter(): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await postgresQuery<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%version_counter%'`
    );
    if (Number(rows[0]?.n) > 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error("writer B never started waiting on the version counter row writer A holds");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * One lexical index pass in repair mode, the function reconcile runs before it clears the dirty flag,
 * without that final clear (which waits for the instance lock a blocked writer holds). Returns pages read.
 */
async function indexPass(): Promise<number> {
  return (await lexicalPass({ repair: true })).pages;
}

async function savedPosition(): Promise<number> {
  return Number(
    (
      await postgresQuery<{ position: string }>(
        "SELECT indexed_through_version::text AS position FROM lexical_search_meta WHERE connector_instance_id = $1 AND stream = 'items'",
        [INSTANCE_ID]
      )
    ).rows[0]?.position
  );
}

async function indexRowCount(): Promise<number> {
  return Number(
    (
      await postgresQuery<{ n: string }>(
        "SELECT COUNT(*)::text AS n FROM lexical_search_index WHERE connector_instance_id = $1",
        [INSTANCE_ID]
      )
    ).rows[0]?.n
  );
}

async function maxRecordVersion(): Promise<number> {
  return Number(
    (
      await postgresQuery<{ v: string }>(
        "SELECT MAX(version)::text AS v FROM records WHERE connector_instance_id = $1 AND stream = 'items'",
        [INSTANCE_ID]
      )
    ).rows[0]?.v
  );
}

async function textFor(recordKey: string): Promise<number> {
  return Number(
    (
      await postgresQuery<{ n: string }>(
        "SELECT COUNT(*)::text AS n FROM lexical_search_index WHERE connector_instance_id = $1 AND record_key = $2",
        [INSTANCE_ID, recordKey]
      )
    ).rows[0]?.n
  );
}
