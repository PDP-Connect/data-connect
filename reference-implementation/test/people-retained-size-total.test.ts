// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { writeTransaction } from "../lib/db.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { personalDatasetReads } from "../server/personal-dataset.ts";
import { __setPostgresAdmissionLockedPhaseHookForTest, postgresPersistContentAddressedBlob } from "../server/postgres-records.ts";
import {
  deleteAllRecordsForConnector,
  deleteConnectionRecordRowsPostgres,
  deleteConnectionRecordRowsSqlite,
  deleteRecord,
  ingestRecord,
  takeDeleteTurnPostgres,
} from "../server/records.ts";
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
  readServerStoredBytes,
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
  // One person's scope, as the People list with sign-in off reads it, while someone else holds nonzero storage and
  // someone has no source at all: only that person's own figure comes back, from both halves of the query.
  assert.deepEqual(
    await listPersonRetainedBytes(personScopeFromCheckedSubject("person_zero", "read_authority")),
    new Map([["person_zero", 0]]),
    "another person's nonzero storage and a person with no sources stay out",
  );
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

/**
 * A source stored a file, then stopped using it; a second source still used the same bytes. Deleting the second
 * source deletes the file, so the first source's stored-by figure loses its bytes, in SQLite as in PostgreSQL.
 */
