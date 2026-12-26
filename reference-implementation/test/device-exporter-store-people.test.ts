// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The collector page's totals are read per person, on SQLite and on PostgreSQL: another person's uploads neither
 * appear in them nor push this person's older uploads out of the limited list.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  createPostgresDeviceExporterStore,
  createSqliteDeviceExporterStore,
} from "../server/stores/device-exporter-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const EARLIER = "2026-12-08T00:00:00.000Z";
const LATER = "2026-12-09T00:00:00.000Z";
const PERSON_A = personScopeFromCheckedSubject("person_a", "owner_session");
const PERSON_B = personScopeFromCheckedSubject("person_b", "owner_session");
const CONNECTOR = "device_people_connector";

type Store = ReturnType<typeof createPostgresDeviceExporterStore>;

/** The PostgreSQL shape: awaiting a SQLite result is harmless, so one test body serves both. */
function store(): Store {
  return (
    isPostgresStorageBackend() ? createPostgresDeviceExporterStore() : createSqliteDeviceExporterStore()
  ) as unknown as Store;
}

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
      [connectorInstanceId, CONNECTOR, EARLIER, ownerSubjectId]
    );
    return;
  }
  getDb().prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)").run(CONNECTOR, EARLIER);
  getDb()
    .prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(connectorInstanceId, ownerSubjectId, CONNECTOR, connectorInstanceId, EARLIER, EARLIER);
}

async function seedDevice(s: Store, ownerSubjectId: string, deviceId: string): Promise<void> {
  const connectorInstanceId = `cin_${deviceId}`;
  await seedConnection(connectorInstanceId, ownerSubjectId);
  await s.createDevice({ createdAt: EARLIER, deviceId, displayName: `laptop of ${ownerSubjectId}`, ownerSubjectId, updatedAt: EARLIER });
  await s.upsertSourceInstance({
    connectorId: CONNECTOR,
    connectorInstanceId,
    createdAt: EARLIER,
    deviceId,
    displayName: "Photos",
    localBindingId: "photos",
    sourceInstanceId: `src_${deviceId}`,
    updatedAt: EARLIER,
  });
}

async function upload(s: Store, deviceId: string, batchId: string, createdAt: string): Promise<void> {
  await s.recordBatchOutcome({
    batchId,
    bodyHash: `sha256:${batchId}`,
    createdAt,
    deviceId,
    httpStatus: 202,
    response: {},
    sourceInstanceId: `src_${deviceId}`,
    status: "accepted",
  });
}

eachBackend("the collector totals of one person are not displaced by another person's uploads", async () => {
  const s = store();
  await seedDevice(s, "person_a", "dev_a1");
  await seedDevice(s, "person_a", "dev_a2");
  await seedDevice(s, "person_b", "dev_b");
  await upload(s, "dev_a1", "a_old", EARLIER);
  await upload(s, "dev_a2", "a_new", LATER);
  for (const batch of ["b1", "b2", "b3"]) await upload(s, "dev_b", batch, LATER);

  const batches = async (scope: typeof PERSON_A, limit: number) =>
    (await s.listBatchOutcomesForOwner(scope, { limit })).map((outcome) => outcome?.batchId);
  assert.deepEqual(await batches(PERSON_A, 2), ["a_new", "a_old"], "B's newer uploads take none of A's places");
  assert.deepEqual(await batches(PERSON_A, 1), ["a_new"], "the limit keeps the newest across A's devices");
  assert.deepEqual((await batches(PERSON_B, 50)).sort(), ["b1", "b2", "b3"]);

  const devices = async (scope: typeof PERSON_A) => (await s.listSourceInstancesForOwner(scope)).map((source) => source?.deviceId);
  assert.deepEqual((await devices(PERSON_A)).sort(), ["dev_a1", "dev_a2"]);
  assert.deepEqual(await devices(PERSON_B), ["dev_b"]);

  await assert.rejects(
    async () => s.listBatchOutcomesForOwner({ kind: "person", personId: "person_a", source: "owner_session" } as never),
    TypeError,
    "a scope that the scope module did not make is refused"
  );
});
