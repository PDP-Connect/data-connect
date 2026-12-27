// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person's dataset summary is served from figures stored for that person, never by counting their records on
 * each request. One refresh job per person brings the stored figures up to date, a step at a time, and the page
 * says while it runs. A refresh never writes an older total over a newer one, and never calls a partly refreshed
 * person fresh. A person whose records predate any stored figure is brought up to date too. Both backends.
 */

import assert from "node:assert/strict";

import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { personalDatasetReads } from "../server/personal-dataset.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import {
  applyRetainedSizeBlobDelta,
  applyRetainedSizeDeltaWithin,
  CONNECTION_STREAMS,
  getPersonalRetainedSize,
  listPersonalRetainedSizeConnections,
  listPersonalRetainedSizeStreams,
  listPersonalRetainedSizeTop,
  listRetainedSizeConnectionsByInstanceIds,
  listRetainedSizeStreamsByInstanceIds,
  reconcilePersonalRetainedSize,
  SeedDeferrals,
  SeedingTurns,
  type WorkBudget,
  workBudget,
} from "../server/retained-size-read-model.ts";
import { inBatches } from "./helpers/in-batches.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const OWNER = "person_stored_figures";
const CONNECTOR = "test.connector";
const CONNECTION = "cin_stored_figures";

async function exec(sql: string, params: unknown[] = []): Promise<void> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    await postgresQuery(
      sql.replace(/\?/gu, () => `$${++index}`),
      params
    );
    return;
  }
  getDb()
    .prepare(sql)
    .run(...params);
}

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
  if (isPostgresStorageBackend()) {
    return (await postgresQuery<T>(sql)).rows;
  }
  return getDb().prepare(sql).all() as T[];
}

