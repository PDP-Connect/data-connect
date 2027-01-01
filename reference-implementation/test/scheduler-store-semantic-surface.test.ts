// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pins the semantic surface of the production `SchedulerStore`.
 *
 * The store wraps SQLite tables that store `enabled` as a `0 | 1`
 * integer. The public surface MUST hide that representation: every
 * `ScheduleRecord` returned by `getSchedule` / `listSchedules` MUST
 * carry `enabled: boolean`. Any future regression that re-leaks the
 * SQLite-flavored `0 | 1` numeric through the public surface (e.g. by
 * skipping the row→record mapper) will fail this test.
 *
 * Method names are also pinned: a future change that renamed
 * `createSchedule` back to `insert` or split the registries into
 * `store.schedules.*` / `store.activeRuns.*` namespaces would fail
 * compilation, but the runtime checks below add a belt-and-braces
 * assertion in case a `// eslint-disable` or a casted type slipped past
 * review.
 *
 * Spec: openspec/changes/extract-low-risk-reference-stores/design.md
 *       (Decision 4: "Interfaces are semantic, not table-shaped").
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HISTORY_IMPORT_ROWS } from "../lib/history-import.ts";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  closePostgresStorage,
  getPostgresBulkPool,
  getPostgresLockPool,
  getPostgresPool,
  initPostgresStorage,
  postgresQuery,
  postgresQueryWithoutJit,
  runPostgresRunHistoryIndexMaintenance,
} from "../server/postgres-storage.ts";
import { makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";
import {
  createPostgresSchedulerStore,
  createSqliteSchedulerStore,
  historyImportRunsSqliteQuery,
  newestRunHistoryPerConnectionSql,
  type SchedulerRunHistoryRecord,
  type SchedulerStore,
} from "../server/stores/scheduler-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import Database from "./helpers/sqlite-driver.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const SOURCE_ID = "https://test.pdpp.dev/connectors/semantic-surface";
const SEMANTIC_CONNECTOR = "semantic-surface";
const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

const SEMANTIC_MANIFEST = withFixtureSourceDeclaration(
  {
    connector_id: SEMANTIC_CONNECTOR,
    display_name: "Semantic Surface Connector",
    manifest_uri: SOURCE_ID,
    protocol_version: "0.1.0",
    runtime_requirements: { bindings: { network: { required: true } } },
    streams: [
      {
        name: "stream_x",
        primary_key: ["id"],
        schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  },
  { sourceId: SOURCE_ID }
);

async function withFreshStore(fn: (store: SchedulerStore) => Promise<void> | void): Promise<void> {
  initDb();
  await registerConnector(SEMANTIC_MANIFEST);
  const store = createSqliteSchedulerStore();
  try {
    await fn(store);
  } finally {
    closeDb();
  }
}

function propertyAt(target: object, name: string): unknown {
  return (target as Record<string, unknown>)[name];
}

type SchedulerBatchStore = Required<
  Pick<
    SchedulerStore,
    "listLastRunTimesByConnectionIds" | "listLatestRunHistoryByConnectionIds" | "listSchedulesByConnectionIds"
  >
>;

function schedulerBatches(store: SchedulerStore): SchedulerBatchStore {
  assert.ok(store.listLastRunTimesByConnectionIds);
  assert.ok(store.listLatestRunHistoryByConnectionIds);
  assert.ok(store.listSchedulesByConnectionIds);
  return store as SchedulerBatchStore;
}

async function countRawPrepareCalls<T>(fn: () => Promise<T>): Promise<{ readonly calls: number; readonly result: T }> {
  let calls = 0;
  const original = Database.prototype.prepare;
  Database.prototype.prepare = function patchedPrepare(this: InstanceType<typeof Database>, sql: string) {
    calls += 1;
    return original.call<InstanceType<typeof Database>, [string], ReturnType<typeof original>>(this, sql);
  } as typeof original;
  try {
    return { calls, result: await fn() };
  } finally {
    Database.prototype.prepare = original;
  }
}

test("SchedulerStore exposes only semantic schedule lifecycle methods", () => {
  const store = createSqliteSchedulerStore();
  const expected = [
    "appendRunHistory",
    "createSchedule",
    "deleteSchedule",
    "getSchedule",
    "listSchedules",
    "listSchedulesByConnectionIds",
    "listLatestRunHistoryByConnectionIds",
    "setScheduleEnabled",
    "updateSchedule",
    "deleteActiveRun",
    "listActiveRuns",
    "getLatestRunHistoryForConnection",
    "listLastRunTimes",
    "listLastRunTimesByConnectionIds",
    "listRunHistory",
    "upsertLastRunTime",
    "upsertActiveRun",
  ];
  for (const name of expected) {
    assert.equal(typeof propertyAt(store, name), "function", `expected ${name} on store`);
  }

  // No table-shaped or namespaced surfaces leak through.
  const forbidden = ["insert", "update", "delete", "schedules", "activeRuns", "getDb", "exec"];
  for (const name of forbidden) {
    assert.equal(
      propertyAt(store, name),
      undefined,
      `SchedulerStore must not expose '${name}' — interfaces are semantic, not table-shaped`
    );
  }
});

test("createSchedule + getSchedule round-trip surfaces enabled as a boolean (true)", async () => {
  await withFreshStore(async (store) => {
    const now = "2026-04-29T00:00:00.000Z";
    await store.createSchedule({
      connector_id: SEMANTIC_CONNECTOR,
      created_at: now,
      enabled: true,
      interval_seconds: 600,
      jitter_seconds: 30,
      updated_at: now,
    });

    const got = await store.getSchedule(SEMANTIC_CONNECTOR);
    assert.ok(got, "expected a schedule record");
    assert.equal(typeof got.enabled, "boolean", "enabled must round-trip as a boolean, not a 0|1 integer");
    assert.equal(got.enabled, true);
    assert.notEqual(got.enabled, 1, "enabled must not leak the SQLite 0|1 representation");
  });
});

test("createSchedule + getSchedule round-trip surfaces enabled as a boolean (false)", async () => {
  await withFreshStore(async (store) => {
    const now = "2026-04-29T00:00:00.000Z";
    await store.createSchedule({
      connector_id: SEMANTIC_CONNECTOR,
      created_at: now,
      enabled: false,
      interval_seconds: 600,
      jitter_seconds: 30,
      updated_at: now,
    });

    const got = await store.getSchedule(SEMANTIC_CONNECTOR);
    assert.ok(got, "expected a schedule record");
    assert.equal(typeof got.enabled, "boolean", "enabled must round-trip as a boolean, not a 0|1 integer");
    assert.equal(got.enabled, false);
    assert.notEqual(got.enabled, 0, "enabled must not leak the SQLite 0|1 representation");
  });
});

test("setScheduleEnabled toggles the boolean without leaking 0|1", async () => {
  await withFreshStore(async (store) => {
    const now = "2026-04-29T00:00:00.000Z";
    await store.createSchedule({
      connector_id: SEMANTIC_CONNECTOR,
      created_at: now,
      enabled: true,
      interval_seconds: 600,
      jitter_seconds: 0,
      updated_at: now,
    });

    await store.setScheduleEnabled(SEMANTIC_CONNECTOR, false, "2026-04-29T00:00:01.000Z");
    const paused = await store.getSchedule(SEMANTIC_CONNECTOR);
    assert.ok(paused, "expected a schedule record");
    assert.equal(typeof paused.enabled, "boolean");
    assert.equal(paused.enabled, false);

    await store.setScheduleEnabled(SEMANTIC_CONNECTOR, true, "2026-04-29T00:00:02.000Z");
    const resumed = await store.getSchedule(SEMANTIC_CONNECTOR);
    assert.ok(resumed, "expected a schedule record");
    assert.equal(typeof resumed.enabled, "boolean");
    assert.equal(resumed.enabled, true);
  });
});

test("scheduler run history and last-run time round-trip through semantic methods", async () => {
  await withFreshStore(async (store) => {
    const startedAt = "2026-04-29T01:00:00.000Z";
    const completedAt = "2026-04-29T01:00:01.000Z";
    await store.appendRunHistory({
      attempt: 1,
      checkpointSummary: { streams: 1 },
      completedAt,
      connectorError: null,
      connectorId: SEMANTIC_CONNECTOR,
      connectorInstanceId: "cin_semantic_history",
      failureReason: null,
      knownGaps: [],
      recordsEmitted: 7,
      reportedRecordsEmitted: null,
      runId: "run_semantic_history",
      schedulerManaged: false,
      source: { id: SEMANTIC_CONNECTOR, kind: "connector" },
      startedAt,
      status: "succeeded",
      terminalReason: null,
      traceId: "trc_semantic_history",
    });
    await store.upsertLastRunTime("cin_semantic_history", 1_776_000_001_000, completedAt, SEMANTIC_CONNECTOR);

    const history = await store.listRunHistory(10);
    assert.equal(history.length, 1);
    assert.deepEqual(history[0], {
      attempt: 1,
      checkpointSummary: { streams: 1 },
      completedAt,
      connectorError: null,
      connectorId: SEMANTIC_CONNECTOR,
      connectorInstanceId: "cin_semantic_history",
      // listRunHistory's column set does not select facts_json (R9.2 added
      // it only to the product-reader column set); rowToRunHistoryRecord's
      // shared hydration always includes the field, so it round-trips null.
      factsJson: null,
      failureReason: null,
      knownGaps: [],
      recordsEmitted: 7,
      reportedRecordsEmitted: null,
      runId: "run_semantic_history",
      schedulerManaged: false,
      source: { id: SEMANTIC_CONNECTOR, kind: "connector" },
      startedAt,
      status: "succeeded",
      terminalReason: null,
      traceId: "trc_semantic_history",
    });
    assert.equal((await store.getLatestRunHistoryForConnection("cin_semantic_history"))?.runId, "run_semantic_history");
    assert.equal(
      (await store.getLatestRunHistoryForConnection("cin_semantic_history", "succeeded"))?.runId,
      "run_semantic_history"
    );
    assert.equal(await store.getLatestRunHistoryForConnection("cin_semantic_history", "failed"), null);

    assert.deepEqual(await store.listLastRunTimes(), [
      {
        connector_id: SEMANTIC_CONNECTOR,
        connector_instance_id: "cin_semantic_history",
        last_run_time_ms: 1_776_000_001_000,
        updated_at: completedAt,
      },
    ]);
  });
});

test("same connector instances keep separate schedules, active runs, and last-run times", async () => {
  await withFreshStore(async (store) => {
    const now = "2026-04-29T02:00:00.000Z";
    const work = "cin_semantic_work";
    const personal = "cin_semantic_personal";

    await store.createSchedule({
      connector_id: SEMANTIC_CONNECTOR,
      connector_instance_id: work,
      created_at: now,
      enabled: true,
      interval_seconds: 600,
      jitter_seconds: 10,
      updated_at: now,
    });
    await store.createSchedule({
      connector_id: SEMANTIC_CONNECTOR,
      connector_instance_id: personal,
      created_at: now,
      enabled: false,
      interval_seconds: 1800,
      jitter_seconds: 60,
      updated_at: now,
    });

    await store.upsertActiveRun({
      connector_id: SEMANTIC_CONNECTOR,
      connector_instance_id: work,
      run_generation: 1,
      run_id: "run_work",
      scenario_id: "scn_work",
      started_at: now,
      trace_id: "trc_work",
    });
    await store.upsertActiveRun({
      connector_id: SEMANTIC_CONNECTOR,
      connector_instance_id: personal,
      run_generation: 1,
      run_id: "run_personal",
      scenario_id: "scn_personal",
      started_at: now,
      trace_id: "trc_personal",
    });
    await store.upsertLastRunTime(work, 1_776_000_002_000, now, SEMANTIC_CONNECTOR);
    await store.upsertLastRunTime(personal, 1_776_000_003_000, now, SEMANTIC_CONNECTOR);

    assert.equal((await store.listSchedules()).length, 2);
    assert.deepEqual(
      (await store.listSchedules()).map((row) => [
        row.connector_instance_id,
        row.connector_id,
        row.interval_seconds,
        row.enabled,
      ]),
      [
        [personal, SEMANTIC_CONNECTOR, 1800, false],
        [work, SEMANTIC_CONNECTOR, 600, true],
      ]
    );
    assert.deepEqual(
      (await store.listActiveRuns()).map((row) => [row.connector_instance_id, row.connector_id, row.run_id]).sort(),
      [
        [personal, SEMANTIC_CONNECTOR, "run_personal"],
        [work, SEMANTIC_CONNECTOR, "run_work"],
      ]
    );
    assert.deepEqual(
      (await store.listLastRunTimes()).map((row) => [
        row.connector_instance_id,
        row.connector_id,
        row.last_run_time_ms,
      ]),
      [
        [personal, SEMANTIC_CONNECTOR, 1_776_000_003_000],
        [work, SEMANTIC_CONNECTOR, 1_776_000_002_000],
      ]
    );
  });
});

test("active-run upsert preserves the incumbent row on duplicate admission", async () => {
  await withFreshStore(async (store) => {
    const first = await store.upsertActiveRun({
      connector_id: SEMANTIC_CONNECTOR,
      connector_instance_id: SEMANTIC_CONNECTOR,
      run_generation: 1,
      run_id: "run_semantic_first",
      scenario_id: "scn_semantic_first",
      started_at: "2026-04-29T03:00:00.000Z",
      trace_id: "trc_semantic_first",
    });
    const second = await store.upsertActiveRun({
      connector_id: SEMANTIC_CONNECTOR,
      connector_instance_id: SEMANTIC_CONNECTOR,
      run_generation: 2,
      run_id: "run_semantic_second",
      scenario_id: "scn_semantic_second",
      started_at: "2026-04-29T03:01:00.000Z",
      trace_id: "trc_semantic_second",
    });

    assert.notEqual(first, false, "first active-run insert should succeed");
    assert.equal(second, false, "duplicate active-run admission should fail closed");
    assert.equal((await store.getActiveRun(SEMANTIC_CONNECTOR))?.run_id, "run_semantic_first");
    assert.deepEqual(
      (await store.listActiveRuns()).map((row) => [row.connector_instance_id, row.run_id]),
      [[SEMANTIC_CONNECTOR, "run_semantic_first"]]
    );
  });
});

test("scheduler storage migration backfills legacy rows to deterministic default account instance id", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-scheduler-store-"));
  const dbPath = join(dir, "reference.sqlite");
  initDb(dbPath);
  await registerConnector(SEMANTIC_MANIFEST);
  const defaultAccountInstanceId = makeDefaultAccountConnectorInstanceId("owner_local", SEMANTIC_CONNECTOR);
  try {
    const db = getDb();
    db.exec(`
      DROP TABLE connector_schedules;
      CREATE TABLE connector_schedules (
        connector_id TEXT PRIMARY KEY,
        interval_seconds INTEGER NOT NULL,
        jitter_seconds INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      DROP TABLE controller_active_runs;
      CREATE TABLE controller_active_runs (
        connector_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        trace_id TEXT NOT NULL,
        scenario_id TEXT NOT NULL,
        started_at TEXT NOT NULL
      );
      DROP TABLE run_history;
      CREATE TABLE scheduler_run_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connector_id TEXT NOT NULL,
        source_json TEXT NOT NULL,
        status TEXT NOT NULL,
        records_emitted INTEGER NOT NULL DEFAULT 0,
        reported_records_emitted INTEGER,
        checkpoint_summary_json TEXT,
        known_gaps_json TEXT NOT NULL DEFAULT '[]',
        connector_error_json TEXT,
        run_id TEXT,
        trace_id TEXT,
        failure_reason TEXT,
        terminal_reason TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        error TEXT,
        attempt INTEGER NOT NULL
      );
      DROP TABLE scheduler_last_run_times;
      CREATE TABLE scheduler_last_run_times (
        connector_id TEXT PRIMARY KEY,
        last_run_time_ms INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO connector_schedules(connector_id, interval_seconds, jitter_seconds, enabled, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)"
    ).run(SEMANTIC_CONNECTOR, 900, 0, 1, "2026-04-29T03:00:00.000Z", "2026-04-29T03:00:00.000Z");
    db.prepare(
      "INSERT INTO controller_active_runs(connector_id, run_id, trace_id, scenario_id, started_at) VALUES(?, ?, ?, ?, ?)"
    ).run(SEMANTIC_CONNECTOR, "run_legacy", "trc_legacy", "scn_legacy", "2026-04-29T03:00:01.000Z");
    db.prepare("INSERT INTO scheduler_last_run_times(connector_id, last_run_time_ms, updated_at) VALUES(?, ?, ?)").run(
      SEMANTIC_CONNECTOR,
      1_776_000_004_000,
      "2026-04-29T03:00:02.000Z"
    );
    db.prepare(
      "INSERT INTO scheduler_run_history(connector_id, source_json, status, records_emitted, known_gaps_json, started_at, completed_at, attempt) VALUES(?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(SEMANTIC_CONNECTOR, "{}", "succeeded", 1, "[]", "2026-04-29T03:00:01.000Z", "2026-04-29T03:00:02.000Z", 1);
    closeDb();

    initDb(dbPath);
    const store = createSqliteSchedulerStore();
    assert.equal((await store.getSchedule(defaultAccountInstanceId))?.connector_instance_id, defaultAccountInstanceId);
    assert.equal((await store.listActiveRuns())[0]?.connector_instance_id, defaultAccountInstanceId);
    assert.equal((await store.listLastRunTimes())[0]?.connector_instance_id, defaultAccountInstanceId);
    assert.equal((await store.listRunHistory(10))[0]?.connectorInstanceId, defaultAccountInstanceId);
    assert.equal(
      (await store.getLatestRunHistoryForConnection(defaultAccountInstanceId))?.connectorInstanceId,
      defaultAccountInstanceId
    );
  } finally {
    closeDb();
    await rm(dir, { force: true, recursive: true });
  }
});

test("listSchedules entries each surface enabled as a boolean", async () => {
  await withFreshStore(async (store) => {
    const now = "2026-04-29T00:00:00.000Z";
    await store.createSchedule({
      connector_id: SEMANTIC_CONNECTOR,
      created_at: now,
      enabled: false,
      interval_seconds: 600,
      jitter_seconds: 0,
      updated_at: now,
    });

    const list = await store.listSchedules();
    assert.equal(list.length, 1);
    for (const record of list) {
      assert.equal(typeof record.enabled, "boolean", "every listSchedules() entry must carry enabled as a boolean");
    }
  });
});

test("SchedulerStore rejects an empty run id instead of persisting an empty run_history key", async () => {
  await withFreshStore(async (store) => {
    assert.throws(
      () =>
        store.appendRunHistory({
          attempt: 1,
          checkpointSummary: null,
          completedAt: "2026-04-29T04:00:01.000Z",
          connectorId: SEMANTIC_CONNECTOR,
          connectorInstanceId: "cin_empty_run_id",
          knownGaps: [],
          recordsEmitted: 0,
          runId: "",
          source: { id: SEMANTIC_CONNECTOR, kind: "connector" },
          startedAt: "2026-04-29T04:00:00.000Z",
          status: "failed",
        }),
      /runId must be non-empty/
    );
    assert.equal(
      (getDb().prepare("SELECT COUNT(*) AS n FROM run_history WHERE run_id = ''").get() as { n: number }).n,
      0
    );
  });
});

test("page-scoped scheduler batches preserve exact instance history and schedule ordering", async () => {
  await withFreshStore(async (store) => {
    const batches = schedulerBatches(store);
    const now = "2026-04-29T04:00:00.000Z";
    const work = "cin_batch_work";
    const personal = "cin_batch_personal";
    const absent = "cin_batch_absent";
    for (const [connectorInstanceId, enabled] of [
      [work, true],
      [personal, false],
    ] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered fixture writes preserve each instance's history tie-breaker.
      await store.createSchedule({
        connector_id: SEMANTIC_CONNECTOR,
        connector_instance_id: connectorInstanceId,
        created_at: now,
        enabled,
        interval_seconds: 600,
        jitter_seconds: 0,
        updated_at: now,
      });
      await store.upsertLastRunTime(connectorInstanceId, enabled ? 20 : 10, now, SEMANTIC_CONNECTOR);
      await store.appendRunHistory({
        attempt: 1,
        checkpointSummary: null,
        completedAt: "2026-04-29T04:00:01.000Z",
        connectorId: SEMANTIC_CONNECTOR,
        connectorInstanceId,
        knownGaps: [],
        recordsEmitted: 1,
        source: { id: SEMANTIC_CONNECTOR, kind: "connector" },
        startedAt: now,
        status: "failed",
      });
      await store.appendRunHistory({
        attempt: 2,
        checkpointSummary: null,
        completedAt: "2026-04-29T04:00:02.000Z",
        connectorId: SEMANTIC_CONNECTOR,
        connectorInstanceId,
        knownGaps: [],
        recordsEmitted: 2,
        runId: `run_${connectorInstanceId}`,
        source: { id: SEMANTIC_CONNECTOR, kind: "connector" },
        startedAt: now,
        status: "succeeded",
      });
    }

    const ids = [work, absent, personal, work];
    assert.deepEqual(
      (await batches.listSchedulesByConnectionIds(ids)).map((row) => row.connector_instance_id),
      [personal, work],
      "schedule batches retain listSchedules ordering, omit absent ids, and do not duplicate duplicate inputs"
    );
    assert.deepEqual(
      (await batches.listLastRunTimesByConnectionIds(ids)).map((row) => row.connector_instance_id),
      [personal, work]
    );
    assert.deepEqual(
      (await batches.listLatestRunHistoryByConnectionIds(ids)).map((row) => [row.connectorInstanceId, row.status]),
      [
        [personal, "succeeded"],
        [work, "succeeded"],
      ]
    );
    assert.deepEqual(
      (await batches.listLatestRunHistoryByConnectionIds(ids, "succeeded")).map((row) => row.runId),
      [`run_${personal}`, `run_${work}`],
      "successful-only batches preserve singleton latest-successful semantics"
    );
  });
});

test("SQLite page-scoped scheduler batches short-circuit empty input and stay page-bounded across a 1,000-connection fleet", async () => {
  await withFreshStore(async (store) => {
    const batches = schedulerBatches(store);
    const now = "2026-04-29T05:00:00.000Z";
    const pageIds = Array.from({ length: 100 }, (_, index) => `cin_batch_page_${index}`);
    const unrelatedIds = Array.from({ length: 900 }, (_, index) => `cin_batch_unrelated_${index}`);
    for (const connectorInstanceId of [...pageIds, ...unrelatedIds]) {
      // biome-ignore lint/performance/noAwaitInLoops: deterministic bulk fixture setup keeps SQLite statement counting reproducible.
      await store.createSchedule({
        connector_id: SEMANTIC_CONNECTOR,
        connector_instance_id: connectorInstanceId,
        created_at: now,
        enabled: true,
        interval_seconds: 600,
        jitter_seconds: 0,
        updated_at: now,
      });
      await store.upsertLastRunTime(connectorInstanceId, 1, now, SEMANTIC_CONNECTOR);
      await store.appendRunHistory({
        attempt: 1,
        checkpointSummary: null,
        completedAt: now,
        connectorId: SEMANTIC_CONNECTOR,
        connectorInstanceId,
        knownGaps: [],
        recordsEmitted: 0,
        source: { id: SEMANTIC_CONNECTOR, kind: "connector" },
        startedAt: now,
        status: "succeeded",
      });
    }

    const empty = await countRawPrepareCalls(async () => ({
      history: await batches.listLatestRunHistoryByConnectionIds([]),
      rates: await batches.listLastRunTimesByConnectionIds([]),
      schedules: await batches.listSchedulesByConnectionIds([]),
    }));
    assert.equal(empty.calls, 0, "an empty page must not issue a SQLite membership query");
    assert.deepEqual(empty.result, { history: [], rates: [], schedules: [] });

    const scopedPageIds = pageIds.slice(0, 99);
    const scheduleRead = await countRawPrepareCalls(() =>
      Promise.resolve(batches.listSchedulesByConnectionIds(scopedPageIds))
    );
    const historyRead = await countRawPrepareCalls(() =>
      Promise.resolve(batches.listLatestRunHistoryByConnectionIds(scopedPageIds))
    );
    const rateRead = await countRawPrepareCalls(() =>
      Promise.resolve(batches.listLastRunTimesByConnectionIds(scopedPageIds))
    );
    assert.equal(scheduleRead.result.length, scopedPageIds.length);
    assert.equal(historyRead.result.length, scopedPageIds.length);
    assert.equal(rateRead.result.length, scopedPageIds.length);

    const chunkedSchedules = await countRawPrepareCalls(() =>
      Promise.resolve(batches.listSchedulesByConnectionIds([...pageIds, ...unrelatedIds]))
    );
    assert.equal(chunkedSchedules.result.length, 1000);
  });
});

test("SQLite scheduler page batches issue one statement per page axis and two safely chunked statements for 1,000 ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-scheduler-batch-count-"));
  const dbPath = join(dir, "reference.sqlite");
  const ids = Array.from({ length: 1000 }, (_, index) => `cin_count_${index}`);
  try {
    initDb(dbPath);
    const seeded = createSqliteSchedulerStore();
    for (const connectorInstanceId of ids) {
      // biome-ignore lint/performance/noAwaitInLoops: deterministic bulk fixture setup keeps the reopened database exact.
      await seeded.createSchedule({
        connector_id: SEMANTIC_CONNECTOR,
        connector_instance_id: connectorInstanceId,
        created_at: "2026-04-29T07:00:00.000Z",
        enabled: true,
        interval_seconds: 600,
        jitter_seconds: 0,
        updated_at: "2026-04-29T07:00:00.000Z",
      });
    }
    closeDb();

    let calls = 0;
    const original = Database.prototype.prepare;
    Database.prototype.prepare = function patchedPrepare(this: InstanceType<typeof Database>, sql: string) {
      calls += 1;
      return original.call<InstanceType<typeof Database>, [string], ReturnType<typeof original>>(this, sql);
    } as typeof original;
    try {
      initDb(dbPath);
      calls = 0; // exclude database bootstrap; this cache is fresh for the batch SQL below.
      const store = createSqliteSchedulerStore();
      const batches = schedulerBatches(store);
      await batches.listSchedulesByConnectionIds(ids.slice(0, 99));
      assert.equal(calls, 1, "a page below the 100-item cap is one SQLite schedule statement");
      calls = 0;
      await batches.listSchedulesByConnectionIds(ids);
      assert.equal(calls, 2, "1,000 ids split into 900 + 100 bound SQLite statements");
    } finally {
      Database.prototype.prepare = original;
      closeDb();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("PostgreSQL scheduler page batches match SQLite semantics and use one typed-array query per non-empty axis", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(POSTGRES_URL, "Postgres URL is configured when this test runs");
  const fixtures = [
    { connectorId: "connector-alpha", connectorInstanceId: "cin_batch_pg_z", enabled: true, rate: 2 },
    { connectorId: "connector-beta", connectorInstanceId: "cin_batch_pg_a", enabled: false, rate: 1 },
  ] as const;
  const ids = fixtures.map((fixture) => fixture.connectorInstanceId);
  const [firstConnectionId] = ids;
  assert.ok(firstConnectionId, "PostgreSQL scheduler page-batch fixtures include the first connection ID");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])", [ids]);
    await postgresQuery("DELETE FROM scheduler_last_run_times WHERE connector_instance_id = ANY($1::text[])", [ids]);
    await postgresQuery("DELETE FROM connector_schedules WHERE connector_instance_id = ANY($1::text[])", [ids]);
    const store = createPostgresSchedulerStore();
    const batches = schedulerBatches(store);
    const now = "2026-04-29T06:00:00.000Z";
    for (const { connectorId, connectorInstanceId, enabled, rate } of fixtures) {
      // biome-ignore lint/performance/noAwaitInLoops: ordered fixture writes prove connector/id ordering with explicit causal setup.
      await store.createSchedule({
        connector_id: connectorId,
        connector_instance_id: connectorInstanceId,
        created_at: now,
        enabled,
        interval_seconds: 600,
        jitter_seconds: 0,
        updated_at: now,
      });
      await store.upsertLastRunTime(connectorInstanceId, rate, now, connectorId);
      await store.appendRunHistory({
        attempt: 1,
        checkpointSummary: null,
        completedAt: now,
        connectorId,
        connectorInstanceId,
        knownGaps: [],
        recordsEmitted: 0,
        runId: `run_${connectorId}`,
        source: { id: connectorId, kind: "connector" },
        startedAt: now,
        status: "succeeded",
      });
    }

    assert.equal(
      (await store.getLatestRunHistoryForConnection(firstConnectionId, "succeeded"))?.schedulerManaged,
      true,
      "PostgreSQL single-connection scheduler history preserves scheduler-managed provenance"
    );
    assert.deepEqual(
      (await store.listRunHistory(10))
        .map((row) => [row.runId, row.schedulerManaged] as const)
        .sort(([left], [right]) => String(left).localeCompare(String(right))),
      [
        ["run_connector-alpha", true],
        ["run_connector-beta", true],
      ],
      "PostgreSQL scheduler history list preserves scheduler-managed provenance"
    );

    const pool = getPostgresPool();
    const originalQuery = pool.query.bind(pool);
    let calls = 0;
    pool.query = ((...args: Parameters<typeof originalQuery>) => {
      calls += 1;
      return originalQuery(...args);
    }) as typeof pool.query;
    try {
      assert.deepEqual(await batches.listSchedulesByConnectionIds([]), []);
      assert.deepEqual(await batches.listLatestRunHistoryByConnectionIds([], "succeeded"), []);
      assert.deepEqual(await batches.listLastRunTimesByConnectionIds([]), []);
      assert.equal(calls, 0, "empty PostgreSQL scopes must not issue typed-array queries");

      assert.deepEqual(
        (await batches.listSchedulesByConnectionIds([...ids].reverse())).map((row) => row.connector_id),
        ["connector-alpha", "connector-beta"],
        "PostgreSQL preserves the same connector/id list ordering as SQLite"
      );
      assert.deepEqual(
        (await batches.listLatestRunHistoryByConnectionIds(ids, "succeeded")).map((row) => [
          row.connectorId,
          row.runId,
        ]),
        [
          ["connector-alpha", "run_connector-alpha"],
          ["connector-beta", "run_connector-beta"],
        ],
        "PostgreSQL latest-successful history uses established connector_id/connector_instance_id ordering"
      );
      assert.deepEqual(
        (await batches.listLastRunTimesByConnectionIds(ids)).map((row) => row.last_run_time_ms),
        [2, 1]
      );
      assert.equal(calls, 3, "each non-empty PostgreSQL axis uses one bounded typed-array join");
      calls = 0;
      const overCapIds = [...ids, ...Array.from({ length: 99 }, (_, index) => `cin_batch_pg_absent_${index}`)];
      assert.equal((await batches.listSchedulesByConnectionIds(overCapIds)).length, 2);
      assert.equal(calls, 2, "a 101-id scope is split into two page-bounded typed-array joins");
    } finally {
      pool.query = originalQuery;
    }
  } finally {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])", [ids]);
    await postgresQuery("DELETE FROM scheduler_last_run_times WHERE connector_instance_id = ANY($1::text[])", [ids]);
    await postgresQuery("DELETE FROM connector_schedules WHERE connector_instance_id = ANY($1::text[])", [ids]);
    await closePostgresStorage();
  }
});

test("scheduled failure streak ignores manual runs and resets on scheduled success", async () => {
  await withFreshStore(async (store) => {
    const insert = getDb().prepare("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES (?, ?, ?, '{}', ?, ?, ?, ?)");
    const add = (id: string, n: number, status: string, scheduled = 1) => {
      const at = `2026-11-24T12:00:0${n}.000Z`;
      insert.run(id, SEMANTIC_CONNECTOR, `${id}-${n}`, status, at, at, scheduled);
    };
    add("reset", 1, "failed"); add("reset", 2, "failed"); add("reset", 3, "succeeded"); add("reset", 4, "failed");
    add("three", 1, "failed"); add("three", 2, "failed"); add("three", 3, "failed");
    add("manual", 1, "failed"); add("manual", 2, "failed", 0); add("manual", 3, "succeeded", 0); add("manual", 4, "failed");
    // A source idle for a month after its last success, then two failures today: the streak began today, not a month ago.
    insert.run("idle", SEMANTIC_CONNECTOR, "idle-0", "succeeded", "2026-10-24T12:00:00.000Z", "2026-10-24T12:00:00.000Z", 1);
    add("idle", 1, "failed"); add("idle", 2, "failed");
    const rows = await (store as SchedulerStore & { listScheduledFailureStreaks(ids: string[]): Promise<Array<{ connectionId: string; failures: number; since: string | null; latestRunId: string | null }>> }).listScheduledFailureStreaks(["reset", "three", "manual", "idle"]);
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.connectionId, row.failures])), { reset: 1, three: 3, manual: 2, idle: 2 });
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.connectionId, row.since])), {
      reset: "2026-11-24T12:00:04.000Z", three: "2026-11-24T12:00:01.000Z", manual: "2026-11-24T12:00:01.000Z", idle: "2026-11-24T12:00:01.000Z",
    });
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.connectionId, row.latestRunId])), { reset: "reset-4", three: "three-3", manual: "manual-4", idle: "idle-2" }, "the run each streak ends at");
  });
});

// An undated settled run is the newest on both engines (SQLite sorts NULL last under DESC unless told otherwise).
// The same rows on both engines: more runs than the reader needs, ticks that started nothing and must not take their place, a run going now, a run a restart closed, a run that
// only fetched details, a second connection that must not mix in, and one that is another person's.
const HISTORY_IDS = ["cin_history_import_a", "cin_history_import_b", "cin_history_import_other"] as const;
const OTHER_PERSONS_CONNECTION = [HISTORY_IDS[2], "another-person", SEMANTIC_CONNECTOR, "Another person's", "account", HISTORY_IDS[2], "2026-11-24T12:00:00.000Z"] as const;
const OTHER_PERSONS_COLUMNS = "connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at";
const UNANSWERED_GAP = { kind: "interaction_required", reason: "interaction_timeout" };
const SIGN_IN_GAP = { kind: "auth", recovery_hint: { action: "refresh_credentials" } };
const CUT_FACTS = JSON.stringify({ asked_unanswered: true, checkpoint_commit_status: "partially_committed", ended_by: "crash", known_gaps: [{ kind: "partial" }, UNANSWERED_GAP, SIGN_IN_GAP, "text"] });
function historyImportRows(): [id: string, run: string, status: string, at: string, done: string | null, reason: string | null, facts: string][] {
  const at = (n: number) => new Date(Date.parse("2026-11-24T12:00:00.000Z") + n * 60_000).toISOString();
  const part = (applied: number) => JSON.stringify({ history_continuation: { applied, moved: true, slowedDown: false, streams: ["stream_x"] } });
  const [a, b, other] = HISTORY_IDS;
  return [
    ...Array.from({ length: HISTORY_IMPORT_ROWS }, (_, n): ReturnType<typeof historyImportRows>[number] => [a, `part-${n}`, "succeeded", at(n), at(n + n % 2), null, part(n)]),
    [a, "details", "succeeded", at(HISTORY_IMPORT_ROWS + 0), at(HISTORY_IMPORT_ROWS + 0), null, '{"asked_person":true,"recovery_only":true,"recovery_streams":["stream_x"]}'],
    [a, "cut", "failed", at(HISTORY_IMPORT_ROWS + 1), at(HISTORY_IMPORT_ROWS + 1), "controller_restarted", CUT_FACTS],
    [a, "going", "running", at(HISTORY_IMPORT_ROWS + 2), null, null, "{}"],
    ...Array.from({ length: 5 }, (_, n): ReturnType<typeof historyImportRows>[number] => [a, `tick-${n}`, "skipped", at(HISTORY_IMPORT_ROWS + 3 + n), at(HISTORY_IMPORT_ROWS + 3 + n), null, "{}"]),
    [b, "whole", "succeeded", at(1), at(1), null, '{"recovery_only":false}'],
    [other, "other", "succeeded", at(1), at(1), null, part(1)],
  ];
}
const HISTORY_IMPORT_COLUMN_FACTS = [
  `UPDATE run_history SET connector_error_json = '{"message":"key refused"}' WHERE run_id = 'cut'`,
  `UPDATE run_history SET known_gaps_json = '${JSON.stringify([{ kind: "partial" }, SIGN_IN_GAP])}' WHERE run_id = 'details'`,
];
async function assertHistoryImportRuns(store: SchedulerStore, backend: "sqlite" | "postgres"): Promise<void> {
  assert.ok(store.listHistoryImportRuns);
  const owner = scopeFor("owner_local");
  assert.deepEqual(await store.listHistoryImportRuns(owner, []), []);
  const ids = [...HISTORY_IDS, "cin_history_never_ran"];
  const rows = await store.listHistoryImportRuns(owner, ids);
  // End times are nondecreasing, including ties. The last five ticks did no work.
  assert.deepEqual(await store.listHistoryImportRuns(owner, ids, "stored"), rows,
    "the same visible runs and facts, including the id tie-breaker and a connection without runs");
  assert.deepEqual(rows.filter((row) => row.connectorInstanceId === HISTORY_IDS[2]), [], "another person's runs are not read");
  assert.equal((await store.listHistoryImportRuns(scopeFor("another-person"), [...HISTORY_IDS])).filter((row) => row.connectorInstanceId === HISTORY_IDS[2]).length, 1);
  // Reference order of the original server-wide window: newest N eligible ends,
  // then returned oldest first. Include history without a current schedule.
  const eligible = historyImportRows().filter(([, , status, , , , facts]) =>
    status !== "running" && !JSON.parse(facts).recovery_only
  ).sort((a, b) => String(a[4]).localeCompare(String(b[4])));
  for (const limit of [1, 8, HISTORY_IMPORT_ROWS + 5, 500]) {
    const recent = await store.listRunHistory(limit);
    // SQLite getMany asks for one extra before the outer ascending order and drops the last.
    // Compare with each backend's original window, including that difference on overflow.
    const window = backend === "sqlite" ? eligible.slice(-limit - 1).slice(0, limit) : eligible.slice(-limit);
    assert.deepEqual(recent.map(row => row.runId), window.map(row => row[1]));
  }
  const first = rows.filter((row) => row.connectorInstanceId === HISTORY_IDS[0]);
  assert.deepEqual(first.slice(0, 3).map((row) => row.commitStatus), [null, "partially_committed", null], "whether a run saved its place");
  assert.equal(first.length, HISTORY_IMPORT_ROWS, "bounded per connection");
  assert.deepEqual(
    first.slice(0, 4).map((row) => [row.status, row.terminalReason, row.recoveryOnly, row.askedPerson, row.continuation]),
    [
      ["running", null, false, false, null],
      ["failed", "controller_restarted", false, false, null],
      ["succeeded", null, true, true, null],
      ["succeeded", null, false, false, { applied: HISTORY_IMPORT_ROWS - 1, moved: true, slowedDown: false, streams: ["stream_x"] }],
    ],
    "newest first, with the facts the decision needs"
  );
  const { askedUnanswered, connectorError, endedBy, failureReason, knownGaps, runId, startedAt } = first[1] ?? assert.fail("no cut run");
  assert.deepEqual(
    { askedUnanswered, connectorError, endedBy, failureReason, knownGaps, runId, startedAt },
    {
      askedUnanswered: true,
      connectorError: { message: "key refused" },
      endedBy: "crash",
      failureReason: "controller_restarted",
      knownGaps: [UNANSWERED_GAP, SIGN_IN_GAP],
      runId: "cut",
      startedAt: historyImportRows().find(([, run]) => run === "cut")?.[3],
    },
    "and what says whether the source may start by itself, without the gaps nobody can act on"
  );
  assert.deepEqual(first.slice(0, 4).map((row) => row.recoveryStreams), [null, null, ["stream_x"], null], "the kinds of detail a run worked on");
  assert.deepEqual([first[2]?.askedUnanswered, first[2]?.endedBy, first[2]?.knownGaps], [false, null, [SIGN_IN_GAP]], "a run the scheduler wrote itself keeps its gaps in their own column");
  assert.deepEqual(
    rows.filter((row) => row.connectorInstanceId === HISTORY_IDS[1]).map((row) => [row.status, row.recoveryOnly, row.continuation]),
    [["succeeded", false, null]]
  );
  assert.deepEqual(
    (await store.listRunHistory(3, HISTORY_IDS.slice(0, 2))).map((run) => run.runId),
    ["whole", `part-${HISTORY_IMPORT_ROWS - 2}`, `part-${HISTORY_IMPORT_ROWS - 1}`, "cut"],
    "what the failure back-off counts leaves out the run that only fetched details"
  );
}

test("the runs that say whether an older history is still coming in are read newest first, bounded per connection", async () => {
  await withFreshStore(async (store) => {
    const insert = getDb().prepare("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, failure_reason, facts_json, scheduler_managed) VALUES (?, ?, ?, '{}', ?, ?, ?, ?, ?, 1)");
    getDb().prepare(`INSERT INTO connector_instances (${OTHER_PERSONS_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(...OTHER_PERSONS_CONNECTION, OTHER_PERSONS_CONNECTION[6]);
    for (const [id, runId, status, at, done, reason, facts] of historyImportRows()) insert.run(id, SEMANTIC_CONNECTOR, runId, status, at, done, reason, facts);
    for (const sql of HISTORY_IMPORT_COLUMN_FACTS) getDb().prepare(sql).run();
    await assertHistoryImportRuns(store, "sqlite");
  });
});

test("SQLite finds those runs through an index, on a new database and on one from before the index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pdpp-history-import-index-"));
  const path = join(dir, "test.db");
  const plan = () => {
    const { binds, sql } = historyImportRunsSqliteQuery(scopeFor("owner_local"), "cin_x");
    return (getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as { detail: string }[])
      .map((step) => step.detail)
      .filter((step) => /\brun_history\b|TEMP B-TREE/.test(step));
  };
  const byIndex = ["SEARCH run_history USING INDEX idx_run_history_instance_latest (connector_instance_id=?)"];
  try {
    initDb(path);
    assert.deepEqual(plan(), byIndex, "no scan and no sort");
    getDb().exec("DROP INDEX idx_run_history_instance_latest");
    closeDb();
    initDb(path);
    assert.deepEqual(plan(), byIndex);
  } finally {
    closeDb();
    await rm(dir, { force: true, recursive: true });
  }
});

test("PostgreSQL reads the same runs for an older history still coming in", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(POSTGRES_URL);
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await registerConnector(SEMANTIC_MANIFEST);
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])", [[...HISTORY_IDS]]);
    await postgresQuery(`INSERT INTO connector_instances (${OTHER_PERSONS_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`, [...OTHER_PERSONS_CONNECTION]);
    for (const [id, runId, status, at, done, reason, facts] of historyImportRows()) {
      await postgresQuery("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, failure_reason, facts_json, scheduler_managed) VALUES ($1, $2, $3, '{}', $4, $5, $6, $7, $8, true)", [id, SEMANTIC_CONNECTOR, runId, status, at, done, reason, facts]);
    }
    for (const sql of HISTORY_IMPORT_COLUMN_FACTS) await postgresQuery(sql);
    const store = createPostgresSchedulerStore();
    await assertHistoryImportRuns(store, "postgres");
    const before = await store.listRunHistory(8);
    await runPostgresRunHistoryIndexMaintenance();
    await assertHistoryImportRuns(store, "postgres");
    assert.deepEqual(await store.listRunHistory(8), before, "building the source index preserves every returned column");
  } finally {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])", [[...HISTORY_IDS]]);
    await postgresQuery("DELETE FROM connector_instances WHERE connector_instance_id = $1", [HISTORY_IDS[2]]);
    await closePostgresStorage();
  }
});