async function reclaimDebitsFormerUploader(dialect: Dialect) {
  await insertConnector(dialect);
  await seedConnection(dialect, "cin_u_stored", "person_u");
  await seedConnection(dialect, "cin_u_last", "person_u2");
  await exec(
    dialect,
    `INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, initialised, measured_at, measured_bytes,
       blob_owned_bytes, generation, measured_generation)
     VALUES (?, ?, 0, 1, ?, 0, ?, 1, 1), (?, ?, 0, 1, ?, 0, 0, 1, 1)`,
    ["cin_u_stored", CONNECTOR_ID, NOW, 130, "cin_u_last", CONNECTOR_ID, NOW]
  );
  await exec(dialect,
    "INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256) VALUES(?, ?, ?, 'items', 'k', 'text/plain', 100, 'abc')",
    ["blob_u_shared", CONNECTOR_ID, "cin_u_stored"]);
  await exec(dialect,
    "INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256) VALUES(?, ?, ?, 'items', 'kept', 'text/plain', 30, 'def')",
    ["blob_u_kept", CONNECTOR_ID, "cin_u_stored"]);
  await exec(dialect,
    "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES(?, ?, ?, 'items', 'k')",
    ["blob_u_shared", CONNECTOR_ID, "cin_u_last"]);
  await exec(dialect,
    "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES(?, ?, ?, 'items', 'kept')",
    ["blob_u_kept", CONNECTOR_ID, "cin_u_stored"]);

  if (dialect === "postgres") {
    await withPostgresTransaction((client) => deleteConnectionRecordRowsPostgres(client as never, "cin_u_last"));
  } else {
    writeTransaction(() => deleteConnectionRecordRowsSqlite("cin_u_last"));
  }

  const select = "SELECT blob_id FROM blobs WHERE connector_instance_id = ";
  const left = dialect === "postgres"
    ? (await postgresQuery<{ blob_id: string }>(select + "$1", ["cin_u_stored"])).rows
    : getDb().prepare(select + "?").all<{ blob_id: string }>("cin_u_stored");
  assert.deepEqual(left.map((row) => row.blob_id), ["blob_u_kept"], "the file no source uses is deleted");
  const ownedSelect = "SELECT blob_owned_bytes, dirty FROM retained_size_connection WHERE connector_instance_id = ";
  const owned = dialect === "postgres"
    ? (await postgresQuery<{ blob_owned_bytes: string; dirty: number }>(ownedSelect + "$1", ["cin_u_stored"])).rows[0]
    : getDb().prepare(ownedSelect + "?").get<{ blob_owned_bytes: number; dirty: number }>("cin_u_stored");
  assert.equal(Number(owned?.blob_owned_bytes), 30, "the source that stored it no longer counts its bytes");
  assert.equal(Number(owned?.dirty), 0, "an exact change, not a recount");
  assert.equal(await readServerStoredBytes(systemScope("test: the server's stored total")), 30);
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

/** A connection's stored-by row, measured and clean, holding `owned` bytes of files it stored. */
async function seedMeasuredRow(id: string, owned: number): Promise<void> {
  await postgresQuery(
    `INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, initialised, measured_at, measured_bytes,
       blob_owned_bytes, generation, measured_generation)
     VALUES ($1, $2, 0, 1, $3, 0, $4, 1, 1)`,
    [id, CONNECTOR_ID, NOW, owned]
  );
}

async function ownedRow(id: string): Promise<{ blob_owned_bytes: string; dirty: number }> {
  const { rows } = await postgresQuery<{ blob_owned_bytes: string; dirty: number }>(
    "SELECT blob_owned_bytes, dirty FROM retained_size_connection WHERE connector_instance_id = $1",
    [id]
  );
  assert.ok(rows[0], id);
  return rows[0];
}

/**
 * A reclaimed file's debit to its holder's stored-by figure carries no stream. If that debit fails, the delete still
 * commits (the file is gone), so the holder's row must say its figure needs a recount, not stay clean and wrong.
 */
async function failedOwnedDebitLeavesWitness() {
  await insertConnector("postgres");
  await seedConnection("postgres", "cin_w", "person_w");
  await seedMeasuredRow("cin_w", 100);
  await postgresQuery(`CREATE FUNCTION refuse_owned_change() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.blob_owned_bytes <> OLD.blob_owned_bytes THEN RAISE EXCEPTION 'summary row busy'; END IF;
      RETURN NEW;
    END $$`);
  await postgresQuery(`CREATE TRIGGER refuse_owned_change BEFORE UPDATE ON retained_size_connection
    FOR EACH ROW EXECUTE FUNCTION refuse_owned_change()`);
  await withPostgresTransaction((client) =>
    applyRetainedSizeDeltaWithin(client, { blobOwnedBytesDelta: -40, connectorId: CONNECTOR_ID, connectorInstanceId: "cin_w" })
  );
  await postgresQuery("DROP TRIGGER refuse_owned_change ON retained_size_connection");
  const row = await ownedRow("cin_w");
  assert.equal(Number(row.blob_owned_bytes), 100, "the debit did not apply");
  assert.equal(Number(row.dirty), 1, "so the connection is marked for a recount, in the same transaction");
}

/**
 * Deleting the source that stored a shared file hands it on: its bytes are credited to one source and the file's
 * holder moves to a source. A publication that lands while the hand-on runs (here a trigger adds a binding from a
 * source that sorts first, right after the credit) must not split those two: the source credited is the new holder.
 */
async function handOnUsesOneHeir() {
  await insertConnector("postgres");
  await seedConnection("postgres", "cin_x", "person_x");
  await seedConnection("postgres", "cin_h0", "person_h0");
  await seedConnection("postgres", "cin_h1", "person_h1");
  await seedMeasuredRow("cin_h0", 0);
  await seedMeasuredRow("cin_h1", 0);
  await postgresQuery(
    "INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256) VALUES('blob_x', $1, 'cin_x', 'items', 'k', 'text/plain', 50, 'abc')",
    [CONNECTOR_ID]
  );
  await postgresQuery(
    "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES('blob_x', $1, 'cin_h1', 'items', 'k')",
    [CONNECTOR_ID]
  );
  await postgresQuery(`CREATE FUNCTION late_binding() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key)
        VALUES ('blob_x', NEW.connector_id, 'cin_h0', 'items', 'late') ON CONFLICT DO NOTHING;
      RETURN NEW;
    END $$`);
  await postgresQuery(`CREATE TRIGGER late_binding AFTER UPDATE ON retained_size_connection
    FOR EACH ROW WHEN (NEW.connector_instance_id = 'cin_h1') EXECUTE FUNCTION late_binding()`);
  await withPostgresTransaction((client) => deleteConnectionRecordRowsPostgres(client as never, "cin_x"));
  await postgresQuery("DROP TRIGGER late_binding ON retained_size_connection");
  const { rows } = await postgresQuery<{ connector_instance_id: string }>(
    "SELECT connector_instance_id FROM blobs WHERE blob_id = 'blob_x'"
  );
  const holder = rows[0]?.connector_instance_id;
  assert.ok(holder, "the shared file is still stored");
  const credited = (await Promise.all(["cin_h0", "cin_h1"].map(async (id) => [id, Number((await ownedRow(id)).blob_owned_bytes)] as const)))
    .filter(([, bytes]) => bytes > 0);
  assert.deepEqual(credited, [[holder, 50]], "the source credited with the file is the one that now holds it");
}

/** A connection delete in its own transaction, with the backend that runs it, so a test can watch that one wait. */
function startDelete(connectorInstanceId: string): { done: Promise<void>; pid: Promise<number> } {
  let reportPid!: (pid: number) => void;
  const pid = new Promise<number>((resolve) => {
    reportPid = resolve;
  });
  const done = withPostgresTransaction(async (client) => {
    const { rows } = await (client as unknown as { query: (sql: string) => Promise<{ rows: { pid: number }[] }> }).query(
      "SELECT pg_backend_pid() AS pid"
    );
    reportPid(Number(rows[0]?.pid));
    await deleteConnectionRecordRowsPostgres(client as never, connectorInstanceId);
  });
  // The test awaits it; this only keeps an early assertion failure from leaving an unhandled rejection behind.
  done.catch(() => undefined);
  return { done, pid };
}

/** Wait (checking every 10 ms, up to 5 s) until that one backend waits for a lock. */
async function waitUntilWaitingForLock(pid: number, message: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each check waits for the one before it.
    const { rows } = await postgresQuery<{ wait_event_type: string | null }>(
      "SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1",
      [pid]
    );
    if (rows[0]?.wait_event_type === "Lock") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

/**
 * The heir is chosen after the file's lock is held, from what is committed then. Source A stored a file but no longer
 * uses it; B and C still do, and B sorts first. B's delete locks the file (C still uses it, so it stays) and has not
 * committed when A's delete reaches its hand-on and waits for that lock. Once B commits, B no longer uses the file, so
 * A's hand-on must give it to C, not to B.
 */
async function handOnSkipsHeirDeletedWhileWaiting() {
  await insertConnector("postgres");
  for (const [id, person] of [["cin_a", "person_a"], ["cin_b", "person_b"], ["cin_c", "person_c"]] as const) {
    await seedConnection("postgres", id, person);
    await seedMeasuredRow(id, 0);
  }
  await postgresQuery(
    "INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256) VALUES('blob_s', $1, 'cin_a', 'items', 'k', 'text/plain', 50, 'abc')",
    [CONNECTOR_ID]
  );
  for (const id of ["cin_b", "cin_c"]) {
    await postgresQuery(
      "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES('blob_s', $1, $2, 'items', 'k')",
      [CONNECTOR_ID, id]
    );
  }
  let releaseB!: () => void;
  const bMayCommit = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  let bHoldsTheLock!: () => void;
  const bLocked = new Promise<void>((resolve) => {
    bHoldsTheLock = resolve;
  });
  const deleteB = withPostgresTransaction(async (client) => {
    await deleteConnectionRecordRowsPostgres(client as never, "cin_b");
    bHoldsTheLock();
    await bMayCommit;
  });
  try {
    await bLocked;
    const a = startDelete("cin_a");
    // Commit B only once A's own delete is waiting for a lock, so A has already started that statement.
    await waitUntilWaitingForLock(await a.pid, "A's delete waits for the file B's delete has locked");
    releaseB();
    await deleteB;
    await a.done;
  } finally {
    releaseB();
    await deleteB.catch(() => undefined);
  }
  const { rows } = await postgresQuery<{ connector_instance_id: string }>(
    "SELECT connector_instance_id FROM blobs WHERE blob_id = 'blob_s'"
  );
  assert.equal(rows[0]?.connector_instance_id, "cin_c", "the file goes to the one source that still uses it");
  assert.equal(Number((await ownedRow("cin_c")).blob_owned_bytes), 50, "and that source is credited with it");
  assert.equal(Number((await ownedRow("cin_b")).blob_owned_bytes), 0, "the source deleted meanwhile is not");
}

/**
 * Two removals that change the same two sources' figures in opposite roles both finish. X's removal reclaims a file P
 * stored (P loses it) and hands on a file X stored to Q (Q gains it); Y's removal does the reverse. Each removal's
 * figure changes are applied in one order of sources, so neither can hold one source's figure while waiting for the
 * other's. A gate holds X right after it has changed P's figure, until Y waits for a lock.
 */
async function oppositeRemovalsBothFinish() {
  await insertConnector("postgres");
  const owned = { cin_p: 10, cin_q: 30, cin_x: 20, cin_y: 40 } as const;
  for (const [id, bytes] of Object.entries(owned)) {
    await seedConnection("postgres", id, `person_${id}`);
    await seedMeasuredRow(id, bytes);
  }
  const blobs = [
    ["blob_a", "cin_p", 10, ["cin_x"]],
    ["blob_b", "cin_x", 20, ["cin_q"]],
    ["blob_c", "cin_q", 30, ["cin_y"]],
    ["blob_d", "cin_y", 40, ["cin_p"]],
  ] as const;
  for (const [blobId, holder, size, binders] of blobs) {
    await postgresQuery(
      "INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256) VALUES($1, $2, $3, 'items', 'k', 'text/plain', $4, $1)",
      [blobId, CONNECTOR_ID, holder, size]
    );
    for (const binder of binders) {
      await postgresQuery(
        "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES($1, $2, $3, 'items', 'k')",
        [blobId, CONNECTOR_ID, binder]
      );
    }
  }
  await postgresQuery(`CREATE FUNCTION hold_after_p_loses() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.connector_instance_id = 'cin_p' AND NEW.blob_owned_bytes < OLD.blob_owned_bytes THEN
        PERFORM pg_advisory_xact_lock(4071);
      END IF;
      RETURN NEW;
    END $$`);
  await postgresQuery(`CREATE TRIGGER hold_after_p_loses AFTER UPDATE ON retained_size_connection
    FOR EACH ROW EXECUTE FUNCTION hold_after_p_loses()`);
  let openGate!: () => void;
  const gateOpens = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  let gateHeld!: () => void;
  const gateIsHeld = new Promise<void>((resolve) => {
    gateHeld = resolve;
  });
  const gate = withPostgresTransaction(async (client) => {
    await (client as unknown as { query: (sql: string) => Promise<unknown> }).query("SELECT pg_advisory_xact_lock(4071)");
    gateHeld();
    await gateOpens;
  });
  try {
    await gateIsHeld;
    const x = startDelete("cin_x");
    await waitUntilWaitingForLock(await x.pid, "X's removal stops at the gate after changing P's figure");
    const y = startDelete("cin_y");
    await waitUntilWaitingForLock(await y.pid, "Y's removal waits for a figure X holds");
    openGate();
    const [xResult, yResult] = await Promise.allSettled([x.done, y.done]);
    assert.deepEqual(
      [xResult.status, yResult.status],
      ["fulfilled", "fulfilled"],
      `both removals finish: ${[xResult, yResult].map((r) => (r.status === "rejected" ? String(r.reason) : "ok")).join(", ")}`
    );
  } finally {
    openGate();
    await gate.catch(() => undefined);
    await postgresQuery("DROP TRIGGER hold_after_p_loses ON retained_size_connection");
  }
  const { rows } = await postgresQuery<{ blob_id: string; connector_instance_id: string }>(
    "SELECT blob_id, connector_instance_id FROM blobs ORDER BY blob_id"
  );
  assert.deepEqual(rows.map((row) => [row.blob_id, row.connector_instance_id]), [["blob_b", "cin_q"], ["blob_d", "cin_p"]]);
  assert.equal(Number((await ownedRow("cin_p")).blob_owned_bytes), 40, "P lost its reclaimed file and gained Y's");
  assert.equal(Number((await ownedRow("cin_q")).blob_owned_bytes), 20, "Q lost its reclaimed file and gained X's");
}

const SHARED = Buffer.from("a file that two sources share");
const SHARED_ID = `blob_sha256_${createHash("sha256").update(SHARED).digest("hex")}`;

/** Sources of one person. `holder` stored the shared file; `users` have a record that uses it. */
async function seedSharedFile(ids: readonly string[], holder: string, users: readonly string[]): Promise<void> {
  await insertConnector("postgres");
  for (const id of ids) {
    await seedConnection("postgres", id, "person_a");
    await seedMeasuredRow(id, id === holder ? SHARED.byteLength : 0);
  }
  await postgresQuery(
    "INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256, data) VALUES($1, $2, $3, 'items', 'k', 'text/plain', $4, $5, $6)",
    [SHARED_ID, CONNECTOR_ID, holder, SHARED.byteLength, SHARED_ID.slice("blob_sha256_".length), SHARED]
  );
  for (const id of users) {
    await postgresQuery(
      "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES($1, $2, $3, 'items', 'k')",
      [SHARED_ID, CONNECTOR_ID, id]
    );
  }
}

/** The whole delete of a source. `beforeErase` runs when the delete has begun and erased nothing yet. */
function removeSource(id: string, beforeErase: () => Promise<unknown> = () => Promise.resolve()) {
  const done = createPostgresConnectorInstanceStore().deleteConnection(id, {
    ownerSubjectId: "person_a",
    purge: {
      deleteRecordRejectionsPostgres: () => Promise.resolve(0),
      deleteRecordRejectionsSqlite: () => 0,
      deleteRecordRowsPostgres: async (client, target) => {
        await beforeErase();
        return await deleteConnectionRecordRowsPostgres(client as never, target);
      },
      deleteRecordRowsSqlite: () => 0,
      enumerateStreams: () => Promise.resolve({ connectorId: CONNECTOR_ID, connectorInstanceId: id, streams: [] }),
      takeDeleteTurnPostgres: (client, target) => takeDeleteTurnPostgres(client as never, target),
      teardownProjection: () => Promise.resolve(),
    },
  });
  done.catch(() => undefined);
  return done;
}

/** A sync of `id` stores the shared file for another record. */
function uploadShared(id: string) {
  const done = postgresPersistContentAddressedBlob({
    applyRetainedSize: true,
    connectorId: CONNECTOR_ID,
    connectorInstanceId: id,
    data: SHARED,
    mimeType: "text/plain",
    recordKey: "uploaded",
    requireConnectionAdmission: true,
    stream: "items",
  });
  done.catch(() => undefined);
  return done;
}

async function lockWaiters(): Promise<number> {
  const { rows } = await postgresQuery<{ n: string }>(
    "SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
  );
  return Number(rows[0]?.n);
}

/** Check every 10 ms, up to 5 s. */
async function until(done: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each check waits for the one before it.
    if (await done()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

async function assertBothFinish(...work: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(work);
  assert.deepEqual(results.map((result) => (result.status === "rejected" ? String(result.reason) : "ok")), work.map(() => "ok"));
}

async function assertHeldBy(id: string): Promise<void> {
  const { rows } = await postgresQuery<{ connector_instance_id: string }>("SELECT connector_instance_id FROM blobs");
  assert.deepEqual(rows, [{ connector_instance_id: id }], "the file belongs to the source that still uses it");
  assert.equal(Number((await ownedRow(id)).blob_owned_bytes), SHARED.byteLength, "and is counted there");
}

/** Two sources share a file and a person deletes both at the same moment. */
async function sharersDeletedTogetherBothFinish() {
  await seedSharedFile(["cin_a", "cin_b"], "cin_a", ["cin_a", "cin_b"]);
  let bBegan = false;
  let aEnded = false;
  const aBegan = gate();
  const a = removeSource("cin_a", async () => {
    aBegan.open();
    await until(async () => bBegan || (await lockWaiters()) > 0, "the other delete neither began nor waited");
  }).finally(() => {
    aEnded = true;
  });
  await aBegan.opened;
  const b = removeSource("cin_b", async () => {
    bBegan = true;
    await until(async () => aEnded || (await lockWaiters()) > 0, "the first delete neither ended nor waited");
  });
  await assertBothFinish(a, b);
  assert.deepEqual((await postgresQuery("SELECT blob_id FROM blobs")).rows, [], "nothing uses the file any more");
}

/** A's delete has begun when B's sync uploads the file both use. B must not wait for the long part of the delete. */
async function uploadDuringDelete() {
  await seedSharedFile(["cin_a", "cin_b"], "cin_a", ["cin_a", "cin_b"]);
  let upload: Promise<unknown> = Promise.resolve();
  let uploadedBeforeErase = false;
  await assertBothFinish(
    removeSource("cin_a", async () => {
      upload = uploadShared("cin_b").then(() => {
        uploadedBeforeErase = true;
      });
      upload.catch(() => undefined);
      await until(async () => uploadedBeforeErase || (await lockWaiters()) > 0, "the upload neither ended nor waited");
    })
  );
  await assertBothFinish(upload);
  assert.equal(uploadedBeforeErase, true, "the upload did not wait for the delete");
  await assertHeldBy("cin_b");
}

/** B's upload holds B's row when A's delete comes to its locks. */
async function deleteDuringUpload() {
  await seedSharedFile(["cin_a", "cin_b"], "cin_a", ["cin_a", "cin_b"]);
  const admitted = gate();
  const goOn = gate();
  __setPostgresAdmissionLockedPhaseHookForTest(async () => {
    admitted.open();
    await goOn.opened;
  });
  try {
    const upload = uploadShared("cin_b");
    await admitted.opened;
    const removal = removeSource("cin_a");
    await until(async () => (await lockWaiters()) > 0, "the delete waits for the source that uploads");
    goOn.open();
    await assertBothFinish(upload, removal);
  } finally {
    goOn.open();
    __setPostgresAdmissionLockedPhaseHookForTest(null);
  }
  await assertHeldBy("cin_b");
}

/** C begins to use the file after A's delete has listed who shares it, and before the delete has the file's lock. */
async function sharerJoinsWhileDeleteLocks() {
  await seedSharedFile(["cin_a", "cin_c"], "cin_a", ["cin_a"]);
  const bound = gate();
  const mayCommit = gate();
  const join = withPostgresTransaction(async (client) => {
    const { query } = client as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown> };
    const run = query.bind(client);
    await run("SELECT 1 FROM connector_instances WHERE connector_instance_id = 'cin_c' FOR UPDATE");
    await run(
      "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES($1, $2, 'cin_c', 'items', 'k')",
      [SHARED_ID, CONNECTOR_ID]
    );
    bound.open();
    await mayCommit.opened;
  });
  join.catch(() => undefined);
  try {
    await bound.opened;
    const removal = removeSource("cin_a");
    await until(async () => (await lockWaiters()) > 0, "the delete waits for the file C is binding");
    mayCommit.open();
    await assertBothFinish(join, removal);
  } finally {
    mayCommit.open();
  }
  await assertHeldBy("cin_c");
}

/** B stored the file and no longer uses it; one record of A still does. Erasing that record takes the file off B's figure. */
async function seedFileOnlyAnErasedRecordUses(): Promise<void> {
  await seedSharedFile(["cin_a", "cin_b"], "cin_b", ["cin_a"]);
  await postgresQuery(
    `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, primary_key_text)
     VALUES($1, 'cin_a', 'items', 'k', '{"id":"k"}'::jsonb, $2, 1, FALSE, 'k')`,
    [CONNECTOR_ID, NOW]
  );
}

const eraseInA = () => deleteRecord({ connector_id: CONNECTOR_ID, connector_instance_id: "cin_a" }, "items", "k");
/** What a changed connector definition does; it clears every connection of the connector, here only A has something. */
const clearA = () => deleteAllRecordsForConnector(CONNECTOR_ID);

/** B's delete has begun, and holds B's row, when A erases the only record that uses a file B stored. */
async function eraseDuringDelete() {
  await seedFileOnlyAnErasedRecordUses();
  let erased: Promise<unknown> = Promise.resolve();
  await assertBothFinish(
    removeSource("cin_b", async () => {
      let ended = false;
      erased = Promise.resolve(eraseInA()).finally(() => {
        ended = true;
      });
      erased.catch(() => undefined);
      await until(async () => ended || (await lockWaiters()) > 0, "the erase neither ended nor waited");
    })
  );
  await assertBothFinish(erased);
  assert.deepEqual((await postgresQuery("SELECT blob_id FROM blobs")).rows, [], "nothing uses the file any more");
}

/** A sync of B holds B's row and is about to store the file that A's erase is removing. */
const eraseDuringUpload = (erase: () => Promise<unknown>) => async () => {
  await seedFileOnlyAnErasedRecordUses();
  const admitted = gate();
  const goOn = gate();
  __setPostgresAdmissionLockedPhaseHookForTest(async () => {
    admitted.open();
    await goOn.opened;
  });
  try {
    const upload = uploadShared("cin_b");
    await admitted.opened;
    const erased = Promise.resolve(erase());
    erased.catch(() => undefined);
    await until(async () => (await lockWaiters()) > 0, "the erase waits for the source that uploads");
    goOn.open();
    await assertBothFinish(upload, erased);
  } finally {
    goOn.open();
    __setPostgresAdmissionLockedPhaseHookForTest(null);
  }
  await assertHeldBy("cin_b");
};

/** B still uses the file, so A's erase changes nothing of B: it ends while B's long delete goes on. */
async function eraseOfASharedFileDoesNotWait() {
  await seedFileOnlyAnErasedRecordUses();
  await postgresQuery(
    "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES($1, $2, 'cin_b', 'items', 'k')",
    [SHARED_ID, CONNECTOR_ID]
  );
  await assertBothFinish(removeSource("cin_b", () => eraseInA()));
  assert.deepEqual((await postgresQuery("SELECT blob_id FROM blobs")).rows, []);
}

/** Another source starts to use A's file each time A's delete locks what it found, `joins` times. */
async function deleteWhileSourcesJoin(joins: number): Promise<void> {
  const joiners = Array.from({ length: joins }, (_, index) => `cin_join_${index}`);
  await seedSharedFile(["cin_a", ...joiners], "cin_a", ["cin_a"]);
  await postgresQuery(
    "INSERT INTO version_counter(connector_id, connector_instance_id, stream, max_version) VALUES($1, 'cin_a', 'items', 7)",
    [CONNECTOR_ID]
  );
  const waiting = [...joiners];
  await withPostgresTransaction(async (client) => {
    const target = client as unknown as { query: (sql: string, values?: unknown[]) => Promise<unknown> };
    const observed = {
      query: async (sql: string, values?: unknown[]) => {
        const joiner = sql.includes("SELECT COUNT(*) FROM locked") ? waiting.shift() : undefined;
        if (joiner) {
          await postgresQuery(
            "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES($1, $2, $3, 'items', 'k')",
            [SHARED_ID, CONNECTOR_ID, joiner]
          );
        }
        return await target.query(sql, values);
      },
    };
    await deleteConnectionRecordRowsPostgres(observed as never, "cin_a");
  });
}

/** Four sources join in turn: the fifth look finds all of them locked, and one of them becomes the file's holder. */
async function deleteOutlastsJoiningSources() {
  await deleteWhileSourcesJoin(4);
  await assertHeldBy("cin_join_0");
}

/** A fifth one joins: the delete gives up, erases nothing, and the person can try again. */
async function deleteGivesUpWhileSourcesKeepJoining() {
  await assert.rejects(deleteWhileSourcesJoin(5), { code: "storage_lock_timeout" });
  const { rows } = await postgresQuery(
    "SELECT max_version::int AS version FROM version_counter WHERE connector_instance_id = 'cin_a'"
  );
  assert.deepEqual(rows, [{ version: 7 }], "what the delete had erased first is back");
  await assertHeldBy("cin_a");
}

/** The delete cannot get its locks: it is undone whole, and the person reads what to do. */
async function deleteThatCannotLockIsUndone() {
  await seedSharedFile(["cin_a", "cin_b"], "cin_a", ["cin_a", "cin_b"]);
  await postgresQuery("INSERT INTO version_counter(connector_id, connector_instance_id, stream, max_version) VALUES($1, 'cin_a', 'items', 7)", [CONNECTOR_ID]);
  const held = gate();
  const release = gate();
  const holder = withPostgresTransaction(async (client) => {
    await (client as unknown as { query: (sql: string) => Promise<unknown> }).query(
      "SELECT 1 FROM connector_instances WHERE connector_instance_id = 'cin_b' FOR UPDATE"
    );
    held.open();
    await release.opened;
  });
  const wait = process.env.PDPP_INGEST_LOCK_WAIT_MS;
  process.env.PDPP_INGEST_LOCK_WAIT_MS = "50";
  try {
    await held.opened;
    await assert.rejects(removeSource("cin_a"), (error: Error & { code?: string }) => {
      assert.equal(error.code, "storage_lock_timeout");
      assert.match(error.message, /^Nothing was deleted, .* Try again in a moment\.$/);
      return true;
    });
  } finally {
    if (wait === undefined) {
      delete process.env.PDPP_INGEST_LOCK_WAIT_MS;
    } else {
      process.env.PDPP_INGEST_LOCK_WAIT_MS = wait;
    }
    release.open();
    await holder;
  }
  assert.ok(await createPostgresConnectorInstanceStore().get("cin_a"), "the source is still there");
  const { rows } = await postgresQuery("SELECT max_version::int AS version FROM version_counter WHERE connector_instance_id = 'cin_a'");
  assert.deepEqual(rows, [{ version: 7 }], "and so is what the delete had erased first");
  await removeSource("cin_a");
  await assertHeldBy("cin_b");
}

/** An import into the source that starts while the delete erases waits, and is then refused with the source gone. */
async function importDuringDeleteIsRefused() {
  await seedSharedFile(["cin_a"], "cin_a", ["cin_a"]);
  let started: Promise<unknown> = Promise.resolve();
  await assertBothFinish(
    removeSource("cin_a", async () => {
      started = postgresQuery(
        `INSERT INTO manual_import_sets(set_id, owner_subject_id, connector_id, set_hash, requested_connection_id, expires_at)
         VALUES('set_late', 'person_a', $1, 'hash', 'cin_a', '2099-01-01T00:00:00.000Z')`,
        [CONNECTOR_ID]
      );
      started.catch(() => undefined);
      await until(async () => (await lockWaiters()) > 0, "the import waits for the delete");
    })
  );
  await assert.rejects(started, { code: "23503" });
  assert.deepEqual((await postgresQuery("SELECT set_id FROM manual_import_sets")).rows, []);
}

/**
 * A removal hands a shared file on, but the new holder's credit fails (a trigger refuses it). The removal still
 * finishes and the holder is marked for a recount; until then the server's total must not show a figure that is
 * missing the file.
 */
async function failedCreditTotalWaits() {
  await insertConnector("postgres");
  await seedConnection("postgres", "cin_gone", "person_gone");
  await seedConnection("postgres", "cin_keeps", "person_keeps");
  await seedMeasuredRow("cin_gone", 50);
  await seedMeasuredRow("cin_keeps", 0);
  await postgresQuery(
    "INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256) VALUES('blob_f', $1, 'cin_gone', 'items', 'k', 'text/plain', 50, 'abc')",
    [CONNECTOR_ID]
  );
  await postgresQuery(
    "INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES('blob_f', $1, 'cin_keeps', 'items', 'k')",
    [CONNECTOR_ID]
  );
  const total = () => readServerStoredBytes(systemScope("test: the server's stored total"));
  assert.equal(await total(), 50);
  await postgresQuery(`CREATE FUNCTION refuse_credit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.connector_instance_id = 'cin_keeps' AND NEW.blob_owned_bytes > OLD.blob_owned_bytes THEN
        RAISE EXCEPTION 'summary row busy';
      END IF;
      RETURN NEW;
    END $$`);
  await postgresQuery(`CREATE TRIGGER refuse_credit BEFORE UPDATE ON retained_size_connection
    FOR EACH ROW EXECUTE FUNCTION refuse_credit()`);
  try {
    await withPostgresTransaction(async (client) => {
      await deleteConnectionRecordRowsPostgres(client as never, "cin_gone");
      // The removal also drops the source's own size row (the store does this with the instance row).
      await (client as unknown as { query: (sql: string) => Promise<unknown> }).query(
        "DELETE FROM retained_size_connection WHERE connector_instance_id = 'cin_gone'"
      );
    });
  } finally {
    await postgresQuery("DROP TRIGGER refuse_credit ON retained_size_connection");
  }
  const keeps = await ownedRow("cin_keeps");
  assert.equal(Number(keeps.blob_owned_bytes), 0, "the credit did not apply");
  assert.equal(Number(keeps.dirty), 1, "so the new holder waits for its recount");
  assert.equal(await total(), null, "and the total says it is being worked out, not 0");
}

/**
 * The server's total adds each owned source's maintained figures. A source marked for a recount (what a failed size
 * change, a bulk delete or a reset leaves) may hold wrong figures, so the total is not known until the recount: it
 * says "Working out the size", never a figure that may be too low. The recount clears the mark and the total returns.
 */
async function totalWaitsForRecount(dialect: Dialect) {
  await insertConnector(dialect);
  for (const [id, owned] of [["cin_t1", 100], ["cin_t2", 50]] as const) {
    await seedConnection(dialect, id, `person_${id}`);
    await exec(
      dialect,
      `INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, initialised, measured_at, measured_bytes,
         blob_owned_bytes, generation, measured_generation)
       VALUES (?, ?, 0, 1, ?, 0, ?, 1, 1)`,
      [id, CONNECTOR_ID, NOW, owned]
    );
  }
  const total = () => readServerStoredBytes(systemScope("test: the server's stored total"));
  assert.equal(await total(), 150);
  await exec(dialect, "UPDATE retained_size_connection SET dirty = 1, generation = generation + 1 WHERE connector_instance_id = ?", ["cin_t2"]);
  assert.equal(await total(), null, "a source waiting for its recount makes the total unknown");
  await exec(dialect, "UPDATE retained_size_connection SET dirty = 0 WHERE connector_instance_id = ?", ["cin_t2"]);
  assert.equal(await total(), 150, "the recount brings it back");
}

/** A server with no data source stores nothing: its total is a known 0, not "never measured". */
async function freshServerTotal() {
  assert.equal(await readServerStoredBytes(systemScope("test: the server's stored total")), 0);
}

for (const [name, body] of [
  ["a fresh server's total is 0", freshServerTotal],
  ["the server's total waits while an owned source awaits its recount", totalWaitsForRecount],
  ["a normal reconcile publishes a full measurement", normalPath],
  ["a failed top-ranking refresh preserves both previously published ranks", failedTopRefreshKeepsPublishedRanking],
  ["a measured-zero connection that owns blob bytes is still listed", blobOwnerMarker],
  ["deleting the last source to use a file takes it off the figure of the source that stored it", reclaimDebitsFormerUploader],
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

for (const [name, body] of [
  ["a failed stored-by debit marks the connection for a recount", failedOwnedDebitLeavesWitness],
  ["a shared file's hand-on credits the source that becomes its holder", handOnUsesOneHeir],
  ["a shared file's hand-on skips a source whose delete committed while it waited", handOnSkipsHeirDeletedWhileWaiting],
  ["two removals that change the same sources' figures in opposite roles both finish", oppositeRemovalsBothFinish],
  ["two sources that share a file, deleted at the same moment, are both deleted", sharersDeletedTogetherBothFinish],
  ["an upload of a shared file does not wait for the other source's delete, and both finish", uploadDuringDelete],
  ["a delete that meets an upload of a shared file waits for it, and both finish", deleteDuringUpload],
  ["a source that begins to use a file while the other source's delete locks it becomes its holder", sharerJoinsWhileDeleteLocks],
  ["a delete that cannot get its locks is undone whole and says to try again", deleteThatCannotLockIsUndone],
  ["the erase of a record during the delete of the source that stored its file: both finish", eraseDuringDelete],
  ["the erase of a record during an upload of its file by the source that stored it: both finish", eraseDuringUpload(eraseInA)],
  ["the clearing of a connector during an upload of a file by the source that stored it: both finish", eraseDuringUpload(clearA)],
  ["the erase of a record whose file another source uses does not wait for that source's delete", eraseOfASharedFileDoesNotWait],
  ["a delete goes on when other sources begin to use its file, up to four in turn", deleteOutlastsJoiningSources],
  ["a delete that other sources keep joining gives up whole", deleteGivesUpWhileSourcesKeepJoining],
  ["an import that starts during a source's delete is refused", importDuringDeleteIsRefused],
  ["a removal whose hand-on credit fails leaves the server's total unknown until the recount", failedCreditTotalWaits],
] as const) {
  // PostgreSQL only. SQLite runs every write under one database lock, so nothing can land between two statements of
  // a delete, and its size deltas run inside the write's own transaction with no separate fallback.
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
          await body();
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
}
