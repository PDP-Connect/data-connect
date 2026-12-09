// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const OWNER = personScopeFromCheckedSubject("person_a", "owner_session");
const OTHER = personScopeFromCheckedSubject("person_b", "owner_session");

async function seedPausedConnection() {
  const connectorSql = "INSERT INTO connectors(connector_id, manifest, created_at) VALUES ('gmail', '{}', ?)";
  const connectionSql = `INSERT INTO connector_instances(
    connector_instance_id, owner_subject_id, connector_id, display_name, status,
    source_kind, source_binding_key, source_binding_json, created_at, updated_at
  ) VALUES ('cin_a', 'person_a', 'gmail', 'Gmail', 'paused', 'account', 'original', '{"kind":"historical_archive"}', ?, ?)`;
  const evidenceSql = `INSERT INTO connector_summary_evidence(connector_instance_id, connector_id, dirty, state)
    VALUES ('cin_a', 'gmail', 0, 'fresh')`;

  if (isPostgresStorageBackend()) {
    await postgresQuery(connectorSql.replace("?", "$1"), [NOW]);
    await postgresQuery(connectionSql.replace("?, ?", "$1, $1"), [NOW]);
    await postgresQuery(evidenceSql);
    return;
  }
  const db = getDb();
  db.prepare(connectorSql).run(NOW);
  db.prepare(connectionSql).run(NOW, NOW);
  db.prepare(evidenceSql).run();
}

async function readEvidence() {
  const sql = "SELECT dirty, state, last_error FROM connector_summary_evidence WHERE connector_instance_id = 'cin_a'";
  if (isPostgresStorageBackend()) {
    const { rows } = await postgresQuery(sql);
    return rows[0];
  }
  return getDb().prepare(sql).get();
}

eachBackend("static-secret binding writes and summary changes require the connection owner", async () => {
  await seedPausedConnection();
  const store = isPostgresStorageBackend() ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();

  const patch = {
    connectorId: "gmail",
    connectorInstanceId: "cin_a",
    sourceBinding: { kind: "historical_archive", verified_identity: "account-1" },
    sourceBindingKey: "verified",
    updatedAt: "2026-12-08T13:00:00.000Z",
  };
  const original = await store.getForOwner("cin_a", OWNER.personId);
  assert.equal(original?.sourceBindingKey, "original");
  const fresh = { dirty: 0, state: "fresh", last_error: null };
  assert.deepEqual(await readEvidence(), fresh);

  assert.equal(await store.updateStaticSecretBinding(OTHER, patch), null);
  assert.deepEqual(await store.getForOwner("cin_a", OWNER.personId), original);
  assert.deepEqual(await readEvidence(), fresh);

  assert.equal(await store.updateStaticSecretBinding(OWNER, { ...patch, connectorInstanceId: "missing" }), null);
  const updated = await store.updateStaticSecretBinding(OWNER, patch);
  assert.equal(updated?.sourceBindingKey, patch.sourceBindingKey);
  assert.deepEqual(updated?.sourceBinding, patch.sourceBinding);
  assert.equal(updated?.status, "paused");
  assert.deepEqual(await readEvidence(), { dirty: 1, state: "stale", last_error: "static-secret binding updated" });
});