test("scheduled failure streak counts an undated failure as newer than a dated success", async () => {
  await withFreshStore(async (store) => {
    const insert = getDb().prepare("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES (?, ?, ?, '{}', ?, ?, ?, 1)");
    insert.run("undated", SEMANTIC_CONNECTOR, "undated-1", "succeeded", "2026-11-24T12:00:01.000Z", "2026-11-24T12:00:01.000Z");
    insert.run("undated", SEMANTIC_CONNECTOR, "undated-2", "failed", "2026-11-24T12:00:02.000Z", null);
    const rows = await (store as SchedulerStore & { listScheduledFailureStreaks(ids: string[]): Promise<Array<{ connectionId: string; failures: number; since: string | null; latestRunId: string | null }>> }).listScheduledFailureStreaks(["undated"]);
    assert.deepEqual(rows, [{ connectionId: "undated", failures: 1, since: "2026-11-24T12:00:02.000Z", latestRunId: "undated-2" }]);
  });
});

// Overlapping runs: [run, status, started_at, completed_at]. T is when the scheduled success completed.
const T = "2026-11-24T12:00:00.000Z";
const OVERLAPPING_STREAKS: Record<string, { rows: [string, string, string, string][]; expected: { failures: number; since: string; latestRunId: string } }> = {
  // A failure that began 8 days before the success and completed an hour after it, then one that began at T: the streak
  // began at T, not 8 days earlier.
  started_before_success: {
    rows: [["ok", "succeeded", "2026-11-24T11:59:00.000Z", T], ["a", "failed", "2026-11-16T12:00:00.000Z", "2026-11-24T13:00:00.000Z"], ["b", "failed", T, "2026-11-24T14:00:00.000Z"]],
    expected: { failures: 2, since: T, latestRunId: "b" },
  },
  // F1 starts, the success completes, F1 completes, then F2 fails.
  f1_success_f1_f2: {
    rows: [["f1", "failed", "2026-11-23T12:00:00.000Z", "2026-11-24T12:30:00.000Z"], ["ok", "succeeded", "2026-11-24T11:00:00.000Z", T], ["f2", "failed", "2026-11-24T12:40:00.000Z", "2026-11-24T12:50:00.000Z"]],
    expected: { failures: 2, since: T, latestRunId: "f2" },
  },
  // Both began after the success; the one that completed first started later than the other: the streak began with it.
  first_completed_started_later: {
    rows: [["ok", "succeeded", "2026-11-24T11:00:00.000Z", T], ["p", "failed", "2026-11-24T12:01:00.000Z", "2026-11-24T12:50:00.000Z"], ["q", "failed", "2026-11-24T12:10:00.000Z", "2026-11-24T12:20:00.000Z"]],
    expected: { failures: 2, since: "2026-11-24T12:10:00.000Z", latestRunId: "p" },
  },
  // No success at all: nothing to clamp to.
  no_success: {
    rows: [["a", "failed", "2026-11-16T12:00:00.000Z", "2026-11-24T13:00:00.000Z"], ["b", "failed", T, "2026-11-24T14:00:00.000Z"]],
    expected: { failures: 2, since: "2026-11-16T12:00:00.000Z", latestRunId: "b" },
  },
};