async function addConnection(id = CONNECTION, owner = OWNER): Promise<void> {
  // The messages stream declares the field its record time is read from.
  await exec(`INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING`, [
    CONNECTOR,
    JSON.stringify({ connector_id: CONNECTOR, streams: [{ consent_time_field: "when", name: "messages" }] }),
  ]);
  await exec(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind,
       source_binding_key, created_at, updated_at)
     VALUES(?, ?, ?, 'Test', 'account', ?, '2026-01-01', '2026-01-01')`,
    [id, owner, CONNECTOR, `binding-${id}`]
  );
}

function save(key: string, stream: string, body: string, emittedAt: string, id = CONNECTION) {
  return ingestRecord(
    { connector_id: CONNECTOR, connector_instance_id: id },
    { data: { body, id: key, when: emittedAt }, emitted_at: emittedAt, key, stream }
  );
}

function ownerScope(subject: string) {
  return personScopeFromCheckedSubject(subject, "owner_session");
}

function reads() {
  return personalDatasetReads(ownerScope(OWNER), {} as never);
}

/** Three streams' worth of records, one of them edited so it has history. */
async function seedRecords(): Promise<void> {
  await addConnection();
  await save("m1", "messages", "hello", "2026-01-01T00:00:00.000Z");
  await save("m2", "messages", "hello again", "2026-01-03T00:00:00.000Z");
  await save("m1", "messages", "hello, edited", "2026-01-04T00:00:00.000Z");
  await save("f1", "files", "a file", "2026-01-02T00:00:00.000Z");
  await save("c1", "contacts", "a contact", "2026-01-05T00:00:00.000Z");
}

async function forget(): Promise<void> {
  await exec("DELETE FROM retained_size_stream");
  await exec("DELETE FROM retained_size_connection");
}

eachBackend("retained-size reads keep owned filters and historical connection rules", async () => {
  const second = "cin_second";
  const legacy = "cin_without_registration";
  await addConnection();
  await addConnection(second, "person_other");
  for (const id of [CONNECTION, second, legacy]) {
    await exec(
      "INSERT INTO retained_size_connection(connector_instance_id, connector_id, record_count) VALUES(?, ?, 1)",
      [id, CONNECTOR]
    );
    await exec(
      "INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, record_count) VALUES(?, ?, ?, 1)",
      [id, CONNECTOR, id === CONNECTION ? "messages" : "files"]
    );
  }
  const scope = ownerScope(OWNER);
  const ids = [CONNECTION, second, legacy];
  assert.equal((await getPersonalRetainedSize(scope)).record_count, 1);
  assert.deepEqual(
    (await listPersonalRetainedSizeConnections(scope)).map((row) => row.connector_instance_id),
    [CONNECTION]
  );
  assert.deepEqual(await listPersonalRetainedSizeConnections(scope, { connectorInstanceId: second }), []);
  assert.deepEqual(
    (await listPersonalRetainedSizeStreams(scope, { connectorId: CONNECTOR, stream: "messages" })).map((row) => row.stream),
    ["messages"]
  );
  assert.deepEqual(await listPersonalRetainedSizeStreams(scope, { connectorId: CONNECTOR, stream: "files" }), []);
  for (const grain of ["connection", "stream"] as const) {
    const ranked = await listPersonalRetainedSizeTop(scope, { measure: "record_count", scope: grain });
    assert.deepEqual(ranked.map((row) => row.connector_instance_id), [CONNECTION]);
  }

  // Page reads preserve historical rows selected by an exact ID. Dataset totals require a registered owner.
  assert.deepEqual([...(await listRetainedSizeConnectionsByInstanceIds(scope, ids)).keys()], [CONNECTION, legacy]);
  assert.deepEqual([...(await listRetainedSizeStreamsByInstanceIds(scope, ids)).keys()], [CONNECTION, legacy]);
});

eachBackend("the summary and its streams come from stored figures, without reading any record", async () => {
  await seedRecords();
  const person = reads();
  await person.rebuildRetainedSize();
  const summary = await person.getDatasetSummaryProjection();
  const streams = await person.listStreamProjections({});
  assert.equal(summary.counts.record_count, 4);
  assert.deepEqual(summary.ingested_time_bounds, {
    earliest: "2026-01-02T00:00:00.000Z",
    latest: "2026-01-05T00:00:00.000Z",
  });
  assert.ok(summary.retained_bytes.record_changes_json_bytes > 0);

  // Take the records away without telling the stored figures: a page that still counts records now shows zeros.
  await exec("DELETE FROM records");
  await exec("DELETE FROM record_changes");

  assert.deepEqual(await person.getDatasetSummaryProjection(), summary);
  assert.deepEqual(await person.listStreamProjections({}), streams);
});

eachBackend("one refresh job runs per person, and the page says so while it runs", async () => {
  await seedRecords();
  await forget();
  const person = reads();
  const idle = await person.getDatasetSummaryProjection();
  assert.equal(idle.metadata.state, "stale", "records with no stored figures are not fresh");
  assert.equal(idle.metadata.rebuild_status, "idle");

  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = person.refreshStoredFigures({ beforePublish: () => gate });
  const second = person.refreshStoredFigures();
  assert.equal(first, second, "a second request joins the running job");
  const mid = await person.getDatasetSummaryProjection();
  assert.equal(mid.metadata.rebuild_status, "running");
  assert.equal(mid.metadata.state, "stale");
  release();
  await first;

  const done = await person.getDatasetSummaryProjection();
  assert.equal(done.metadata.rebuild_status, "idle");
  assert.equal(done.metadata.state, "fresh");
  assert.equal(done.counts.record_count, 4);
});

eachBackend("the owner's summary reconcile joins the running refresh job instead of running a second pass", async () => {
  await seedRecords();
  await forget();
  const person = reads();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = person.refreshStoredFigures({ beforePublish: () => gate });
  let settled = false;
  const reconcile = person.reconcileDirtyDatasetSummaryRecordTimeBounds({} as never, {} as never).then((result) => {
    settled = true;
    return result;
  });
  // A pass of its own would finish while the first is held; yielding to the event loop (no timer) lets it.
  for (let turn = 0; turn < 50; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(settled, false, "the reconcile waits for the running job");
  release();
  await first;
  const result = await reconcile;
  assert.equal(settled, true);
  assert.equal(result.residual, 0);
});

eachBackend("a person whose records predate any stored figure is brought up to date, history and all", async () => {
  await seedRecords();
  await forget();
  const person = reads();
  await person.refreshStoredFigures();

  const summary = await person.getDatasetSummaryProjection();
  assert.equal(summary.metadata.state, "fresh");
  assert.equal(summary.counts.record_count, 4);
  assert.equal(summary.counts.stream_count, 3);
  assert.ok(summary.retained_bytes.record_changes_json_bytes > 0, "history bytes are counted");
  assert.ok(summary.retained_bytes.record_json_bytes > 0);
  assert.deepEqual(summary.ingested_time_bounds, {
    earliest: "2026-01-02T00:00:00.000Z",
    latest: "2026-01-05T00:00:00.000Z",
  });
  assert.deepEqual(summary.record_time_bounds, {
    earliest: "2026-01-03T00:00:00.000Z",
    latest: "2026-01-04T00:00:00.000Z",
  });
  const [messages] = await person.listStreamProjections({});
  assert.ok(messages);
});

eachBackend("a connection with no data is fresh and starts no job", async () => {
  await addConnection();
  const person = reads();
  const summary = await person.getDatasetSummaryProjection();
  assert.equal(summary.metadata.state, "fresh");
  assert.equal(summary.counts.record_count, 0);
  await person.refreshStoredFigures();
  assert.deepEqual(await rows("SELECT 1 AS n FROM retained_size_stream"), []);
});

eachBackend("a refresh does a bounded step, and the person is not fresh until every step is done", async () => {
  await seedRecords();
  await forget();
  const person = reads();
  await exec(
    `INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty) VALUES(?, ?, 1)`,
    [CONNECTION, CONNECTOR]
  );
  for (const stream of ["messages", "files", "contacts"]) {
    await exec(`INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, dirty) VALUES(?, ?, ?, 1)`, [
      CONNECTION,
      CONNECTOR,
      stream,
    ]);
  }

  const step = await reconcilePersonalRetainedSize(ownerScope(OWNER), { limit: 1 });
  assert.equal(step.streams, 1, "one step reconciles one stream");
  assert.equal((await person.getDatasetSummaryProjection()).metadata.state, "stale");
  const [connection] = await rows<{ dirty: number | string }>("SELECT dirty FROM retained_size_connection");
  assert.equal(Number(connection?.dirty), 1, "a partly refreshed connection is not published as complete");

  await reconcilePersonalRetainedSize(ownerScope(OWNER), { limit: 1 });
  await reconcilePersonalRetainedSize(ownerScope(OWNER), { limit: 1 });
  const summary = await person.getDatasetSummaryProjection();
  assert.equal(summary.metadata.state, "fresh");
  assert.equal(summary.counts.record_count, 4);
});

eachBackend("a save that lands during a refresh is not written over by the older total", async () => {
  await addConnection();
  await save("m1", "messages", "one", "2026-01-01T00:00:00.000Z");
  await exec("UPDATE retained_size_stream SET dirty = 1");
  let calls = 0;
  await reconcilePersonalRetainedSize(ownerScope(OWNER), {
    beforePublish: async ({ kind }) => {
      if (kind !== "stream") return;
      calls += 1;
      await save("m2", "messages", "two", "2026-01-02T00:00:00.000Z");
    },
  });
  assert.equal(calls, 1, "the save landed between the read and the write");

  const [stored] = await listPersonalRetainedSizeStreams(ownerScope(OWNER), { stream: "messages" });
  assert.ok(stored);
  assert.ok(
    stored.dirty || stored.record_count === 2,
    `a clean row must show both records, not ${stored.record_count}`
  );

  await reconcilePersonalRetainedSize(ownerScope(OWNER));
  const [settled] = await listPersonalRetainedSizeStreams(ownerScope(OWNER), { stream: "messages" });
  assert.ok(settled);
  assert.equal(settled.record_count, 2);
  assert.equal(settled.dirty, false);
});

eachBackend("a person's total counts each blob they store once; rows count it for every record that binds it", async () => {
  await addConnection();
  await save("m1", "messages", "one", "2026-01-01T00:00:00.000Z");
  await save("m2", "messages", "two", "2026-01-02T00:00:00.000Z");
  await exec(
    `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256)
     VALUES('blob_shared', ?, ?, 'messages', 'm1', 'text/plain', 100, 'abc')`,
    [CONNECTOR, CONNECTION]
  );
  for (const key of ["m1", "m2"]) {
    await exec(
      `INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key) VALUES('blob_shared', ?, ?, 'messages', ?)`,
      [CONNECTOR, CONNECTION, key]
    );
  }
  const person = reads();
  await person.rebuildRetainedSize();

  const summary = await person.getDatasetSummaryProjection();
  const size = await person.getRetainedSize();
  assert.equal(summary.retained_bytes.blob_bytes, 100, "the disk holds the blob once");
  assert.equal(size.blob_bytes, 100);

  const [stream] = await person.listRetainedSizeStreams({ stream: "messages" });
  assert.equal((stream as { blob_bytes: number }).blob_bytes, 200, "a stream row counts both bindings");
  const top = await person.listRetainedSizeTop({ limit: 10, measure: "blob_bytes", scope: "blob" });
  const topBytes = top.reduce((total, row) => total + Number((row as unknown as { blob_bytes: number }).blob_bytes), 0);
  assert.equal(topBytes, 200, "top rows count each binding");
});

eachBackend("a blob stored through the write path adds its bytes to the total once, with or without a second binding", async () => {
  await addConnection();
  const person = reads();
  await person.rebuildRetainedSize();
  await exec(
    `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256)
     VALUES('blob_new', ?, ?, 'messages', 'm1', 'text/plain', 40, 'def')`,
    [CONNECTOR, CONNECTION]
  );
  await applyRetainedSizeBlobDelta({
    blobBytesDelta: 40,
    blobCountDelta: 1,
    blobOwnedBytesDelta: 40,
    connectorId: CONNECTOR,
    connectorInstanceId: CONNECTION,
    stream: "messages",
  });
  await applyRetainedSizeBlobDelta({
    blobBytesDelta: 40,
    blobCountDelta: 1,
    blobOwnedBytesDelta: 0,
    connectorId: CONNECTOR,
    connectorInstanceId: CONNECTION,
    stream: "messages",
  });
  assert.equal((await person.getRetainedSize()).blob_bytes, 40);
});

eachBackend("a save moves the stored figures in its own write, so a refresh never counts it twice", async () => {
  await addConnection();
  await save("m1", "messages", "one", "2026-01-01T00:00:00.000Z");
  const person = reads();
  await person.refreshStoredFigures();
  await save("m2", "messages", "two", "2026-01-02T00:00:00.000Z");
  const [afterSave] = await listPersonalRetainedSizeStreams(ownerScope(OWNER), { stream: "messages" });
  assert.equal(afterSave?.record_count, 2);
  assert.equal(afterSave?.dirty, false, "the delta did not need a refresh to be right");

  // A refresh run right after recomputes the same numbers: nothing was added twice.
  await exec("UPDATE retained_size_stream SET dirty = 1");
  await person.refreshStoredFigures();
  const [settled] = await listPersonalRetainedSizeStreams(ownerScope(OWNER), { stream: "messages" });
  assert.equal(settled?.record_count, 2);
  assert.equal(settled?.current_record_json_bytes, afterSave?.current_record_json_bytes);
});

eachBackend("the first write to a connection that holds other streams does not hide them", async () => {
  await seedRecords();
  await forget();
  // The write creates the figures of the stream it touched. The other two streams still have none.
  await save("m3", "messages", "written after the figures were lost", "2026-01-06T00:00:00.000Z");
  const person = reads();
  assert.equal((await person.getDatasetSummaryProjection()).metadata.state, "stale", "files and contacts are unmeasured");

  await person.refreshStoredFigures();
  const summary = await person.getDatasetSummaryProjection();
  assert.equal(summary.metadata.state, "fresh");
  assert.equal(summary.counts.record_count, 5, "all three streams are counted, not only the one that was written");
  assert.equal(summary.counts.stream_count, 3);
  const [connection] = await rows<{ initialised: number | string }>("SELECT initialised FROM retained_size_connection");
  assert.equal(Number(connection?.initialised), 1);
});

eachBackend("a connection whose figures a write started is not fresh until every stream has been measured", async () => {
  await seedRecords();
  await forget();
  await save("m3", "messages", "one", "2026-01-06T00:00:00.000Z");
  // Settle the touched stream and the connection the way a system pass would, without the person's seeding.
  await exec("UPDATE retained_size_stream SET dirty = 0, bounds_dirty = 0");
  await exec("UPDATE retained_size_connection SET dirty = 0");
  assert.equal(
    (await reads().getDatasetSummaryProjection()).metadata.state,
    "stale",
    "clean rows do not make an uninitialised connection fresh"
  );
});

eachBackend("a refresh stops when its budget is spent, leaves the rest for the next run, and the page says stale", async () => {
  await seedRecords();
  await forget();
  const person = reads();

  const first = await person.refreshStoredFigures({ budget: workBudget({ milliseconds: 60_000, units: 2 }) });
  assert.ok(first.residual, "the run reports that work is left");
  assert.ok(first.streams < 3, "it did not measure every stream");
  const mid = await person.getDatasetSummaryProjection();
  assert.equal(mid.metadata.state, "stale");
  assert.equal(mid.metadata.rebuild_status, "idle", "the job ended; nothing is running");

  const finished = await person.refreshStoredFigures();
  assert.equal(finished.residual, undefined, "the second run reports nothing left");
  const done = await person.getDatasetSummaryProjection();
  assert.equal(done.metadata.state, "fresh");
  assert.equal(done.counts.record_count, 4);
  assert.equal(done.counts.stream_count, 3);
});

eachBackend("a refresh seeds only as many connections as its budget allows", async () => {
  await addConnection();
  await addConnection("cin_second");
  await save("m1", "messages", "one", "2026-01-01T00:00:00.000Z");
  await save("m2", "messages", "two", "2026-01-02T00:00:00.000Z", "cin_second");
  await forget();
  const person = reads();

  await person.refreshStoredFigures({ budget: workBudget({ milliseconds: 60_000, units: 1 }) });
  const seeded = await rows("SELECT connector_instance_id FROM retained_size_connection");
  assert.equal(seeded.length, 1, "one connection was seeded, the other is still cold");
  assert.equal((await person.getDatasetSummaryProjection()).metadata.state, "stale");

  await person.refreshStoredFigures();
  const done = await person.getDatasetSummaryProjection();
  assert.equal(done.metadata.state, "fresh");
  assert.equal(done.counts.record_count, 2);
});

eachBackend("a refresh whose time is spent does no work and leaves everything for the next run", async () => {
  await seedRecords();
  await forget();
  const person = reads();
  const none = await person.refreshStoredFigures({ budget: workBudget({ milliseconds: 0, units: 1000 }) });
  assert.equal(none.streams, 0);
  assert.equal((await person.getDatasetSummaryProjection()).metadata.state, "stale");
  await person.refreshStoredFigures();
  assert.equal((await person.getDatasetSummaryProjection()).metadata.state, "fresh");
});

const REFUSE_FIGURE_WRITES = `
  CREATE FUNCTION refuse_figure_writes() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.connector_instance_id = 'cin_refused' THEN
      IF TG_ARGV[0] = 'everything' THEN
        RAISE EXCEPTION 'refused: every write to these rows';
      ELSIF TG_OP = 'INSERT' AND NEW.record_count <> 0 THEN
        RAISE EXCEPTION 'refused: a size delta';
      ELSIF TG_OP = 'UPDATE' AND NEW.record_count <> OLD.record_count THEN
        RAISE EXCEPTION 'refused: a size delta';
      END IF;
    END IF;
    RETURN NEW;
  END $$`;

async function refuseFigureWrites(kind: "deltas" | "everything"): Promise<void> {
  await exec(REFUSE_FIGURE_WRITES);
  await exec(
    `CREATE TRIGGER refuse_stream_figures BEFORE INSERT OR UPDATE ON retained_size_stream
     FOR EACH ROW EXECUTE FUNCTION refuse_figure_writes('${kind}')`
  );
}

eachBackend("a save whose size delta fails still commits, with the dirty mark in the same transaction", async () => {
  if (!isPostgresStorageBackend()) {
    return; // SQLite applies the delta in the write's own synchronous transaction.
  }
  await addConnection("cin_refused");
  await refuseFigureWrites("deltas");
  await save("m1", "messages", "one", "2026-01-01T00:00:00.000Z", "cin_refused");

  const records = await rows("SELECT 1 AS n FROM records WHERE connector_instance_id = 'cin_refused'");
  assert.equal(records.length, 1, "the record committed");
  const [stream] = await rows<{ dirty: number | string; record_count: number | string }>(
    "SELECT dirty, record_count FROM retained_size_stream WHERE connector_instance_id = 'cin_refused'"
  );
  assert.equal(Number(stream?.dirty), 1, "the stream is marked for a refresh");
  assert.equal(Number(stream?.record_count), 0, "the failed delta left no half-applied count");
  const [connection] = await rows<{ dirty: number | string }>(
    "SELECT dirty FROM retained_size_connection WHERE connector_instance_id = 'cin_refused'"
  );
  assert.equal(Number(connection?.dirty), 1);

  await exec("DROP TRIGGER refuse_stream_figures ON retained_size_stream");
  const person = personalDatasetReads(ownerScope(OWNER), {} as never);
  await person.refreshStoredFigures();
  const summary = await person.getDatasetSummaryProjection();
  assert.equal(summary.metadata.state, "fresh");
  assert.equal(summary.counts.record_count, 1);
});

eachBackend("a save whose dirty mark cannot be written does not commit", async () => {
  if (!isPostgresStorageBackend()) {
    return;
  }
  await addConnection("cin_refused");
  await refuseFigureWrites("everything");
  await assert.rejects(save("m1", "messages", "one", "2026-01-01T00:00:00.000Z", "cin_refused"));
  const records = await rows("SELECT 1 AS n FROM records WHERE connector_instance_id = 'cin_refused'");
  assert.equal(records.length, 0, "no record is saved without its size or a mark that says it is missing");
});

eachBackend("seeding finds every stream a connection holds anything in, from records, history and files", async () => {
  await seedRecords();
  // `contacts` keeps only its history, `attachments` only a file binding, `notes` only a record.
  await save("c9", "contacts", "kept in history only", "2026-01-06T00:00:00.000Z");
  await exec("DELETE FROM records WHERE stream = 'contacts'");
  await exec(
    `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256)
     VALUES('blob_a', ?, ?, 'attachments', 'a1', 'text/plain', 10, 'abc')`,
    [CONNECTOR, CONNECTION]
  );
  await exec(
    `INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key)
     VALUES('blob_a', ?, ?, 'attachments', 'a1')`,
    [CONNECTOR, CONNECTION]
  );
  await save("n1", "notes", "a note", "2026-01-07T00:00:00.000Z");
  await addConnection("cin_other", "someone_else");
  await save("o1", "their_stream", "not this person's", "2026-01-08T00:00:00.000Z", "cin_other");
  await forget();

  await reads().refreshStoredFigures();
  const seeded = await rows<{ connector_instance_id: string; stream: string }>(
    "SELECT connector_instance_id, stream FROM retained_size_stream WHERE connector_instance_id = 'cin_stored_figures' ORDER BY stream"
  );
  assert.deepEqual(
    seeded.map((row) => row.stream),
    ["attachments", "contacts", "files", "messages", "notes"],
    "every stream this person's connection holds anything in"
  );
  const others = await rows("SELECT 1 AS n FROM retained_size_stream WHERE connector_instance_id = 'cin_other'");
  assert.equal(others.length, 0, "another person's connection is not seeded by this person's refresh");
});

eachBackend("the stream list of a large connection comes from the indexes, never from a scan of its records", async () => {
  await addConnection("cin_big");
  const rowsPerTable = 30_000;
  if (isPostgresStorageBackend()) {
    await inBatches(rowsPerTable, (first, last) =>
      exec(
        `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
         SELECT ?, 'cin_big', 's' || (g % 3), 'k' || g, '{}'::jsonb, '2026-01-01', 'k' || g FROM generate_series(${first}, ${last}) g`,
        [CONNECTOR]
      )
    );
    await exec(
      `INSERT INTO record_changes(connector_id, connector_instance_id, stream, record_key, version, emitted_at)
       SELECT ?, 'cin_big', 's' || (g % 3), 'k' || g, g, '2026-01-01' FROM generate_series(1, ${rowsPerTable}) g`,
      [CONNECTOR]
    );
    await exec(
      `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256)
       VALUES('blob_big', ?, 'cin_big', 's0', 'k1', 'text/plain', 1, 'abc')`,
      [CONNECTOR]
    );
    await exec(
      `INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key)
       SELECT 'blob_big', ?, 'cin_big', 's' || (g % 3), 'k' || g FROM generate_series(1, ${rowsPerTable}) g`,
      [CONNECTOR]
    );
    await exec("ANALYZE records");
    await exec("ANALYZE record_changes");
    await exec("ANALYZE blob_bindings");
  } else {
    await exec(
      `WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < ${rowsPerTable})
       INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at)
       SELECT ?, 'cin_big', 's' || (n % 3), 'k' || n, '{}', '2026-01-01' FROM g`,
      [CONNECTOR]
    );
    await exec(
      `WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < ${rowsPerTable})
       INSERT INTO record_changes(connector_id, connector_instance_id, stream, record_key, version, emitted_at)
       SELECT ?, 'cin_big', 's' || (n % 3), 'k' || n, n, '2026-01-01' FROM g`,
      [CONNECTOR]
    );
    await exec(
      `INSERT INTO blobs(blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256)
       VALUES('blob_big', ?, 'cin_big', 's0', 'k1', 'text/plain', 1, 'abc')`,
      [CONNECTOR]
    );
    await exec(
      `WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < ${rowsPerTable})
       INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key)
       SELECT 'blob_big', ?, 'cin_big', 's' || (n % 3), 'k' || n FROM g`,
      [CONNECTOR]
    );
    await exec("ANALYZE");
  }

  const params = CONNECTION_STREAMS.params("cin_big", ownerScope(OWNER));
  let plan: string[];
  if (isPostgresStorageBackend()) {
    let index = 0;
    const explained = await postgresQuery<{ "QUERY PLAN": string }>(
      `EXPLAIN ${CONNECTION_STREAMS.sql.replace(/\?/gu, () => `$${++index}`)}`,
      params
    );
    plan = explained.rows.map((row) => row["QUERY PLAN"]);
  } else {
    plan = (getDb().prepare(`EXPLAIN QUERY PLAN ${CONNECTION_STREAMS.sql}`).all(...params) as { detail: string }[]).map(
      (row) => row.detail
    );
  }
  const scansBigTable = plan.filter((line) => /\b(Seq Scan|SCAN)\b.*\b(records|record_changes|blob_bindings)\b/u.test(line));
  assert.deepEqual(scansBigTable, [], `the plan scans a big table:\n${plan.join("\n")}`);
  // Reading the connection's index entries one by one would still cost a pass over every record. The walk must
  // instead jump from one stream to the next, in each of the three tables: the scan type is an index scan (never a
  // sequential scan or a table scan), and its condition holds the connection and `stream >` the last stream found.
  const tables = ["records", "record_changes", "blob_bindings"];
  if (isPostgresStorageBackend()) {
    // PostgreSQL's EXPLAIN leaves out the subplan of a recursive term, so the two halves of the walk are checked
    // apart. First step: one entry from an index, on the connection. Repeated step: an index seek past the last stream.
    const text = plan.join("\n");
    for (const table of tables) {
      assert.match(
        text,
        new RegExp(`Index (Only )?Scan using \\S+ on ${table}\\b[^\\n]*\\n\\s*Index Cond: [^\\n]*connector_instance_id = `, "u"),
        `the first step in ${table} is an index scan on the connection:\n${text}`
      );
      // biome-ignore lint/performance/noAwaitInLoops: Three short EXPLAINs.
      const step = await postgresQuery<{ "QUERY PLAN": string }>(
        `EXPLAIN SELECT MIN(stream) FROM ${table} WHERE connector_instance_id = $1 AND stream > $2`,
        ["cin_big", "s0"]
      );
      const stepText = step.rows.map((row) => row["QUERY PLAN"]).join("\n");
      assert.match(stepText, new RegExp(`Index (Only )?Scan using \\S+ on ${table}\\b`, "u"), `a step in ${table} is an index scan:\n${stepText}`);
      assert.match(
        stepText,
        /Index Cond: [^\n]*connector_instance_id = [^\n]*stream > /u,
        `a step in ${table} seeks on the connection and past the last stream:\n${stepText}`
      );
      assert.doesNotMatch(stepText, /Seq Scan|Bitmap Heap Scan/u, `a step in ${table} reads no table:\n${stepText}`);
    }
  } else {
    for (const table of tables) {
      assert.ok(
        plan.some((line) =>
          new RegExp(`^SEARCH ${table} USING (COVERING )?INDEX \\S+ \\(connector_instance_id=\\? AND stream>\\?\\)$`, "u").test(line)
        ),
        `the walk seeks past the last stream in ${table}, on the connection:\n${plan.join("\n")}`
      );
      assert.ok(
        plan.some((line) => new RegExp(`^SEARCH ${table} USING (COVERING )?INDEX \\S+ \\(connector_instance_id=\\?\\)$`, "u").test(line)),
        `the walk starts from one index entry of the connection in ${table}:\n${plan.join("\n")}`
      );
    }
  }

  await reads().refreshStoredFigures({ budget: workBudget({ milliseconds: 60_000, units: 1 }) });
  const seeded = await rows<{ stream: string }>(
    "SELECT stream FROM retained_size_stream WHERE connector_instance_id = 'cin_big' ORDER BY stream"
  );
  assert.deepEqual(
    seeded.map((row) => row.stream),
    ["s0", "s1", "s2"]
  );
});

eachBackend("seeding cannot starve measuring: a run that seeds also measures a dirty stream", async () => {
  // Two cold connections, and a third that the stored figures already know, with a dirty stream.
  await addConnection("cin_cold_a");
  await addConnection("cin_cold_b");
  await addConnection("cin_known");
  await save("a1", "messages", "one", "2026-01-01T00:00:00.000Z", "cin_cold_a");
  await save("b1", "messages", "two", "2026-01-02T00:00:00.000Z", "cin_cold_b");
  await save("k1", "messages", "three", "2026-01-03T00:00:00.000Z", "cin_known");
  await forget();
  await exec(
    "INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, initialised) VALUES('cin_known', ?, 1, 1)",
    [CONNECTOR]
  );
  await exec("INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, dirty) VALUES('cin_known', ?, 'messages', 1)", [
    CONNECTOR,
  ]);

  const run = await reads().refreshStoredFigures({ budget: workBudget({ milliseconds: 60_000, units: 2 }) });
  assert.ok(run.streams >= 1, "the run measured a stream although seeding wanted every unit");
  assert.ok(run.residual, "work is left: a connection is still cold");

  // The runs after it finish everything: measuring does not starve seeding either.
  for (let i = 0; i < 6; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Runs are sequential.
    const next = await reads().refreshStoredFigures({ budget: workBudget({ milliseconds: 60_000, units: 2 }) });
    if (!next.residual) {
      break;
    }
  }
  assert.equal((await reads().getDatasetSummaryProjection()).metadata.state, "fresh");
});

/** A budget whose clock reads "time left" for its first `checks` readings and "none" after: a deadline that falls part way. */
function deadlineAfter(checks: number): WorkBudget & { readings: number } {
  const budget = {
    exhausted: () => budget.remainingMs() === 0,
    readings: 0,
    remainingMs: () => {
      budget.readings += 1;
      return budget.readings > checks ? 0 : 60_000;
    },
    take: () => budget.remainingMs() > 0,
    unitsLeft: () => 1000,
  };
  return budget;
}

/** Every attempt to insert a stream row, in a table of its own, so a stream written twice shows. */
async function logStreamInserts(): Promise<void> {
  await exec("CREATE TABLE seed_attempts(stream TEXT NOT NULL)");
  if (isPostgresStorageBackend()) {
    await exec(
      `CREATE FUNCTION log_stream_insert() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN INSERT INTO seed_attempts(stream) VALUES (NEW.stream); RETURN NEW; END $$`
    );
    await exec(
      "CREATE TRIGGER log_stream_insert BEFORE INSERT ON retained_size_stream FOR EACH ROW EXECUTE FUNCTION log_stream_insert()"
    );
    return;
  }
  await exec(
    "CREATE TRIGGER log_stream_insert BEFORE INSERT ON retained_size_stream FOR EACH ROW BEGIN INSERT INTO seed_attempts(stream) VALUES (NEW.stream); END"
  );
}

eachBackend("a connection with many streams is seeded in batches that stop at the deadline and resume without repeats", async () => {
  const streamCount = 40;
  await addConnection("cin_wide");
  for (let i = 0; i < streamCount; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Records are written one after another.
    await save(`k${i}`, `stream_${String(i).padStart(2, "0")}`, "one", "2026-01-01T00:00:00.000Z", "cin_wide");
  }
  await forget();
  await logStreamInserts();
  const scope = ownerScope(OWNER);
  const initialised = async () =>
    Number(
      (
        await rows<{ initialised: number | string }>(
          "SELECT initialised FROM retained_size_connection WHERE connector_instance_id = 'cin_wide'"
        )
      )[0]?.initialised ?? 0
    );
  const seededStreams = async () =>
    (await rows<{ stream: string }>("SELECT stream FROM retained_size_stream WHERE connector_instance_id = 'cin_wide'")).length;

  // The clock runs out part way through the connection: the run stops, and the connection is not marked initialised.
  const cut = deadlineAfter(12);
  const first = await reconcilePersonalRetainedSize(scope, { budget: cut });
  assert.ok(first.residual, "the run says the connection is still cold");
  const afterFirst = await seededStreams();
  assert.ok(afterFirst > 0 && afterFirst < streamCount, `the first run seeded some streams, not all (${afterFirst})`);
  assert.equal(await initialised(), 0, "a connection with unseeded streams is not initialised");
  const readingsAtStop = cut.readings;
  assert.ok(readingsAtStop > 12, "the clock was read before each stream write");

  // The next run, with time, resumes and finishes; no stream is written a second time.
  let runs = 0;
  for (; runs < 5; runs += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Runs are sequential.
    const next = await reconcilePersonalRetainedSize(scope, { budget: workBudget({ milliseconds: 60_000, units: 10 }) });
    if (!next.residual) {
      break;
    }
  }
  assert.ok(runs < 5, "the resumed runs finished");
  assert.equal(await initialised(), 1, "every stream is seeded, so the connection is initialised");
  assert.equal(await seededStreams(), streamCount);
  const attempts = await rows<{ stream: string }>("SELECT stream FROM seed_attempts ORDER BY stream");
  assert.equal(attempts.length, streamCount, "each stream is written once across the runs");
  assert.equal(new Set(attempts.map((row) => row.stream)).size, streamCount);
});

eachBackend("a seeding statement is given the time the run has left, and a run that reaches its deadline there stops cleanly", async () => {
  if (!isPostgresStorageBackend()) {
    return; // SQLite statements run in the caller's own thread; its seeding checks the clock before each write.
  }
  await addConnection("cin_slow");
  await save("k1", "messages", "one", "2026-01-01T00:00:00.000Z", "cin_slow");
  await forget();
  const scope = ownerScope(OWNER);
  const started = Date.now();
  let result: Awaited<ReturnType<typeof reconcilePersonalRetainedSize>> | undefined;
  let failure: unknown;
  await withPostgresTransaction(async (client) => {
    // Another session holds the stream rows against writes: an insert into them waits, as a hung write would.
    await client.query("LOCK TABLE retained_size_stream IN SHARE ROW EXCLUSIVE MODE");
    try {
      // The statement limit is the default 30 s; the run has 600 ms. The run's time, not the limit, ends the statement.
      result = await reconcilePersonalRetainedSize(scope, { budget: workBudget({ milliseconds: 600, units: 5 }) });
    } catch (error) {
      failure = error;
    }
  });
  assert.equal(failure, undefined, "reaching the deadline is a stop, not a failure");
  assert.ok(result?.residual, "the connection is left cold for the next run");
  assert.ok(Date.now() - started < 8000, "the statement was bound by the run's time, not by the 30 s limit");
  const cold = await rows<{ initialised: number | string }>(
    "SELECT initialised FROM retained_size_connection WHERE connector_instance_id = 'cin_slow'"
  );
  assert.ok(cold.every((row) => Number(row.initialised) === 0), "the connection is not marked initialised");
});

/**
 * Makes the write of one stream's row hang, as a stuck write does, and no other stream's: a trigger that sleeps
 * until the statement is cancelled. Dropping the trigger lets the write through.
 */
async function hangWritesOfStream(stream: string, cancelledAfterMs?: number): Promise<{ release(): Promise<void> }> {
  // With `cancelledAfterMs` the write cancels itself that long after it starts, as an administrator's
  // pg_cancel_backend would: the same SQLSTATE as a timeout, from outside the run.
  const cancelEarly =
    cancelledAfterMs === undefined
      ? ""
      : `PERFORM pg_sleep(${cancelledAfterMs / 1000}); PERFORM pg_cancel_backend(pg_backend_pid());`;
  await exec(
    `CREATE FUNCTION hang_stream_write() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN IF NEW.stream = '${stream}' THEN ${cancelEarly} PERFORM pg_sleep(60); END IF; RETURN NEW; END $$`
  );
  await exec("CREATE TRIGGER hang_stream_write BEFORE INSERT ON retained_size_stream FOR EACH ROW EXECUTE FUNCTION hang_stream_write()");
  let released = false;
  return {
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      await exec("DROP TRIGGER hang_stream_write ON retained_size_stream");
      await exec("DROP FUNCTION hang_stream_write()");
    },
  };
}

async function seededStreamsOf(connection: string): Promise<string[]> {
  return (
    await rows<{ stream: string }>(
      `SELECT stream FROM retained_size_stream WHERE connector_instance_id = '${connection}' ORDER BY stream`
    )
  ).map((row) => row.stream);
}

async function coldWithThreeStreams(connection: string): Promise<void> {
  await addConnection(connection);
  for (const stream of ["stream_a", "stream_b", "stream_c"]) {
    // biome-ignore lint/performance/noAwaitInLoops: Records are written one after another.
    await save(`k_${stream}`, stream, "one", "2026-01-01T00:00:00.000Z", connection);
  }
  await forget();
}

eachBackend("a stream whose write the run's time cancels is put behind the others, so repeated stops still make progress", async () => {
  if (!isPostgresStorageBackend()) {
    return; // SQLite cannot cancel a statement; its seeding checks the clock between statements.
  }
  await coldWithThreeStreams("cin_stuck");
  await logStreamInserts();
  const hung = await hangWritesOfStream("stream_b");
  try {
    const scope = ownerScope(OWNER);
    const initialised = async () =>
      (await rows<{ initialised: number | string }>("SELECT initialised FROM retained_size_connection WHERE connector_instance_id = 'cin_stuck'")).some(
        (row) => Number(row.initialised) !== 0
      );
    const stops: Awaited<ReturnType<typeof reconcilePersonalRetainedSize>>[] = [];
    // Each run has 700 ms and the default 30 s statement limit: the run's time ends the write of stream_b, every run.
    for (let run = 0; run < 3; run += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: Runs are sequential.
      stops.push(await reconcilePersonalRetainedSize(scope, { budget: workBudget({ milliseconds: 700, units: 10 }) }));
    }
    assert.ok(stops.every((result) => result.residual), "every stop says the connection is still cold");
    assert.deepEqual(
      await seededStreamsOf("cin_stuck"),
      ["stream_a", "stream_c"],
      "the stuck stream is tried last, so the stream behind it is seeded by the second run"
    );
    assert.equal(await initialised(), false, "the connection is not initialised while a stream is unseeded");
    await hung.release();
    const finished = await reconcilePersonalRetainedSize(scope, { budget: workBudget({ milliseconds: 60_000, units: 10 }) });
    assert.equal(finished.residual, undefined, "once the write can go through, the next run finishes");
    assert.equal(await initialised(), true);
    assert.deepEqual(
      (await rows<{ stream: string }>("SELECT stream FROM seed_attempts ORDER BY stream")).map((row) => row.stream),
      ["stream_a", "stream_b", "stream_c"],
      "each stream was written once across all the runs"
    );
  } finally {
    await hung.release();
  }
});

eachBackend("only a stop the helper made for the run's deadline is quiet; an outside cancel fails the run, whatever its words", async () => {
  if (!isPostgresStorageBackend()) {
    return; // SQLite cannot cancel a statement.
  }
  const scope = ownerScope(OWNER);
  await coldWithThreeStreams("cin_reason");
  const run = async (cancelledAfterMs?: number) => {
    const hung = await hangWritesOfStream("stream_b", cancelledAfterMs);
    try {
      return await reconcilePersonalRetainedSize(scope, { budget: workBudget({ milliseconds: 1500, units: 10 }) });
    } finally {
      await hung.release();
    }
  };
  // The same stuck write, twice. The first runs into the run's deadline, which the helper cancels itself: a quiet
  // stop, with the server's message kept in the result. The second is cancelled from outside (the write cancels
  // itself with pg_cancel_backend) before the deadline: the same SQLSTATE, and the run fails with it.
  const byDeadline = await run();
  assert.ok(byDeadline.residual, "the stop leaves the connection cold");
  assert.equal(byDeadline.stops?.length, 1);
  assert.equal(byDeadline.stops?.[0]?.phase, "statement");
  assert.ok((byDeadline.stops?.[0]?.boundMs ?? 0) > 0);
  assert.equal(typeof byDeadline.stops?.[0]?.message, "string");
  await assert.rejects(run(300), (error: unknown) => (error as { code?: string }).code === "57014", "an outside cancel is a failure the caller sees");
  assert.deepEqual(await seededStreamsOf("cin_reason"), ["stream_a", "stream_c"], "the streams that were not cancelled are still seeded");
});

eachBackend("deferrals are kept per person and evicted one at a time, so one person cannot reset another's order", async () => {
  const deferrals = new SeedDeferrals(3);
  deferrals.defer(ownerScope("person_a"), "cin_1\u0000slow");
  for (const key of ["k1", "k2", "k3", "k4", "k5"]) {
    deferrals.defer(ownerScope("person_b"), key);
  }
  assert.equal(deferrals.count(ownerScope("person_a"), "cin_1\u0000slow"), 1, "B filling its own room does not touch A's");
  assert.equal(deferrals.size(ownerScope("person_b")), 3, "B holds at most the cap");
  assert.equal(deferrals.count(ownerScope("person_b"), "k1"), 0, "B's oldest were evicted, one at a time");
  assert.equal(deferrals.count(ownerScope("person_b"), "k5"), 1);
  deferrals.defer(ownerScope("person_a"), "cin_1\u0000slow");
  assert.equal(deferrals.count(ownerScope("person_a"), "cin_1\u0000slow"), 2, "a repeat is counted");
  deferrals.settle(ownerScope("person_a"), "cin_1\u0000slow");
  assert.equal(deferrals.count(ownerScope("person_a"), "cin_1\u0000slow"), 0, "a seeded stream leaves");
  assert.equal(deferrals.size(ownerScope("person_a")), 0, "a person with none left holds no room");
});

eachBackend("deferrals of people who have not deferred for longest are dropped past a cap, so a person who left does not stay in memory", async () => {
  const deferrals = new SeedDeferrals(10, 3);
  for (const person of ["p1", "p2", "p3"]) {
    deferrals.defer(ownerScope(person), "cin\u0000slow");
  }
  deferrals.defer(ownerScope("p1"), "cin\u0000slow"); // p1 deferred again: p2 is now the one longest ago
  deferrals.defer(ownerScope("p4"), "cin\u0000slow");
  assert.equal(deferrals.count(ownerScope("p2"), "cin\u0000slow"), 0, "the person who deferred longest ago was dropped");
  for (const person of ["p1", "p3", "p4"]) {
    assert.ok(deferrals.count(ownerScope(person), "cin\u0000slow") >= 1, `${person} kept`);
  }
  assert.equal(deferrals.count(ownerScope("p1"), "cin\u0000slow"), 2, "a person who keeps deferring keeps their count");
  for (let person = 5; person < 50; person += 1) {
    deferrals.defer(ownerScope(`p${person}`), "k");
  }
  const held = ["p1", "p3", "p4", ...Array.from({ length: 45 }, (_, i) => `p${i + 5}`)].filter((person) => deferrals.size(ownerScope(person)) > 0);
  assert.equal(held.length, 3, "never more people than the cap");
});

eachBackend("the seeding turns are bounded: the person added longest ago goes first, and alternation holds for the rest", async () => {
  const turns = new SeedingTurns(2);
  assert.equal(turns.takeTurn(ownerScope("p1")), false, "the first call passes the turn to seeding");
  assert.equal(turns.takeTurn(ownerScope("p1")), true, "the next is seeding's turn, which spends it");
  assert.equal(turns.takeTurn(ownerScope("p1")), false);
  assert.equal(turns.takeTurn(ownerScope("p2")), false);
  assert.equal(turns.takeTurn(ownerScope("p3")), false);
  assert.equal(turns.size(), 2, "never more people than the cap");
  assert.equal(turns.takeTurn(ownerScope("p1")), false, "p1 was added longest ago and was dropped: its turn starts over");
  assert.equal(turns.takeTurn(ownerScope("p3")), true, "p3 kept its turn");
  for (let person = 0; person < 50; person += 1) {
    turns.takeTurn(ownerScope(`q${person}`));
  }
  assert.ok(turns.size() <= 2);
});

eachBackend("a stream whose write is cancelled by the configured limit is an error the run reports, and the other streams are still seeded", async () => {
  if (!isPostgresStorageBackend()) {
    return;
  }
  await coldWithThreeStreams("cin_limit");
  const hung = await hangWritesOfStream("stream_a");
  try {
    const scope = ownerScope(OWNER);
    // The run has 240 ms and the statement limit is 100 ms. The limit cancels the write of stream_a while the run is
    // inside the last 250 ms of its time: the limit, not the run's time, armed that statement, so it is a failure
    // and must not pass for a clean stop.
    const budget: WorkBudget = {
      exhausted: () => false,
      remainingMs: () => 240,
      take: () => true,
      unitsLeft: () => 1000,
    };
    let failure: unknown;
    try {
      await reconcilePersonalRetainedSize(scope, { budget, readTimeoutMs: 100 });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, "a write cancelled by the configured limit is reported, whatever the clock says");
    assert.match(String((failure as { code?: string }).code ?? failure), /57014|statement timeout/u);
    assert.deepEqual(
      await seededStreamsOf("cin_limit"),
      ["stream_b", "stream_c"],
      "the streams after the failing one were seeded by the same run"
    );
    const cold = await rows<{ initialised: number | string }>("SELECT initialised FROM retained_size_connection WHERE connector_instance_id = 'cin_limit'");
    assert.ok(cold.every((row) => Number(row.initialised) === 0), "a connection with a failed stream is not initialised");
    // The failure repeats while the stream stays stuck, and each run still reports it.
    await assert.rejects(reconcilePersonalRetainedSize(scope, { budget: workBudget({ milliseconds: 60_000, units: 10 }), readTimeoutMs: 300 }), /57014|statement timeout/u);
    await hung.release();
    const finished = await reconcilePersonalRetainedSize(scope, { budget: workBudget({ milliseconds: 60_000, units: 10 }) });
    assert.equal(finished.residual, undefined);
    assert.deepEqual(await seededStreamsOf("cin_limit"), ["stream_a", "stream_b", "stream_c"]);
  } finally {
    await hung.release();
  }
});

eachBackend("with one unit, seeding and measuring take turns, so a stream that is always dirty does not starve seeding", async () => {
  await addConnection("cin_cold");
  await addConnection("cin_known");
  await save("c1", "messages", "one", "2026-01-01T00:00:00.000Z", "cin_cold");
  await save("k1", "messages", "two", "2026-01-02T00:00:00.000Z", "cin_known");
  await forget();
  await exec(
    "INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, initialised) VALUES('cin_known', ?, 1, 1)",
    [CONNECTOR]
  );
  await exec("INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, dirty) VALUES('cin_known', ?, 'messages', 1)", [
    CONNECTOR,
  ]);
  const scope = ownerScope(OWNER);
  let seeded = false;
  let measured = false;
  for (let run = 0; run < 4; run += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Runs are sequential.
    await reconcilePersonalRetainedSize(scope, { budget: workBudget({ milliseconds: 60_000, units: 1 }) });
    const [cold] = await rows<{ initialised: number | string }>(
      "SELECT initialised FROM retained_size_connection WHERE connector_instance_id = 'cin_cold'"
    );
    seeded ||= Number(cold?.initialised ?? 0) === 1;
    const [known] = await rows<{ dirty: number | string }>(
      "SELECT dirty FROM retained_size_stream WHERE connector_instance_id = 'cin_known' AND stream = 'messages'"
    );
    measured ||= Number(known?.dirty) === 0;
    // The stream is dirty again before the next run: a person whose writes keep landing.
    await exec("UPDATE retained_size_stream SET dirty = 1 WHERE connector_instance_id = 'cin_known'");
  }
  assert.ok(seeded, "the cold connection was seeded although a stream was dirty at every run");
  assert.ok(measured, "the dirty stream was measured although a connection was cold");
});

eachBackend("repeated delta failures in one transaction do not stack savepoints", async () => {
  if (!isPostgresStorageBackend()) {
    return;
  }
  await addConnection("cin_refused");
  await refuseFigureWrites("deltas");
  const left = await withPostgresTransaction(async (client) => {
    for (let i = 0; i < 3; i += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: Each failure happens in the same transaction, in order.
      await applyRetainedSizeDeltaWithin(client, {
        connectorId: CONNECTOR,
        connectorInstanceId: "cin_refused",
        recordCountDelta: 1,
        stream: "messages",
      });
    }
    // Count the savepoints of that name still open: release them until none is left.
    let open = 0;
    for (;;) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: Releases are sequential by nature.
        await client.query("RELEASE SAVEPOINT retained_size_delta");
        open += 1;
      } catch {
        await client.query("ROLLBACK");
        return open;
      }
    }
  });
  assert.equal(left, 0, "no savepoint named for the delta is left open after its failures");
});

eachBackend("a read that hangs ends the run, clears the running job, and the next run starts clean", async () => {
  if (!isPostgresStorageBackend()) {
    return; // SQLite reads run in the caller's own thread; there is no statement to cancel.
  }
  await seedRecords();
  await forget();
  const person = reads();
  let failure: unknown;
  const started = Date.now();
  await withPostgresTransaction(async (client) => {
    // Another session holds the table: every read of it waits, as a hung read would.
    await client.query("LOCK TABLE retained_size_connection IN ACCESS EXCLUSIVE MODE");
    try {
      await person.refreshStoredFigures({ readTimeoutMs: 300 });
    } catch (error) {
      failure = error;
    }
  });
  assert.ok(failure, "the refresh ended with an error instead of waiting for the lock");
  assert.ok(Date.now() - started < 10_000);

  const failed = await person.getDatasetSummaryProjection();
  assert.equal(failed.metadata.rebuild_status, "idle", "the single-flight job was cleared");
  assert.ok(failed.metadata.last_error, "the page shows why the last run ended");
  await person.refreshStoredFigures();
  const done = await person.getDatasetSummaryProjection();
  assert.equal(done.metadata.state, "fresh");
  assert.equal(done.metadata.last_error, null);
});

/** Settle the stored figures, then leave the messages stream clean but wrong: zero records, a residue of bytes. */
async function corruptMessagesToCleanZero(boundsDirty: number): Promise<void> {
  await seedRecords();
  await reads().refreshStoredFigures();
  await exec(
    "UPDATE retained_size_stream SET record_count = 0, current_record_json_bytes = 1, dirty = 0, bounds_dirty = ? WHERE stream = 'messages'",
    [boundsDirty]
  );
  await exec(
    "UPDATE retained_size_connection SET record_count = 2, dirty = 0, measured_generation = generation WHERE connector_instance_id = ?",
    [CONNECTION]
  );
}

async function assertMessagesHealed(): Promise<void> {
  const [stream] = await rows<{
    bounds_dirty: number | string;
    current_record_json_bytes: number | string;
    dirty: number | string;
    record_count: number | string;
  }>("SELECT record_count, current_record_json_bytes, dirty, bounds_dirty FROM retained_size_stream WHERE stream = 'messages'");
  assert.equal(Number(stream?.record_count), 2, "the stream counts its live records again");
  assert.ok(Number(stream?.current_record_json_bytes) > 1, "current bytes are remeasured, not the residue");
  assert.equal(Number(stream?.dirty), 0);
  assert.equal(Number(stream?.bounds_dirty), 0);
  const [connection] = await rows<{ dirty: number | string; record_count: number | string }>(
    "SELECT record_count, dirty FROM retained_size_connection"
  );
  assert.equal(Number(connection?.record_count), 4, "the connection sum includes the healed stream");
  assert.equal(Number(connection?.dirty), 0);
}

eachBackend("a bounds refresh that finds live records under a stored zero remeasures the stream", async () => {
  await corruptMessagesToCleanZero(1);
  // No seeded live count, so only the bounds visit can notice the wrong zero.
  await exec("DELETE FROM record_live_count_seeds WHERE connector_instance_id = ?", [CONNECTION]);
  await exec("DELETE FROM record_live_counts WHERE connector_instance_id = ?", [CONNECTION]);
  if (isPostgresStorageBackend()) {
    await exec("DELETE FROM record_live_count_offsets WHERE connector_instance_id = ?", [CONNECTION]);
  }
  await reconcilePersonalRetainedSize(ownerScope(OWNER));
  await assertMessagesHealed();
});

eachBackend("a clean zero stream whose seeded live count is positive is healed without a bounds visit", async () => {
  await corruptMessagesToCleanZero(0);
  await exec(
    `INSERT INTO record_live_count_seeds(connector_instance_id, seeded_at) VALUES(?, '2026-01-01T00:00:00.000Z')
     ON CONFLICT(connector_instance_id) DO UPDATE SET seeded_at = excluded.seeded_at`,
    [CONNECTION]
  );
  await exec(
    `INSERT INTO record_live_counts(connector_instance_id, stream, live_count) VALUES(?, 'messages', 2)
     ON CONFLICT(connector_instance_id, stream) DO UPDATE SET live_count = excluded.live_count`,
    [CONNECTION]
  );
  if (isPostgresStorageBackend()) {
    await exec("DELETE FROM record_live_count_offsets WHERE connector_instance_id = ?", [CONNECTION]);
  }
  await reconcilePersonalRetainedSize(ownerScope(OWNER));
  await assertMessagesHealed();
  // Idempotent: a second pass finds nothing wrong and leaves the figures as they are.
  await reconcilePersonalRetainedSize(ownerScope(OWNER));
  await assertMessagesHealed();
});

eachBackend("a stale positive live count over a truly empty stream does not re-dirty it on every pass", async () => {
  await corruptMessagesToCleanZero(0);
  // The stream really is empty; only the maintained count still says two.
  await exec(`UPDATE records SET deleted = ${isPostgresStorageBackend() ? "TRUE" : "1"} WHERE connector_instance_id = ? AND stream = 'messages'`, [CONNECTION]);
  await exec(
    `INSERT INTO record_live_count_seeds(connector_instance_id, seeded_at) VALUES(?, '2026-01-01T00:00:00.000Z')
     ON CONFLICT(connector_instance_id) DO UPDATE SET seeded_at = excluded.seeded_at`,
    [CONNECTION]
  );
  await exec(
    `INSERT INTO record_live_counts(connector_instance_id, stream, live_count) VALUES(?, 'messages', 2)
     ON CONFLICT(connector_instance_id, stream) DO UPDATE SET live_count = excluded.live_count`,
    [CONNECTION]
  );
  if (isPostgresStorageBackend()) {
    await exec("DELETE FROM record_live_count_offsets WHERE connector_instance_id = ?", [CONNECTION]);
  }
  const generation = async () =>
    Number((await rows<{ generation: number | string }>("SELECT generation FROM retained_size_stream WHERE stream = 'messages'"))[0]?.generation);
  const before = await generation();
  await reconcilePersonalRetainedSize(ownerScope(OWNER));
  await reconcilePersonalRetainedSize(ownerScope(OWNER));
  const [stream] = await rows<{ dirty: number | string; record_count: number | string }>(
    "SELECT record_count, dirty FROM retained_size_stream WHERE stream = 'messages'"
  );
  assert.equal(Number(stream?.record_count), 0);
  assert.equal(Number(stream?.dirty), 0);
  assert.equal(await generation(), before, "no pass marked the empty stream for a remeasure");
});

eachBackend("an ordinary update delta on a correct clean stream does not trigger a full recompute", async () => {
  await seedRecords();
  await reads().refreshStoredFigures();
  // A figure only a full remeasure would reset; the delta path must leave it (plus its own delta) alone.
  await exec("UPDATE retained_size_stream SET record_history_count = 999, dirty = 0, bounds_dirty = 0 WHERE stream = 'messages'");
  await save("m1", "messages", "hello, edited again", "2026-01-06T00:00:00.000Z");
  await reconcilePersonalRetainedSize(ownerScope(OWNER));
  const [stream] = await rows<{ record_count: number | string; record_history_count: number | string }>(
    "SELECT record_count, record_history_count FROM retained_size_stream WHERE stream = 'messages'"
  );
  assert.equal(Number(stream?.record_count), 2);
  assert.ok(Number(stream?.record_history_count) > 900, "no full recompute reset the history count");
});

/** One list of `count` records, more than one page of a refresh on SQLite, with a deleted one at each end. */
async function seedLongList(count: number): Promise<void> {
  await addConnection();
  const postgres = isPostgresStorageBackend();
  const json = postgres ? "?::jsonb" : "?";
  const add = async (n: number) => {
    const day = new Date(Date.UTC(2020, 0, 1 + n)).toISOString();
    const gone = n === 0 || n === count - 1;
    const body = JSON.stringify({ body: `text é ${n}`, id: `k${n}`, when: day });
    const key = `k${String(n).padStart(5, "0")}`;
    await exec(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted${postgres ? ", primary_key_text" : ""})
       VALUES(?, ?, 'messages', ?, ${json}, ?, ?, ${postgres ? `${gone}, ?` : Number(gone)})`,
      [CONNECTOR, CONNECTION, key, body, day, n + 1, ...(postgres ? [`k${n}`] : [])]
    );
    await exec(
      `INSERT INTO record_changes(connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at)
       VALUES(?, ?, 'messages', ?, ?, ${json}, ?)`,
      [CONNECTOR, CONNECTION, key, n + 1, body, day]
    );
  };
  await inBatches(count, async (first, last) => {
    for (let n = first; n <= last; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: rows keep the order of their numbers.
      await add(n - 1);
    }
  });
}

