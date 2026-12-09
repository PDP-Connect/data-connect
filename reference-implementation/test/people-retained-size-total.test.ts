// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { personalDatasetReads } from "../server/personal-dataset.ts";
import { ingestRecord } from "../server/records.ts";
import { mountRefDatasetSummary } from "../server/routes/ref-dataset.ts";
import {
  applyRetainedSizeBlobDelta,
  applyRetainedSizeDeltaWithin,
  applyRetainedSizeRecordDelta,
  listPeopleRetainedBytes,
  listPersonRetainedBytes,
  listPersonalRetainedSizeConnections,
  listPersonalRetainedSizeTop,
  listRetainedSizeTop,
  markRetainedSizeConnectionDirty,
  rebuildRetainedSize,
  reconcileDirtyRetainedSize,
  reconcilePersonalRetainedSize,
} from "../server/retained-size-read-model.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { mintReadAuthority } from "./helpers/people/read-authority.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CONNECTOR_ID = "https://test.pdpp.dev/connectors/people-retained-size";
const NOW = "2026-05-20T12:00:00.000Z";
const TOP_RANK_WRITE_FAILURE = /retained_ranking_fixture|fixture ranking write failure/u;
const rosterScope = systemScope("test the signed-in administrator’s full People roster");
type Dialect = "sqlite" | "postgres";
const manifest = { connector_id: CONNECTOR_ID, streams: [], version: "1.0.0" };
const delta = (connectorInstanceId: string, bytes: number) => ({
  connectorInstanceId, connectorId: CONNECTOR_ID, stream: "items", currentRecordJsonBytesDelta: bytes,
});

async function seedConnection(dialect: Dialect, connectorInstanceId: string, ownerSubjectId: string): Promise<void> {
  const store = dialect === "postgres" ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
  await store.upsert({
    connectorId: CONNECTOR_ID, connectorInstanceId, createdAt: NOW, displayName: connectorInstanceId,
    ownerSubjectId, sourceBinding: { device: connectorInstanceId, kind: "manual" },
    sourceBindingKey: connectorInstanceId, sourceKind: "manual", status: "active", updatedAt: NOW,
  } as never);
}

interface StoredSize {
  computed_at: string | null;
  dirty: number | string;
  generation: number | string;
  measured_generation: number | string;
  current_record_json_bytes: number | string;
  measured_at: string | null;
  measured_bytes: number | string | null;
}
async function storedSize(dialect: Dialect, id: string): Promise<StoredSize | undefined> {
  const select = "SELECT computed_at, dirty, generation, measured_generation, current_record_json_bytes, measured_at, measured_bytes FROM retained_size_connection WHERE connector_instance_id = ";
  return dialect === "postgres"
    ? (await postgresQuery<StoredSize>(select + "$1", [id])).rows[0]
    : getDb().prepare(select + "?").get<StoredSize>(id);
}

async function forceFirstDirtyWrite(dialect: Dialect): Promise<void> {
  const id = "cin_people_dirty";
  if (dialect === "postgres") {
    await postgresQuery("ALTER TABLE retained_size_connection ADD CONSTRAINT first_dirty_fixture CHECK (connector_instance_id <> 'cin_people_dirty' OR current_record_json_bytes <> 19)");
    try {
      // Real savepoint fallback: the nonzero upsert fails, but the zero-valued dirty placeholder commits.
      await withPostgresTransaction(client => applyRetainedSizeDeltaWithin(client, delta(id, 19)));
    } finally {
      await postgresQuery("ALTER TABLE retained_size_connection DROP CONSTRAINT first_dirty_fixture");
    }
    const row = await storedSize(dialect, id);
    assert.ok(row?.computed_at, "dirty fallback writes a timestamp even without a measurement");
    assert.equal(Number(row.dirty), 1);
    assert.equal(Number(row.current_record_json_bytes), 0);
    assert.equal(row.measured_at, null);
    assert.equal(row.measured_bytes, null);
  } else {
    getDb().exec(`CREATE TEMP TRIGGER first_dirty_fixture BEFORE INSERT ON retained_size_connection
      WHEN NEW.connector_instance_id = 'cin_people_dirty' BEGIN SELECT RAISE(ABORT, 'fixture delta failure'); END`);
    try {
      await applyRetainedSizeRecordDelta(delta(id, 19));
    } finally {
      getDb().exec("DROP TRIGGER first_dirty_fixture");
    }
    // SQLite's best effort fallback has no existing connection row to mark.
    assert.equal(await storedSize(dialect, id), undefined);
  }
}

