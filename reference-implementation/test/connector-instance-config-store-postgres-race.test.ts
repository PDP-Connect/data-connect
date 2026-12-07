// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Concurrent configuration writes on PostgreSQL must leave one coherent
 * active revision, as the SQLite store does inside one write transaction.
 * The owner can confirm in two tabs at once, or an agent can propose while
 * the owner confirms.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  type ConfigProvenance,
  ConfigStaleWriteError,
  createPostgresConnectorInstanceConfigStore,
} from "../server/stores/connector-instance-config-store.ts";
import { createPostgresConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-07T12:00:00.000Z";
const OWNER = "owner-1";
const ROUNDS = 8;
const SKIP = configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset";

const PROVENANCE = {
  isExplicit: true,
  origin: "owner",
  setAt: NOW,
  setBy: "owner",
  sourceOfChange: "test: concurrent configuration writes",
} as ConfigProvenance;

async function withPostgres(callback: () => Promise<void>): Promise<void> {
  assert.ok(configuredPostgresTestUrl, "PDPP_TEST_POSTGRES_URL is required for this test");
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: configuredPostgresTestUrl,
      databaseName: `pdpp_config_race_${randomUUID().replaceAll("-", "")}`,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await callback();
    }
  );
}

async function seedConnection(connectorInstanceId: string): Promise<void> {
  await postgresQuery(
    `INSERT INTO connectors(connector_id, manifest, created_at) VALUES($1, $2::jsonb, $3)
     ON CONFLICT(connector_id) DO NOTHING`,
    ["slack", JSON.stringify({ connector_id: "slack" }), NOW]
  );
  const written = await createPostgresConnectorInstanceStore().upsert({
    connectorId: "slack",
    connectorInstanceId,
    createdAt: NOW,
    displayName: connectorInstanceId,
    ownerSubjectId: OWNER,
    sourceBinding: { kind: "account" },
    sourceBindingKey: `binding-${connectorInstanceId}`,
    sourceKind: "account",
    status: "active",
    updatedAt: NOW,
  });
  assert.ok(written, "connection fixture must be created");
}

async function activeState(connectorInstanceId: string): Promise<{ active: number[]; pointer: number | null }> {
  const rows = await postgresQuery<{ revision: string }>(
    `SELECT revision FROM connector_instance_config_revisions
      WHERE connector_instance_id = $1 AND status = 'active' ORDER BY revision`,
    [connectorInstanceId]
  );
  const pointer = await postgresQuery<{ active_revision: string }>(
    "SELECT active_revision FROM connector_instance_config_current WHERE connector_instance_id = $1",
    [connectorInstanceId]
  );
  return {
    active: rows.rows.map((row) => Number(row.revision)),
    pointer: pointer.rows[0] ? Number(pointer.rows[0].active_revision) : null,
  };
}

test("concurrent confirms of two proposals leave exactly one active revision, named by the pointer", { skip: SKIP }, async () => {
  await withPostgres(async () => {
    const store = createPostgresConnectorInstanceConfigStore();
    for (let round = 0; round < ROUNDS; round += 1) {
      const id = `cin_confirm_race_${round}`;
      await seedConnection(id);
      const first = await store.propose({
        baseEpoch: 1,
        baseRevision: 0,
        config: { CHANNEL_ALLOWLIST: ["C01"] },
        connectorInstanceId: id,
        provenance: PROVENANCE,
      });
      const second = await store.propose({
        baseEpoch: 1,
        baseRevision: 0,
        config: { CHANNEL_ALLOWLIST: ["C02"] },
        connectorInstanceId: id,
        provenance: PROVENANCE,
      });
      assert.equal(first.status, "proposed");
      assert.equal(second.status, "proposed");

      await Promise.allSettled(
        [first.revision, second.revision].map((revision) =>
          store.confirm({ authenticatedOwnerSubjectId: OWNER, confirmedAt: NOW, connectorInstanceId: id, revision })
        )
      );

      const state = await activeState(id);
      assert.equal(state.active.length, 1, `round ${round}: active revisions ${JSON.stringify(state.active)}`);
      assert.equal(state.pointer, state.active[0], `round ${round}: the pointer must name the active revision`);
    }
  });
});

test("concurrent transport proposals on the same base give one success and one stale-write refusal", { skip: SKIP }, async () => {
  await withPostgres(async () => {
    const store = createPostgresConnectorInstanceConfigStore();
    for (let round = 0; round < ROUNDS; round += 1) {
      const id = `cin_propose_race_${round}`;
      await seedConnection(id);
      const results = await Promise.allSettled(
        [true, false].map((skipFiles) =>
          store.propose({
            baseEpoch: 1,
            baseRevision: 0,
            config: { SKIP_FILES: skipFiles },
            connectorInstanceId: id,
            provenance: PROVENANCE,
          })
        )
      );

      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      assert.equal(fulfilled.length, 1, `round ${round}: exactly one proposal must win`);
      assert.equal(rejected.length, 1, `round ${round}: the other proposal must be refused`);
      assert.ok(
        rejected[0]?.reason instanceof ConfigStaleWriteError,
        `round ${round}: the refusal must be a stale write, got ${String(rejected[0]?.reason)}`
      );
      const state = await activeState(id);
      assert.equal(state.active.length, 1, `round ${round}: active revisions ${JSON.stringify(state.active)}`);
      assert.equal(state.pointer, state.active[0], `round ${round}: the pointer must name the active revision`);
    }
  });
});
