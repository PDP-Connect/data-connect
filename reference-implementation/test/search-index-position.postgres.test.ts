// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// PostgreSQL side of search-index-position.test.ts.

import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  postgresQuery,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import { configureSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { markSearchIndexDirtyPostgres } from "../server/stores/search-index-dirty-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { type PositionEntry, type PositionStore, walkSearchIndexPosition } from "./helpers/search-index-position-walk.ts";

const POSTGRES_URL = configuredPostgresTestUrl;

const store: PositionStore = {
  entries: async (instance) =>
    (
      await postgresQuery<PositionEntry>(
        "SELECT scope_key, record_key, input_identity FROM semantic_search_blob WHERE connector_instance_id = $1",
        [instance]
      )
    ).rows,
  mark: (key, full) =>
    withPostgresTransaction(async (client) => {
      await markSearchIndexDirtyPostgres(client, key, new Date().toISOString(), full);
    }),
};

if (POSTGRES_URL) {
  test("generated orders of steps leave the entries of a fresh rebuild (postgres)", {
    concurrency: false,
    timeout: 120_000,
  }, async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: POSTGRES_URL,
        databaseName: `pdpp_search_position_${process.pid.toString(16)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        configureSemanticBackend(makeStubBackend({ dimensions: 8 }));
        try {
          for (let seed = 1; seed <= 60; seed += 1) {
            // biome-ignore lint/performance/noAwaitInLoops: the walks share one database.
            await walkSearchIndexPosition(seed, store);
          }
        } finally {
          configureSemanticBackend(null);
          closeDb();
        }
      }
    );
  });
}