async function contract(dialect: Dialect) {
  if (dialect === "postgres") {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, $2::jsonb, $3)", [CONNECTOR_ID, JSON.stringify(manifest), NOW]);
  } else {
    getDb().prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(CONNECTOR_ID, JSON.stringify(manifest), NOW);
  }
  await seedConnection(dialect, "cin_people_a", "person_a");
  await seedConnection(dialect, "cin_people_zero", "person_zero");
  await seedConnection(dialect, "cin_people_dirty", "person_dirty");
  await seedConnection(dialect, "cin_people_partial", "person_partial");
  const save = (value: string) => ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: "cin_people_a" }, {
    stream: "items", key: "row", data: { id: "row", value }, emitted_at: NOW,
  });

  await forceFirstDirtyWrite(dialect);
  await applyRetainedSizeRecordDelta(delta("cin_people_partial", 41));
  const partial = await storedSize(dialect, "cin_people_partial");
  assert.ok(partial?.computed_at);
  assert.equal(Number(partial.current_record_json_bytes), 41);
  assert.equal(Number(partial.dirty), 1);
  assert.equal(partial.measured_at, null);
  assert.equal((await save("small")).accepted, true);

  const cold = await listPeopleRetainedBytes(rosterScope);
  assert.equal(cold.get("person_a"), null);
  assert.equal(cold.get("person_zero"), 0, "a source that holds nothing is a known 0, with no measurement");
  // PostgreSQL's fallback leaves a dirty placeholder row: unknown. SQLite's leaves no row, and this fixture wrote no
  // record, so that source holds nothing: a known 0.
  assert.equal(cold.get("person_dirty"), dialect === "postgres" ? null : 0);
  assert.equal(cold.get("person_partial"), null);
  assert.equal(cold.get("person_without_connections") ?? null, null);

  await rebuildRetainedSize();
  const measured = await listPeopleRetainedBytes(rosterScope);
  const original = measured.get("person_a");
  assert.ok(typeof original === "number" && original > 0);
  assert.equal(measured.get("person_zero"), 0);
  assert.equal(measured.get("person_partial"), 0, "rebuild measures canonical data rather than projection-only deltas");
  assert.equal(measured.get("person_dirty"), 0);
  const measuredOwner = personScopeFromCheckedSubject("person_a", "read_authority");
  assert.deepEqual(await listPersonRetainedBytes(measuredOwner), new Map([["person_a", original]]));
  await exec(dialect, "INSERT INTO people (person_id, subject_id, name, created_at) VALUES (?, ?, ?, ?)",
    ["person_without_connections", "person_without_connections", "No connections", 0]);
  const emptyOwner = personScopeFromCheckedSubject("person_without_connections", "read_authority");
  assert.deepEqual(await listPersonRetainedBytes(emptyOwner), new Map([["person_without_connections", 0]]));
  const measuredRow = await storedSize(dialect, "cin_people_a");
  assert.ok(measuredRow?.measured_at);

  // One connection measured, a second never measured: a sum over just the measured one would be a misleading partial number.
  await seedConnection(dialect, "cin_people_a_unmeasured", "person_a");
  await applyRetainedSizeRecordDelta(delta("cin_people_a_unmeasured", 123_456));
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_a"), null, "one connection was never measured");
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_zero"), 0, "different owner is unaffected");
  assert.equal(await storedSize(dialect, "cin_people_a_unmeasured").then((row) => row?.measured_at ?? null), null);

  // Both measured: the sum of both measurements.
  const second = await ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: "cin_people_a_unmeasured" }, {
    stream: "items", key: "second", data: { id: "second", value: "second connection payload" }, emitted_at: NOW,
  });
  assert.equal(second.accepted, true);
  await rebuildRetainedSize();
  const firstRow = await storedSize(dialect, "cin_people_a");
  const secondRow = await storedSize(dialect, "cin_people_a_unmeasured");
  assert.ok(Number(secondRow?.measured_bytes) > 0);
  const both = Number(firstRow?.measured_bytes) + Number(secondRow?.measured_bytes);
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_a"), both);
  assert.ok(both > Number(secondRow?.measured_bytes));

  // A recount pending after both were measured still shows the last full sum.
  assert.equal((await save("larger payload after the last full measurement".repeat(8))).changed, true);
  await markRetainedSizeConnectionDirty({ connectorInstanceId: "cin_people_a" });
  const pending = await storedSize(dialect, "cin_people_a");
  assert.equal(Number(pending?.dirty), 1);
  assert.notEqual(pending?.current_record_json_bytes, firstRow?.current_record_json_bytes);
  assert.equal(Number((await storedSize(dialect, "cin_people_a"))?.measured_bytes), Number(firstRow?.measured_bytes));
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_a"), both, "last full sum until the recount runs");
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_zero"), 0);

  await rebuildRetainedSize();
  assert.ok(Number((await listPeopleRetainedBytes(rosterScope)).get("person_a")) > both);
}

