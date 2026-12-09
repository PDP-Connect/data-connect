// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  claimManualImportSet,
  getManualImportSetForRunFor,
  getMostRecentlyImportedSet,
  markManualImportSetReady,
  prepareManualImportRun,
} from "../server/stores/manual-import-set-store.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const CONNECTOR_ID = "test-connector";
const OWNER_A = "person_a";
const OWNER_B = "person_b";
const NOW = "2999-01-01T00:00:00.000Z";

async function seedConnector(): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `INSERT INTO connectors (connector_id, manifest, created_at) VALUES ($1, '{}', $2) ON CONFLICT DO NOTHING`,
      [CONNECTOR_ID, NOW],
    );
  } else {
    getDb().prepare(
      `INSERT OR IGNORE INTO connectors (connector_id, manifest, created_at) VALUES (?, '{}', ?)`,
    ).run(CONNECTOR_ID, NOW);
  }
}

async function seedConnection(connId: string, ownerSubjectId: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `INSERT INTO connector_instances
        (connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
       VALUES ($1, $2, $3, 'test', 'manual', $4, $5, $5)
       ON CONFLICT DO NOTHING`,
      [connId, ownerSubjectId, CONNECTOR_ID, `binding-${connId}`, NOW],
    );
  } else {
    getDb().prepare(
      `INSERT OR IGNORE INTO connector_instances
        (connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
       VALUES (?, ?, ?, 'test', 'manual', ?, ?, ?)`,
    ).run(connId, ownerSubjectId, CONNECTOR_ID, `binding-${connId}`, NOW, NOW);
  }
}

async function seedSuccessfulImport(connId: string, setId: string, ownerSubjectId: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `UPDATE manual_import_sets SET connection_id = $1, run_id = $2, released = 0 WHERE set_id = $3`,
      [connId, `run_${setId}`, setId],
    );
    await postgresQuery(
      `INSERT INTO acquisition_batches
        (batch_id, owner_subject_id, connector_id, connector_instance_id, acquisition_method, status, accepted_count, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'owner_artifact', 'committed', 1, $5, $5)
       ON CONFLICT DO NOTHING`,
      [setId, ownerSubjectId, CONNECTOR_ID, connId, NOW],
    );
    await postgresQuery(
      `INSERT INTO run_history
        (run_id, connector_instance_id, connector_id, status, source_json, completed_at, started_at)
       VALUES ($1, $2, $3, 'succeeded', '{}', $4, $4)
       ON CONFLICT DO NOTHING`,
      [`run_${setId}`, connId, CONNECTOR_ID, NOW],
    );
  } else {
    const db = getDb();
    db.prepare(`UPDATE manual_import_sets SET connection_id = ?, run_id = ?, released = 0 WHERE set_id = ?`).run(connId, `run_${setId}`, setId);
    db.prepare(
      `INSERT OR IGNORE INTO acquisition_batches
        (batch_id, owner_subject_id, connector_id, connector_instance_id, acquisition_method, status, accepted_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'owner_artifact', 'committed', 1, ?, ?)`,
    ).run(setId, ownerSubjectId, CONNECTOR_ID, connId, NOW, NOW);
    db.prepare(
      `INSERT OR IGNORE INTO run_history
        (run_id, connector_instance_id, connector_id, status, source_json, completed_at, started_at)
       VALUES (?, ?, ?, 'succeeded', '{}', ?, ?)`,
    ).run(`run_${setId}`, connId, CONNECTOR_ID, NOW, NOW);
  }
}

eachBackend("getManualImportSetForRunFor: person A cannot read person B's set", async () => {
  const scopeA = scopeFor(OWNER_A);
  const scopeB = scopeFor(OWNER_B);
  const connA = "conn_a";
  const connB = "conn_b";

  await seedConnector();
  await seedConnection(connA, OWNER_A);
  await seedConnection(connB, OWNER_B);

  const setIdA = await claimManualImportSet(scopeA, { connectorId: CONNECTOR_ID, hash: "hash-a", targetConnectionId: connA });
  assert.ok(setIdA, "person A should claim a set");
  await markManualImportSetReady(scopeA, setIdA!, connA);

  const result = await prepareManualImportRun(scopeA, { connectionId: connA, setId: setIdA ?? undefined });
  assert.ok(result, "person A should start a run");
  const runIdA = result!.runId;

  // Person A reads their own set — must succeed
  const setForA = await getManualImportSetForRunFor(scopeA, connA, runIdA);
  assert.equal(setForA, setIdA, "person A reads their own set");

  // Person B uses person A's connection and run — must return null (owner filter enforced)
  const setForB = await getManualImportSetForRunFor(scopeB, connA, runIdA);
  assert.equal(setForB, null, "person B cannot read person A's set by using A's connection and run ids");
});

eachBackend("getMostRecentlyImportedSet: person A cannot read person B's most-recent set", async () => {
  const scopeA = scopeFor(OWNER_A);
  const scopeB = scopeFor(OWNER_B);
  const connA = "conn_mri_a";

  await seedConnector();
  await seedConnection(connA, OWNER_A);

  const setIdA = await claimManualImportSet(scopeA, { connectorId: CONNECTOR_ID, hash: "hash-mri-a", targetConnectionId: connA });
  assert.ok(setIdA, "person A should claim a set");
  await markManualImportSetReady(scopeA, setIdA!, connA);
  await seedSuccessfulImport(connA, setIdA!, OWNER_A);

  // Person A reads their own most-recent — must succeed
  const recentA = await getMostRecentlyImportedSet(scopeA, connA);
  assert.equal(recentA, setIdA, "person A reads their own most-recent set");

  // Person B uses person A's connection id — must return null (owner filter enforced)
  const recentB = await getMostRecentlyImportedSet(scopeB, connA);
  assert.equal(recentB, null, "person B cannot read person A's most-recently imported set");
});