const DETAIL_RUNS_ID = "cin_detail_runs_and_streaks";
/** Two failed readings, then two runs for left-over details only: one that worked, and one that failed before it began. */
async function assertDetailRunsSayNothingAboutReading(store: SchedulerStore) {
  const append = (minute: number, over: Pick<SchedulerRunHistoryRecord, "status"> & Partial<SchedulerRunHistoryRecord>) => {
    const at = `2026-12-26T12:0${minute}:00.000Z`;
    return store.appendRunHistory({
      attempt: 1, checkpointSummary: null, completedAt: at, connectorId: SEMANTIC_CONNECTOR, connectorInstanceId: DETAIL_RUNS_ID,
      knownGaps: [], recordsEmitted: 0, runId: null, source: { id: SEMANTIC_CONNECTOR, kind: "connector" }, startedAt: at, ...over,
    });
  };
  await append(1, { runId: "reading-1", status: "failed" });
  await append(2, { runId: "reading-2", status: "failed" });
  await append(3, { recoveryOnly: true, runId: "details-1", status: "succeeded" });
  await append(4, { error: "controller_run_now_failed: refused", recoveryOnly: true, status: "failed" });
  assert.deepEqual((await store.listRunHistory(10, [DETAIL_RUNS_ID])).map((run) => run.runId), ["reading-1", "reading-2"], "what the back-off counts after a restart");
  assert.deepEqual(
    (await store.listRunHistory(500)).filter((run) => run.connectorInstanceId === DETAIL_RUNS_ID).map((run) => run.runId),
    ["reading-1", "reading-2"],
    "what the last sync of a source is read from"
  );
  assert.deepEqual(
    (await store.listScheduledFailureStreaks!([DETAIL_RUNS_ID])).map((row) => [row.failures, row.latestRunId]),
    [[2, "reading-2"]],
    "details that arrive do not hide that reading fails, and details that fail do not add to it"
  );
}