async function insertConnector(dialect: Dialect): Promise<void> {
  if (dialect === "postgres") {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, $2::jsonb, $3)", [CONNECTOR_ID, JSON.stringify(manifest), NOW]);
  } else {
    getDb().prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(CONNECTOR_ID, JSON.stringify(manifest), NOW);
  }
}

async function exec(dialect: Dialect, sql: string, params: unknown[]): Promise<void> {
  if (dialect === "postgres") {
    let n = 0;
    await postgresQuery(sql.replace(/\?/gu, () => `$${++n}`), params);
  } else {
    getDb().prepare(sql).run(...params);
  }
}

/** The ordinary reconcile (the owner's Reconcile and the regular worker), not a full rebuild, must publish a measurement. */
async function normalPath(dialect: Dialect) {
  await insertConnector(dialect);
  const scope = personScopeFromCheckedSubject("person_n", "owner_session");
  const reconcileAll = async () => {
    for (let pass = 0; pass < 6; pass += 1) {
      if (!(await reconcilePersonalRetainedSize(scope, {})).residual) return;
    }
  };
  await seedConnection(dialect, "cin_n_data", "person_n");
  await seedConnection(dialect, "cin_n_empty", "person_n");
  const save = (value: string, key = "row") => ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: "cin_n_data" }, {
    stream: "items", key, data: { id: key, value }, emitted_at: NOW,
  });
  assert.equal((await save("small")).accepted, true);
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_n"), null, "nothing was fully measured yet");

  await reconcileAll();
  const data = await storedSize(dialect, "cin_n_data");
  const empty = await storedSize(dialect, "cin_n_empty");
  assert.ok(data?.measured_at, "the reconcile published a measurement for the connection with records");
  assert.ok(Number(data.measured_bytes) > 0);
  assert.ok(empty?.measured_at, "an empty connection is measured at zero without a rebuild");
  assert.equal(Number(empty.measured_bytes), 0);
  const first = Number(data.measured_bytes);
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_n"), first);

  // New data and a pending recount: the last full sum stays until the reconcile completes, then the new one shows.
  // A second successful write to a measured, clean connection, with no explicit dirty mark.
  assert.equal((await save("a much larger payload than before".repeat(10), "row2")).accepted, true);
  assert.equal(Number((await storedSize(dialect, "cin_n_data"))?.dirty), 0, "an ordinary write leaves a clean row clean");
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_n"), first, "last full sum until the reconcile runs");
  await reconcileAll();
  const second = Number((await listPeopleRetainedBytes(rosterScope)).get("person_n"));
  assert.ok(second > first, "the reconcile after a second write published the new measurement");
  assert.equal(Number((await storedSize(dialect, "cin_n_data"))?.dirty), 0);
}

