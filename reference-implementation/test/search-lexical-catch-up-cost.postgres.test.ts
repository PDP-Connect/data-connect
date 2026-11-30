// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Catch-up cost of the lexical search index on PostgreSQL; same scenarios as
// search-lexical-catch-up-cost.test.ts (test/helpers/lexical-catch-up-cost.ts).
// The first two fail until catching up costs the new records only.
//
// Run: PDPP_TEST_POSTGRES_URL=postgresql://... \
//   node --test --import tsx test/search-lexical-catch-up-cost.postgres.test.ts

import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { __setLexicalBackfillPhaseHookForTest } from "../server/search.ts";
import { configureSemanticBackend } from "../server/search-semantic.ts";
import { defineLexicalCatchUpCostTests, INSTANCE_ID, manifest } from "./helpers/lexical-catch-up-cost.ts";

const POSTGRES_URL = process.env.PDPP_TEST_POSTGRES_URL;
let databaseCount = 0;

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
    withStorage: async (body) => {
      databaseCount += 1;
      await withTemporaryPostgresDatabase(
        {
          closeConnections: closePostgresStorage,
          connectionString: POSTGRES_URL,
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
    },
  });
}