test("runs for left-over details neither clear nor lengthen a failure streak, also when they failed before they began", async () => {
  await withFreshStore((store) => assertDetailRunsSayNothingAboutReading(store));
});

test("PostgreSQL: runs for left-over details neither clear nor lengthen a failure streak", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(POSTGRES_URL);
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = $1", [DETAIL_RUNS_ID]);
    await assertDetailRunsSayNothingAboutReading(createPostgresSchedulerStore());
  } finally {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = $1", [DETAIL_RUNS_ID]);
    await closePostgresStorage();
  }
});

test("a failure streak starts with its earliest-completing failure, never before the success it follows", async () => {
  await withFreshStore(async (store) => {
    const insert = getDb().prepare("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES (?, ?, ?, '{}', ?, ?, ?, 1)");
    for (const [id, { rows }] of Object.entries(OVERLAPPING_STREAKS)) {
      for (const [run, status, started, completed] of rows) insert.run(id, SEMANTIC_CONNECTOR, `${id}-${run}`, status, started, completed);
    }
    const rows = await (store as SchedulerStore & { listScheduledFailureStreaks(ids: string[]): Promise<Array<{ connectionId: string; failures: number; since: string | null; latestRunId: string | null }>> }).listScheduledFailureStreaks(Object.keys(OVERLAPPING_STREAKS));
    assert.deepEqual(
      Object.fromEntries(rows.map((row) => [row.connectionId, { failures: row.failures, since: row.since, latestRunId: row.latestRunId }])),
      Object.fromEntries(Object.entries(OVERLAPPING_STREAKS).map(([id, { expected }]) => [id, { ...expected, latestRunId: `${id}-${expected.latestRunId}` }]))
    );
  });
});

