// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Owner connection delete must leave no per-connection rows behind.
 *
 * The owner deleted the connection with its data, so a row that the
 * `deleteConnection` cascade does not erase stays behind for a connection that
 * no longer exists. This suite seeds one row per such table for the deleted
 * connection and for a sibling, deletes, connects the source again, and
 * asserts the deleted connection's rows are gone while the sibling's survive.
 *
 * The search rows are checked with the real `teardownConnectionSearchProjection`
 * and a stream that has search rows but no records left, with no embedding
 * backend configured: a delete that asks the records which streams to clean, or
 * the backend whether to clean, leaves them behind.
 *
 * Deliberately NOT covered (kept by design): spine_events and run_history
 * (audit / run history), grants, connector_instance_tombstones,
 * stream_evidence_run_registry (a run_id claim must never become reusable),
 * and the browser-surface replacement ledger.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { enumerateConnectionStreams, teardownConnectionSearchProjection } from "../server/records.ts";
import {
  createPostgresConnectorInstanceStore,
  createSqliteConnectorInstanceStore,
  makeDefaultAccountConnectorInstanceId,
} from "../server/stores/connector-instance-store.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-09-28T12:00:00.000Z";
const LATER = "2026-09-28T12:01:00.000Z";
const OWNER = "owner_delete_orphans";
const CONNECTOR = "orphans_target";
const SIBLING_CONNECTOR = "orphans_sibling";
const DEVICE_ID = "dexp_delete_orphans";
const TARGET_ID = makeDefaultAccountConnectorInstanceId(OWNER, CONNECTOR);
const SIBLING_ID = makeDefaultAccountConnectorInstanceId(OWNER, SIBLING_CONNECTOR);

type Row = Record<string, string | number | Buffer>;

interface OrphanTable {
  /** The table names its connection inside this column's text, not in a column of its own. */
  readonly namedIn?: string;
  readonly row: (connectionId: string, connectorId: string, tag: string) => Row;
  readonly table: string;
}

// One entry per per-connection table the cascade must erase. Each row fills
// every NOT NULL column that has no default, on both backends.
const ORPHAN_TABLES: readonly OrphanTable[] = [
  {
    row: (id, connectorId, tag) => ({
      connector_id: connectorId,
      connector_instance_id: id,
      created_at: NOW,
      gap_id: `gap_${tag}`,
      source_json: "{}",
      stream: "messages",
      updated_at: NOW,
    }),
    table: "connector_detail_gaps",
  },
  {
    row: (id, connectorId) => ({
      connector_id: connectorId,
      connector_instance_id: id,
      last_run_time_ms: 1,
      updated_at: NOW,
    }),
    table: "scheduler_last_run_times",
  },
  {
    row: (id, connectorId, tag) => ({
      action: "schedule_run",
      body_hash: "hash",
      connector_id: connectorId,
      connector_instance_id: id,
      event_id: `evt_${tag}`,
      owner_subject_id: OWNER,
      run_id: `run_${tag}`,
      source_id: `src_${tag}`,
      started_at: NOW,
      trace_id: `trace_${tag}`,
    }),
    table: "source_webhook_run_receipts",
  },
  {
    row: (id, connectorId, tag) => ({
      batch_id: `batch_${tag}`,
      body_hash: "hash",
      connector_id: connectorId,
      connector_instance_id: id,
      created_at: NOW,
      device_id: DEVICE_ID,
      source_instance_id: `dsrc_${tag}`,
      status: "accepted",
    }),
    table: "device_ingest_batch_outcomes",
  },
  {
    row: (id, connectorId) => ({ connector_id: connectorId, connector_instance_id: id }),
    table: "retained_size_connection",
  },
  {
    row: (id, connectorId) => ({ connector_id: connectorId, connector_instance_id: id, stream: "messages" }),
    table: "retained_size_stream",
  },
  {
    row: (id, connectorId) => ({
      connector_id: connectorId,
      connector_instance_id: id,
      record_family: "family",
      stream: "messages",
    }),
    table: "retained_size_record_family",
  },
  {
    row: (id, connectorId) => ({
      connector_id: connectorId,
      connector_instance_id: id,
      marked_at: NOW,
      stream: "messages",
    }),
    table: "search_index_dirty",
  },
  {
    row: (id) => ({
      accumulator_json: "{}",
      connector_instance_id: id,
      source_revision: "0",
      started_at: NOW,
      updated_at: NOW,
    }),
    table: "connector_summary_evidence_repair_chunk",
  },
  {
    // The connection as a recovered fragment grouped under another canonical
    // connection. Nothing may stay behind for the deleted id.
    row: (id) => ({
      canonical_connector_instance_id: "cin_orphans_canonical",
      connector_instance_id: id,
      grouped_at: NOW,
      grouped_by: "test",
      owner_subject_id: OWNER,
      reason: "test",
    }),
    table: "connector_instance_groups",
  },
];

