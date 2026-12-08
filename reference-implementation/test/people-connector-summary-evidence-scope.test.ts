// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One person's connection summary figures are never shown to another person, and one person's connection is never
 * touched while another person's is repaired. The install-wide repair reads every connection, then acts on each
 * one as that connection's owner. Both backends.
 */

import assert from "node:assert/strict";

import { reconcileConnectorSummaryEvidence } from "../server/connector-summary-evidence-engine.ts";
import { listConnectorSummaryEvidence } from "../server/connector-summary-read-model.ts";
import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const CONNECTOR = "test.connector";
const A_CONNECTION = "cin_summary_a";
const B_CONNECTION = "cin_summary_b";

async function exec(sql: string, params: unknown[] = []): Promise<void> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    await postgresQuery(
      sql.replace(/\?/gu, () => `$${++index}`),
      params
    );
    return;
  }
  getDb()
    .prepare(sql)
    .run(...params);
}

async function addConnection(id: string, owner: string): Promise<void> {
  await exec(`INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING`, [
    CONNECTOR,
    JSON.stringify({ connector_id: CONNECTOR, streams: [] }),
  ]);
  await exec(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind,
       source_binding_key, created_at, updated_at)
     VALUES(?, ?, ?, 'Test', 'account', ?, '2026-01-01', '2026-01-01')`,
    [id, owner, CONNECTOR, `binding-${id}`]
  );
}

const person = (subject: string) => personScopeFromCheckedSubject(subject, "owner_session");
const install = () => systemScope("exercise the install-wide summary evidence repair in a test");
const ids = (rows: readonly { connector_instance_id?: unknown }[]) =>
  rows.map((row) => row.connector_instance_id).sort();

eachBackend("a person reads only their own connection summary evidence", async () => {
  await addConnection(A_CONNECTION, "person_a");
  await addConnection(B_CONNECTION, "person_b");
  await reconcileConnectorSummaryEvidence(install(), null);

  assert.deepEqual(ids(await listConnectorSummaryEvidence(person("person_a"), {})), [A_CONNECTION]);
  assert.deepEqual(ids(await listConnectorSummaryEvidence(person("person_b"), {})), [B_CONNECTION]);
  assert.deepEqual(
    await listConnectorSummaryEvidence(person("person_b"), { connectorInstanceIds: [A_CONNECTION] }),
    [],
    "person B asking for A's connection by id gets nothing"
  );
  assert.deepEqual(
    ids(await listConnectorSummaryEvidence(person("person_a"), { connectorInstanceId: A_CONNECTION })),
    [A_CONNECTION]
  );
});

eachBackend("repairing one person's connection leaves the other person's evidence alone", async () => {
  await addConnection(A_CONNECTION, "person_a");
  await addConnection(B_CONNECTION, "person_b");
  await reconcileConnectorSummaryEvidence(install(), null);
  const before = await listConnectorSummaryEvidence(person("person_a"), {});

  await exec("DELETE FROM connector_instances WHERE connector_instance_id = ?", [B_CONNECTION]);
  await reconcileConnectorSummaryEvidence(install(), null);

  assert.deepEqual(
    await listConnectorSummaryEvidence(person("person_b"), {}),
    [],
    "B's evidence goes with B's connection"
  );
  assert.deepEqual(await listConnectorSummaryEvidence(person("person_a"), {}), before, "A's evidence is unchanged");
});
