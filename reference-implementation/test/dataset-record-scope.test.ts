// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { readRecordSourceCheckpoint } from "../server/record-source-checkpoint.ts";
import {
  getDatasetBlobBytes,
  getDatasetRecordChangesBytes,
  getDatasetRecordsAggregate,
  getDatasetRecordTimeBounds,
  getRecord,
  getRecordFieldWindow,
  listAllStreams,
  listRowsForAggregation,
  listStreams,
} from "../server/records.ts";
import { createBlobStore } from "../server/stores/blob-store.ts";
import {
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
} from "../server/stores/connector-instance-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const CONNECTOR = "dataset_scope_connector";
const EARLIER = "2026-12-08T12:00:00.000Z";
const PERSON_A = scopeFor("person_a");
const PERSON_B = scopeFor("person_b");
const PERSON_C = scopeFor("person_c");
const POSTGRES_PLACEHOLDER = /\$\d+/g;
const POSTGRES_JSON_CAST = /::jsonb/g;

async function execute(sql: string, params: (string | number | Buffer)[]): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(sql, params);
  } else {
    getDb().prepare(sql.replace(POSTGRES_PLACEHOLDER, "?").replace(POSTGRES_JSON_CAST, "")).run(...params);
  }
}

async function seedDataset(connectionId: string, time: string, size: number): Promise<void> {
  const deleted = isPostgresStorageBackend() ? "FALSE" : "0";
  const primaryKeyColumn = isPostgresStorageBackend() ? ", primary_key_text" : "";
  const primaryKeyValue = isPostgresStorageBackend() ? ", 'key'" : "";
  const params = [CONNECTOR, connectionId, JSON.stringify({ created_at: time, id: "key" }), time];
  await execute(
    `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted${primaryKeyColumn})
     VALUES ($1, $2, 'events', 'key', $3::jsonb, $4, 1, ${deleted}${primaryKeyValue})`,
    params
  );
  await execute(
    `INSERT INTO record_changes(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted)
     VALUES ($1, $2, 'events', 'key', $3::jsonb, $4, 1, ${deleted})`,
    params
  );
  await execute(
    `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256, data)
     VALUES ($1, $2, $3, 'events', 'key', 'text/plain', $4, $5, $6)`,
    [`blob_${connectionId}`, CONNECTOR, connectionId, size, `hash_${connectionId}`, Buffer.alloc(size, 1)]
  );
}

async function seedConnector(): Promise<void> {
  await execute("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, $2::jsonb, $3)", [
    CONNECTOR,
    JSON.stringify({ connector_id: CONNECTOR, streams: [{ consent_time_field: "created_at", name: "events" }] }),
    EARLIER,
  ]);
}

async function seedConnection(connectionId: string, person: ReturnType<typeof scopeFor>): Promise<void> {
  const store = isPostgresStorageBackend() ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
  await store.upsert({
    connectorId: CONNECTOR,
    connectorInstanceId: connectionId,
    createdAt: EARLIER,
    displayName: connectionId,
    ownerSubjectId: person.personId,
    sourceBinding: { kind: "account" },
    sourceBindingKey: connectionId,
    sourceKind: "account",
    status: "active",
    updatedAt: EARLIER,
  });
}

eachBackend("dataset reads count the checked person's connections", async () => {
  await seedConnector();
  await seedConnection("a", PERSON_A);
  await seedConnection("b", PERSON_B);
  await seedDataset("a", EARLIER, 7);

  const first = await getDatasetRecordsAggregate(PERSON_A);
  const firstChangeBytes = await getDatasetRecordChangesBytes(PERSON_A);
  assert.equal(first.record_count, 1);
  assert.ok(first.record_json_bytes > 0);
  assert.ok(firstChangeBytes > 0);
  assert.equal(await getDatasetBlobBytes(PERSON_A), 7);
  assert.deepEqual(await getDatasetRecordTimeBounds(PERSON_A), { earliest: EARLIER, latest: EARLIER });

  assert.equal((await getDatasetRecordsAggregate(PERSON_B)).record_count, 0);
  assert.equal(Array.from(await listRowsForAggregation(PERSON_A, "a", "events")).length, 1);
  assert.deepEqual(Array.from(await listRowsForAggregation(PERSON_B, "a", "events")), []);
  assert.equal(await getDatasetRecordChangesBytes(PERSON_B), 0);
  assert.equal(await getDatasetBlobBytes(PERSON_B), 0);
  assert.deepEqual(await getDatasetRecordTimeBounds(PERSON_B), { earliest: null, latest: null });

  await execute(
    `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256)
     VALUES ('legacy_blob', $1, 'unregistered', 'events', 'key', 'text/plain', 3, 'legacy_blob')`,
    [CONNECTOR]
  );
  assert.equal(await getDatasetBlobBytes(PERSON_A), 7, "dataset blob totals require a registered owner");
});