const EMBEDDING = Buffer.from(new Float32Array([1, 0, 0]).buffer);
const SCOPE_KEY = JSON.stringify(["messages", "text"]);

/** Search rows of a stream with no records. `text` is the only personal text. */
function searchTables(backend: "postgres" | "sqlite"): OrphanTable[] {
  const base = (id: string, connectorId: string): Row => ({ connector_id: connectorId, connector_instance_id: id });
  const identity: Row = {
    dimensions: 3,
    distance_metric: "cosine",
    fields_fingerprint: "fields",
    model_id: "model",
    stream: "messages",
    updated_at: NOW,
  };
  const vector: Row = {
    embedding: backend === "sqlite" ? EMBEDDING : "[1,0,0]",
    record_key: "m1",
    scope_key: SCOPE_KEY,
  };
  const tables: OrphanTable[] = [
    {
      row: (id, connectorId, tag) => ({
        ...base(id, connectorId),
        field: "text",
        record_key: "m1",
        stream: "messages",
        [backend === "sqlite" ? "text" : "value"]: `private words ${tag}`,
      }),
      table: "lexical_search_index",
    },
    {
      row: (id, connectorId) => ({
        ...base(id, connectorId),
        fields_fingerprint: "fields",
        stream: "messages",
        updated_at: NOW,
      }),
      table: "lexical_search_meta",
    },
    { row: (id, connectorId) => ({ ...base(id, connectorId), ...vector }), table: "semantic_search_blob" },
    { row: (id, connectorId) => ({ ...base(id, connectorId), ...identity }), table: "semantic_search_meta" },
    {
      row: (id, connectorId) => ({ ...base(id, connectorId), ...identity }),
      table: "semantic_search_backfill_progress",
    },
    ...["lexical_search_snapshots", "semantic_search_snapshots"].map((table) => ({
      namedIn: "results_json",
      row: (id: string, _connectorId: string, tag: string) => ({
        created_at: NOW,
        plan_hash: "plan",
        query_digest: "digest",
        results_json: JSON.stringify({ results: [{ connectorInstanceId: id, snippet: `private words ${tag}` }] }),
        snapshot_id: `snap_${tag}`,
      }),
      table,
    })),
  ];
  if (backend === "sqlite") {
    tables.push(
      { row: (id, connectorId) => ({ ...base(id, connectorId), ...vector }), table: "semantic_search_vec" },
      {
        row: (id, connectorId, tag) => ({
          ...base(id, connectorId),
          record_key: "m1",
          rowid: tag === "target" ? 1 : 2,
          scope_key: SCOPE_KEY,
        }),
        table: "semantic_search_rowid",
      }
    );
  }
  return tables;
}