/** A clean connection measured at zero that still owns a blob a second connection keeps bound is a real row, not a marker. */
async function blobOwnerMarker(dialect: Dialect) {
  await insertConnector(dialect);
  await seedConnection(dialect, "cin_b_owner", "person_b");
  await seedConnection(dialect, "cin_b_empty", "person_b");
  await seedConnection(dialect, "cin_b_second", "person_b2");
  await exec(dialect,
    "INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256) VALUES(?, ?, ?, 'items', 'k', 'text/plain', 100, 'abc')",
    ["blob_shared", CONNECTOR_ID, "cin_b_owner"]);
  await exec(dialect,
    "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES(?, ?, ?, 'items', 'k')",
    ["blob_shared", CONNECTOR_ID, "cin_b_second"]);
  const scope = personScopeFromCheckedSubject("person_b", "owner_session");
  const check = async (how: string) => {
    const ids = (await listPersonalRetainedSizeConnections(scope)).map((row) => row.connector_instance_id);
    assert.deepEqual(ids, ["cin_b_owner"], `${how}: the blob-owning connection is listed; the truly empty one is not`);
    const top = (await listPersonalRetainedSizeTop(scope, { scope: "connection", measure: "total_retained_bytes", limit: 10 })).map((row) => row.connector_instance_id);
    assert.deepEqual(top, ["cin_b_owner"], `${how}: and ranked`);
    assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_b"), 0, `${how}: measured zero, not blank`);
  };
  await rebuildRetainedSize();
  await check("after a full rebuild");
  await reconcilePersonalRetainedSize(scope, {});
  await check("after a reconcile");
}

async function streamTotal(dialect: Dialect, id: string): Promise<number> {
  const sql = "SELECT COALESCE(SUM(current_record_json_bytes + record_history_json_bytes + blob_bytes + record_rejection_payload_bytes), 0) AS total FROM retained_size_stream WHERE connector_instance_id = ";
  const row = dialect === "postgres"
    ? (await postgresQuery<{ total: number | string }>(sql + "$1", [id])).rows[0]
    : getDb().prepare(sql + "?").get<{ total: number | string }>(id);
  return Number(row?.total ?? 0);
}

/**
 * Pass A chose its streams, then a write created a new stream (dirty, with a partial figure). Pass B refreshed that
 * stream but stopped before publishing the connection, so the stream is clean and the connection's generation did
 * not move. Pass A then reaches its publish: its sums are old and must not be stamped as the measurement.
 */
