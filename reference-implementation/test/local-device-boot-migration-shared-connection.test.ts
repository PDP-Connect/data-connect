// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { makeConnectorInstanceSourceBindingKey } from "../server/connector-instance-utils.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";

const OWNER = "shared-device-migration-owner";
const CONNECTOR = "claude-code";
const INSTANCE = "shared-device-migration-connection";
const BINDING = "shared-fixture";
const EARLIER = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const DEVICES = [
  { deviceId: "device-a", displayName: "First device", sourceId: "source-a", updatedAt: LATER },
  { deviceId: "device-b", displayName: "Second device", sourceId: "source-b", updatedAt: EARLIER },
] as const;

function seedUnlinkedDevices(): void {
  const db = getDb();
  db.prepare("INSERT INTO connectors (connector_id, manifest, created_at) VALUES (?, ?, ?)").run(
    CONNECTOR, JSON.stringify({ connector_id: CONNECTOR, display_name: "Fixture", streams: [] }), EARLIER
  );
  db.prepare(
    `INSERT INTO connector_instances
       (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
        source_binding_key, source_binding_json, created_at, updated_at)
     VALUES (?, ?, ?, 'Existing connection', 'paused', 'local_device', ?, '{}', ?, ?)`
  ).run(
    INSTANCE, OWNER, CONNECTOR,
    makeConnectorInstanceSourceBindingKey({ kind: "local_device", local_binding_name: BINDING }), EARLIER, EARLIER
  );
  for (const device of DEVICES) {
    db.prepare(
      `INSERT INTO device_exporters (device_id, owner_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(device.deviceId, OWNER, device.displayName, EARLIER, device.updatedAt);
    db.prepare(
      `INSERT INTO device_source_instances
         (source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id,
          source_kind, display_name, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, 'local_device', ?, ?, ?)`
    ).run(device.sourceId, device.deviceId, CONNECTOR, BINDING, device.displayName, EARLIER, device.updatedAt);
  }
}

function readSharedConnection() {
  const db = getDb();
  const matches = db.prepare(
    `SELECT connector_instance_id, display_name, status, source_binding_json, updated_at,
            CAST(source_revision AS TEXT) AS source_revision
       FROM connector_instances WHERE owner_subject_id = ? AND connector_id = ?`
  ).all<{
    connector_instance_id: string;
    display_name: string;
    status: string;
    source_binding_json: string;
    source_revision: string;
    updated_at: string;
  }>(OWNER, CONNECTOR);
  assert.equal(matches.length, 1, "both devices must share one connection");
  const connection = matches[0];
  assert.ok(connection);
  assert.equal(connection.connector_instance_id, INSTANCE);

  const sources = db.prepare(
    `SELECT device_id, source_instance_id, connector_instance_id
       FROM device_source_instances ORDER BY device_id`
  ).all();
  assert.deepEqual(sources, DEVICES.map((device) => ({
    connector_instance_id: INSTANCE,
    device_id: device.deviceId,
    source_instance_id: device.sourceId,
  })));
  return connection;
}

test("SQLite boot leaves an unchanged connection shared by two devices at the same source revision", () => {
  const temporary = mkdtempSync(join(tmpdir(), "pdpp-shared-device-migration-"));
  const path = join(temporary, "pdpp.sqlite");
  try {
    initDb(path);
    seedUnlinkedDevices();

    closeDb();
    initDb(path);
    const afterMigration = readSharedConnection();
    assert.deepEqual(JSON.parse(afterMigration.source_binding_json), {
      device_id: "device-b",
      kind: "local_device",
      local_binding_name: BINDING,
      source_instance_id: "source-b",
    });
    assert.equal(afterMigration.display_name, "Second device");
    assert.equal(afterMigration.status, "paused", "the owner's lifecycle state remains authoritative");
    assert.equal(afterMigration.updated_at, LATER, "retain the newest input time, even from the non-representative device");

    closeDb();
    initDb(path);
    assert.deepEqual(readSharedConnection(), afterMigration, "second boot must not mutate the shared connection");
  } finally {
    closeDb();
    rmSync(temporary, { force: true, recursive: true });
  }
});
