// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { listPeopleRetainedBytes } from "../server/retained-size-read-model.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";

const CONNECTOR_ID = "https://test.pdpp.dev/connectors/people-retained-size";
const NOW = "2026-05-20T12:00:00.000Z";

async function seedConnection(connectorInstanceId: string, ownerSubjectId: string): Promise<void> {
  await createSqliteConnectorInstanceStore().upsert({
    connectorId: CONNECTOR_ID,
    connectorInstanceId,
    createdAt: NOW,
    displayName: connectorInstanceId,
    ownerSubjectId,
    sourceBinding: { device: connectorInstanceId, kind: "manual" },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "manual",
    status: "active",
    updatedAt: NOW,
  } as never);
}

function setSize(connectorInstanceId: string, bytes: number, dirty: 0 | 1, computedAt: string | null): void {
  getDb()
    .prepare(
      `INSERT INTO retained_size_connection(connector_instance_id, connector_id, current_record_json_bytes,
         record_history_json_bytes, blob_bytes, record_rejection_payload_bytes, dirty, computed_at)
       VALUES (?, ?, ?, 0, 0, 0, ?, ?)
       ON CONFLICT(connector_instance_id) DO UPDATE SET current_record_json_bytes = excluded.current_record_json_bytes,
         dirty = excluded.dirty, computed_at = excluded.computed_at`,
    )
    .run(connectorInstanceId, CONNECTOR_ID, bytes, dirty, computedAt);
}

test("People size keeps the last computed total while a refresh is pending, and is empty only before the first one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-people-retained-size-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    getDb()
      .prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)")
      .run(CONNECTOR_ID, JSON.stringify({ connector_id: CONNECTOR_ID, streams: [], version: "1.0.0" }), NOW);
    await seedConnection("cin_people_size_a", "person_a");
    await seedConnection("cin_people_size_b", "person_b");
    setSize("cin_people_size_a", 4096, 0, NOW);
    setSize("cin_people_size_b", 0, 1, null);

    const settled = await listPeopleRetainedBytes();
    assert.equal(settled.get("person_a"), 4096);
    assert.equal(settled.get("person_b"), null);

    // A new write marks the connection dirty; the last computed total still shows.
    setSize("cin_people_size_a", 4096, 1, NOW);
    const pending = await listPeopleRetainedBytes();
    assert.equal(pending.get("person_a"), 4096);
    assert.equal(pending.get("person_b"), null);
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