test("PostgreSQL failure streak starts with its earliest-completing failure, never before the success it follows", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(POSTGRES_URL);
  const ids = Object.keys(OVERLAPPING_STREAKS).map((key) => `cin_overlap_${key}`);
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])", [ids]);
    for (const [key, { rows }] of Object.entries(OVERLAPPING_STREAKS)) {
      for (const [run, status, started, completed] of rows) {
        // biome-ignore lint/performance/noAwaitInLoops: ordered inserts keep ids in fixture order.
        await postgresQuery("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES ($1, $2, $3, '{}', $4, $5, $6, true)", [`cin_overlap_${key}`, SEMANTIC_CONNECTOR, `${key}-${run}`, status, started, completed]);
      }
    }
    const read = createPostgresSchedulerStore().listScheduledFailureStreaks;
    assert.ok(read);
    assert.deepEqual(
      Object.fromEntries((await read(ids)).map((row) => [row.connectionId, { failures: row.failures, since: row.since, latestRunId: row.latestRunId }])),
      Object.fromEntries(Object.entries(OVERLAPPING_STREAKS).map(([key, { expected }]) => [`cin_overlap_${key}`, { ...expected, latestRunId: `${key}-${expected.latestRunId}` }]))
    );
  } finally {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])", [ids]);
    await closePostgresStorage();
  }
});

