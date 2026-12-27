// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A terminal event that does not carry records_emitted must not lower the
// count the run's committed batches already recorded: a missing count is not
// evidence of zero. A terminal event that does carry a count still sets it.

import { systemScope } from "../server/person-scope.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { managedHistoryCount } from "../runtime/scheduler/history-count.ts";
import { projectManagedRunEnd } from "../server/scheduler-manager-factory.ts";
import { createPostgresSchedulerStore, createSqliteSchedulerStore, type SchedulerRunHistoryRecord } from "../server/stores/scheduler-store.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  type RunHistorySpineEvent,
  writePostgresRunHistoryForSpineEvent,
  writeSqliteRunHistoryForSpineEvent,
} from "../server/stores/run-history-writer.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const INSTANCE = "cin_count";
const AT = "2026-12-03T10:00:00.000Z";

function event(eventType: string, data: Record<string, unknown>, status = "running"): RunHistorySpineEvent {
  return { actorType: "runtime", connectorId: "github", connectorInstanceId: INSTANCE, data, eventType, occurredAt: AT, runId: "run-count", status };
}

const BATCHES = [event("run.batch_ingested", { records_emitted: 3000 }), event("run.batch_ingested", { records_emitted: 7000 })];
const START = event("run.started", {});

// A run that copied 7,000 records, then ended without saying how many.
function terminal(withCount: number | undefined) {
  return event("run.completed", withCount === undefined ? {} : { records_emitted: withCount }, "succeeded");
}

test("SQLite: a terminal event without records_emitted keeps the running count", () => {
  initDb(makeTemporaryDbPath("pdpp-run-count-"));
  try {
    for (const item of [START, ...BATCHES, terminal(undefined)]) writeSqliteRunHistoryForSpineEvent(systemScope("test run-history write"), item);
    const row = getDb().prepare("SELECT records_emitted, status FROM run_history WHERE run_id = 'run-count'").get() as { records_emitted: number; status: string };
    assert.equal(row.status, "succeeded");
    assert.equal(row.records_emitted, 7000);
  } finally {
    closeDb();
  }
});

test("SQLite: a terminal event that carries a count sets it", () => {
  initDb(makeTemporaryDbPath("pdpp-run-count-"));
  try {
    for (const item of [START, ...BATCHES, terminal(7010)]) writeSqliteRunHistoryForSpineEvent(systemScope("test run-history write"), item);
    const row = getDb().prepare("SELECT records_emitted FROM run_history WHERE run_id = 'run-count'").get() as { records_emitted: number };
    assert.equal(row.records_emitted, 7010);
  } finally {
    closeDb();
  }
});

let counter = 0;
test("PostgreSQL: a terminal event without records_emitted keeps the running count", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(POSTGRES_URL);
  counter += 1;
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName: `pdpp_test_rh_count_${process.pid}_${counter}` },
    async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const client = await getPostgresPool().connect();
      try {
        for (const item of [START, ...BATCHES, terminal(undefined)]) {
          // biome-ignore lint/performance/noAwaitInLoops: events must apply in order.
          await writePostgresRunHistoryForSpineEvent(systemScope("test run-history write"), client, item);
        }
      } finally {
        client.release();
      }
      const rows = await postgresQuery("SELECT records_emitted FROM run_history WHERE run_id = 'run-count'");
      assert.equal(Number(rows.rows[0]?.records_emitted), 7000);
    }
  );
});

// After the terminal event the scheduler writes the same row once more, from what the event told it.
function schedulerRow(end: RunHistorySpineEvent, runId = "run-count"): SchedulerRunHistoryRecord {
  return {
    attempt: 1,
    checkpointSummary: null,
    completedAt: AT,
    connectorId: "github",
    connectorInstanceId: INSTANCE,
    knownGaps: [],
    ...managedHistoryCount(projectManagedRunEnd("succeeded", end).records_emitted),
    runId,
    source: { id: "github", kind: "connector" },
    startedAt: AT,
    status: "succeeded",
  };
}
// The end of the run, and the count its history then shows.
const ENDS = [
  [terminal(undefined), 7000],
  [terminal(7010), 7010],
  [terminal(0), 0],
] as const;

