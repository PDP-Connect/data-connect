// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every writer of a connection's rows takes the connection's own row first.
 *
 * A save of records locks `connector_instances` and then writes the size rows and the search marks of the connection.
 * A size row's trigger (`source_revision`) wants the same `connector_instances` row. A writer that starts with a size
 * row can therefore wait for a save that waits for it, and PostgreSQL ends one of the two with "deadlock detected".
 *
 * Here the save is a transaction of the test. It holds the connection's row, the real writer starts and stops at that
 * row, and the save then writes what a save writes, with a short lock limit. If the writer already held one of those
 * rows, the save fails at once: no repeats and no luck are needed.
 *
 * Requires PDPP_TEST_POSTGRES_URL.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
// biome-ignore lint/correctness/noUnresolvedImports: localized test assertion preserves its explicit contract.
import pg from "pg";

import { registerConnector } from "../server/auth.ts";
import { publishConnectorActivation } from "../server/connector-install/activation-authority.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { systemScope } from "../server/person-scope.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  applyRetainedSizeBlobDelta,
  applyRetainedSizeRecordDelta,
  applyRetainedSizeRecordRejectionDelta,
  markRetainedSizeConnectionDirty,
  markRetainedSizeStreamDirty,
  rebuildRetainedSize,
  reconcileDirtyRetainedSize,
  reconcilePersonalRetainedSize,
} from "../server/retained-size-read-model.ts";
import { createPostgresConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { createPostgresDeviceExporterStore } from "../server/stores/device-exporter-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const { Pool } = pg;
const CONNECTOR = "connection_row_lock_probe";
const CONNECTION = "cin_lock_order";
const NOW = "2026-12-25T00:00:00.000Z";
const POSTGRES = { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" };

function manifest(): Record<string, unknown> {
  const uri = "https://registry.pdpp.dev/connectors/connection-row-lock-probe";
  const stream = (name: string) => ({
    name,
    primary_key: ["id"],
    query: { search: { lexical_fields: ["value"] } },
    schema: {
      properties: { id: { type: "string" }, value: { type: "string" } },
      required: ["id", "value"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  });
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: CONNECTOR,
      connector_key: CONNECTOR,
      display_name: "Connection row lock probe",
      manifest_uri: uri,
      protocol_version: "0.1.0",
      streams: [stream("first"), stream("second")],
      version: "1.0.0",
    },
    { sourceId: uri }
  ) as Record<string, unknown>;
}

function addConnection(connectorInstanceId: string): Promise<unknown> {
  return createPostgresConnectorInstanceStore().upsert({
    connectorId: CONNECTOR,
    connectorInstanceId,
    createdAt: NOW,
    displayName: "Probe",
    ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    sourceBinding: { account: connectorInstanceId },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: NOW,
  });
}

async function insertRecord(stream: string): Promise<void> {
  await postgresQuery(
    `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, primary_key_text)
     VALUES($1, $2, $3, 'key', '{"id":"key","value":"text"}'::jsonb, $4, 1, FALSE, 'key')`,
    [CONNECTOR, CONNECTION, stream, NOW]
  );
}

async function insertSizeRows(dirty: { connection: 0 | 1; stream: 0 | 1 }): Promise<void> {
  await postgresQuery(
    "INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, dirty) VALUES($1, $2, 'first', $3)",
    [CONNECTION, CONNECTOR, dirty.stream]
  );
  await postgresQuery(
    "INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty) VALUES($1, $2, $3)",
    [CONNECTION, CONNECTOR, dirty.connection]
  );
}

/** What a save writes besides the records, in its order. */
const SAVE_WRITES = [
  `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision)
   VALUES('${CONNECTION}', '${CONNECTOR}', 'first', 1, '${NOW}', 1)
   ON CONFLICT(connector_instance_id, stream) DO UPDATE SET revision = search_index_dirty.revision + 1`,
  `INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream)
   VALUES('${CONNECTION}', '${CONNECTOR}', 'first')
   ON CONFLICT(connector_instance_id, stream) DO UPDATE SET generation = retained_size_stream.generation + 1`,
  `INSERT INTO retained_size_connection(connector_instance_id, connector_id)
   VALUES('${CONNECTION}', '${CONNECTOR}')
   ON CONFLICT(connector_instance_id) DO UPDATE SET generation = retained_size_connection.generation + 1`,
];
const LOCK_CONNECTION = `SELECT 1 FROM connector_instances WHERE connector_instance_id = '${CONNECTION}' FOR UPDATE`;

interface Case {
  /** What the first transaction holds before the writer starts. */
  holds?: string[];
  /** What it takes while the writer waits. */
  then?: string[];
  /** The writer may give way with a serialization failure. */
  mayGiveWay?: boolean;
  setup?: () => Promise<void>;
  /** The writer does not wait for a busy connection; it leaves it. */
  skips?: boolean;
  writer: () => Promise<unknown>;
  after?: () => Promise<void>;
}

async function runCase(url: string, given: Case): Promise<void> {
  const pool = new Pool({ connectionString: url, max: 2 });
  const save = await pool.connect();
  let writer: Promise<unknown> | undefined;
  try {
    const pid = Number((await save.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
    await save.query("BEGIN");
    // Shorter than deadlock_timeout (1 s): a crossed order ends here, as a lock that is not free, on every run.
    await save.query("SET LOCAL lock_timeout = '400ms'");
    for (const sql of given.holds ?? [LOCK_CONNECTION]) {
      // biome-ignore lint/performance/noAwaitInLoops: one connection, in the order of a save.
      await save.query(sql);
    }
    let finished = false;
    writer = given.writer();
    writer.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      }
    );
    const until = Date.now() + 10_000;
    for (;;) {
      // biome-ignore lint/performance/noAwaitInLoops: polls the state of another backend.
      const waiting = await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
      if (waiting.rowCount || finished) {
        break;
      }
      assert.ok(Date.now() < until, "the writer neither waited for the save nor finished");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(finished, given.skips === true, finished ? "the writer did not wait for the save" : "it waited");
    for (const sql of given.then ?? SAVE_WRITES) {
      // biome-ignore lint/performance/noAwaitInLoops: one connection, in the order of a save.
      await save.query(sql).catch((error: { code?: string }) => {
        assert.notEqual(error.code, "55P03", `the waiting writer already holds a row the save needs: ${sql}`);
        throw error;
      });
    }
    await save.query("COMMIT");
    if (given.mayGiveWay) {
      await writer.catch((error: { code?: string }) => assert.equal(error.code, "40001"));
    } else {
      await writer;
    }
    await given.after?.();
  } finally {
    await save.query("ROLLBACK").catch(() => undefined);
    save.release();
    await writer?.catch(() => undefined);
    await pool.end();
  }
}

const delta = { connectorId: CONNECTOR, connectorInstanceId: CONNECTION, stream: "first" };
const clean = () => insertSizeRows({ connection: 0, stream: 0 });
const everyRow = systemScope("test: refresh every row");
const deviceStore = createPostgresDeviceExporterStore();
const reservation = {
  acceptedAt: NOW,
  batchId: "batch",
  batchSeq: 1,
  bodyHash: "hash",
  connectorId: CONNECTOR,
  connectorInstanceId: CONNECTION,
  createdAt: NOW,
  deviceId: "device",
  httpStatus: 201,
  manifestFingerprint: "another manifest",
  recordCount: 0,
  refusedPositions: [],
  response: {},
  semanticCapabilityIdentity: "none",
  sourceInstanceId: "source",
};

const CASES: Record<string, Case> = {
  "a refused record's size": {
    setup: clean,
    writer: () => applyRetainedSizeRecordRejectionDelta({ ...delta, recordRejectionCountDelta: 1 }),
  },
  "a file's size": { setup: clean, writer: () => applyRetainedSizeBlobDelta({ ...delta, blobCountDelta: 1 }) },
  "a record's size": { setup: clean, writer: () => applyRetainedSizeRecordDelta({ ...delta, recordCountDelta: 1 }) },
  "the mark of a stream (delete of all its records)": {
    setup: clean,
    writer: () => markRetainedSizeStreamDirty({ connectorInstanceId: CONNECTION, stream: "first" }),
  },
  "the mark of a connection": {
    setup: clean,
    writer: () => markRetainedSizeConnectionDirty({ connectorInstanceId: CONNECTION }),
  },
  "the refresh of a stream": {
    setup: () => insertSizeRows({ connection: 0, stream: 1 }),
    writer: () => reconcileDirtyRetainedSize(everyRow),
  },
  "the refresh of a connection": {
    setup: () => insertSizeRows({ connection: 1, stream: 0 }),
    writer: () => reconcileDirtyRetainedSize(everyRow),
  },
  "the first size of an empty connection": { writer: () => reconcileDirtyRetainedSize(everyRow) },
  "the first size of a stream": {
    setup: () => insertRecord("first"),
    writer: () => reconcilePersonalRetainedSize(scopeFor(OWNER_AUTH_DEFAULT_SUBJECT_ID)),
  },
  "the first size of a connection whose streams have one": {
    setup: async () => {
      await insertRecord("first");
      await postgresQuery(
        "INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, dirty) VALUES($1, $2, 'first', 1)",
        [CONNECTION, CONNECTOR]
      );
    },
    writer: () => reconcilePersonalRetainedSize(scopeFor(OWNER_AUTH_DEFAULT_SUBJECT_ID)),
  },
  "the rebuild of all sizes": { mayGiveWay: true, setup: clean, writer: () => rebuildRetainedSize() },
  "the repair of a size that is wrongly zero": {
    after: async () => {
      await reconcileDirtyRetainedSize(everyRow);
      const { rows } = await postgresQuery<{ record_count: string }>(
        "SELECT record_count FROM retained_size_connection WHERE connector_instance_id = $1",
        [CONNECTION]
      );
      assert.equal(Number(rows[0]?.record_count), 1, "the next run repairs what this one left");
    },
    setup: async () => {
      await insertRecord("first");
      await postgresQuery("INSERT INTO record_live_count_seeds(connector_instance_id, seeded_at) VALUES($1, $2)", [
        CONNECTION,
        NOW,
      ]);
      await clean();
    },
    skips: true,
    writer: () => reconcileDirtyRetainedSize(everyRow),
  },
  // The save has marked the second stream and goes on to the first; the change of the definition marks both.
  "the search marks of a changed connector definition": {
    holds: [LOCK_CONNECTION, (SAVE_WRITES[0] as string).replace("'first'", "'second'")],
    setup: async () => {
      await insertRecord("first");
      await insertRecord("second");
    },
    then: SAVE_WRITES,
    writer: () => registerConnector(manifest(), { queueDerivedRepair: true, skipDerivedRepair: true }),
  },
  // The save updates its connection's row twice, so PostgreSQL checks the row's connector again.
  "the installation of a changed connector": {
    writer: () => {
      const digest = `sha256:${"0".repeat(64)}`;
      return publishConnectorActivation({
        activatedAt: NOW,
        bindings: {},
        configDigest: digest,
        connectorId: CONNECTOR,
        digest,
        entrypointPath: "/connectors/index.js",
        entrypointSha256: digest,
        manifest: { ...manifest(), version: "1.0.1" },
        manifestPath: "/connectors/manifest.json",
        manifestSha256: digest,
        provenancePath: "/connectors/provenance.json",
        provenanceSha256: digest,
        registry: "ghcr.io",
        repository: "example/probe",
        root: "/connectors",
        tier: null,
        version: "1.0.1",
      });
    },
  },
  // Otherwise the change would not see the connection, and the connection would keep the old definition's state.
  "a new connection, during a definition change": {
    holds: [`SELECT 1 FROM connectors WHERE connector_id = '${CONNECTOR}' FOR NO KEY UPDATE`],
    then: [LOCK_CONNECTION],
    writer: () => addConnection("cin_lock_order_new"),
  },
  // A change of the definition holds the connector's row and goes on to the rows of its connections.
  "the acceptance of a device batch, with a definition change": {
    holds: [`SELECT 1 FROM connectors WHERE connector_id = '${CONNECTOR}' FOR UPDATE`],
    setup: async () => {
      await deviceStore.createDevice({
        createdAt: NOW,
        deviceId: "device",
        displayName: "Probe",
        ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
        updatedAt: NOW,
      });
      await deviceStore.ensureProcessingBatch(reservation);
    },
    then: [LOCK_CONNECTION],
    // The reservation names another manifest, so the acceptance is refused after its locks are taken.
    writer: () =>
      assert.rejects(
        deviceStore.completeProcessingBatch({ ...reservation, getCurrentSemanticCapabilityIdentity: () => "none" }),
        { code: "device_ingest_retryable" }
      ),
  },
};

for (const [name, given] of Object.entries(CASES)) {
  test(`a writer that waits for a save holds nothing the save needs: ${name}`, POSTGRES, async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_row_order_${randomUUID().replaceAll("-", "")}`,
      },
      async (url) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl: url });
        await registerConnector(manifest(), { skipDerivedRepair: true });
        await addConnection(CONNECTION);
        await given.setup?.();
        await runCase(url, given);
      }
    );
  });
}
