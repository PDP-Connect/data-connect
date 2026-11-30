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
import { closePostgresStorage, initPostgresStorage, withPostgresTransaction } from "../server/postgres-storage.ts";
import {
  listDirtySearchIndexScopes,
  markSearchIndexDirtyPostgres,
  parkSearchIndexDirtyScope,
  rearmSearchIndexDirtyScope,
} from "../server/stores/search-index-dirty-store.ts";

const POSTGRES_URL = process.env.PDPP_TEST_POSTGRES_URL;

if (POSTGRES_URL) {
  test("the dirty-scope list skips operator-parked scopes and lists them again once re-armed", async () => {
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    try {
      const connectorId = "parked-list-connector";
      const kept = { connectorInstanceId: "cin_parked_list_kept", stream: "items" };
      const parked = { connectorInstanceId: "cin_parked_list_parked", stream: "items" };
      await withPostgresTransaction(async (client) => {
        await markSearchIndexDirtyPostgres(client, { ...kept, connectorId }, new Date().toISOString());
        await markSearchIndexDirtyPostgres(client, { ...parked, connectorId }, new Date().toISOString());
      });
      assert.equal(await parkSearchIndexDirtyScope(parked), true);

      const listed = await listDirtySearchIndexScopes(10, { connectorId });
      assert.deepEqual(
        listed.map((scope) => scope.connectorInstanceId),
        [kept.connectorInstanceId]
      );

      assert.equal(await rearmSearchIndexDirtyScope(parked), true);
      const relisted = await listDirtySearchIndexScopes(10, { connectorId });
      assert.deepEqual(relisted.map((scope) => scope.connectorInstanceId).sort(), [
        kept.connectorInstanceId,
        parked.connectorInstanceId,
      ]);
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  });
}
