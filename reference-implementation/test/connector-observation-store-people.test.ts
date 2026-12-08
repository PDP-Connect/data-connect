// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whose run records the connector observation store returns and changes, on
 * SQLite and on PostgreSQL: a person reaches only the records of their own
 * connections, and retention counts each connection on its own.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR as CAP,
  type ConnectorObservationRunInput,
  ConnectorObservationStoreError,
  createConnectorObservationRunStore,
} from "../server/stores/connector-observation-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const NOW = "2026-12-08T00:00:00.000Z";
const PERSON_A = personScopeFromCheckedSubject("person_a", "owner_session");
const PERSON_B = personScopeFromCheckedSubject("person_b", "owner_session");

async function seedConnection(connectorId: string, connectorInstanceId: string, ownerSubjectId: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ($1, $2::jsonb) ON CONFLICT DO NOTHING", [
      connectorId,
      "{}",
    ]);
    await postgresQuery(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES ($1, $4, $2, 'x', 'active', 'account', $1, '{}'::jsonb, $3, $3, NULL)`,
      [connectorInstanceId, connectorId, NOW, ownerSubjectId]
    );
    return;
  }
  getDb().prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)").run(connectorId, NOW);
  getDb()
    .prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(connectorInstanceId, ownerSubjectId, connectorId, connectorInstanceId, NOW, NOW);
}

function run(connectorId: string, connectorInstanceId: string, runId: string): ConnectorObservationRunInput {
  return {
    connectorId,
    connectorInstanceId,
    descriptors: { expectations: [], rules: [], steps: [] },
    doneBasis: [],
    runId,
    snapshot: { defects: [], facts: [], truncated: false },
  };
}

function runIds(count: number, prefix: string): string[] {
  return Array.from({ length: count }, (_, n) => `${prefix}-${String(n).padStart(2, "0")}`);
}

async function inOrder<T>(items: readonly T[], step: (item: T) => Promise<unknown>): Promise<void> {
  await items.reduce<Promise<unknown>>((done, item) => done.then(() => step(item)), Promise.resolve());
}

eachBackend("connector observation store: another person's records are neither read nor changed", async () => {
  const store = createConnectorObservationRunStore();
  await seedConnection("shared_connector", "conn_a", "person_a");
  await seedConnection("shared_connector", "conn_b", "person_b");
  await store.put(PERSON_A, run("shared_connector", "conn_a", "run-a"));
  await store.put(PERSON_B, run("shared_connector", "conn_b", "run-b"));

  const keyA = { connectorId: "shared_connector", connectorInstanceId: "conn_a", runId: "run-a" };
  assert.ok(await store.get(PERSON_A, keyA), "person A reads their own record");
  assert.equal(await store.get(PERSON_B, keyA), null, "person B cannot read person A's record");

  assert.deepEqual(
    (await store.list(PERSON_A, { connectorId: "shared_connector" })).map((record) => record.runId),
    ["run-a"],
    "a list without a connection holds only the person's own connections"
  );
  assert.deepEqual(
    (await store.list(PERSON_B, { connectorId: "shared_connector" })).map((record) => record.runId),
    ["run-b"]
  );
  assert.deepEqual(
    await store.list(PERSON_B, { connectorId: "shared_connector", connectorInstanceId: "conn_a" }),
    [],
    "naming person A's connection lists nothing for person B"
  );

  await assert.rejects(
    store.put(PERSON_B, run("shared_connector", "conn_a", "run-intruder")),
    (error: unknown) => error instanceof ConnectorObservationStoreError && error.code === "record_invalid",
    "person B cannot write a record onto person A's connection"
  );
  assert.equal(await store.get(PERSON_A, { ...keyA, runId: "run-intruder" }), null, "nothing was written");
  assert.ok(await store.get(PERSON_A, keyA), "person A's record is untouched");

  await assert.rejects(
    store.get({ kind: "person", personId: "person_a", source: "owner_session" } as never, keyA),
    TypeError,
    "a scope that was not made by the scope module is refused"
  );
});

eachBackend("connector observation store: another person's run never prunes my records", async () => {
  const store = createConnectorObservationRunStore();
  await seedConnection("prune_connector", "conn_a", "person_a");
  await seedConnection("prune_connector", "conn_b", "person_b");
  const mine = runIds(CAP, "a-run");
  await inOrder(mine, (runId) => store.put(PERSON_A, run("prune_connector", "conn_a", runId)));
  await inOrder(runIds(CAP + 2, "b-run"), (runId) => store.put(PERSON_B, run("prune_connector", "conn_b", runId)));
  assert.deepEqual(
    (await store.list(PERSON_A, { connectorId: "prune_connector" })).map((record) => record.runId).sort(),
    [...mine].sort(),
    "person B's runs deleted person A's records"
  );
  assert.equal(
    (await store.list(PERSON_B, { connectorId: "prune_connector" })).length,
    CAP,
    "person B keeps their newest eight"
  );
});

eachBackend("connector observation store: my second account's runs never prune my first account's records", async () => {
  const store = createConnectorObservationRunStore();
  await seedConnection("two_accounts", "first_account", "person_a");
  await seedConnection("two_accounts", "second_account", "person_a");
  const first = runIds(CAP, "first");
  await inOrder(first, (runId) => store.put(PERSON_A, run("two_accounts", "first_account", runId)));
  await store.put(PERSON_A, run("two_accounts", "second_account", "second-00"));
  assert.deepEqual(
    (await store.list(PERSON_A, { connectorId: "two_accounts", connectorInstanceId: "first_account" }))
      .map((record) => record.runId)
      .sort(),
    [...first].sort(),
    "the second account's run pruned the first account's records"
  );
  assert.equal(
    (await store.list(PERSON_A, { connectorId: "two_accounts", connectorInstanceId: "second_account" })).length,
    1
  );
});
