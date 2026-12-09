// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whose collector devices, source instances and batch outcomes the device
 * exporter store returns to a signed-in person, on SQLite and on PostgreSQL:
 * a person lists only the devices they enrolled, and the source instances and
 * batch outcomes that belong to those devices.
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

const NOW = "2026-12-08T00:00:00.000Z";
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

async function seedDevice(s: Store, ownerSubjectId: string, deviceId: string): Promise<void> {
  const connectorInstanceId = `cin_${deviceId}`;
  await seedConnection(connectorInstanceId, ownerSubjectId);
  await s.createDevice({ createdAt: NOW, deviceId, displayName: `laptop of ${ownerSubjectId}`, ownerSubjectId, updatedAt: NOW });
  await s.upsertSourceInstance({
    connectorId: CONNECTOR,
    connectorInstanceId,
    createdAt: NOW,
    deviceId,
    displayName: "Photos",
    localBindingId: "photos",
    sourceInstanceId: `src_${deviceId}`,
    updatedAt: NOW,
  });
  await s.recordBatchOutcome({
    batchId: `batch_${deviceId}`,
    bodyHash: `sha256:${deviceId}`,
    createdAt: NOW,
    deviceId,
    httpStatus: 202,
    response: {},
    sourceInstanceId: `src_${deviceId}`,
    status: "accepted",
  });
}

eachBackend("device exporter store: a person lists only their own devices, sources and outcomes", async () => {
  const s = store();
  await seedDevice(s, "person_a", "dev_a");
  await seedDevice(s, "person_b", "dev_b");

  assert.deepEqual((await s.listDevices(PERSON_A)).map((d) => d?.deviceId), ["dev_a"]);
  assert.deepEqual((await s.listDevices(PERSON_B)).map((d) => d?.deviceId), ["dev_b"]);

  assert.deepEqual((await s.listSourceInstancesForOwner(PERSON_A)).map((i) => i?.deviceId), ["dev_a"]);
  assert.deepEqual((await s.listSourceInstancesForOwner(PERSON_B)).map((i) => i?.deviceId), ["dev_b"]);

  assert.deepEqual((await s.listBatchOutcomesForOwner(PERSON_A, { limit: 50 })).map((o) => o?.deviceId), ["dev_a"]);
  assert.deepEqual((await s.listBatchOutcomesForOwner(PERSON_B, { limit: 50 })).map((o) => o?.deviceId), ["dev_b"]);
});

eachBackend("device exporter store: another person's device is not returned by id", async () => {
  const s = store();
  await seedDevice(s, "person_a", "dev_a");
  assert.equal((await s.getDeviceForOwner(PERSON_A, "dev_a"))?.deviceId, "dev_a", "the owner reads their device");
  assert.equal(await s.getDeviceForOwner(PERSON_B, "dev_a"), null, "another person cannot read it");
  assert.deepEqual(await s.listSourceInstancesForOwner(PERSON_B), []);
  assert.deepEqual(await s.listBatchOutcomesForOwner(PERSON_B, { limit: 50 }), []);

  await assert.rejects(
    async () => s.listDevices({ kind: "person", personId: "person_a", source: "owner_session" } as never),
    TypeError,
    "a scope that was not made by the scope module is refused"
  );
});

eachBackend("device exporter store: only the owner revokes a device, and another person's attempt changes nothing", async () => {
  const s = store();
  await seedDevice(s, "person_a", "dev_a");
  const before = JSON.stringify([await s.getDeviceForOwner(PERSON_A, "dev_a"), await s.listSourceInstancesForOwner(PERSON_A)]);

  assert.equal(await s.revokeDevice(PERSON_B, "dev_a", "2026-12-09T00:00:00.000Z"), false, "another person cannot revoke it");
  assert.equal(await s.revokeDevice(PERSON_B, "dev_a", "2026-12-09T00:00:00.000Z", true), false);
  assert.equal(
    JSON.stringify([await s.getDeviceForOwner(PERSON_A, "dev_a"), await s.listSourceInstancesForOwner(PERSON_A)]),
    before,
    "the device, its sources and its connection are unchanged"
  );
  assert.equal((await s.getDeviceForOwner(PERSON_A, "dev_a"))?.status, "active");

  assert.equal(await s.revokeDevice(PERSON_A, "dev_a", "2026-12-09T00:00:00.000Z"), true, "the owner revokes it");
  assert.equal((await s.getDeviceForOwner(PERSON_A, "dev_a"))?.status, "revoked");

  await assert.rejects(
    async () => s.revokeDevice({ kind: "person", personId: "person_a", source: "owner_session" } as never, "dev_a", "x"),
    TypeError,
    "a scope that was not made by the scope module is refused"
  );
});