test("PostgreSQL scheduled failure streak ignores manual runs and resets on success", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(POSTGRES_URL);
  const ids = ["cin_streak_reset", "cin_streak_three", "cin_streak_manual", "cin_streak_idle"];
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])", [ids]);
    const add = async (id: string, n: number, status: string, scheduled = true) => {
      const at = `2026-11-24T12:00:0${n}.000Z`;
      await postgresQuery("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES ($1, $2, $3, '{}', $4, $5, $5, $6)", [id, SEMANTIC_CONNECTOR, `${id}-${n}`, status, at, scheduled]);
    };
    await add(ids[0]!, 1, "failed"); await add(ids[0]!, 2, "failed"); await add(ids[0]!, 3, "succeeded"); await add(ids[0]!, 4, "failed");
    await add(ids[1]!, 1, "failed"); await add(ids[1]!, 2, "failed"); await add(ids[1]!, 3, "failed");
    await add(ids[2]!, 1, "failed"); await add(ids[2]!, 2, "failed", false); await add(ids[2]!, 3, "succeeded", false); await add(ids[2]!, 4, "failed");
    await postgresQuery("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES ($1, $2, $3, '{}', 'succeeded', '2026-10-24T12:00:00.000Z', '2026-10-24T12:00:00.000Z', true)", [ids[3]!, SEMANTIC_CONNECTOR, `${ids[3]}-0`]);
    await add(ids[3]!, 1, "failed"); await add(ids[3]!, 2, "failed");
    const read = createPostgresSchedulerStore().listScheduledFailureStreaks;
    assert.ok(read);
    const rows = await read(ids);
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.connectionId, row.failures])), { cin_streak_reset: 1, cin_streak_three: 3, cin_streak_manual: 2, cin_streak_idle: 2 });
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.connectionId, row.since])), {
      cin_streak_reset: "2026-11-24T12:00:04.000Z", cin_streak_three: "2026-11-24T12:00:01.000Z", cin_streak_manual: "2026-11-24T12:00:01.000Z", cin_streak_idle: "2026-11-24T12:00:01.000Z",
    });
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.connectionId, row.latestRunId])), { cin_streak_reset: "cin_streak_reset-4", cin_streak_three: "cin_streak_three-3", cin_streak_manual: "cin_streak_manual-4", cin_streak_idle: "cin_streak_idle-2" });
  } finally {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])", [ids]);
    await closePostgresStorage();
  }
});

