// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two-person isolation for the collector-state row:
 * collection revision advancement, run-sequence issuance, and connector-state
 * writes are confined to the requesting person's own connections.
 *
 * Person A and person B share a connector but have distinct connections.
 * Person A's scope must not advance person B's revision, issue a sequence
 * against person B's connection, or read/write person B's connector state.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  issueCollectionRunSequence,
  recordCollectionRevisionEvent,
} from "../server/stores/collection-revision-store.ts";
import { createConnectorStateStore } from "../server/stores/connector-state-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const NOW = "2026-12-08T00:00:00.000Z";
const PERSON_A = personScopeFromCheckedSubject("person_a", "owner_session");
const PERSON_B = personScopeFromCheckedSubject("person_b", "owner_session");

async function seedConnection(connectorId: string, connectorInstanceId: string, ownerSubjectId: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      "INSERT INTO connectors(connector_id, manifest) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING",
      [connectorId, "{}"]
    );
    await postgresQuery(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES ($1, $4, $2, 'x', 'active', 'account', $1, '{}'::jsonb, $3, $3, NULL)`,
      [connectorInstanceId, connectorId, NOW, ownerSubjectId]
    );
    return;
  }
  getDb()
    .prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)")
    .run(connectorId, NOW);
  getDb()
    .prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(connectorInstanceId, ownerSubjectId, connectorId, connectorInstanceId, NOW, NOW);
}

eachBackend("collector-state: issueCollectionRunSequence is confined to the caller's own connection", async () => {
  await seedConnection("connector_x", "conn_a", "person_a");
  await seedConnection("connector_x", "conn_b", "person_b");

  // Person A issues a sequence on their own connection — must succeed.
  const seqA = await issueCollectionRunSequence(PERSON_A, {
    connectorInstanceId: "conn_a",
    deviceId: "device_a",
    runId: "run-a-1",
    sourceInstanceId: "src_a",
  });
  assert.ok(seqA.issued != null, "person A gets a run sequence on their own connection");

  // Person A must not issue a sequence on person B's connection — must throw.
  await assert.rejects(
    () =>
      issueCollectionRunSequence(PERSON_A, {
        connectorInstanceId: "conn_b",
        deviceId: "device_b",
        runId: "run-b-via-a",
        sourceInstanceId: "src_b",
      }),
    "person A cannot issue a run sequence against person B's connection"
  );
});

eachBackend("collector-state: recordCollectionRevisionEvent is confined to the caller's own connection", async () => {
  await seedConnection("connector_x", "conn_a", "person_a");
  await seedConnection("connector_x", "conn_b", "person_b");

  // Person A advances revision on their own connection — must succeed.
  await assert.doesNotReject(
    () =>
      recordCollectionRevisionEvent(PERSON_A, "conn_a", {
        at: NOW,
        event: "terminal_run",
        runId: "run-a-1",
      }),
    "person A advances their own revision"
  );

  // Person A must not advance person B's revision.
  await assert.rejects(
    () =>
      recordCollectionRevisionEvent(PERSON_A, "conn_b", {
        at: NOW,
        event: "terminal_run",
        runId: "run-b-via-a",
      }),
    "person A cannot advance person B's revision"
  );
});

eachBackend("collector-state: connector state reads return the caller's own data", async () => {
  await seedConnection("connector_x", "conn_a", "person_a");
  await seedConnection("connector_x", "conn_b", "person_b");

  const store = createConnectorStateStore();

  // Write state for each person under their own scope.
  await store.putState(PERSON_A, { connectorId: "connector_x", connectorInstanceId: "conn_a" }, { s_a: { v: 1 } });
  await store.putState(PERSON_B, { connectorId: "connector_x", connectorInstanceId: "conn_b" }, { s_b: { v: 2 } });

  // Each person reads back only what they wrote.
  const stateA = await store.getState(PERSON_A, { connectorId: "connector_x", connectorInstanceId: "conn_a" });
  assert.deepEqual(stateA.state, { s_a: { v: 1 } }, "person A reads their own state");

  const stateB = await store.getState(PERSON_B, { connectorId: "connector_x", connectorInstanceId: "conn_b" });
  assert.deepEqual(stateB.state, { s_b: { v: 2 } }, "person B reads their own state");
});

eachBackend("collector-state: connector state writes are confined to the caller's own connection", async () => {
  await seedConnection("connector_x", "conn_a", "person_a");
  await seedConnection("connector_x", "conn_b", "person_b");

  const store = createConnectorStateStore();

  // Person A writes to their own connection — must succeed.
  await assert.doesNotReject(
    () =>
      store.putState(PERSON_A, { connectorId: "connector_x", connectorInstanceId: "conn_a" }, { s: { val: 42 } }),
    "person A can write their own state"
  );

  // Person A must not write to person B's connection.
  await assert.rejects(
    async () =>
      store.putState(PERSON_A, { connectorId: "connector_x", connectorInstanceId: "conn_b" }, { s: { val: 99 } }),
    "person A cannot write to person B's connection"
  );

  // Person B's state is unaffected by person A's write.
  const stateB = await store.getState(PERSON_B, {
    connectorId: "connector_x",
    connectorInstanceId: "conn_b",
  });
  assert.deepEqual(stateB.state, {}, "person B's state is not contaminated");
});
