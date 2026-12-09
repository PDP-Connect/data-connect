// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Two-person isolation proof for PersonScope-gated park and rearm.
//
// Gate: person B using B's scope must not park or rearm a scope that belongs
// to person A's connector instance. This test fails if the person-connection
// filter is removed from parkSearchIndexDirtyScope or rearmSearchIndexDirtyScope.

import assert from "node:assert/strict";
import test from "node:test";
import { exec, getOne } from "../lib/db.ts";
import { closeDb, initDb } from "../server/db.ts";
import { personScopeForConnectionOwner, systemScope } from "../server/person-scope.ts";
import {
  markSearchIndexDirtySqlite,
  parkSearchIndexDirtyScope,
  rearmSearchIndexDirtyScope,
} from "../server/stores/search-index-dirty-store.ts";

const NOW = "2026-12-08T00:00:00.000Z";
const CONNECTOR_ID = "tc-park";
const STREAM = "items";

function seedConnectorInstance(connectorInstanceId: string, ownerSubjectId: string): void {
  exec(
    { sql: "INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES(?, '{}', ?)" } as never,
    [CONNECTOR_ID, NOW]
  );
  exec(
    {
      sql: `INSERT INTO connector_instances(
              connector_instance_id, owner_subject_id, connector_id,
              display_name, source_kind, source_binding_key, source_binding_json,
              status, created_at, updated_at
            ) VALUES(?, ?, ?, 'Test', 'account', ?, '{}', 'active', ?, ?)`,
    } as never,
    [connectorInstanceId, ownerSubjectId, CONNECTOR_ID, connectorInstanceId, NOW, NOW]
  );
}

function rawRow(connectorInstanceId: string) {
  return getOne<{ dirty: number; operator_parked: number; revision: number }>(
    {
      sql: "SELECT dirty, operator_parked, revision FROM search_index_dirty WHERE connector_instance_id = ? AND stream = ?",
    } as never,
    [connectorInstanceId, STREAM]
  );
}

test("SQLite two-person isolation: B's parkSearchIndexDirtyScope does not park A's scope", async () => {
  initDb(":memory:");
  try {
    const cinA = "cin_park_isolation_a";
    const cinB = "cin_park_isolation_b";
    seedConnectorInstance(cinA, "sub:park-a");
    seedConnectorInstance(cinB, "sub:park-b");
    const scopeA = personScopeForConnectionOwner(systemScope("test"), "sub:park-a");
    const scopeB = personScopeForConnectionOwner(systemScope("test"), "sub:park-b");

    markSearchIndexDirtySqlite({ connectorInstanceId: cinA, connectorId: CONNECTOR_ID, stream: STREAM }, NOW);

    // B tries to park A's scope — must be a no-op
    assert.equal(await parkSearchIndexDirtyScope(scopeB, { connectorInstanceId: cinA, stream: STREAM }), false);
    assert.equal(rawRow(cinA)?.operator_parked, 0, "A's scope must remain unparked");

    // A can park own scope
    assert.equal(await parkSearchIndexDirtyScope(scopeA, { connectorInstanceId: cinA, stream: STREAM }), true);
    assert.equal(rawRow(cinA)?.operator_parked, 1);

    // B tries to rearm A's parked scope — must be a no-op
    assert.equal(await rearmSearchIndexDirtyScope(scopeB, { connectorInstanceId: cinA, stream: STREAM }), false);
    assert.equal(rawRow(cinA)?.operator_parked, 1, "A's scope must remain parked after B's rearm attempt");

    // A can rearm own scope
    assert.equal(await rearmSearchIndexDirtyScope(scopeA, { connectorInstanceId: cinA, stream: STREAM }), true);
    assert.equal(rawRow(cinA)?.operator_parked, 0);
    assert.equal(rawRow(cinA)?.dirty, 1);
  } finally {
    closeDb();
  }
});
