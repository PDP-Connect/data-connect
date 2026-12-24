// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Grant fan-in SHALL NOT bind to a phantom default-account connection.
 *
 * Regression for `openspec/changes/separate-connector-catalog-from-connections/`
 * (Requirement: "Grant resolution SHALL NOT bind to a non-existent connection").
 *
 * Before the fix, the dashboard / catalog read (`listConnectorSummaries`)
 * called `ensureDefaultAccountConnection` for every registered public
 * connector when the owner had zero connections. That `upsert` persisted a
 * `status:'active'` default-account `connector_instances` row, which then
 * leaked into grant fan-in resolution: a grant naming a `connector_id`
 * without pinning a `connector_instance_id` would resolve to that phantom
 * binding and read across a connection the owner never created.
 *
 * After the fix, a read persists nothing. A resolved grant keeps its frozen
 * instance handle without widening to a synthesized default connection.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { listActiveBindingsForGrant, listGrantedConnectionsForStream, resolveFanInBindings } from "../server/connection-identity.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { listConnectorSummaries } from "../server/ref-control.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";

import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
const defaultOwnerScope = personScopeFromCheckedSubject("owner_local", "owner_session");
const SOURCE_ID = "https://test.pdpp.dev/connectors/grant-fail-closed";
const CONNECTOR_ID = "grant-fail-closed";
const STREAM = "messages";

const listedManifest = withFixtureSourceDeclaration(
  {
    // Supported so it would have been materialized by the old read-time
    // catalog fan-out — the exact shape that produced phantom bindings.
    capabilities: { public_listing: { tier: "supported" } },
    connector_id: CONNECTOR_ID,
    display_name: "Grant Fail-Closed Connector",
    manifest_uri: SOURCE_ID,
    protocol_version: "0.1.0",
    streams: [
      {
        name: STREAM,
        primary_key: ["id"],
        schema: {
          properties: {
            id: { type: "string" },
          },
          required: ["id"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  },
  { sourceId: SOURCE_ID }
);

function withDb(fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    initDb();
    try {
      await fn();
    } finally {
      closeDb();
    }
  };
}

test(
  "a dashboard read persists no phantom connection and resolved grant fan-in does not widen",
  withDb(async () => {
    await registerConnector(listedManifest);

    const store = createSqliteConnectorInstanceStore();
    assert.equal(
      store.listByOwner(OWNER_AUTH_DEFAULT_SUBJECT_ID).length,
      0,
      "pre-condition: owner has zero connections for the registered connector"
    );

    // Simulate the owner viewing the dashboard / catalog. This is the read
    // that previously materialized a phantom default-account connection.
    const summaries = await listConnectorSummaries(null, { scope: defaultOwnerScope });
    assert.equal(summaries.length, 0, "owner with zero connections sees zero connections after the read");
    assert.equal(
      store.listByOwner(OWNER_AUTH_DEFAULT_SUBJECT_ID).length,
      0,
      "the read persisted no connector_instances row (no phantom connection)"
    );

    // The owner has no current active binding for this connector.
    const active = await listActiveBindingsForGrant({
      connectorId: CONNECTOR_ID,
      ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    });
    assert.deepEqual(active, [], "no active binding exists for an unconnected connector");

    await assert.rejects(
      resolveFanInBindings({
        authorizedInstanceIds: ["cin_unconnected"],
        connectorId: CONNECTOR_ID,
        ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
      }),
      { code: "grant_invalid" },
      "a grant over an instance of which nothing is stored is refused"
    );
    assert.equal(
      store.listByOwner(OWNER_AUTH_DEFAULT_SUBJECT_ID).length,
      0,
      "resolution does not synthesize or persist a replacement default connection"
    );
  })
);

test(
  "on a server that has had people, a grant read that names no person reads no connection",
  withDb(async () => {
    await registerConnector(listedManifest);
    const now = new Date().toISOString();
    await createSqliteConnectorInstanceStore().upsert({
      connectorId: CONNECTOR_ID,
      connectorInstanceId: "cin_owned_by_a",
      createdAt: now,
      displayName: "A's account",
      ownerSubjectId: "person_fan_in_a",
      sourceBinding: { fixture: "cin_owned_by_a" },
      sourceBindingKey: "cin_owned_by_a",
      sourceKind: "account",
      status: "active",
      updatedAt: now,
    });
    const insert = getDb().prepare("INSERT INTO people (person_id, subject_id, name, created_at) VALUES (?, ?, ?, 0)");
    insert.run("p_fan_in_a", "person_fan_in_a", "A");
    insert.run("p_fan_in_b", "person_fan_in_b", "B");
    const read = async (ownerSubjectId: string | null) =>
      (await resolveFanInBindings({ authorizedInstanceIds: ["cin_owned_by_a"], connectorId: CONNECTOR_ID, ownerSubjectId })).bindings.map(
        (binding) => binding.connectorInstanceId
      );

    assert.deepEqual(await read("person_fan_in_a"), ["cin_owned_by_a"], "control: its owner's grant reads it");
    assert.deepEqual(await read("person_fan_in_b"), [], "another person's grant does not");
    assert.deepEqual(await read(null), [], "a read that names no person does not");

    // Schema discovery offers exactly what the read returns, by the same rule: never a connection it then refuses.
    const offered = async (ownerSubjectId: string) =>
      (await listGrantedConnectionsForStream({ authorizedInstanceIds: ["cin_owned_by_a"], connectorId: CONNECTOR_ID, ownerSubjectId })).map(
        (connection) => connection.connection_id
      );
    assert.deepEqual(await offered("person_fan_in_a"), ["cin_owned_by_a"], "control: discovery offers its owner the connection");
    assert.deepEqual(await offered("person_fan_in_b"), [], "discovery offers another person nothing the read would refuse");
    // Its records stay stored without the row that says whose they are, so they are refused, not left out.
    getDb()
      .prepare(
        "INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at) VALUES (?, ?, 'items', 'r1', '{}', ?)"
      )
      .run(CONNECTOR_ID, "cin_owned_by_a", now);
    getDb().prepare("DELETE FROM connector_instances WHERE connector_instance_id = ?").run("cin_owned_by_a");
    await assert.rejects(read("person_fan_in_a"), { code: "grant_invalid" }, "once its row is gone, its owner's grant is refused");
    await assert.rejects(offered("person_fan_in_a"), { code: "grant_invalid" }, "and so is discovery");
  })
);