eachBackend("a long list's figures are the whole list's, whatever the pages it is read in", async () => {
  await seedLongList(1203);
  await reads().refreshStoredFigures();

  const [stored] = await listPersonalRetainedSizeStreams(ownerScope(OWNER), { stream: "messages" });
  const bytes = isPostgresStorageBackend() ? "octet_length(record_json::text)" : "LENGTH(CAST(record_json AS BLOB))";
  const [live] = await rows<{ bytes: number | string }>(
    `SELECT SUM(${bytes}) AS bytes FROM records WHERE deleted = ${isPostgresStorageBackend() ? "FALSE" : "0"}`
  );
  const [history] = await rows<{ bytes: number | string }>(`SELECT SUM(${bytes}) AS bytes FROM record_changes`);
  assert.equal(stored?.record_count, 1201);
  assert.equal(stored?.record_history_count, 1203);
  assert.equal(stored?.current_record_json_bytes, Number(live?.bytes));
  assert.equal(stored?.record_history_json_bytes, Number(history?.bytes));
  const range = { earliest: "2020-01-02T00:00:00.000Z", latest: new Date(Date.UTC(2020, 0, 1202)).toISOString() };
  const summary = await reads().getDatasetSummaryProjection();
  assert.equal(summary.metadata.state, "fresh");
  assert.deepEqual(summary.record_time_bounds, range);
  assert.deepEqual(summary.ingested_time_bounds, range);
});

eachBackend("other requests have their turn while a long list is measured, and a save among them is not lost", async () => {
  await seedLongList(1203);
  let measuring = true;
  let turns = 0;
  let saved: Promise<unknown> | undefined;
  const refresh = reads()
    .refreshStoredFigures()
    .finally(() => {
      measuring = false;
    });
  while (measuring) {
    // biome-ignore lint/performance/noAwaitInLoops: Each pass is one turn of the event loop, as a request takes it.
    await new Promise<void>((resolve) => setImmediate(resolve));
    turns += 1;
    if (turns === 4) {
      // Not awaited here: the save takes turns too, and they count as the others do.
      saved = save("late", "messages", "saved meanwhile", "2030-01-01T00:00:00.000Z");
    }
  }
  await Promise.all([saved, refresh]);
  assert.ok(turns > 6, `a list of three pages leaves turns between them, not ${turns}`);

  await reads().refreshStoredFigures();
  const [stored] = await listPersonalRetainedSizeStreams(ownerScope(OWNER), { stream: "messages" });
  assert.equal(stored?.record_count, 1202);
  assert.equal((await reads().getDatasetSummaryProjection()).record_time_bounds.latest, "2030-01-01T00:00:00.000Z");
});
