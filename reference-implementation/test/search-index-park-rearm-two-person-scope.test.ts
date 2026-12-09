// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two-person isolation for park and rearm on the search-index dirty row.
 *
 * Person A and person B share a connector type but have distinct connections.
 * Park and rearm must be confined to the requesting person's own connection:
 * person B using scopeFor("person_b") must not park or rearm person A's scope.
 *
 * Runs on both SQLite and PostgreSQL via eachBackend.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import {
  markSearchIndexDirtyPostgres,
  markSearchIndexDirtySqlite,
  parkSearchIndexDirtyScope,
  rearmSearchIndexDirtyScope,
} from "../server/stores/search-index-dirty-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const NOW = "2026-12-08T00:00:00.000Z";
const CONNECTOR_ID = "tc-park-rearm";
const STREAM = "items";

async function seedConnection(connectorInstanceId: string, ownerSubjectId: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      "INSERT INTO connectors(connector_id, manifest) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING",
      [CONNECTOR_ID, "{}"]
    );
    await postgresQuery(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES ($1, $2, $3, 'Test', 'active', 'account', $1, '{}'::jsonb, $4, $4, NULL)`,
      [connectorInstanceId, ownerSubjectId, CONNECTOR_ID, NOW]
    );
    return;
  }
  getDb()
    .prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)")
    .run(CONNECTOR_ID, NOW);
  getDb()
    .prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, 'Test', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(connectorInstanceId, ownerSubjectId, CONNECTOR_ID, connectorInstanceId, NOW, NOW);
}

async function markDirty(connectorInstanceId: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction(async (client) => {
      await markSearchIndexDirtyPostgres(client, { connectorInstanceId, connectorId: CONNECTOR_ID, stream: STREAM }, NOW);
    });
    return;
  }
  markSearchIndexDirtySqlite({ connectorInstanceId, connectorId: CONNECTOR_ID, stream: STREAM }, NOW);
}

async function readRow(
  connectorInstanceId: string
): Promise<{ dirty: number; operator_parked: number; revision: number } | null> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{
      dirty: number;
      operator_parked: number;
      revision: number;
    }>(
      "SELECT dirty, operator_parked, revision::int AS revision FROM search_index_dirty WHERE connector_instance_id = $1 AND stream = $2",
      [connectorInstanceId, STREAM]
    );
    return result.rows[0] ?? null;
  }
  return (
    (getDb()
      .prepare("SELECT dirty, operator_parked, revision FROM search_index_dirty WHERE connector_instance_id = ? AND stream = ?")
      .get(connectorInstanceId, STREAM) as { dirty: number; operator_parked: number; revision: number } | undefined) ?? null
  );
}

eachBackend("park: person B cannot park person A's dirty scope", async () => {
  await seedConnection("cin_park_a", "person_a");
  await seedConnection("cin_park_b", "person_b");
  const scopeA = scopeFor("person_a");
  const scopeB = scopeFor("person_b");

  await markDirty("cin_park_a");
  const before = await readRow("cin_park_a");
  assert.ok(before, "A's dirty row must exist");
  assert.equal(before.dirty, 1);
  assert.equal(before.operator_parked, 0);

  // B tries to park A's scope — must be a no-op
  assert.equal(
    await parkSearchIndexDirtyScope(scopeB, { connectorInstanceId: "cin_park_a", stream: STREAM }),
    false,
    "B must not park A's scope"
  );
  const afterRefusal = await readRow("cin_park_a");
  assert.equal(afterRefusal?.operator_parked, 0, "A's scope must remain unparked");
  assert.equal(afterRefusal?.revision, before.revision, "A's revision must not change after B's park refusal");

  // A can park own scope
  assert.equal(
    await parkSearchIndexDirtyScope(scopeA, { connectorInstanceId: "cin_park_a", stream: STREAM }),
    true,
    "A must park their own scope"
  );
  assert.equal((await readRow("cin_park_a"))?.operator_parked, 1);
});

eachBackend("rearm: person B cannot rearm person A's parked scope", async () => {
  await seedConnection("cin_rearm_a", "person_a");
  await seedConnection("cin_rearm_b", "person_b");
  const scopeA = scopeFor("person_a");
  const scopeB = scopeFor("person_b");

  await markDirty("cin_rearm_a");

  // Park A's scope via A's own scope
  assert.equal(
    await parkSearchIndexDirtyScope(scopeA, { connectorInstanceId: "cin_rearm_a", stream: STREAM }),
    true
  );
  const parked = await readRow("cin_rearm_a");
  assert.equal(parked?.operator_parked, 1);

  // B tries to rearm A's parked scope — must be a no-op
  assert.equal(
    await rearmSearchIndexDirtyScope(scopeB, { connectorInstanceId: "cin_rearm_a", stream: STREAM }),
    false,
    "B must not rearm A's scope"
  );
  const afterRefusal = await readRow("cin_rearm_a");
  assert.equal(afterRefusal?.operator_parked, 1, "A's scope must remain parked after B's rearm refusal");
  assert.equal(afterRefusal?.revision, parked?.revision, "A's revision must not change after B's rearm refusal");

  // A can rearm own scope
  assert.equal(
    await rearmSearchIndexDirtyScope(scopeA, { connectorInstanceId: "cin_rearm_a", stream: STREAM }),
    true,
    "A must rearm their own scope"
  );
  const rearmed = await readRow("cin_rearm_a");
  assert.equal(rearmed?.operator_parked, 0);
  assert.equal(rearmed?.dirty, 1);
});
