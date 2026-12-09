// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Real-Postgres regression: the dirty-scope list a reconcile round works from
// skips scopes an operator parked, and lists them again once re-armed.
//
// Run: PDPP_TEST_POSTGRES_URL=postgresql://... \
//   node --test --import tsx test/search-index-dirty-parked-list.postgres.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { personScopeForConnectionOwner, systemScope } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, withPostgresTransaction } from "../server/postgres-storage.ts";
import {
  listDirtySearchIndexScopes,
  markSearchIndexDirtyPostgres,
  parkSearchIndexDirtyScope,
  rearmSearchIndexDirtyScope,
} from "../server/stores/search-index-dirty-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
// No connector_instances rows; person filter passes vacuously.
const testScope = personScopeForConnectionOwner(systemScope("test"), "owner:test");

if (POSTGRES_URL) {
  test("the dirty-scope list skips operator-parked scopes and lists them again once re-armed", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: POSTGRES_URL,
        databaseName: `pdpp_test_parked_list_${process.pid.toString(16).padStart(8, "0").slice(-8)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          const connectorId = "parked-list-connector";
          const kept = { connectorInstanceId: "cin_parked_list_kept", stream: "items" };
          const parked = { connectorInstanceId: "cin_parked_list_parked", stream: "items" };
          await withPostgresTransaction(async (client) => {
            await markSearchIndexDirtyPostgres(client, { ...kept, connectorId }, new Date().toISOString());
            await markSearchIndexDirtyPostgres(client, { ...parked, connectorId }, new Date().toISOString());
          });
          assert.equal(await parkSearchIndexDirtyScope(testScope, parked), true);

          const listed = await listDirtySearchIndexScopes(10, { connectorId });
          assert.deepEqual(
            listed.map((scope) => scope.connectorInstanceId),
            [kept.connectorInstanceId]
          );

          assert.equal(await rearmSearchIndexDirtyScope(testScope, parked), true);
          const relisted = await listDirtySearchIndexScopes(10, { connectorId });
          assert.deepEqual(relisted.map((scope) => scope.connectorInstanceId).sort(), [
            kept.connectorInstanceId,
            parked.connectorInstanceId,
          ]);
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
}
