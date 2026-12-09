// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createAttention } from "../runtime/attention.ts";
import {
  createConnectorAttentionStore,
  resetDefaultConnectorAttentionStoreCache,
} from "../server/stores/connector-attention-store.ts";
import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const NOW = "2040-06-01T00:00:00.000Z";
const CONNECTOR_ID = "cnn_attn_isolation_test";
const A_SUBJECT = "person_a_subject";
const B_SUBJECT = "person_b_subject";
const A_INSTANCE = "cin_attn_a";
const B_INSTANCE = "cin_attn_b";
const A_ATTENTION_ID = "att_isolation_a";
const B_ATTENTION_ID = "att_isolation_b";

async function seedConnectorInstances(): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `INSERT INTO connectors(connector_id, manifest) VALUES($1, $2) ON CONFLICT (connector_id) DO NOTHING`,
      [CONNECTOR_ID, JSON.stringify({ connector_id: CONNECTOR_ID, streams: [] })]
    );
    for (const [instanceId, owner] of [
      [A_INSTANCE, A_SUBJECT],
      [B_INSTANCE, B_SUBJECT],
    ] as [string, string][]) {
      await postgresQuery(
        `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
         VALUES($1, $2, $3, 'Test', 'account', $4, $5, $6)`,
        [instanceId, owner, CONNECTOR_ID, `binding-${instanceId}`, NOW, NOW]
      );
    }
  } else {
    const db = getDb();
    db.prepare(
      `INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING`
    ).run(CONNECTOR_ID, JSON.stringify({ connector_id: CONNECTOR_ID, streams: [] }));
    for (const [instanceId, owner] of [
      [A_INSTANCE, A_SUBJECT],
      [B_INSTANCE, B_SUBJECT],
    ] as [string, string][]) {
      db.prepare(
        `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
         VALUES(?, ?, ?, 'Test', 'account', ?, ?, ?)`
      ).run(instanceId, owner, CONNECTOR_ID, `binding-${instanceId}`, NOW, NOW);
    }
  }
}

function makeAttention(id: string, connectorId: string): ReturnType<typeof createAttention> {
  return createAttention({
    connection_id: connectorId,
    dedupe_key: `dk_${id}`,
    id,
    now: NOW,
    owner_action: "operate_attachment",
    progress_posture: "blocked",
    reason_code: "manual_action_required",
    response_contract: "response_required",
    sensitivity: "non_secret",
  });
}

eachBackend("person B cannot read or write person A's attention records", async () => {
  resetDefaultConnectorAttentionStoreCache();
  await seedConnectorInstances();
  const store = createConnectorAttentionStore();
  const scopeA = scopeFor(A_SUBJECT);
  const scopeB = scopeFor(B_SUBJECT);

  // Person A writes an attention record on their connection.
  await store.upsertAttention(scopeA, {
    connectorId: CONNECTOR_ID,
    connectorInstanceId: A_INSTANCE,
    record: makeAttention(A_ATTENTION_ID, CONNECTOR_ID),
  });

  // Person B writes their own record on their own connection (confirms B's scope works).
  await store.upsertAttention(scopeB, {
    connectorId: CONNECTOR_ID,
    connectorInstanceId: B_INSTANCE,
    record: makeAttention(B_ATTENTION_ID, CONNECTOR_ID),
  });

  // B cannot read A's record by ID.
  const readById = await store.getAttentionById(scopeB, A_ATTENTION_ID);
  assert.equal(readById, null, "B must not read A's attention by ID");

  // B cannot see A's record in a list.
  const listForA = await store.listOpenAttentionForConnection(scopeB, {
    connectorId: CONNECTOR_ID,
    connectorInstanceId: A_INSTANCE,
  });
  assert.equal(listForA.length, 0, "B must not list A's attention for A's connection");

  // B cannot see A's record in a batched lookup.
  const byIds = await store.listOpenAttentionByConnectorInstanceIds(scopeB, [A_INSTANCE]);
  assert.equal(byIds.get(A_INSTANCE)?.length ?? 0, 0, "B must not see A's attention in batched lookup");

  // B cannot transition A's record.
  const transitioned = await store.transitionAttention(scopeB, { attentionId: A_ATTENTION_ID, to: "acknowledged" });
  assert.equal(transitioned, null, "B must not transition A's attention");

  // Verify A's record is still open (not modified by B's transition attempt).
  const aRecord = await store.getAttentionById(scopeA, A_ATTENTION_ID);
  assert.ok(aRecord, "A's record must still exist after B's transition attempt");
  assert.equal(aRecord.lifecycle, "open", "A's record lifecycle must still be open");

  // B cannot record a notification outcome on A's record.
  const outcome = await store.recordNotificationOutcomeById(scopeB, {
    attentionId: A_ATTENTION_ID,
    outcome: "sent",
  });
  assert.equal(outcome, null, "B must not record notification outcome on A's attention");

  // B cannot overwrite A's record via upsert (insert path: B's scope rejects A's connection).
  await store.upsertAttention(scopeB, {
    connectorId: CONNECTOR_ID,
    connectorInstanceId: A_INSTANCE,
    record: makeAttention(A_ATTENTION_ID, CONNECTOR_ID),
  });
  const aAfterBUpsert = await store.getAttentionById(scopeA, A_ATTENTION_ID);
  assert.ok(aAfterBUpsert, "A's record must survive B's cross-scope upsert attempt");
  assert.equal(aAfterBUpsert.lifecycle, "open", "A's record must not be overwritten by B's upsert");

  // B can still read and modify their own record (scope is not broken for the legitimate path).
  const bRecord = await store.getAttentionById(scopeB, B_ATTENTION_ID);
  assert.ok(bRecord, "B must be able to read their own attention record");
  assert.equal(bRecord.lifecycle, "open");
  const bTransitioned = await store.transitionAttention(scopeB, { attentionId: B_ATTENTION_ID, to: "acknowledged" });
  assert.ok(bTransitioned, "B must be able to transition their own attention record");
  assert.equal(bTransitioned.lifecycle, "acknowledged");
});