eachBackend("blob reads preserve shared content and list only the checked person's bindings", async () => {
  await seedConnector();
  await seedConnection("a", PERSON_A);
  await seedConnection("b", PERSON_B);
  await seedDataset("a", EARLIER, 7);
  await execute(
    `INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key, json_path)
     VALUES ('blob_a', $1, 'b', 'events', 'key', '/body')`,
    [CONNECTOR]
  );

  const store = createBlobStore();
  assert.deepEqual((await store.loadContentAddressedBlob(PERSON_A, "blob_a"))?.data, Buffer.alloc(7, 1));
  assert.deepEqual((await store.loadContentAddressedBlob(PERSON_B, "blob_a"))?.data, Buffer.alloc(7, 1));
  assert.equal(await store.loadContentAddressedBlob(PERSON_C, "blob_a"), null);
  assert.equal(await store.loadBlobSize(PERSON_A, "blob_a"), 7);
  assert.equal(await store.loadBlobSize(PERSON_B, "blob_a"), 7);
  assert.equal(await store.loadBlobSize(PERSON_C, "blob_a"), null);
  assert.deepEqual((await store.listBlobBindings(PERSON_A, "blob_a")).map((row) => row.connector_instance_id), ["a"]);
  assert.deepEqual((await store.listBlobBindings(PERSON_B, "blob_a", { limit: 1 })).map((row) => row.connector_instance_id), ["b"]);
  assert.deepEqual(await store.listBlobBindings(PERSON_C, "blob_a"), []);
  assert.equal(await getDatasetBlobBytes(PERSON_B), 0, "shared content is attributed only to the originating connection");
});

eachBackend("record details and field windows require the checked connection owner", async () => {
  await seedConnector();
  await seedConnection("a", PERSON_A);
  await seedConnection("b", PERSON_B);
  await seedDataset("a", EARLIER, 7);
  const target = { connector_id: CONNECTOR, connector_instance_id: "a" };
  const manifest = { streams: [{ name: "events", schema: { properties: { id: { type: "string" } }, required: ["id"] } }] };
  const grant = { streams: [{ fields: ["id"], name: "events" }] };

  assert.equal((await getRecord(PERSON_A, target, "events", "key", grant, manifest)).data?.id, "key");
  await assert.rejects(getRecord(PERSON_B, target, "events", "key", grant, manifest), { code: "not_found" });
  const result = await getRecordFieldWindow(PERSON_A, target, "events", "key", "id", grant, manifest);
  assert.equal(result.window.text, "key");
  await assert.rejects(
    getRecordFieldWindow(PERSON_B, target, "events", "key", "id", grant, manifest),
    { code: "not_found" }
  );
});

eachBackend("record checkpoints bind generation and counters to the checked connection owner", async () => {
  await seedConnector();
  await seedConnection("a", PERSON_A);
  await seedConnection("b", PERSON_B);
  await execute("UPDATE connector_instances SET record_reset_generation = 7 WHERE connector_instance_id = $1", ["a"]);
  await execute(
    "INSERT INTO version_counter(connector_instance_id, connector_id, stream, max_version) VALUES ($1, $2, 'events', 11)",
    ["a", CONNECTOR]
  );

  assert.deepEqual(await readRecordSourceCheckpoint(PERSON_A, "a"), {
    reset_generation: "7",
    streams: [{ max_version: "11", stream: "events" }],
  });
  assert.deepEqual(await readRecordSourceCheckpoint(PERSON_B, "a"), { reset_generation: "0", streams: [] });
});

eachBackend("stream summaries bind grouped and grant-filtered counts to the checked connection owner", async () => {
  await seedConnector();
  await seedConnection("a", PERSON_A);
  await seedConnection("b", PERSON_B);
  await seedDataset("a", EARLIER, 7);

  const target = { connector_id: CONNECTOR, connector_instance_id: "a" };
  const manifest = { streams: [{ name: "events" }] };
  const unrestricted = { streams: [{ name: "events" }] };
  const restricted = { streams: [{ name: "events", resources: ["key"] }] };
  assert.equal((await listAllStreams(PERSON_A, target))[0]?.record_count, 1);
  assert.deepEqual(await listAllStreams(PERSON_B, target), []);
  assert.equal((await listStreams(PERSON_A, target, unrestricted, manifest))[0]?.record_count, 1);
  assert.equal((await listStreams(PERSON_B, target, unrestricted, manifest))[0]?.record_count, 0);
  assert.equal((await listStreams(PERSON_A, target, restricted, manifest))[0]?.record_count, 1);
  assert.equal((await listStreams(PERSON_B, target, restricted, manifest))[0]?.record_count, 0);
});