async function overlappingPasses(dialect: Dialect) {
  await insertConnector(dialect);
  const scope = personScopeFromCheckedSubject("person_o", "owner_session");
  const streamDelta = (stream: string, bytes: number) => ({
    connectorInstanceId: "cin_o", connectorId: CONNECTOR_ID, stream, currentRecordJsonBytesDelta: bytes,
  });
  const reconcileAll = async () => {
    for (let pass = 0; pass < 6; pass += 1) {
      if (!(await reconcilePersonalRetainedSize(scope, {})).residual) return;
    }
  };
  await seedConnection(dialect, "cin_o", "person_o");
  const write = (stream: string, key: string) => ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: "cin_o" }, {
    stream, key, data: { id: key, value: `payload for ${key}`.repeat(4) }, emitted_at: NOW,
  });
  assert.equal((await write("items", "first")).accepted, true);
  await reconcileAll();
  const before = Number((await listPeopleRetainedBytes(rosterScope)).get("person_o"));
  assert.ok(before > 0);

  // A dirty stream for pass A to pick (it is what holds pass A in its stream phase).
  await applyRetainedSizeRecordDelta(streamDelta("pending", 5));
  let wrote = false;
  let ranB = false;
  const passB = () => reconcilePersonalRetainedSize(scope, {
    beforePublish: ({ kind }) => {
      if (kind === "connection") throw new Error("pass B stops before it publishes the connection");
    },
  });
  await reconcilePersonalRetainedSize(scope, {
    beforePublish: async ({ kind }) => {
      if (kind === "stream" && !wrote) {
        wrote = true;
        // A new stream, after pass A chose its streams: dirty, with a partial figure.
        assert.equal((await write("late", "late-row")).accepted, true);
        await applyRetainedSizeRecordDelta(streamDelta("late", 7));
      }
      if (kind === "connection" && !ranB) {
        ranB = true;
        await assert.rejects(passB(), /pass B stops/u);
      }
    },
  });
  assert.ok(wrote && ranB, "the interleaving ran");

  // The stored measurement either misses (and stays eligible) or equals what the clean streams add up to.
  const row = await storedSize(dialect, "cin_o");
  const truth = await streamTotal(dialect, "cin_o");
  if (row && String(row.measured_generation) === String(row.generation)) {
    assert.equal(Number(row.measured_bytes), truth, "a measurement stamped current must be the streams' current sum");
  }
  await reconcileAll();
  const after = Number((await listPeopleRetainedBytes(rosterScope)).get("person_o"));
  assert.equal(after, await streamTotal(dialect, "cin_o"), "People ends at the new sum");
  assert.ok(after > before);
}

/**
 * Refresh -> write -> rebuild -> delayed publish. The rows an upgraded, previously rebuilt connection has are clean
 * and at generation 0, and so are the rows the rebuild writes: only the rebuild epoch tells the two apart.
 */
async function rebuildFence(dialect: Dialect) {
  await insertConnector(dialect);
  const scope = personScopeFromCheckedSubject("person_f", "owner_session");
  await seedConnection(dialect, "cin_f", "person_f");
  const write = (key: string) => ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: "cin_f" }, {
    stream: "items", key, data: { id: key, value: `payload for ${key}`.repeat(6) }, emitted_at: NOW,
  });
  assert.equal((await write("first")).accepted, true);
  await rebuildRetainedSize();
  // Rows measured before the measurement columns existed: clean, generation 0, no measured_at.
  await exec(dialect, "UPDATE retained_size_connection SET initialised = 1, measured_at = NULL, measured_bytes = NULL WHERE connector_instance_id = ?", ["cin_f"]);
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_f"), null, "an unmeasured connection shows no size");
  const old = await streamTotal(dialect, "cin_f");

  let landed = false;
  const lost = await reconcilePersonalRetainedSize(scope, {
    beforePublish: async ({ kind }) => {
      if (kind !== "connection" || landed) return;
      landed = true;
      assert.equal((await write("second")).accepted, true);
      await rebuildRetainedSize();
    },
  });
  assert.ok(landed, "the interleaving ran");
  assert.equal(lost.residual, 1, "a lost publish reports that work is left");
  const row = await storedSize(dialect, "cin_f");
  const truth = await streamTotal(dialect, "cin_f");
  assert.ok(truth > old);
  assert.equal(Number(row?.measured_bytes), truth, "the rebuild's measurement stands; the parked pass did not overwrite it");
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_f"), truth);
  const retry = await reconcilePersonalRetainedSize(scope, {});
  assert.equal(retry.residual, undefined, "the retry finds nothing left");
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_f"), truth);
}

/** A bounded call that loses its publish once says so; its retry brings the size up to date. */
/**
 * Adding an attachment to a measured, clean source moves only its generation: no dirty flag. The page must still see
 * work left, so the automatic refresh starts; the old size stays until the refresh publishes the new one. Deciding
 * that reads no record: with the records replaced by an empty stand-in, the page gives the same answer.
 */
