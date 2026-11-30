// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which connectors have search work the sweep will not pick up soon: parked,
 * a legacy delay whose parked flag is NULL, or failing repeatedly. A scope
 * that failed once and is about to retry is not blocked.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  listBlockedSearchIndexConnectorIds,
  markSearchIndexDirtyPostgres,
  markSearchIndexDirtySqlite,
  parkSearchIndexDirtyScope,
  recordSearchIndexDirtyFailure,
  SEARCH_INDEX_BLOCKED_AFTER_FAILURES,
} from "../server/stores/search-index-dirty-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";

const TEST_POSTGRES_URL = dedicatedPostgresTestUrl(process.env.PDPP_TEST_POSTGRES_URL);
const POSTGRES_SKIP = TEST_POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL is not set";
const MARKED_AT = "2026-11-29T10:00:00.000Z";

async function assertBlockedConnectors(mark: (connector: string, instance: string) => Promise<void>, nullPark: (instance: string) => Promise<void>): Promise<void> {
  await mark("healthy", "cin_healthy");
  await mark("failed_once", "cin_failed_once");
  await recordSearchIndexDirtyFailure({ connectorInstanceId: "cin_failed_once", stream: "items" }, 1, "boom");
  await mark("failing", "cin_failing");
  for (let i = 0; i < SEARCH_INDEX_BLOCKED_AFTER_FAILURES; i++) {
    await recordSearchIndexDirtyFailure({ connectorInstanceId: "cin_failing", stream: "items" }, 1, "boom");
  }
  await mark("parked", "cin_parked");
  await parkSearchIndexDirtyScope({ connectorInstanceId: "cin_parked", stream: "items" });
  await mark("legacy", "cin_legacy");
  await nullPark("cin_legacy");

  assert.deepEqual(await listBlockedSearchIndexConnectorIds(), ["failing", "legacy", "parked"]);
}

test("blocked connectors: failing repeatedly, parked, and legacy NULL-parked (SQLite)", async () => {
  initDb(":memory:");
  try {
    await assertBlockedConnectors(
      (connectorId, connectorInstanceId) => {
        markSearchIndexDirtySqlite({ connectorId, connectorInstanceId, stream: "items" }, MARKED_AT);
        return Promise.resolve();
      },
      (instance) => {
        getDb().prepare("UPDATE search_index_dirty SET operator_parked = NULL WHERE connector_instance_id = ?").run(instance);
        return Promise.resolve();
      }
    );
  } finally {
    closeDb();
  }
});

test("blocked connectors: failing repeatedly, parked, and legacy NULL-parked (PostgreSQL)", { skip: POSTGRES_SKIP }, async () => {
  assert.ok(TEST_POSTGRES_URL);
  const databaseName = `pdpp_test_blocked_connectors_${randomBytes(4).toString("hex")}_1`;
  await withTemporaryPostgresDatabase({ connectionString: TEST_POSTGRES_URL, databaseName }, async (databaseUrl) => {
    initDb(":memory:");
    try {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await assertBlockedConnectors(
        (connectorId, connectorInstanceId) =>
          markSearchIndexDirtyPostgres(
            { query: (sql, params) => postgresQuery(sql, params) },
            { connectorId, connectorInstanceId, stream: "items" },
            MARKED_AT
          ),
        async (instance) => {
          await postgresQuery("UPDATE search_index_dirty SET operator_parked = NULL WHERE connector_instance_id = $1", [instance]);
        }
      );
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
});
