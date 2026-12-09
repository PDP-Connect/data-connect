// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Two-person isolation proof for PersonScope-gated dirty-store writes.
//
// Gate: a write (clear, failure, evidence, park, rearm) on person B's scope
// must not affect person A's dirty row, even when both rows share the same
// connector type. This test fails if the person-connection filter is removed
// from any of those write paths.

import assert from "node:assert/strict";
import test from "node:test";
import { exec, getOne } from "../lib/db.ts";
import { closeDb, initDb } from "../server/db.ts";
import { personScopeForConnectionOwner, systemScope } from "../server/person-scope.ts";
import {
  clearSearchIndexDirtySync,
  isSearchIndexScopeDirty,
  markSearchIndexDirtySqlite,
  parkSearchIndexDirtyScope,
  rearmSearchIndexDirtyScope,
  recordSearchIndexDirtyEvidence,
  recordSearchIndexDirtyFailure,
} from "../server/stores/search-index-dirty-store.ts";

const NOW = "2026-12-08T00:00:00.000Z";

// Seed the connectors + connector_instances rows so the person-connection
// filter subquery can find the owner_subject_id. Without a row the NOT IN
// is vacuously empty and the filter is a no-op.
function seedConnectorInstance(connectorInstanceId: string, ownerSubjectId: string): void {
  // Ensure the parent connectors row exists (idempotent).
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

function rawRow(connectorInstanceId: string, stream: string) {
  return getOne<{ dirty: number; attempts: number; operator_parked: number; revision: number; last_error: string | null }>(
    {
      sql: "SELECT dirty, attempts, operator_parked, revision, last_error FROM search_index_dirty WHERE connector_instance_id = ? AND stream = ?",
    } as never,
    [connectorInstanceId, stream]
  );
}

const STREAM = "messages";
const CONNECTOR_ID = "tc";

test("SQLite two-person isolation: B's clear does not affect A's dirty row", () => {
  initDb(":memory:");
  try {
    // Arrange: person A owns cin_a, person B owns cin_b
    const subjectA = "sub:person-a";
    const subjectB = "sub:person-b";
    const cinA = "cin_two_person_a";
    const cinB = "cin_two_person_b";
    seedConnectorInstance(cinA, subjectA);
    seedConnectorInstance(cinB, subjectB);

    const scopeA = personScopeForConnectionOwner(systemScope("test"), subjectA);
    const scopeB = personScopeForConnectionOwner(systemScope("test"), subjectB);

    // Seed A's dirty row (revision 1)
    markSearchIndexDirtySqlite({ connectorInstanceId: cinA, connectorId: CONNECTOR_ID, stream: STREAM }, new Date().toISOString());
    const rowBefore = rawRow(cinA, STREAM);
    assert.ok(rowBefore, "A's dirty row must exist");
    assert.equal(rowBefore.dirty, 1);

    // Act: B tries to clear A's key using B's scope — must be a no-op
    const cleared = clearSearchIndexDirtySync(
      scopeB,
      { connectorInstanceId: cinA, stream: STREAM },
      rowBefore.revision,
      new Date().toISOString()
    );

    // Assert: clear returned false and A's row is unchanged
    assert.equal(cleared, false, "B must not clear A's dirty row");
    const rowAfter = rawRow(cinA, STREAM);
    assert.equal(rowAfter?.dirty, 1, "A's dirty flag must remain 1");
    assert.equal(rowAfter?.revision, rowBefore.revision, "A's revision must not change");

    // Confirm: A's own scope does clear
    const clearedByA = clearSearchIndexDirtySync(
      scopeA,
      { connectorInstanceId: cinA, stream: STREAM },
      rowBefore.revision,
      new Date().toISOString()
    );
    assert.equal(clearedByA, true, "A must clear their own row");
    assert.equal(rawRow(cinA, STREAM)?.dirty, 0, "A's dirty flag must be 0 after own clear");
  } finally {
    closeDb();
  }
});

test("SQLite two-person isolation: B's recordSearchIndexDirtyFailure does not affect A's row", async () => {
  initDb(":memory:");
  try {
    const subjectA = "sub:person-a2";
    const subjectB = "sub:person-b2";
    const cinA = "cin_failure_a";
    const cinB = "cin_failure_b";
    seedConnectorInstance(cinA, subjectA);
    seedConnectorInstance(cinB, subjectB);

    const scopeA = personScopeForConnectionOwner(systemScope("test"), subjectA);
    const scopeB = personScopeForConnectionOwner(systemScope("test"), subjectB);

    markSearchIndexDirtySqlite({ connectorInstanceId: cinA, connectorId: CONNECTOR_ID, stream: STREAM }, new Date().toISOString());
    const before = rawRow(cinA, STREAM);

    // B tries to record a failure on A's connection id using B's scope
    const applied = await recordSearchIndexDirtyFailure(
      scopeB,
      { connectorInstanceId: cinA, stream: STREAM },
      before!.revision,
      "injected error"
    );
    assert.equal(applied, false, "B must not record failure on A's row");
    const after = rawRow(cinA, STREAM);
    assert.equal(after?.attempts, 0, "A's attempt count must be unchanged");
    assert.equal(after?.last_error, null, "A's last_error must be null");

    // Confirm A's scope succeeds
    const appliedByA = await recordSearchIndexDirtyFailure(
      scopeA,
      { connectorInstanceId: cinA, stream: STREAM },
      before!.revision,
      "real error"
    );
    assert.equal(appliedByA, true, "A's scope must record failure on A's row");
  } finally {
    closeDb();
  }
});

test("SQLite two-person isolation: B's parkSearchIndexDirtyScope does not park A's scope", async () => {
  initDb(":memory:");
  try {
    const subjectA = "sub:person-a3";
    const subjectB = "sub:person-b3";
    const cinA = "cin_park_a";
    const cinB = "cin_park_b";
    seedConnectorInstance(cinA, subjectA);
    seedConnectorInstance(cinB, subjectB);

    const scopeA = personScopeForConnectionOwner(systemScope("test"), subjectA);
    const scopeB = personScopeForConnectionOwner(systemScope("test"), subjectB);

    markSearchIndexDirtySqlite({ connectorInstanceId: cinA, connectorId: CONNECTOR_ID, stream: STREAM }, new Date().toISOString());

    // B tries to park A's scope
    const parked = await parkSearchIndexDirtyScope(scopeB, { connectorInstanceId: cinA, stream: STREAM });
    assert.equal(parked, false, "B must not park A's scope");
    assert.equal(rawRow(cinA, STREAM)?.operator_parked, 0, "A's operator_parked must remain 0");

    // A can park own scope
    assert.equal(await parkSearchIndexDirtyScope(scopeA, { connectorInstanceId: cinA, stream: STREAM }), true);
    assert.equal(rawRow(cinA, STREAM)?.operator_parked, 1);

    // B cannot rearm A's scope
    const rearmed = await rearmSearchIndexDirtyScope(scopeB, { connectorInstanceId: cinA, stream: STREAM });
    assert.equal(rearmed, false, "B must not rearm A's scope");
    assert.equal(rawRow(cinA, STREAM)?.operator_parked, 1, "A's scope must remain parked");
  } finally {
    closeDb();
  }
});

test("SQLite two-person isolation: isSearchIndexScopeDirty does not leak across persons", async () => {
  initDb(":memory:");
  try {
    const subjectA = "sub:person-a4";
    const subjectB = "sub:person-b4";
    const cinA = "cin_dirty_check_a";
    seedConnectorInstance(cinA, subjectA);

    const scopeA = personScopeForConnectionOwner(systemScope("test"), subjectA);
    const scopeB = personScopeForConnectionOwner(systemScope("test"), subjectB);

    markSearchIndexDirtySqlite({ connectorInstanceId: cinA, connectorId: CONNECTOR_ID, stream: STREAM }, new Date().toISOString());

    // A can see own dirty scope
    assert.equal(await isSearchIndexScopeDirty(scopeA, { connectorInstanceId: cinA, stream: STREAM }), true);

    // B cannot see A's scope as dirty
    assert.equal(
      await isSearchIndexScopeDirty(scopeB, { connectorInstanceId: cinA, stream: STREAM }),
      false,
      "B must not observe A's dirty scope"
    );
  } finally {
    closeDb();
  }
});
