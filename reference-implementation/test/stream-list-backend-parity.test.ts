// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An app's list of the kinds of data it may read is the same on both databases: names, counts and dates of what it was
 * approved for, and nothing about the fields it was not.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord, listStreams } from "../server/records.ts";
import {
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-28T12:00:00.000Z";
const CONNECTOR = "list-source";
const manifest = {
  connector_id: CONNECTOR,
  streams: [{ name: "notes", primary_key: ["id"], schema: { properties: { id: { type: "string" }, text: { type: "string" } }, type: "object" } }],
};
const source = {
  connectorId: CONNECTOR,
  connectorInstanceId: "cin_list",
  createdAt: NOW,
  displayName: "List",
  ownerSubjectId: "owner",
  sourceBinding: { kind: "account" },
  sourceBindingKey: "list",
  sourceKind: "account" as const,
  status: "active" as const,
  updatedAt: NOW,
};

async function approvedList(): Promise<void> {
  const target = { connector_id: CONNECTOR, connector_instance_id: source.connectorInstanceId };
  await ingestRecord(target, { data: { id: "a", text: "one" }, emitted_at: NOW, key: "a", stream: "notes" });
  for (const resources of [undefined, ["a"]]) {
    const listed = await listStreams(
      target,
      { streams: [{ fields: ["id"], name: "notes", ...(resources ? { resources } : {}) }] },
      manifest
    );
    assert.deepEqual(
      listed.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== "last_updated"))),
      [{ name: "notes", object: "stream", record_count: 1 }]
    );
  }
}

test("SQLite: an app's stream list names nothing outside its approval", async () => {
  initDb(":memory:");
  try {
    getDb().prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(CONNECTOR, JSON.stringify(manifest), NOW);
    await createSqliteConnectorInstanceStore().upsert(source);
    await approvedList();
  } finally {
    closeDb();
  }
});

test("PostgreSQL: an app's stream list is the one SQLite gives", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: configuredPostgresTestUrl,
      databaseName: `pdpp_stream_list_${randomUUID().replaceAll("-", "")}`,
    },
    async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES($1, $2::jsonb, $3)", [
        CONNECTOR,
        JSON.stringify(manifest),
        NOW,
      ]);
      await createPostgresConnectorInstanceStore().upsert(source);
      await approvedList();
    }
  );
});
