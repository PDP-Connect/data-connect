// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// While a sync waits for DataConnect to finish saving, the source page says so ("Waiting for DataConnect to
// finish saving. This sync carries on by itself."). The runtime stores the wait on the run's own progress
// record when it starts and when it ends; the page reads it from the run summary. A wait that ended, or a run
// that finished, never shows.
//
// Proved on SQLite here and on PostgreSQL where a dedicated test database is configured.

import assert from "node:assert/strict";
import test from "node:test";
import { emitSpineEvent } from "../lib/spine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { productRunHistoryToConnectorRunSummary } from "../server/ref-control.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const CONNECTOR_ID = "ingest_wait_connector";
const SINCE = "2026-12-05T02:10:09.000Z";

function started(runId: string, instanceId: string) {
  return {
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: { boot_epoch: "boot-wait", connection_id: instanceId, connector_instance_id: instanceId, seq: 1, source: { id: CONNECTOR_ID, kind: "connector" }, trigger_kind: "manual" },
    event_id: `evt_${runId}_started`,
    event_type: "run.started",
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status: "started",
  };
}

function progress(runId: string, instanceId: string, ingestWait: { since: string } | null, tag: string) {
  return {
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: { connection_id: instanceId, connector_instance_id: instanceId, ingest_wait: ingestWait, message: null, source: { id: CONNECTOR_ID, kind: "connector" } },
    event_id: `evt_${runId}_progress_${tag}`,
    event_type: "run.progress_reported",
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status: "in_progress",
  };
}

function terminal(runId: string, instanceId: string) {
  return {
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: { connection_id: instanceId, connector_instance_id: instanceId, records_emitted: 3, source: { id: CONNECTOR_ID, kind: "connector" } },
    event_id: `evt_${runId}_terminal`,
    event_type: "run.completed",
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status: "succeeded",
  };
}

/** The run summary the page reads, built from the stored row of a run the controller says is live. */
function summaryOf(runId: string, instanceId: string, row: { facts_json: unknown; status: string }) {
  const facts = typeof row.facts_json === "string" ? JSON.parse(row.facts_json) : row.facts_json;
  return productRunHistoryToConnectorRunSummary(
    {
      actorType: "runtime",
      attempt: 1,
      checkpointSummary: null,
      completedAt: null,
      connectorError: null,
      connectorId: CONNECTOR_ID,
      connectorInstanceId: instanceId,
      error: null,
      factsJson: facts,
      failureReason: null,
      knownGaps: [],
      recordsEmitted: 0,
      reportedRecordsEmitted: null,
      runId,
      schedulerManaged: false,
      startedAt: "2026-12-05T01:57:43.000Z",
      status: row.status,
      terminalReason: null,
      traceId: null,
    } as never,
    { run_id: runId } as never
  );
}

test("SQLite: a run that is waiting for DataConnect to finish saving says so until the wait ends or the run finishes", async () => {
  initDb(makeTemporaryDbPath("pdpp-ingest-wait-sqlite-"));
  try {
    const runId = "run_wait_sqlite";
    const instanceId = "cin_wait_sqlite";
    const read = () => getDb().prepare("SELECT status, facts_json FROM run_history WHERE run_id = ?").get(runId) as { facts_json: string | null; status: string };
    await emitSpineEvent(started(runId, instanceId));
    assert.equal(summaryOf(runId, instanceId, read())?.waiting_for_save, undefined, "a run that has not waited says nothing");

    await emitSpineEvent(progress(runId, instanceId, { since: SINCE }, "wait"));
    assert.deepEqual(summaryOf(runId, instanceId, read())?.waiting_for_save, { since: SINCE });

    await emitSpineEvent(progress(runId, instanceId, null, "resume"));
    assert.equal(summaryOf(runId, instanceId, read())?.waiting_for_save, undefined, "the wait ended");

    await emitSpineEvent(progress(runId, instanceId, { since: SINCE }, "wait-again"));
    await emitSpineEvent(terminal(runId, instanceId));
    assert.equal(read().status, "succeeded");
    assert.equal(summaryOf(runId, instanceId, read())?.waiting_for_save, undefined, "a finished run never shows a wait");
  } finally {
    closeDb();
  }
});

test("a stored `ingest_wait: null` (what an earlier build wrote) reads as no wait, and a cleared wait leaves no key behind", async () => {
  initDb(makeTemporaryDbPath("pdpp-ingest-wait-null-"));
  try {
    const runId = "run_wait_null";
    const instanceId = "cin_wait_null";
    const read = () => getDb().prepare("SELECT status, facts_json FROM run_history WHERE run_id = ?").get(runId) as { facts_json: string | null; status: string };
    await emitSpineEvent(started(runId, instanceId));
    await emitSpineEvent(progress(runId, instanceId, { since: SINCE }, "wait"));
    getDb().prepare("UPDATE run_history SET facts_json = ? WHERE run_id = ?").run(JSON.stringify({ ingest_wait: null }), runId);
    assert.equal(summaryOf(runId, instanceId, read())?.waiting_for_save, undefined, "a stored JSON null is not a wait");
    await emitSpineEvent(progress(runId, instanceId, { since: SINCE }, "wait-again"));
    await emitSpineEvent(progress(runId, instanceId, null, "resume"));
    assert.equal(Object.hasOwn(JSON.parse(read().facts_json ?? "{}"), "ingest_wait"), false, "clearing removes the key");
  } finally {
    closeDb();
  }
});

test("PostgreSQL: the same wait is stored and cleared (skipped: dedicated PDPP_TEST_POSTGRES_URL unset)", { skip: !POSTGRES_URL }, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName: `pdpp_test_ingest_wait_${process.pid}` },
    async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const runId = "run_wait_pg";
      const instanceId = "cin_wait_pg";
      const read = async () => (await postgresQuery<{ facts_json: unknown; status: string }>("SELECT status, facts_json FROM run_history WHERE run_id = $1", [runId])).rows[0] as { facts_json: unknown; status: string };
      await emitSpineEvent(started(runId, instanceId));
      await emitSpineEvent(progress(runId, instanceId, { since: SINCE }, "wait"));
      assert.deepEqual(summaryOf(runId, instanceId, await read())?.waiting_for_save, { since: SINCE });
      await emitSpineEvent(progress(runId, instanceId, null, "resume"));
      assert.equal(summaryOf(runId, instanceId, await read())?.waiting_for_save, undefined);
      const facts = (await read()).facts_json;
      const parsed = (typeof facts === "string" ? JSON.parse(facts) : facts) as Record<string, unknown>;
      assert.equal(Object.hasOwn(parsed, "ingest_wait"), false, "clearing removes the key, as SQLite does, instead of storing a JSON null");
    }
  );
});
