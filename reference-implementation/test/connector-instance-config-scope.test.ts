// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createConnectorInstanceConfigStore } from "../server/stores/connector-instance-config-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const NOW = "2026-08-22T13:41:00.000Z";

async function seedOwnerConnection() {
  if (isPostgresStorageBackend()) {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ('slack', '{}', $1)", [NOW]);
    await postgresQuery(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at
       ) VALUES ('cin_a', 'person_a', 'slack', 'Slack', 'active', 'account', 'cin_a', '{}', $1, $1)`,
      [NOW]
    );
    return;
  }

  const db = getDb();
  db.prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ('slack', '{}', ?)").run(NOW);
  db.prepare(
    `INSERT INTO connector_instances(
       connector_instance_id, owner_subject_id, connector_id, display_name, status,
       source_kind, source_binding_key, source_binding_json, created_at, updated_at
     ) VALUES ('cin_a', 'person_a', 'slack', 'Slack', 'active', 'account', 'cin_a', '{}', ?, ?)`
  ).run(NOW, NOW);
}

eachBackend("connector config lists and changes revisions only for their connection owner", async () => {
  await seedOwnerConnection();
  const owner = personScopeFromCheckedSubject("person_a", "owner_session");
  const other = personScopeFromCheckedSubject("person_b", "owner_session");
  const store = createConnectorInstanceConfigStore();

  const proposal = {
    baseEpoch: 1,
    baseRevision: 0,
    config: { CHANNEL_ALLOWLIST: ["C01"] },
    connectorInstanceId: "cin_a",
    provenance: {
      isExplicit: true,
      origin: "owner" as const,
      setAt: NOW,
      setBy: owner.personId,
      sourceOfChange: "owner settings",
    },
  };
  const first = await store.propose(owner, proposal);
  const confirm = { connectorInstanceId: "cin_a", revision: first.revision, confirmedAt: NOW };
  const active = await store.confirm(owner, confirm);
  const nextProposal = { ...proposal, baseRevision: active.revision, config: { CHANNEL_ALLOWLIST: ["C02"] } };
  const pending = await store.propose(owner, nextProposal);

  assert.deepEqual(await store.listRevisions(owner, "cin_a"), [pending, active]);
  assert.deepEqual(await store.listRevisions(other, "cin_a"), []);

  const pointer = await store.getCurrentPointer("cin_a");
  assert.equal(pointer?.activeRevision, active.revision);
  await assert.rejects(store.propose(other, nextProposal), /authenticated owner subject does not own/);
  await assert.rejects(store.confirm(other, { ...confirm, revision: pending.revision }), /authenticated owner subject does not own/);
  await assert.rejects(
    store.reject(other, { connectorInstanceId: "cin_a", rejectedAt: NOW, revision: pending.revision }),
    /authenticated owner subject does not own/
  );
  assert.deepEqual(await store.listRevisions(owner, "cin_a"), [pending, active]);
  assert.deepEqual(await store.getCurrentPointer("cin_a"), pointer);

  await assert.rejects(
    store.propose(owner, { ...proposal, connectorInstanceId: "missing_connection" }),
    /authenticated owner subject does not own/
  );
});