async function attachmentOnlyWrite(dialect: Dialect) {
  await insertConnector(dialect);
  const scope = personScopeFromCheckedSubject("person_t", "owner_session");
  const reads = personalDatasetReads(scope, {} as never);
  await seedConnection(dialect, "cin_t", "person_t");
  const saved = await ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: "cin_t" }, {
    stream: "items", key: "row", data: { id: "row", value: "payload" }, emitted_at: NOW,
  });
  assert.equal(saved.accepted, true);
  for (let pass = 0; pass < 6 && (await reads.refreshStoredFigures()).residual; pass += 1) {
    // Repeat until the pass reports nothing left.
  }
  const first = Number((await listPeopleRetainedBytes(rosterScope)).get("person_t"));
  assert.ok(first > 0);
  assert.equal((await reads.getDatasetSummaryProjection()).metadata.state, "fresh");

  // The real attachment write's size delta: SQLite applies it after the binding commits, PostgreSQL inside it.
  const attachment = { blobBytesDelta: 4096, blobCountDelta: 1, blobOwnedBytesDelta: 4096, connectorId: CONNECTOR_ID, connectorInstanceId: "cin_t", stream: "items" };
  if (dialect === "postgres") {
    await withPostgresTransaction((client) => applyRetainedSizeDeltaWithin(client, attachment));
  } else {
    await applyRetainedSizeBlobDelta(attachment);
  }
  const written = await storedSize(dialect, "cin_t");
  assert.equal(Number(written?.dirty), 0, "an attachment-only write sets no dirty flag");
  assert.notEqual(Number(written?.generation), Number(written?.measured_generation));

  // The records move aside and an empty stand-in with one column takes their name: a query that read any record
  // column fails, and figures counted from records would come out empty.
  await exec(dialect, "ALTER TABLE records RENAME TO records_out_of_reach", []);
  await exec(dialect, "CREATE TABLE records (connector_instance_id TEXT)", []);
  let projection: Awaited<ReturnType<typeof reads.getDatasetSummaryProjection>>;
  try {
    projection = await reads.getDatasetSummaryProjection();
  } finally {
    await exec(dialect, "DROP TABLE records", []);
    await exec(dialect, "ALTER TABLE records_out_of_reach RENAME TO records", []);
  }
  assert.equal(projection.metadata.state, "stale", "work is left, so the automatic refresh starts");
  assert.equal(projection.counts.record_count, 1, "the page's figures come from the size rows, not from records");
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_t"), first, "the old size stays until a new one is published");

  await reads.refreshStoredFigures();
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_t"), first + 4096, "the refresh published the new size");
  assert.equal((await reads.getDatasetSummaryProjection()).metadata.state, "fresh");
}

/**
 * A person whose sources are all measured adds a new source that holds nothing yet. A source that holds nothing is a
 * known 0, so the person's size stays as it was: no recount, and opening the summary page (the real GET route) finds
 * nothing to do and starts no job. Once the source holds data, the size goes blank until it is measured.
 */
