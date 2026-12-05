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
  listPersonalRetainedSizeStreams,
  reconcilePersonalRetainedSize,
  workBudget,
} from "../server/retained-size-read-model.ts";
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
    beforePublish: async () => {
      calls += 1;
      await save("m2", "messages", "two", "2026-01-02T00:00:00.000Z");
    },
  });
  assert.equal(calls, 1, "the save landed between the read and the write");

  const [stored] = await listPersonalRetainedSizeStreams(OWNER, { stream: "messages" });
  assert.ok(stored);
  assert.ok(
    stored.dirty || stored.record_count === 2,
    `a clean row must show both records, not ${stored.record_count}`
  );

  await reconcilePersonalRetainedSize(ownerScope(OWNER));
  const [settled] = await listPersonalRetainedSizeStreams(OWNER, { stream: "messages" });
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
  const [afterSave] = await listPersonalRetainedSizeStreams(OWNER, { stream: "messages" });
  assert.equal(afterSave?.record_count, 2);
  assert.equal(afterSave?.dirty, false, "the delta did not need a refresh to be right");

  // A refresh run right after recomputes the same numbers: nothing was added twice.
  await exec("UPDATE retained_size_stream SET dirty = 1");
  await person.refreshStoredFigures();
  const [settled] = await listPersonalRetainedSizeStreams(OWNER, { stream: "messages" });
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