test("SQLite: the scheduler's own write shows what the terminal event said, and keeps the count when it said nothing", async () => {
  for (const [end, shown] of ENDS) {
    initDb(makeTemporaryDbPath("pdpp-run-count-"));
    try {
      for (const item of [START, ...BATCHES, end]) writeSqliteRunHistoryForSpineEvent(systemScope("test run-history write"), item);
      const store = createSqliteSchedulerStore();
      // biome-ignore lint/performance/noAwaitInLoops: one database at a time.
      await store.appendRunHistory(schedulerRow(end));
      await store.appendRunHistory(schedulerRow(terminal(undefined), "run-new"));
      const count = (id: string) => (getDb().prepare("SELECT records_emitted FROM run_history WHERE run_id = ?").get(id) as { records_emitted: number }).records_emitted;
      assert.equal(count("run-count"), shown);
      assert.equal(count("run-new"), 0);
    } finally {
      closeDb();
    }
  }
});

test("PostgreSQL: the scheduler's own write shows what the terminal event said, and keeps the count when it said nothing", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(POSTGRES_URL);
  counter += 1;
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName: `pdpp_test_rh_count_${process.pid}_${counter}` },
    async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      const store = createPostgresSchedulerStore();
      for (const [index, [end, shown]] of ENDS.entries()) {
        const runId = `run-count-${index}`;
        // biome-ignore lint/performance/noAwaitInLoops: events must apply in order.
        const client = await getPostgresPool().connect();
        try {
          for (const item of [START, ...BATCHES, end]) await writePostgresRunHistoryForSpineEvent(systemScope("test run-history write"), client, { ...item, runId });
        } finally {
          client.release();
        }
        await store.appendRunHistory(schedulerRow(end, runId));
        const rows = await postgresQuery("SELECT records_emitted FROM run_history WHERE run_id = $1", [runId]);
        assert.equal(Number(rows.rows[0]?.records_emitted), shown);
      }
      await store.appendRunHistory(schedulerRow(terminal(undefined), "run-new"));
      const fresh = await postgresQuery("SELECT records_emitted FROM run_history WHERE run_id = 'run-new'");
      assert.equal(Number(fresh.rows[0]?.records_emitted), 0);
    }
  );
});

// Final facts contain only terminal facts and a previously known count when
// the terminal event lacks one. A known zero is distinct from no count.
const countCases = [
  { name: "missing terminal count", batches: true, count: undefined, expected: 7000, present: true },
  { name: "explicit terminal zero", batches: true, count: 0, expected: 0, present: true },
  { name: "lower terminal count", batches: true, count: 3, expected: 3, present: true },
  { name: "known prior zero", batches: "zero", count: undefined, expected: 0, present: true },
  { name: "unknown count", batches: false, count: undefined, expected: 0, present: false },
] as const;

function factEvents(item: typeof countCases[number]): RunHistorySpineEvent[] {
  return [
    START,
    ...(item.batches === true ? BATCHES : item.batches === "zero" ? [event("run.batch_ingested", { records_emitted: 0 })] : []),
    event("run.progress_reported", { ingest_wait: { since: AT }, collection_rate: 5 }),
    terminal(item.count),
  ];
}

function checkFacts(row: { records_emitted: number | string; facts_json: string | Record<string, unknown> }, item: typeof countCases[number]) {
  const facts = typeof row.facts_json === "string" ? JSON.parse(row.facts_json) : row.facts_json;
  assert.equal(Number(row.records_emitted), item.expected);
  assert.deepEqual(facts, item.present ? { records_emitted: item.expected } : {});
}

for (const item of countCases) {
  test(`SQLite: final facts preserve evidence of yield (${item.name})`, () => {
    initDb(makeTemporaryDbPath("pdpp-run-count-facts-"));
    try {
      for (const e of factEvents(item)) writeSqliteRunHistoryForSpineEvent(systemScope("test run-history write"), e);
      const row = getDb().prepare("SELECT records_emitted, facts_json FROM run_history WHERE run_id = 'run-count'").get() as { records_emitted: number; facts_json: string };
      checkFacts(row, item);
    } finally { closeDb(); }
  });
  test(`PostgreSQL: final facts preserve evidence of yield (${item.name})`, { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
    assert.ok(POSTGRES_URL);
    counter += 1;
    await withTemporaryPostgresDatabase(
      { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName: `pdpp_test_rh_count_${process.pid}_${counter}` },
      async (url) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl: url });
        const client = await getPostgresPool().connect();
        try {
          for (const e of factEvents(item)) {
            // biome-ignore lint/performance/noAwaitInLoops: events must apply in order.
            await writePostgresRunHistoryForSpineEvent(systemScope("test run-history write"), client, e);
          }
        } finally { client.release(); }
        const rows = await postgresQuery("SELECT records_emitted, facts_json FROM run_history WHERE run_id = 'run-count'");
        const row = rows.rows[0];
        assert.ok(row);
        checkFacts(row as { records_emitted: number | string; facts_json: Record<string, unknown> }, item);
      }
    );
  });
}