async function newEmptySourceThroughSummaryRoute(dialect: Dialect) {
  await insertConnector(dialect);
  const scope = personScopeFromCheckedSubject("person_e", "owner_session");
  const reads = personalDatasetReads(scope, {} as never);
  await seedConnection(dialect, "cin_e_data", "person_e");
  const saved = await ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: "cin_e_data" }, {
    stream: "items", key: "row", data: { id: "row", value: "payload" }, emitted_at: NOW,
  });
  assert.equal(saved.accepted, true);
  for (let pass = 0; pass < 6 && (await reads.refreshStoredFigures()).residual; pass += 1) {
    // Repeat until the pass reports nothing left.
  }
  const first = Number((await listPeopleRetainedBytes(rosterScope)).get("person_e"));
  assert.ok(first > 0);

  await seedConnection(dialect, "cin_e_empty", "person_e");
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_e"), first, "an empty new source adds a known 0");

  const capture: { handler?: (req: unknown, res: { json: (value: unknown) => unknown }) => Promise<unknown> } = {};
  const pass = (_req: unknown, _res: unknown, next: () => void) => next();
  mountRefDatasetSummary(
    {
      get(_path: string, ...args: unknown[]) {
        capture.handler = args.at(-1) as NonNullable<typeof capture.handler>;
        return this;
      },
      post() {
        return this;
      },
    } as never,
    {
      forPerson: () => reads,
      handleError: (_res: unknown, err: unknown) => {
        throw err;
      },
      pdppError: (() => undefined) as never,
      requireOwnerSession: pass as never,
      requireReadAuthority: pass as never,
    }
  );
  const sent: { body: unknown } = { body: null };
  await capture.handler?.(
    { readAuthority: await mintReadAuthority("person_session", "person_e") },
    { json: (value: unknown) => { sent.body = value; } }
  );
  assert.match(JSON.stringify(sent.body), /"rebuild_status":"idle"/u, "nothing to do: opening the summary starts no job");
  assert.match(JSON.stringify(sent.body), /"state":"fresh"/u);
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_e"), first);

  // The source gains data: it is no longer a known 0, so the size is blank until a pass measures it.
  const later = await ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: "cin_e_empty" }, {
    stream: "items", key: "row", data: { id: "row", value: "payload" }, emitted_at: NOW,
  });
  assert.equal(later.accepted, true);
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_e"), null, "a source with data and no measurement: no size");
  for (let pass = 0; pass < 6 && (await reads.refreshStoredFigures()).residual; pass += 1) {
    // Repeat until the pass reports nothing left.
  }
  assert.ok(Number((await listPeopleRetainedBytes(rosterScope)).get("person_e")) > first);
}

async function lostPublishSignalsRetry(dialect: Dialect) {
  await insertConnector(dialect);
  const reads = personalDatasetReads(personScopeFromCheckedSubject("person_l", "owner_session"), {} as never);
  await seedConnection(dialect, "cin_l", "person_l");
  const write = (key: string) => ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: "cin_l" }, {
    stream: "items", key, data: { id: key, value: `payload for ${key}`.repeat(6) }, emitted_at: NOW,
  });
  assert.equal((await write("first")).accepted, true);
  assert.equal((await reads.refreshStoredFigures({ limit: 256 })).residual ?? 0, 0);
  const first = Number((await listPeopleRetainedBytes(rosterScope)).get("person_l"));
  assert.ok(first > 0);

  assert.equal((await write("second")).accepted, true);
  let landed = false;
  const lost = await reads.refreshStoredFigures({
    limit: 256,
    beforePublish: async ({ kind }) => {
      if (kind !== "connection" || landed) return;
      landed = true;
      assert.equal((await write("third")).accepted, true);
    },
  });
  assert.ok(landed, "a write landed between the read and the publish");
  assert.equal(lost.residual, 1, "the bounded call reports the work left after losing its publish");
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_l"), first, "the last measurement stays while work is left");

  const retry = await reads.refreshStoredFigures({ limit: 256 });
  assert.equal(retry.residual ?? 0, 0, "the retry completes");
  assert.equal((await listPeopleRetainedBytes(rosterScope)).get("person_l"), await streamTotal(dialect, "cin_l"));
}

