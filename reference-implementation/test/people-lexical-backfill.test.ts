// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { getConnectorManifest } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { __setLexicalBackfillPhaseHookForTest, lexicalIndexBackfillForManifest } from "../server/search.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";

type BackfillManifest = NonNullable<NonNullable<Parameters<typeof lexicalIndexBackfillForManifest>[0]>["manifest"]>;

test("an unpinned lexical backfill repairs active connections belonging to both people", async (t) => {
  const world = await startPeopleWorld();
  t.after(() => world.close());
  const { A, B } = world.people;
  const { connectorId } = A;
  assert.equal(B.connectorId, connectorId);
  const manifest = (await getConnectorManifest(connectorId)) as BackfillManifest | null;
  assert.ok(manifest);
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId,
    connectorInstanceId: "cin_people_backfill_draft",
    createdAt: now,
    ownerSubjectId: B.subject,
    sourceBinding: { fixture: "backfill-draft" },
    sourceBindingKey: "backfill-draft",
    sourceKind: "account",
    status: "draft",
    updatedAt: now,
  });

  async function deferMessage(connectionId: string, id: string, subject: string): Promise<void> {
    await ingestRecord(
      { connector_id: connectorId, connector_instance_id: connectionId },
      {
        data: { id, received_at: "2026-05-01T00:00:00Z", subject, thread_id: id },
        emitted_at: "2026-05-01T00:00:00Z",
        key: id,
        stream: "messages",
      },
      { deferIndexes: true }
    );
  }

  async function indexedSubject(connectionId: string, key: string): Promise<string | undefined> {
    if (world.backend === "postgres") {
      const result = await postgresQuery<{ text: string }>(
        "SELECT value AS text FROM lexical_search_index WHERE connector_instance_id=$1 AND stream='messages' AND record_key=$2 AND field='subject'",
        [connectionId, key]
      );
      return result.rows[0]?.text;
    }
    const row = getDb()
      .prepare(
        "SELECT text FROM lexical_search_index WHERE connector_instance_id=? AND stream='messages' AND record_key=? AND field='subject'"
      )
      .get(connectionId, key) as { text: string } | undefined;
    return row?.text;
  }

  const aKey = "backfill-message-a";
  const bKey = "backfill-message-b";
  await deferMessage(A.connectionId, aKey, "First person's delayed subject");
  await deferMessage(B.connectionId, bKey, "Second person's delayed subject");
  assert.equal(await indexedSubject(A.connectionId, aKey), undefined);
  assert.equal(await indexedSubject(B.connectionId, bKey), undefined);

  const visited = new Set<unknown>();
  __setLexicalBackfillPhaseHookForTest((phase, scope) => {
    if (phase === "before-instance-fence" && scope.connectorId === connectorId) {
      visited.add(scope.connectorInstanceId);
    }
  });
  try {
    await lexicalIndexBackfillForManifest({ manifest });
    assert.equal(await indexedSubject(A.connectionId, aKey), "First person's delayed subject");
    assert.equal(await indexedSubject(B.connectionId, bKey), "Second person's delayed subject");
    assert.deepEqual(visited, new Set([A.connectionId, B.connectionId]));

    visited.clear();
    await lexicalIndexBackfillForManifest({ manifest: { ...manifest, connector_instance_id: B.connectionId } });
    assert.deepEqual(visited, new Set([B.connectionId]));
  } finally {
    __setLexicalBackfillPhaseHookForTest(null);
  }
});
