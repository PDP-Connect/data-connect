// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One person's connection summary figures are never shown to another person, and one person's connection is never
 * touched while another person's is repaired. The install-wide repair reads every connection, then acts on each
 * one as that connection's owner. Both backends.
 */

import assert from "node:assert/strict";

import {
  __testOnlyDeleteOwnedRepairChunk,
  __testOnlyRepairWithDiscoveredRow,
  reconcileConnectorSummaryEvidence,
} from "../server/connector-summary-evidence-engine.ts";
import {
  listConnectorSummaryEvidence,
  markAllConnectorSummaryEvidenceDirty,
} from "../server/connector-summary-read-model.ts";
import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const CONNECTOR = "test.connector";
const A_CONNECTION = "cin_summary_a";
const B_CONNECTION = "cin_summary_b";

async function query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    const result = await postgresQuery(
      sql.replace(/\?/gu, () => `$${++index}`),
      params
    );
    return result.rows as Record<string, unknown>[];
  }
  const statement = getDb().prepare(sql);
  if (/^\s*SELECT\b/iu.test(sql)) {
    return statement.all(...params) as Record<string, unknown>[];
  }
  statement.run(...params);
  return [];
}

async function addConnection(id: string, owner: string): Promise<void> {
  await query(`INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING`, [
    CONNECTOR,
    JSON.stringify({ connector_id: CONNECTOR, streams: [] }),
  ]);
  await query(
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
  const dirtyCount = async () =>
    Number((await query("SELECT COUNT(*) AS n FROM connector_summary_evidence WHERE dirty <> 0"))[0]?.n);
  assert.equal(await dirtyCount(), 0, "premise: the repair left both people's evidence clean");
  // Both connections stay live, and both have evidence that needs repair.
  await markAllConnectorSummaryEvidenceDirty(install(), "test: both people's evidence needs repair");
  const rowOf = async (id: string) =>
    JSON.stringify(await query("SELECT * FROM connector_summary_evidence WHERE connector_instance_id = ?", [id]));
  const chunkOf = async (id: string) =>
    JSON.stringify(await query("SELECT * FROM connector_summary_evidence_repair_chunk WHERE connector_instance_id = ?", [id]));
  const isDirty = async (id: string) =>
    Number((await query("SELECT dirty FROM connector_summary_evidence WHERE connector_instance_id = ?", [id]))[0]?.dirty);
  // B has a half-finished scan on record: the repair's own checkpoint.
  await query(
    `INSERT INTO connector_summary_evidence_repair_chunk(
       connector_instance_id, resume_after_id, accumulator_json, source_revision, started_at, updated_at)
     VALUES(?, 5, '{}', '1', '2026-01-01', '2026-01-01')`,
    [B_CONNECTION]
  );
  // The install-wide mark is not swallowed when it is handed a person's scope, and a real one marks every row.
  await assert.rejects(() => markAllConnectorSummaryEvidenceDirty(person("person_a") as never, "test: wrong scope"));
  const aBefore = await rowOf(A_CONNECTION);
  const bBefore = await rowOf(B_CONNECTION);
  const bChunkBefore = await chunkOf(B_CONNECTION);
  assert.equal(await isDirty(A_CONNECTION), 1, "premise: A's evidence needs repair");
  assert.equal(await isDirty(B_CONNECTION), 1, "premise: B's evidence needs repair");
  assert.equal(await dirtyCount(), 2, "the install-wide mark reached every row");
  assert.notEqual(bChunkBefore, "[]", "premise: B has a scan checkpoint");

  // The install-wide repair acts on A's connection as A.
  await reconcileConnectorSummaryEvidence(install(), [A_CONNECTION]);
  assert.notEqual(await rowOf(A_CONNECTION), aBefore, "A's evidence was repaired");
  assert.equal(await isDirty(A_CONNECTION), 0);
  assert.equal(await rowOf(B_CONNECTION), bBefore, "B's evidence rows are byte for byte unchanged");
  assert.equal(await chunkOf(B_CONNECTION), bChunkBefore, "B's scan checkpoint is unchanged");

  // A repair that acts for A but is pointed at B's connection finds it is not A's and writes nothing.
  await __testOnlyRepairWithDiscoveredRow(install(), B_CONNECTION, "person_a");
  assert.equal(await rowOf(B_CONNECTION), bBefore, "a repair acting for A leaves B's connection alone");
  assert.equal(await chunkOf(B_CONNECTION), bChunkBefore, "a repair acting for A leaves B's scan checkpoint alone");

  // The scan-state delete's own owner filter, past the owner lookup that runs first in a repair.
  await __testOnlyDeleteOwnedRepairChunk(person("person_a"), B_CONNECTION);
  assert.equal(await chunkOf(B_CONNECTION), bChunkBefore, "the person filter keeps A from deleting B's checkpoint");
  await __testOnlyDeleteOwnedRepairChunk(person("person_b"), B_CONNECTION);
  assert.equal(await chunkOf(B_CONNECTION), "[]", "the same delete acting for B removes B's checkpoint");

  // The same repair acting for B, who owns the connection, does repair it: the check above can fail.
  await __testOnlyRepairWithDiscoveredRow(install(), B_CONNECTION, "person_b");
  assert.notEqual(await rowOf(B_CONNECTION), bBefore, "a repair acting for B repairs B's connection");
  assert.equal(await isDirty(B_CONNECTION), 0);
});

eachBackend("stale system discovery preserves a live owner's chunk and still deletes an exact orphan", async () => {
  await addConnection(A_CONNECTION, "person_a");
  await addConnection(B_CONNECTION, "person_b");
  const orphan = "cin_summary_orphan";
  const addChunk = (id: string, resume: number) =>
    query(
      `INSERT INTO connector_summary_evidence_repair_chunk(
         connector_instance_id, resume_after_id, accumulator_json, source_revision, started_at, updated_at)
       VALUES(?, ?, '{}', '1', '2026-01-01', '2026-01-01')`,
      [id, resume]
    );
  const chunkOf = (id: string) =>
    query("SELECT * FROM connector_summary_evidence_repair_chunk WHERE connector_instance_id = ?", [id]);
  await addChunk(A_CONNECTION, 3);
  await addChunk(B_CONNECTION, 5);
  await addChunk(orphan, 7);
  const beforeA = await chunkOf(A_CONNECTION);
  const beforeB = await chunkOf(B_CONNECTION);
  assert.equal(beforeA.length, 1);
  assert.equal(beforeB.length, 1);
  assert.equal((await chunkOf(orphan)).length, 1);

  // The system had not seen B at discovery. Rechecking under the instance
  // fence finds B's canonical connection; that is not permission to reset it.
  await __testOnlyRepairWithDiscoveredRow(install(), B_CONNECTION);
  assert.deepEqual(await chunkOf(B_CONNECTION), beforeB);
  // A checkpoint that began before this connection was created belongs to an
  // earlier connection with the same id, so it goes; the live one's stays.
  await query("UPDATE connector_summary_evidence_repair_chunk SET started_at = '2025-12-31' WHERE connector_instance_id = ?", [A_CONNECTION]);
  await __testOnlyRepairWithDiscoveredRow(install(), A_CONNECTION);
  assert.deepEqual(await chunkOf(A_CONNECTION), []);
  await addChunk(A_CONNECTION, 3);
  await __testOnlyRepairWithDiscoveredRow(install(), orphan);
  assert.deepEqual(await chunkOf(orphan), []);
  assert.deepEqual(await chunkOf(A_CONNECTION), beforeA);
  assert.deepEqual(await chunkOf(B_CONNECTION), beforeB);
});