async function failedTopRefreshKeepsPublishedRanking(dialect: Dialect) {
  await insertConnector(dialect);
  const a = "cin_top_a";
  const b = "cin_top_b";
  await seedConnection(dialect, a, "person_a");
  await seedConnection(dialect, b, "person_b");
  const save = (id: string, value: string) =>
    ingestRecord({ connectorId: CONNECTOR_ID, connectorInstanceId: id }, {
      stream: "items",
      key: "row",
      data: { id: "row", value },
      emitted_at: NOW,
    });
  assert.equal((await save(a, "small")).accepted, true);
  assert.equal((await save(b, "larger fixture".repeat(4))).accepted, true);
  await rebuildRetainedSize();
  const filter = { scope: "connection", measure: "total_retained_bytes", limit: 2 } as const;
  const personalB = personScopeFromCheckedSubject("person_b", "owner_session");
  const previous = await listRetainedSizeTop(filter);
  const previousForB = await listPersonalRetainedSizeTop(personalB, filter);
  assert.deepEqual(previous.map((row) => row.connector_instance_id), [b, a]);
  assert.deepEqual(previousForB.map((row) => row.connector_instance_id), [b]);

  // The failure comes after the materializer attempts to replace the old rows.
  // This injected failure exists only in the disposable databases.
  if (dialect === "postgres") {
    await postgresQuery(
      `ALTER TABLE retained_size_top_rows ADD CONSTRAINT retained_ranking_fixture
       CHECK (connector_instance_id <> 'cin_top_a') NOT VALID`
    );
  } else {
    getDb().exec(`CREATE TEMP TRIGGER retained_ranking_fixture BEFORE INSERT ON retained_size_top_rows
      WHEN NEW.connector_instance_id = 'cin_top_a' BEGIN SELECT RAISE(ABORT, 'fixture ranking write failure'); END`);
  }

  try {
    const personalA = personScopeFromCheckedSubject("person_a", "owner_session");
    await reconcilePersonalRetainedSize(personalA);
    assert.deepEqual(await listPersonalRetainedSizeTop(personalB, filter), previousForB);
    await assert.rejects(() => reconcileDirtyRetainedSize(rosterScope), TOP_RANK_WRITE_FAILURE);
    assert.deepEqual(await listRetainedSizeTop(filter), previous, "failed replacement preserves both published ranks");
    assert.deepEqual(await listPersonalRetainedSizeTop(personalB, filter), previousForB);
  } finally {
    if (dialect === "postgres") {
      await postgresQuery("ALTER TABLE retained_size_top_rows DROP CONSTRAINT retained_ranking_fixture");
    } else {
      getDb().exec("DROP TRIGGER retained_ranking_fixture");
    }
  }
}

test("People storage distinguishes first delta, dirty or missing rows, zero and a full recount (SQLite)", async () => {
  initDb(":memory:");
  try {
    await contract("sqlite");
  } finally {
    closeDb();
  }
});

test("People storage distinguishes first delta, dirty or missing rows, zero and a full recount (PostgreSQL)", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl, databaseName: `pdpp_people_size_${Date.now().toString(36)}` },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      try {
        await contract("postgres");
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});

for (const [name, body] of [
  ["a normal reconcile publishes a full measurement", normalPath],
  ["a failed top-ranking refresh preserves both previously published ranks", failedTopRefreshKeepsPublishedRanking],
  ["a measured-zero connection that owns blob bytes is still listed", blobOwnerMarker],
  ["two overlapping passes never stamp an old sum as the measurement", overlappingPasses],
  ["a pass that began before a rebuild cannot publish into the rows the rebuild wrote", rebuildFence],
  ["a bounded call that loses its publish reports work left, and its retry brings the size up to date", lostPublishSignalsRetry],
  ["an attachment-only write starts the automatic refresh, and the size updates", attachmentOnlyWrite],
  ["a new empty source keeps the person's size, with no recount and no job", newEmptySourceThroughSummaryRoute],
] as const) {
  test(`${name} (SQLite)`, async () => {
    initDb(":memory:");
    try {
      await body("sqlite");
    } finally {
      closeDb();
    }
  });

  test(`${name} (PostgreSQL)`, {
    skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
  }, async () => {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase(
      { closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl, databaseName: `pdpp_people_size_${Date.now().toString(36)}` },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          await body("postgres");
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
}
