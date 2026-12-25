// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// When a sync sends changed copies of records the connector declares never change, the server keeps the
// first copies. The run's terminal event counts them (`records_conflicted`, written only above 0); the run
// summary the source page reads carries that count as `records_not_updated`, absent when none, and a later
// clean sync's summary carries nothing. Records older than the owner's start date, dropped by the run, follow
// the same path under `records_before_start_date`. Proved on SQLite here and on PostgreSQL where a dedicated test
// database is configured, following run-ingest-wait-fact.test.ts.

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
const CONNECTOR_ID = "records_not_updated_connector";

function event(runId: string, instanceId: string, type: string, status: string, data: Record<string, unknown> = {}) {
  return {
    actor_id: CONNECTOR_ID,
    actor_type: "runtime",
    data: { connection_id: instanceId, connector_instance_id: instanceId, source: { id: CONNECTOR_ID, kind: "connector" }, ...data },
    event_id: `evt_${runId}_${type}`,
    event_type: type,
    object_id: runId,
    object_type: "run",
    run_id: runId,
    status,
  };
}

function summaryOf(runId: string, instanceId: string, row: { facts_json: unknown; status: string }) {
  const facts = typeof row.facts_json === "string" ? JSON.parse(row.facts_json) : row.facts_json;
  return productRunHistoryToConnectorRunSummary(
    {
      actorType: "runtime",
      attempt: 1,
      checkpointSummary: null,
      completedAt: "2026-12-24T01:00:00.000Z",
      connectorError: null,
      connectorId: CONNECTOR_ID,
      connectorInstanceId: instanceId,
      error: null,
      factsJson: facts,
      failureReason: null,
      knownGaps: [],
      recordsEmitted: 3,
      reportedRecordsEmitted: null,
      runId,
      schedulerManaged: false,
      startedAt: "2026-12-24T00:57:43.000Z",
      status: row.status,
      terminalReason: null,
      traceId: null,
    } as never,
    { run_id: runId } as never
  );
}

async function runSync(runId: string, instanceId: string, conflicted: number | null) {
  await emitSpineEvent(event(runId, instanceId, "run.started", "started", { boot_epoch: "boot-not-updated", seq: 1, trigger_kind: "manual" }));
  await emitSpineEvent(
    event(runId, instanceId, "run.completed", "succeeded", {
      records_emitted: 3,
      ...(conflicted === null ? {} : { records_before_start_date: 2, records_conflicted: conflicted }),
    })
  );
}

test("SQLite: a terminal records_conflicted count reaches the summary as records_not_updated; a clean sync clears it", async () => {
  initDb(makeTemporaryDbPath("pdpp-records-not-updated-sqlite-"));
  try {
    const instanceId = "cin_not_updated_sqlite";
    const read = (runId: string) =>
      getDb().prepare("SELECT status, facts_json FROM run_history WHERE run_id = ?").get(runId) as { facts_json: string | null; status: string };

    await runSync("run_conflicted_sqlite", instanceId, 3);
    const conflicted = summaryOf("run_conflicted_sqlite", instanceId, read("run_conflicted_sqlite"));
    assert.equal(conflicted?.records_not_updated, 3);
    assert.equal(conflicted?.records_before_start_date, 2);

    await runSync("run_clean_sqlite", instanceId, null);
    const clean = summaryOf("run_clean_sqlite", instanceId, read("run_clean_sqlite"));
    assert.equal(clean?.records_not_updated, undefined, "a later clean sync clears the count");
    assert.equal(clean && Object.hasOwn(clean, "records_not_updated"), false, "absent, not 0");
    assert.equal(clean && Object.hasOwn(clean, "records_before_start_date"), false, "absent, not 0");
  } finally {
    closeDb();
  }
});

test("PostgreSQL: the same count reaches the summary (skipped: dedicated PDPP_TEST_POSTGRES_URL unset)", { skip: !POSTGRES_URL }, async () => {
  assert.ok(POSTGRES_URL);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName: `pdpp_test_not_updated_${process.pid}` },
    async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const instanceId = "cin_not_updated_pg";
      await runSync("run_conflicted_pg", instanceId, 3);
      const row = (await postgresQuery<{ facts_json: unknown; status: string }>("SELECT status, facts_json FROM run_history WHERE run_id = $1", ["run_conflicted_pg"])).rows[0] as { facts_json: unknown; status: string };
      const summary = summaryOf("run_conflicted_pg", instanceId, row);
      assert.equal(summary?.records_not_updated, 3);
      assert.equal(summary?.records_before_start_date, 2);
    }
  );
});
