// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whose acquisition batches the store returns and changes, on SQLite and on
 * PostgreSQL: a person reaches only the batches of their own uploads, cannot
 * overwrite another person's batch by naming its id, and cannot attach
 * provenance to another person's connection.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  createPostgresAcquisitionBatchStore,
  type PostgresAcquisitionBatchStore,
  createSqliteAcquisitionBatchStore,
} from "../server/stores/acquisition-batch-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const NOW = "2026-12-08T00:00:00.000Z";
const PERSON_A = personScopeFromCheckedSubject("person_a", "owner_session");
const PERSON_B = personScopeFromCheckedSubject("person_b", "owner_session");
const CONNECTOR = "acq_people_connector";
const SHA = "a".repeat(64);

async function seedConnection(connectorInstanceId: string, ownerSubjectId: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING", [
      CONNECTOR,
      "{}",
    ]);
    await postgresQuery(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES ($1, $4, $2, 'x', 'active', 'account', $1, '{}'::jsonb, $3, $3, NULL)`,
      [connectorInstanceId, CONNECTOR, NOW, ownerSubjectId]
    );
    return;
  }
  getDb().prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)").run(CONNECTOR, NOW);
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
function store(): PostgresAcquisitionBatchStore {
  return (
    isPostgresStorageBackend() ? createPostgresAcquisitionBatchStore() : createSqliteAcquisitionBatchStore()
  ) as unknown as PostgresAcquisitionBatchStore;
}

async function batchRows(): Promise<unknown[]> {
  if (isPostgresStorageBackend()) {
    return (await postgresQuery("SELECT * FROM acquisition_batches ORDER BY batch_id"))
      .rows as never;
  }
  return getDb().prepare("SELECT * FROM acquisition_batches ORDER BY batch_id").all() as never;
}

async function provenanceCount(): Promise<number> {
  if (isPostgresStorageBackend()) {
    return Number((await postgresQuery("SELECT COUNT(*) AS n FROM record_acquisition_provenance")).rows[0]?.n);
  }
  return Number((getDb().prepare("SELECT COUNT(*) AS n FROM record_acquisition_provenance").get() as { n: number }).n);
}

eachBackend("acquisition batch store: another person's batches are never read or listed", async () => {
  await seedConnection("conn_a", "person_a");
  await seedConnection("conn_b", "person_b");
  const s = store();
  const made = await s.insertOwnerArtifactBatch(PERSON_A, {
    artifactSha256: SHA,
    connectorId: CONNECTOR,
    connectorInstanceId: "conn_a",
    status: "validated",
  });
  assert.ok(made, "person A's batch is stored");
  assert.equal(made.ownerSubjectId, "person_a", "the scope is the owner");

  assert.ok(await s.get(PERSON_A, made.batchId), "person A reads their own batch");
  assert.equal(await s.get(PERSON_B, made.batchId), null, "person B cannot read person A's batch");
  assert.ok(await s.findByArtifactHash(PERSON_A, CONNECTOR, SHA));
  assert.equal(await s.findByArtifactHash(PERSON_B, CONNECTOR, SHA), null, "person B cannot find A's batch by hash");
  assert.equal((await s.listOwnedByConnection(PERSON_A, "conn_a")).length, 1);
  assert.deepEqual(await s.listOwnedByConnection(PERSON_B, "conn_a"), [], "person B lists nothing on A's connection");
});

eachBackend("acquisition batch store: another person cannot overwrite or commit my batch", async () => {
  await seedConnection("conn_a", "person_a");
  await seedConnection("conn_b", "person_b");
  const s = store();
  const mine = await s.insertOwnerArtifactBatch(PERSON_A, {
    artifactSha256: SHA,
    connectorId: CONNECTOR,
    connectorInstanceId: "conn_a",
    status: "validated",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  assert.ok(mine);

  // Person B names person A's batch id and tries to take it over.
  const before = await batchRows();
  const outcome = await s.insertOwnerArtifactBatch(PERSON_B, {
    artifactSha256: "b".repeat(64),
    batchId: mine.batchId,
    connectorId: CONNECTOR,
    connectorInstanceId: "conn_b",
    status: "failed",
    updatedAt: "2030-01-01T00:00:00.000Z",
  });
  assert.equal(outcome, null, "person B gets no batch back for an id that person A owns");
  assert.deepEqual(await batchRows(), before, "person B's insert changed no stored batch");

  assert.equal(await s.markCommittedForConnection(PERSON_B, "conn_a", { acceptedCount: 9, batchId: mine.batchId }), null);
  assert.deepEqual(await batchRows(), before, "person B's commit changed no stored batch");

  const committed = await s.markCommittedForConnection(PERSON_A, "conn_a", { acceptedCount: 1, batchId: mine.batchId });
  assert.equal(committed?.status, "committed", "person A can commit their own batch");

  await assert.rejects(
    async () => s.get({ kind: "person", personId: "person_a", source: "owner_session" } as never, mine.batchId),
    TypeError,
    "a scope that was not made by the scope module is refused"
  );
});

eachBackend("acquisition batch store: provenance cannot attach to another person's connection", async () => {
  await seedConnection("conn_a", "person_a");
  await seedConnection("conn_b", "person_b");
  const s = store();
  const mine = await s.insertOwnerArtifactBatch(PERSON_A, {
    artifactSha256: SHA,
    connectorId: CONNECTOR,
    connectorInstanceId: "conn_a",
    status: "validated",
  });
  assert.ok(mine);
  const input = { batchId: mine.batchId, connectorInstanceId: "conn_a", recordKey: "r1", stream: "items" };

  await Promise.resolve()
    .then(() => s.recordRecordProvenance(PERSON_B, input))
    .catch(() => undefined);
  assert.equal(await provenanceCount(), 0, "person B wrote no provenance on person A's connection");

  await s.recordRecordProvenance(PERSON_A, input);
  assert.equal(await provenanceCount(), 1, "person A writes provenance on their own connection");
});
