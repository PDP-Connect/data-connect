// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whose manual-upload artifacts the store returns and changes, on SQLite and
 * on PostgreSQL: a person reads, updates, claims, deletes and lists only
 * their own artifacts, and cannot take over another person's artifact id.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  createPostgresManualUploadArtifactStore,
  type PostgresManualUploadArtifactStore,
  createSqliteManualUploadArtifactStore,
} from "../server/stores/manual-upload-artifact-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const NOW = "2026-12-08T00:00:00.000Z";
const PERSON_A = personScopeFromCheckedSubject("person_a", "owner_session");
const PERSON_B = personScopeFromCheckedSubject("person_b", "owner_session");
const CONNECTOR = "mua_people_connector";

async function seedConnector(): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING", [
      CONNECTOR,
      "{}",
    ]);
    return;
  }
  getDb().prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)").run(CONNECTOR, NOW);
}

async function seedInstance(connectorInstanceId: string, ownerSubjectId: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES ($1, $4, $2, 'x', 'active', 'account', $1, '{}'::jsonb, $3, $3, NULL)`,
      [connectorInstanceId, CONNECTOR, NOW, ownerSubjectId]
    );
    return;
  }
  getDb()
    .prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(connectorInstanceId, ownerSubjectId, CONNECTOR, connectorInstanceId, NOW, NOW);
}

/** The PostgreSQL shape: awaiting a SQLite result is harmless, so one test body serves both. */
function store(): PostgresManualUploadArtifactStore {
  return (
    isPostgresStorageBackend() ? createPostgresManualUploadArtifactStore() : createSqliteManualUploadArtifactStore()
  ) as unknown as PostgresManualUploadArtifactStore;
}

async function artifactRows(): Promise<unknown[]> {
  if (isPostgresStorageBackend()) {
    return (await postgresQuery("SELECT * FROM manual_upload_artifacts ORDER BY artifact_id")).rows;
  }
  return getDb().prepare("SELECT * FROM manual_upload_artifacts ORDER BY artifact_id").all();
}

function insertFor(artifactId: string, status: string) {
  return {
    artifactId,
    connectorId: CONNECTOR,
    createdAt: "2026-01-01T00:00:00.000Z",
    fileName: "export.txt",
    fileSizeBytes: 5,
    stagingPath: `/staging/${artifactId}/export.txt`,
    status,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

eachBackend("manual upload artifact store: another person's artifacts are never read or listed", async () => {
  await seedConnector();
  const s = store();
  assert.ok(await s.insert(PERSON_A, insertFor("mua_a", "staged")));

  assert.equal((await s.get(PERSON_A, "mua_a"))?.ownerSubjectId, "person_a", "the scope is the owner");
  assert.equal(await s.get(PERSON_B, "mua_a"), null, "person B cannot read person A's artifact");

  await assert.rejects(
    async () => s.get({ kind: "person", personId: "person_a", source: "owner_session" } as never, "mua_a"),
    TypeError,
    "a scope that was not made by the scope module is refused"
  );
});

eachBackend("manual upload artifact store: another person cannot change, claim, delete or take over my artifact", async () => {
  await seedConnector();
  const s = store();
  assert.ok(await s.insert(PERSON_A, insertFor("mua_staged", "staged")));
  assert.ok(await s.insert(PERSON_A, insertFor("mua_flight", "uploaded")));
  const before = await artifactRows();

  assert.equal(await s.update(PERSON_B, "mua_staged", { status: "failed", updatedAt: "2030-01-01T00:00:00.000Z" }), null);
  assert.equal(await s.claimStagedForSet(PERSON_B, "mua_staged", "epoch-b"), false, "person B cannot claim A's staged file");
  await s.deleteInFlight(PERSON_B, "mua_flight");
  const taken = await s.insert(PERSON_B, { ...insertFor("mua_staged", "failed"), fileName: "taken.txt" });
  assert.equal(taken, null, "person B gets nothing back for an id that person A owns");
  assert.deepEqual(await artifactRows(), before, "person B's calls changed no stored artifact");

  assert.equal(await s.claimStagedForSet(PERSON_A, "mua_staged", "epoch-a"), true, "person A can claim their own file");
  await s.deleteInFlight(PERSON_A, "mua_flight");
  assert.equal(await s.get(PERSON_A, "mua_flight"), null, "person A can delete their own in-flight artifact");
});

eachBackend("manual upload artifact store: a list holds only the person's own artifacts", async () => {
  await seedConnector();
  await seedInstance("conn_a", "person_a");
  const s = store();
  await s.insert(PERSON_A, { ...insertFor("mua_la", "staged"), connectorInstanceId: "conn_a" });
  assert.deepEqual(
    (await s.listByConnection(PERSON_A, "conn_a")).map((artifact) => artifact?.artifactId),
    ["mua_la"],
    "person A lists their own artifact"
  );
  assert.deepEqual(await s.listByConnection(PERSON_B, "conn_a"), [], "person B lists nothing on A's connection");
});
