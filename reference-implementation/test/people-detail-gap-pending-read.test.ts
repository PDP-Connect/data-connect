// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person's pending-gap read lists gaps of connections that person owns, and of connections with no owner on file yet,
 * and nothing for a connection another person owns. Both backends.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  getDefaultConnectorDetailGapStore,
  type PendingGapListOptions,
} from "../server/stores/connector-detail-gap-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const CONNECTOR = "test.connector";

interface Store {
  listPendingGapsForPerson(
    person: ReturnType<typeof personScopeFromCheckedSubject>,
    options: PendingGapListOptions
  ): Promise<Array<{ connector_instance_id: string }>>;
  upsertPendingGap(input: Record<string, unknown>): Promise<unknown>;
}

async function exec(sql: string, params: unknown[]): Promise<void> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    await postgresQuery(sql.replace(/\?/gu, () => `$${++index}`), params);
    return;
  }
  getDb()
    .prepare(sql)
    .run(...params);
}

async function addConnection(id: string, owner: string | null): Promise<void> {
  await exec(`INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING`, [
    CONNECTOR,
    JSON.stringify({ connector_id: CONNECTOR, streams: [{ name: "messages" }] }),
  ]);
  await exec(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name,
       source_kind, source_binding_key, created_at, updated_at)
     VALUES(?, ?, ?, 'Test', 'account', ?, '2026-01-01', '2026-01-01')`,
    [id, owner, CONNECTOR, `binding-${id}`]
  );
}

eachBackend("a person's pending-gap read lists only connections that person owns or none has registered", async () => {
  const store = getDefaultConnectorDetailGapStore() as Store;
  const a = personScopeFromCheckedSubject("person_a", "owner_session");
  const b = personScopeFromCheckedSubject("person_b", "owner_session");
  const connections = [
    ["cin_a", "person_a"],
    ["cin_b", "person_b"],
    ["cin_unregistered", null],
  ] as const;
  for (const [id, owner] of connections) {
    if (owner) {
      await addConnection(id, owner);
    }
    await store.upsertPendingGap({
      connectorId: CONNECTOR,
      connectorInstanceId: id,
      reason: "rate_limited",
      recordKey: `record-${id}`,
      stream: "messages",
    });
  }
  const read = async (person: typeof a, connectorInstanceId: string) =>
    (await store.listPendingGapsForPerson(person, { connectorId: CONNECTOR, connectorInstanceId })).map(
      (gap) => gap.connector_instance_id
    );

  assert.deepEqual(await read(a, "cin_a"), ["cin_a"]);
  assert.deepEqual(await read(b, "cin_b"), ["cin_b"]);
  // Another person's connection lists nothing, whatever the filters say.
  assert.deepEqual(await read(a, "cin_b"), []);
  assert.deepEqual(await read(b, "cin_a"), []);
  // A connection with no owner on file yet stays visible, as it was before people were told apart.
  assert.deepEqual(await read(a, "cin_unregistered"), ["cin_unregistered"]);
});