test("PostgreSQL scheduled failure streak counts an undated failure as newer than a dated success", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  assert.ok(POSTGRES_URL);
  const id = "cin_streak_undated";
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = $1", [id]);
    await postgresQuery("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES ($1, $2, $3, '{}', 'succeeded', '2026-11-24T12:00:01.000Z', '2026-11-24T12:00:01.000Z', true)", [id, SEMANTIC_CONNECTOR, `${id}-1`]);
    await postgresQuery("INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES ($1, $2, $3, '{}', 'failed', '2026-11-24T12:00:02.000Z', NULL, true)", [id, SEMANTIC_CONNECTOR, `${id}-2`]);
    const read = createPostgresSchedulerStore().listScheduledFailureStreaks;
    assert.ok(read);
    assert.deepEqual(await read([id]), [{ connectionId: id, failures: 1, since: "2026-11-24T12:00:02.000Z", latestRunId: `${id}-2` }]);
  } finally {
    await postgresQuery("DELETE FROM run_history WHERE connector_instance_id = $1", [id]);
    await closePostgresStorage();
  }
});

// The three "newest run" reads and the failure streak used to rank every row of every listed connection, so they
// slowed as history grew. These reference queries are those reads as they were; the index-probe versions must give
// the same answer for every mix of status, provenance, ties and undated rows.
const REFERENCE_NEWEST = (filter: string) => `SELECT connector_instance_id, run_id FROM (
  SELECT history.connector_instance_id, history.run_id, ROW_NUMBER() OVER (
    PARTITION BY history.connector_instance_id ORDER BY COALESCE(history.completed_at, history.started_at) DESC, history.id DESC) AS row_rank
  FROM unnest($1::text[]) AS input(connector_instance_id)
  JOIN run_history AS history USING (connector_instance_id)
  WHERE ${filter}) ranked WHERE row_rank = 1`;
