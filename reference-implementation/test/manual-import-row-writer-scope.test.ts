// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import {
  claimManualImportSet,
  getManualImportSetForRun,
  getMostRecentlyImportedSet,
  prepareManualImportRun,
} from "../server/stores/manual-import-set-store.ts";
import { manualImportSetsForSourceDeletionSql } from "../server/manual-import-set-deletion.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const CONNECTOR_ID = "test-connector";
const OWNER_A = "person_a";
const OWNER_B = "person_b";
const NOW = "2999-01-01T00:00:00.000Z";

function seedDb(db: ReturnType<typeof initDb>, connId: string, ownerSubjectId: string) {
  db.exec(`
    INSERT OR IGNORE INTO connector_instances
      (connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
    VALUES ('${connId}', '${ownerSubjectId}', '${CONNECTOR_ID}', 'test', 'manual_upload', 'binding-${connId}', '${NOW}', '${NOW}')
  `);
}

function seedSuccessfulImport(db: ReturnType<typeof initDb>, connId: string, setId: string, ownerSubjectId: string) {
  db.exec(`
    UPDATE manual_import_sets SET connection_id = '${connId}', run_id = 'run_${setId}', released = 0 WHERE set_id = '${setId}';
    INSERT OR IGNORE INTO acquisition_batches
      (batch_id, owner_subject_id, connector_id, connector_instance_id, acquisition_method, status, accepted_count, created_at, updated_at)
    VALUES ('${setId}', '${ownerSubjectId}', '${CONNECTOR_ID}', '${connId}', 'owner_artifact', 'committed', 1, '${NOW}', '${NOW}');
    INSERT OR IGNORE INTO run_history
      (run_id, connector_instance_id, connector_id, status, completed_at, started_at)
    VALUES ('run_${setId}', '${connId}', '${CONNECTOR_ID}', 'done', '${NOW}', '${NOW}')
  `);
}

test("getManualImportSetForRun: person A cannot read person B's set", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mis-row-writer-"));
  const db = initDb(join(dir, "vault.db"));
  try {
    const scopeA = scopeFor(OWNER_A);
    const scopeB = scopeFor(OWNER_B);
    const connA = "conn_a";
    const connB = "conn_b";

    seedDb(db, connA, OWNER_A);
    seedDb(db, connB, OWNER_B);

    const setIdA = await claimManualImportSet(scopeA, { connectorId: CONNECTOR_ID, hash: "hash-a", targetConnectionId: connA });
    assert.ok(setIdA, "person A should claim a set");

    const result = await prepareManualImportRun(scopeA, { connectionId: connA, setId: setIdA ?? undefined });
    assert.ok(result, "person A should start a run");
    const runIdA = result!.runId;

    // Person A reads their own set — must succeed
    const setForA = await getManualImportSetForRun(scopeA, connA, runIdA);
    assert.equal(setForA, setIdA, "person A reads their own set");

    // Person B uses person A's connection and run — must return null
    const setForB = await getManualImportSetForRun(scopeB, connA, runIdA);
    assert.equal(setForB, null, "person B cannot read person A's set by using A's connection and run ids");
  } finally {
    closeDb();
    await rm(dir, { recursive: true, force: true });
  }
});

test("getMostRecentlyImportedSet: person A cannot read person B's most-recent set", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mis-row-writer-mri-"));
  const db = initDb(join(dir, "vault.db"));
  try {
    const scopeA = scopeFor(OWNER_A);
    const scopeB = scopeFor(OWNER_B);
    const connA = "conn_mri_a";

    seedDb(db, connA, OWNER_A);

    const setIdA = await claimManualImportSet(scopeA, { connectorId: CONNECTOR_ID, hash: "hash-mri-a", targetConnectionId: connA });
    assert.ok(setIdA, "person A should claim a set");
    seedSuccessfulImport(db, connA, setIdA!, OWNER_A);

    // Person A reads their own most-recent — must succeed
    const recentA = await getMostRecentlyImportedSet(scopeA, connA);
    assert.equal(recentA, setIdA, "person A reads their own most-recent set");

    // Person B uses person A's connection id — must return null
    const recentB = await getMostRecentlyImportedSet(scopeB, connA);
    assert.equal(recentB, null, "person B cannot read person A's most-recently imported set");
  } finally {
    closeDb();
    await rm(dir, { recursive: true, force: true });
  }
});

test("manualImportSetsForSourceDeletionSql: SQL includes owner_subject_id filter", () => {
  const sqliteSql = manualImportSetsForSourceDeletionSql("?", "?");
  assert.match(sqliteSql, /owner_subject_id\s*=\s*\?/, "SQLite SQL must filter by owner_subject_id");

  const postgresSql = manualImportSetsForSourceDeletionSql("$1", "$2");
  assert.match(postgresSql, /owner_subject_id\s*=\s*\$2/, "PostgreSQL SQL must filter by owner_subject_id = $2");
});
