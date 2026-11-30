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
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import {
  defineLexicalCatchUpCostTests,
  ingestOne,
  INSTANCE_ID,
  manifest,
  reconcileCounting,
} from "./helpers/lexical-catch-up-cost.ts";

const POSTGRES_URL = process.env.PDPP_TEST_POSTGRES_URL;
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
  defineLexicalCatchUpCostTests({
    hitsFor: async (recordKeys) =>
      Number(
        (
          await postgresQuery<{ n: string }>(
            "SELECT COUNT(DISTINCT record_key)::text AS n FROM lexical_search_index WHERE connector_instance_id = $1 AND record_key = ANY($2)",
            [INSTANCE_ID, recordKeys]
          )
        ).rows[0]?.n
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
    setSavedPosition: async (position) => {
      await postgresQuery("UPDATE lexical_search_meta SET indexed_through_version = $2 WHERE connector_instance_id = $1", [
        INSTANCE_ID,
        position,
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