const REFERENCE_STREAKS = `WITH ranked AS (
  SELECT connector_instance_id, status, SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) OVER (PARTITION BY connector_instance_id ORDER BY completed_at DESC, id DESC ROWS UNBOUNDED PRECEDING) AS successes
  FROM run_history WHERE connector_instance_id = ANY($1::text[]) AND scheduler_managed AND status <> 'running'
) SELECT connector_instance_id, COUNT(*) AS failures FROM ranked WHERE successes = 0 AND status = 'failed' GROUP BY connector_instance_id`;

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

test("PostgreSQL newest-run reads and failure streaks keep their answers while reading by index", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(POSTGRES_URL, "Postgres URL is configured when this test runs");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  const ids = Array.from({ length: 8 }, (_, index) => `cin_newest_eq_${index}`);
  const cleanup = () => postgresQuery("DELETE FROM run_history WHERE connector_instance_id = ANY($1::text[])", [ids]);
  try {
    const store = createPostgresSchedulerStore();
    const statuses = ["succeeded", "failed", "running", "cancelled", "skipped"];
    // Seeds 1-12 run before the indexes exist (an upgraded database during its first minutes); seeds 13-24 run
    // after the background build, so both the slow and the indexed read are compared with the reference.
    for (let seed = 1; seed <= 24; seed += 1) {
      if (seed === 1) {
        await postgresQuery("DROP INDEX IF EXISTS idx_pg_run_history_instance_latest");
        await postgresQuery("DROP INDEX IF EXISTS idx_pg_run_history_instance_completed");
      }
      if (seed === 13) {
        await runPostgresRunHistoryIndexMaintenance();
      }
      // biome-ignore lint/performance/noAwaitInLoops: each seed rebuilds the same fixed instances.
      await cleanup();
      const random = seededRandom(seed);
      for (const id of ids) {
        // A few connections get no rows, a few only failures, so "none" and "no success yet" are covered.
        const count = id.endsWith("0") ? 0 : Math.floor(random() * 30);
        for (let row = 0; row < count; row += 1) {
          const status = id.endsWith("1") ? "failed" : statuses[Math.floor(random() * statuses.length)];
          const minute = Math.floor(random() * 12);
          const at = `2026-11-24T12:${String(minute).padStart(2, "0")}:00.000Z`;
          const undated = status === "running" || random() < 0.15;
          // biome-ignore lint/performance/noAwaitInLoops: ordered inserts give ties a stable id order.
          await postgresQuery(
            "INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES ($1, 'connector-eq', $2, '{}'::jsonb, $3, $4, $5, $6)",
            [id, `${id}-${row}`, status, at, undated ? null : at, random() < 0.7]
          );
        }
      }
      const idsOf = async (sql: string, params: unknown[]) =>
        Object.fromEntries((await postgresQuery(sql, params)).rows.map((r) => [r.connector_instance_id, String(r.run_id)]));
      for (const [status, filter] of [[null, "($2::text IS NULL OR history.status = $2)"], ["succeeded", "($2::text IS NULL OR history.status = $2)"], ["failed", "($2::text IS NULL OR history.status = $2)"]] as const) {
        const expected = await idsOf(REFERENCE_NEWEST(filter), [ids, status]);
        const actual = Object.fromEntries((await store.listLatestRunHistoryForProductByConnectionIds!(ids, status)).map((r) => [r.connectorInstanceId, r.runId]));
        assert.deepEqual(actual, expected, `seed ${seed}: newest ${status ?? "any"} run per connection`);
      }
      assert.deepEqual(
        Object.fromEntries((await store.listLatestSettledRunHistoryForProductByConnectionIds!(ids)).map((r) => [r.connectorInstanceId, r.runId])),
        await idsOf(REFERENCE_NEWEST("history.status <> 'running'"), [ids]),
        `seed ${seed}: newest settled run per connection`
      );
      const expectedStreaks = Object.fromEntries((await postgresQuery(REFERENCE_STREAKS, [ids])).rows.map((r) => [r.connector_instance_id, Number(r.failures)]));
      const actualStreaks = Object.fromEntries((await store.listScheduledFailureStreaks!(ids)).map((r) => [r.connectionId, r.failures]));
      assert.deepEqual(actualStreaks, expectedStreaks, `seed ${seed}: scheduled failure streaks`);
    }

    // With sequential scans off, the planner can only read history through the new indexes.
    const client = await getPostgresPool().connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const plan = (await client.query(`EXPLAIN ${newestRunHistoryPerConnectionSql("AND status <> 'running'")}`, [ids])).rows
        .map((row) => String(row["QUERY PLAN"]))
        .join("\n");
      assert.match(plan, /idx_pg_run_history_instance_latest/, "the newest-run read probes its index per connection");
      assert.doesNotMatch(plan, /Seq Scan on run_history/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  } finally {
    await cleanup();
    await closePostgresStorage();
  }
});

test("PostgreSQL server pools turn off JIT when a connection opens", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(POSTGRES_URL);
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    const pools = [getPostgresPool(), getPostgresBulkPool(), getPostgresLockPool()];
    const settings = await Promise.all(pools.map((pool) => pool.query("SHOW jit")));
    assert.deepEqual(settings.map((result) => result.rows[0]?.jit), ["off", "off", "off"]);
  } finally {
    await closePostgresStorage();
  }
});

test("PostgreSQL statement without JIT turns JIT off for that statement only", {
  skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  assert.ok(POSTGRES_URL, "Postgres URL is configured when this test runs");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    // Override the pool default so this test can detect a leaked SET.
    await postgresQuery("SET jit = on");
    const during = await postgresQueryWithoutJit("SELECT current_setting('jit') AS jit");
    assert.equal(during.rows[0]?.jit, "off");
    const after = await postgresQuery("SHOW jit");
    assert.equal(after.rows[0]?.jit, "on");
  } finally {
    await closePostgresStorage();
  }
});
