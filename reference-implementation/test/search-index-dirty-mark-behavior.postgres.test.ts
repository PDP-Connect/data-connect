// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import {
  closePostgresStorage,
  getPostgresPool,
  initPostgresStorage,
  postgresQuery,
} from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { currentStorageGeneration } from "../server/storage-generation.ts";
import { createPostgresConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import {
  markSearchIndexDirtyPostgres,
  markStartupSearchIndexFailure,
} from "../server/stores/search-index-dirty-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";

const POSTGRES_URL = process.env.PDPP_TEST_POSTGRES_URL;
const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: "dirty-mark-behavior",
    display_name: "Dirty mark behavior",
    manifest_uri: "https://registry.pdpp.dev/connectors/dirty-mark-behavior",
    protocol_version: "0.1.0",
    streams: [
      {
        name: "items",
        primary_key: ["id"],
        query: { search: { lexical_fields: ["subject"] } },
        schema: {
          properties: { id: { type: "string" }, subject: { type: "string" } },
          required: ["id", "subject"],
          type: "object",
        },
        selection: { fields: true, resources: true },
        semantics: "append_only",
      },
    ],
    version: "0.1.0",
  },
  { sourceId: "https://registry.pdpp.dev/connectors/dirty-mark-behavior" }
);

if (POSTGRES_URL) {
  test("Postgres dirty-mark production paths persist whether a full check is needed", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: POSTGRES_URL,
        databaseName: `pdpp_dirty_mark_${process.pid.toString(16).padStart(8, "0").slice(-8)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          await registerConnector(manifest);
          const { connectorInstanceId } = await createPostgresConnectorInstanceStore().ensureDefaultAccountConnection({
            connectorId: "dirty-mark-behavior",
            now: new Date().toISOString(),
            ownerSubjectId: "owner_dirty_mark_behavior",
          });
          await ingestRecord(
            { connector_id: "dirty-mark-behavior", connector_instance_id: connectorInstanceId },
            {
              data: { id: "ingest", subject: "ingest path" },
              emitted_at: "2026-11-30T00:00:00.000Z",
              key: "ingest",
              stream: "items",
            },
            { deferIndexes: true }
          );
          const readFlag = async (instanceId: string) => {
            const { rows } = await postgresQuery<{ needs_full_check: number }>(
              "SELECT needs_full_check FROM search_index_dirty WHERE connector_instance_id = $1 AND stream = 'items'",
              [instanceId]
            );
            return rows[0]?.needs_full_check;
          };
          assert.equal(await readFlag(connectorInstanceId), 0, "record ingest needs incremental checking");

          await registerConnector(manifest, { queueDerivedRepair: true, skipDerivedRepair: true });
          assert.equal(await readFlag(connectorInstanceId), 1, "manifest publication queues a full check");

          await markStartupSearchIndexFailure({
            connectorId: "dirty-mark-behavior",
            connectorInstanceId,
            generation: currentStorageGeneration(),
          });
          assert.equal(await readFlag(connectorInstanceId), 1, "startup failure preserves full-check debt");

          const explicitInstance = "cin_dirty_mark_explicit";
          await markSearchIndexDirtyPostgres(
            getPostgresPool(),
            { connectorId: "dirty-mark-behavior", connectorInstanceId: explicitInstance, stream: "items" },
            new Date().toISOString(),
            true
          );
          assert.equal(await readFlag(explicitInstance), 1, "explicit full-check marks set the flag");
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
}