// Record phase stubbed: this suite covers the store's own cascade statements
// and the search rows, not the record-family purge `server/records.ts` owns.
const stubPurge = {
  deleteRecordRejectionsPostgres: () => Promise.resolve(0),
  deleteRecordRejectionsSqlite: () => 0,
  deleteRecordRowsPostgres: () => Promise.resolve(0),
  deleteRecordRowsSqlite: () => 0,
  enumerateStreams: enumerateConnectionStreams,
  teardownProjection: teardownConnectionSearchProjection,
};

interface Backend {
  readonly count: (table: string, connectionId: string, namedIn?: string) => Promise<number>;
  readonly insert: (table: string, row: Row) => Promise<void>;
}

const sqliteBackend: Backend = {
  count: (table, connectionId, namedIn) =>
    Promise.resolve(
      (
        getDb()
          .prepare(
            `SELECT COUNT(*) AS n FROM ${table} WHERE ${namedIn ? `instr(${namedIn}, ?) > 0` : "connector_instance_id = ?"}`
          )
          .get(connectionId) as { n: number }
      ).n
    ),
  insert: (table, row) => {
    const columns = Object.keys(row);
    getDb()
      .prepare(`INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .run(...Object.values(row));
    return Promise.resolve();
  },
};

const postgresBackend: Backend = {
  count: async (table, connectionId, namedIn) => {
    const result = await postgresQuery<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ${table} WHERE ${namedIn ? `position($1 in ${namedIn}::text) > 0` : "connector_instance_id = $1"}`,
      [connectionId]
    );
    return Number(result.rows[0]?.n ?? 0);
  },
  insert: async (table, row) => {
    const columns = Object.keys(row);
    await postgresQuery(
      `INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(row)
    );
  },
};

interface StoreLike {
  clearDefaultAccountTombstone: (args: { ownerSubjectId: string; connectorId: string }) => unknown;
  deleteConnection: (
    connectorInstanceId: string,
    args: { ownerSubjectId: string; now: string; purge: typeof stubPurge }
  ) => unknown;
  ensureDefaultAccountConnection: (args: {
    ownerSubjectId: string;
    connectorId: string;
    now?: string;
  }) => { connectorInstanceId: string } | Promise<{ connectorInstanceId: string }>;
}

async function seedOrphanRows(backend: Backend, tables: readonly OrphanTable[]): Promise<void> {
  for (const { table, row } of tables) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential fixture inserts.
    await backend.insert(table, row(TARGET_ID, CONNECTOR, "target"));
    await backend.insert(table, row(SIBLING_ID, SIBLING_CONNECTOR, "sibling"));
  }
}

async function deleteAndRecreate(store: StoreLike): Promise<void> {
  for (const connectorId of [CONNECTOR, SIBLING_CONNECTOR]) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential fixture setup.
    await store.ensureDefaultAccountConnection({ connectorId, now: NOW, ownerSubjectId: OWNER });
  }
  await store.deleteConnection(TARGET_ID, { now: LATER, ownerSubjectId: OWNER, purge: stubPurge });
  await store.clearDefaultAccountTombstone({ connectorId: CONNECTOR, ownerSubjectId: OWNER });
  const recreated = await store.ensureDefaultAccountConnection({
    connectorId: CONNECTOR,
    now: LATER,
    ownerSubjectId: OWNER,
  });
  assert.notEqual(recreated.connectorInstanceId, TARGET_ID, "re-connect starts a new connection");
}

async function assertNoOrphans(backend: Backend, tables: readonly OrphanTable[]): Promise<void> {
  const leftovers: string[] = [];
  const siblingLosses: string[] = [];
  for (const { namedIn, table } of tables) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential count reads.
    if ((await backend.count(table, TARGET_ID, namedIn)) !== 0) {
      leftovers.push(table);
    }
    if ((await backend.count(table, SIBLING_ID, namedIn)) !== 1) {
      siblingLosses.push(table);
    }
  }
  assert.deepEqual(leftovers, [], "the deleted connection leaves no rows");
  assert.deepEqual(siblingLosses, [], "the sibling connection keeps its rows");
}

test("SQLite deleteConnection leaves no per-connection rows when the default account is connected again", async () => {
  initDb();
  try {
    const db = getDb();
    assert.equal(db.vectorIndexKind, "sqlite-vec", "the vector extension this repository installs must load");
    // Created at run time by the first embedding backend; same columns as `makeSqliteVecIndex`.
    db.exec(`CREATE VIRTUAL TABLE semantic_search_vec USING vec0(
      connector_instance_id TEXT PARTITION KEY, connector_id TEXT, scope_key TEXT, +record_key TEXT,
      embedding FLOAT[3] distance_metric=cosine)`);
    const tables = [...ORPHAN_TABLES, ...searchTables("sqlite")];
    for (const connectorId of [CONNECTOR, SIBLING_CONNECTOR]) {
      db.prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(
        connectorId,
        JSON.stringify({ connector_id: connectorId }),
        NOW
      );
    }
    db.prepare(
      "INSERT INTO device_exporters(device_id, owner_subject_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
    ).run(DEVICE_ID, OWNER, "Orphans device", NOW, NOW);
    await seedOrphanRows(sqliteBackend, tables);
    await deleteAndRecreate(createSqliteConnectorInstanceStore() as unknown as StoreLike);
    await assertNoOrphans(sqliteBackend, tables);
  } finally {
    closeDb();
  }
});

test("Postgres deleteConnection leaves no per-connection rows when the default account is connected again (skipped: PDPP_TEST_POSTGRES_URL unset)", {
  skip: !configuredPostgresTestUrl,
}, async () => {
  const databaseUrl = configuredPostgresTestUrl;
  assert.ok(databaseUrl, "PDPP_TEST_POSTGRES_URL is required for this test");
  const ids = [TARGET_ID, SIBLING_ID];
  const tables = [...ORPHAN_TABLES, ...searchTables("postgres")];
  const cleanup = async () => {
    for (const { namedIn, table } of tables) {
      const [where, values] = namedIn
        ? [`${namedIn}::text LIKE ANY($1::text[])`, ids.map((id) => `%${id}%`)]
        : ["connector_instance_id = ANY($1::text[])", ids];
      // biome-ignore lint/performance/noAwaitInLoops: sequential fixture cleanup.
      await postgresQuery(`DELETE FROM ${table} WHERE ${where}`, [values]);
    }
    await postgresQuery("DELETE FROM device_exporters WHERE device_id = $1", [DEVICE_ID]);
    await postgresQuery("DELETE FROM connector_instance_tombstones WHERE owner_subject_id = $1", [OWNER]);
    await postgresQuery("DELETE FROM connector_instances WHERE owner_subject_id = $1", [OWNER]);
  };
  await initPostgresStorage({ backend: "postgres", databaseUrl });
  try {
    await cleanup();
    for (const connectorId of [CONNECTOR, SIBLING_CONNECTOR]) {
      // biome-ignore lint/performance/noAwaitInLoops: sequential fixture setup.
      await postgresQuery(
        `INSERT INTO connectors(connector_id, manifest, created_at) VALUES($1, $2::jsonb, $3)
           ON CONFLICT(connector_id) DO NOTHING`,
        [connectorId, JSON.stringify({ connector_id: connectorId }), NOW]
      );
    }
    await postgresQuery(
      "INSERT INTO device_exporters(device_id, owner_subject_id, display_name, created_at, updated_at) VALUES ($1, $2, $3, $4, $5)",
      [DEVICE_ID, OWNER, "Orphans device", NOW, NOW]
    );
    await seedOrphanRows(postgresBackend, tables);
    await deleteAndRecreate(createPostgresConnectorInstanceStore() as unknown as StoreLike);
    await assertNoOrphans(postgresBackend, tables);
  } finally {
    await cleanup();
    await postgresQuery("DELETE FROM connectors WHERE connector_id = ANY($1::text[])", [
      [CONNECTOR, SIBLING_CONNECTOR],
    ]);
    await closePostgresStorage();
  }
});
