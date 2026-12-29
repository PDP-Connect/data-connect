// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Schedule-projection tests for the cross-run source-pressure cooldown
// (`add-schedule-source-pressure-cooldown`).
//
// These prove the dashboard-facing honesty requirement: while a connection
// carries pending source-pressure detail gaps, `getSchedule().scheduler_backoff`
// must surface `cooling_off` with a deferred `next_run_at` rather than leaving
// the connection bare green. They drive the controller's `getSchedule`
// projection with an in-memory scheduler store + a fake detail-gap store, so no
// RS/db/connector spawn is involved.

import assert from "node:assert/strict";
import { systemScope, type SystemScope } from "../server/person-scope.ts";
import test, { type TestContext } from "node:test";
import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import type {
  ActiveRunRecord,
  ScheduleRecord,
  SchedulerLastRunTimeRecord,
  SchedulerStore,
} from "../server/stores/scheduler-store.ts";
import { createSqliteSchedulerStore } from "../server/stores/scheduler-store.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/cooldown-projection-test";
const INSTANCE_ID = "cin_cooldown_projection";

interface PendingDetailGapRowFixture {
  readonly attempt_count?: number | null;
  readonly connector_id?: string | null;
  readonly connector_instance_id?: string | null;
  readonly next_attempt_after?: string | null;
  readonly reason?: string | null;
  readonly stream?: string | null;
}

interface DetailGapReadStoreFixture {
  listPendingGapsForConnector: (connectorId: string) => readonly PendingDetailGapRowFixture[];
}

function createSchedulerStore(): SchedulerStore {
  const schedules = new Map<string, ScheduleRecord>();
  const activeRuns = new Map<string, ActiveRunRecord>();
  const history: Parameters<SchedulerStore["appendRunHistory"]>[0][] = [];
  const lastRunTimes = new Map<string, SchedulerLastRunTimeRecord>();
  return {
    appendRunHistory: (record) => {
      history.push(record);
    },
    createSchedule: (record) => {
      const key = record.connector_instance_id ?? record.connector_id;
      schedules.set(key, {
        connector_id: record.connector_id,
        connector_instance_id: key,
        created_at: record.created_at,
        enabled: record.enabled,
        generation: "",
        interval_seconds: record.interval_seconds,
        jitter_seconds: record.jitter_seconds,
        updated_at: record.updated_at,
      });
    },
    deleteActiveRun: (connectorInstanceId, runId) => {
      if (activeRuns.get(connectorInstanceId)?.run_id === runId) {
        activeRuns.delete(connectorInstanceId);
      }
    },
    deleteSchedule: (connectorInstanceId) => {
      schedules.delete(connectorInstanceId);
    },
    getActiveRun: (connectorInstanceId) => activeRuns.get(connectorInstanceId) ?? null,
    getLatestRunHistoryForConnection: () => null,
    getSchedule: (connectorInstanceId) => schedules.get(connectorInstanceId) ?? null,
    listActiveRuns: () => [...activeRuns.values()],
    listLastRunTimes: () => [...lastRunTimes.values()],
    listRunHistory: () => history,
    listSchedules: () => [...schedules.values()],
    setScheduleEnabled: (connectorInstanceId, enabled, updatedAt) => {
      const existing = schedules.get(connectorInstanceId);
      if (existing) {
        schedules.set(connectorInstanceId, { ...existing, enabled, updated_at: updatedAt });
      }
    },
    updateSchedule: (connectorInstanceId, patch) => {
      const existing = schedules.get(connectorInstanceId);
      if (existing) {
        schedules.set(connectorInstanceId, { ...existing, ...patch });
      }
    },
    upsertActiveRun: (record) => {
      activeRuns.set(record.connector_instance_id ?? record.connector_id, record);
      return true;
    },
    upsertLastRunTime: (connectorInstanceId, lastRunTimeMs, updatedAt, connectorId = connectorInstanceId) => {
      lastRunTimes.set(connectorInstanceId, {
        connector_id: connectorId,
        connector_instance_id: connectorInstanceId,
        last_run_time_ms: lastRunTimeMs,
        updated_at: updatedAt,
      });
    },
  };
}

// A fake detail-gap store returning whatever pending gaps the test supplies for
// the connector type. The controller only calls `listPendingGapsForConnector`.
function fakeDetailGapStore(
  gapsByConnectorId: Map<string, readonly PendingDetailGapRowFixture[]>
): DetailGapReadStoreFixture {
  return {
    listPendingGapsForConnector: (connectorId) => gapsByConnectorId.get(connectorId) ?? [],
  };
}

function pressureGapRow(overrides: Partial<PendingDetailGapRowFixture> = {}): PendingDetailGapRowFixture {
  return {
    attempt_count: 0,
    connector_instance_id: INSTANCE_ID,
    next_attempt_after: null,
    reason: "upstream_pressure",
    stream: "messages",
    ...overrides,
  };
}

async function buildScheduledController(
  t: TestContext,
  { gaps = [], lastRunOffsetMs = 0, schedulerStore = createSchedulerStore(), dailySlotScope }: { gaps?: readonly PendingDetailGapRowFixture[]; lastRunOffsetMs?: number; schedulerStore?: SchedulerStore; dailySlotScope?: SystemScope } = {}
) {
  closeDb();
  initDb(makeTemporaryDbPath("pdpp-cooldown-proj-"));
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
  });

  const gapsByConnectorId = new Map([[CONNECTOR_ID, gaps]]);
  const controller = createController({
    connectorPathResolver: () => "/tmp/connector.js",
    detailGapStore: fakeDetailGapStore(gapsByConnectorId),
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: () => Promise.resolve({ records_emitted: 0, status: "succeeded" }),
    schedulerStore,
    ...(dailySlotScope ? { dailySlotScope } : {}),
  });

  await controller.upsertSchedule(CONNECTOR_ID, { interval_seconds: 3600 }, { connectorInstanceId: INSTANCE_ID });
  // Seed a recent last-run anchor so the projection computes a real next-run /
  // cooldown rather than bailing on a never-run connection.
  schedulerStore.upsertLastRunTime(INSTANCE_ID, Date.now() - lastRunOffsetMs, new Date().toISOString(), CONNECTOR_ID);
  return controller;
}

test("a connection with pending upstream_pressure gaps projects cooling_off with a deferred next_run_at", async (t) => {
  const controller = await buildScheduledController(t, { gaps: [pressureGapRow({ attempt_count: 2 })] });
  const schedule = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });

  assert.ok(schedule, "schedule should project");
  const backoff = schedule.scheduler_backoff;
  assert.ok(backoff, "scheduler_backoff should be present for an enabled eligible schedule");
  assert.equal(
    backoff.recommended_health_state,
    "cooling_off",
    "pending pressure should render cooling_off, not bare green"
  );
  assert.equal(backoff.backoff_applied, true);
  assert.equal(backoff.reason_class, "source_pressure");
  assert.ok(backoff.next_run_at, "a cooling-off connection must advertise its deferred next attempt");
  // The deferred next-run must be later than the last run (cooldown pushed it out).
  assert.ok(Date.parse(backoff.next_run_at) > Date.now(), "next_run_at must be in the future while cooling");
});

test("no pending pressure gaps -> no cooling_off (the connection is not throttled)", async (t) => {
  const controller = await buildScheduledController(t, { gaps: [] });
  const schedule = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });

  assert.ok(schedule);
  const backoff = schedule.scheduler_backoff;
  // No failure streak and no pressure -> backoff is the plain base-interval shape.
  assert.equal(backoff?.recommended_health_state ?? null, null);
  // biome-ignore lint/suspicious/noUnnecessaryConditions: the runtime fixture deliberately exercises an absent or nullable boundary value.
  assert.equal(backoff?.backoff_applied ?? false, false);
});

test("pending pressure gaps after elapsed cooldown project as eligible, not cooling_off", async (t) => {
  const controller = await buildScheduledController(t, {
    gaps: [pressureGapRow({ attempt_count: 1 })],
    lastRunOffsetMs: 3 * 60 * 60 * 1000,
  });
  const schedule = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });

  assert.ok(schedule);
  const backoff = schedule.scheduler_backoff;
  assert.equal(backoff?.recommended_health_state ?? null, null, "due pressure backlog must not render cooling_off");
  // biome-ignore lint/suspicious/noUnnecessaryConditions: the runtime fixture deliberately exercises an absent or nullable boundary value.
  assert.equal(backoff?.backoff_applied ?? false, false, "due pressure backlog must not mark backoff active");
  assert.equal(backoff?.reason_class ?? null, null, "due pressure backlog must not be labeled source_pressure");
});

test("non-pressure detail gaps do not project cooling_off", async (t) => {
  const controller = await buildScheduledController(t, {
    gaps: [pressureGapRow({ reason: "retry_exhausted" }), pressureGapRow({ reason: "temporary_unavailable" })],
  });
  const schedule = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });

  assert.ok(schedule);
  const backoff = schedule.scheduler_backoff;
  assert.equal(
    backoff?.recommended_health_state ?? null,
    null,
    "non-pressure gap reasons must not throttle the schedule"
  );
  // biome-ignore lint/suspicious/noUnnecessaryConditions: the runtime fixture deliberately exercises an absent or nullable boundary value.
  assert.equal(backoff?.backoff_applied ?? false, false);
});

test("cooldown next_run_at grows with pressure persistence", async (t) => {
  const lowController = await buildScheduledController(t, { gaps: [pressureGapRow({ attempt_count: 0 })] });
  const low = await lowController.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });

  const highController = await buildScheduledController(t, { gaps: [pressureGapRow({ attempt_count: 3 })] });
  const high = await highController.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });

  assert.ok(low?.scheduler_backoff?.next_run_at);
  assert.ok(high?.scheduler_backoff?.next_run_at);
  assert.ok(
    Date.parse(high.scheduler_backoff.next_run_at) > Date.parse(low.scheduler_backoff.next_run_at),
    "a more-persistent pressure picture must defer the next attempt further out"
  );
});

// ─── Catch-up honesty: a connection that will not auto-resume must not be ─────
// projected as a cooling-off connection that "resumes at <next>". The console's
// source-pressure copy reads "the scheduler is spacing out automatic attempts;
// the captured progress is retained and it resumes at <next>." That promise is
// only true when the connection actually has an eligible automatic schedule.
// A manual-only / background-unsafe connector (e.g. ChatGPT — browser-scraped
// behind a login wall, large history caught up slowly) has no such schedule, so
// the projection must NOT stamp `cooling_off` + `next_run_at` for it even while
// pending source-pressure gaps exist. These tests pin the two gates that keep
// that promise honest, so a future refactor of `buildSchedulerBackoffApi` or the
// schedule-creation gate cannot silently regress a manual connector into a false
// auto-resume promise.

test("a DISABLED schedule with pending pressure gaps projects no cooling_off (nothing will auto-resume)", async (t) => {
  const controller = await buildScheduledController(t, { gaps: [pressureGapRow({ attempt_count: 2 })] });
  // Same pressure picture as the cooling_off test above, but the operator has
  // paused the schedule. A disabled row never auto-dispatches, so promising a
  // deferred "next attempt" would be a lie.
  await controller.setScheduleEnabled(CONNECTOR_ID, false, { connectorInstanceId: INSTANCE_ID });
  const schedule = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });

  assert.ok(schedule, "schedule should still project while paused");
  assert.equal(schedule.enabled, false);
  assert.equal(
    schedule.scheduler_backoff ?? null,
    null,
    "a paused connection must not advertise a cooling-off auto-resume it will never honor"
  );
});

// A manual/background-unsafe manifest is rejected at schedule creation time —
// the operator can never reach the enabled-eligible state that would project
// `cooling_off` + `next_run_at`. This is the authoritative gate upstream of
// the projection: it keeps the catch-up copy honest by construction.
const MANUAL_CONNECTOR_MANIFEST = {
  capabilities: {
    refresh_policy: {
      background_safe: false,
      interaction_posture: "manual_action_likely",
      rationale: "Synthetic fixture that cannot honestly run on a schedule.",
      recommended_mode: "manual",
    },
  },
  connector_id: "https://registry.pdpp.dev/connectors/chatgpt",
  connector_key: "chatgpt",
  display_name: "Manual catch-up test",
  protocol_version: "0.1.0",
  streams: [
    {
      name: "items",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
      semantics: "append_only",
    },
  ],
  version: "0.1.0",
};

test("a manual / background-unsafe connector cannot enable an automatic schedule (creation-time gate)", async (t) => {
  closeDb();
  initDb(makeTemporaryDbPath("pdpp-cooldown-proj-manual-"));
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
  });

  // Register the manual-policy manifest under the canonical key the controller
  // resolves schedules by (`connector_key`, which `upsertSchedule` derives from
  // the connector_id), so the eligibility gate sees the true
  // `recommended_mode: "manual"` / `background_safe: false` policy.
  const manifest = MANUAL_CONNECTOR_MANIFEST;
  const manifestText = JSON.stringify(manifest);
  assert.equal(
    manifest.capabilities.refresh_policy.recommended_mode,
    "manual",
    "fixture must be a manual-policy connector"
  );
  getDb()
    .prepare("INSERT INTO connectors (connector_id, manifest) VALUES (?, ?)")
    .run(manifest.connector_key, manifestText);

  const schedulerStore = createSchedulerStore();
  const controller = createController({
    connectorPathResolver: () => "/tmp/connector.js",
    detailGapStore: fakeDetailGapStore(new Map()),
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: () => Promise.resolve({ records_emitted: 0, status: "succeeded" }),
    schedulerStore,
  });

  await assert.rejects(
    () =>
      controller.upsertSchedule(
        manifest.connector_id,
        { enabled: true, interval_seconds: 3600 },
        { connectorInstanceId: "cin_manual_catchup" }
      ),
    // biome-ignore lint/performance/useTopLevelRegex: test assertion patterns remain colocated with the assertion they explain.
    /manual runs|background-safe|automatic scheduling is disabled/i,
    "enabling an automatic schedule for a manual / background-unsafe connector must be rejected"
  );

  // And the row must not have been created: no schedule means no cooling-off
  // projection can ever be built for it.
  const schedule = await controller.getSchedule(manifest.connector_id, {
    connectorInstanceId: "cin_manual_catchup",
  });
  assert.equal(schedule ?? null, null, "a rejected automatic schedule must not be persisted");
});

test("a source keeps its last sync and error when newer syncs of other sources fill the server's list", async (t) => {
  closeDb();
  initDb(makeTemporaryDbPath("pdpp-schedule-own-history-"));
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
  });
  const failed = {
    completedAt: "2026-12-01T10:05:00.000Z",
    connectorId: CONNECTOR_ID,
    connectorInstanceId: INSTANCE_ID,
    error: "connector_protocol_violation",
    knownGaps: [],
    recordsEmitted: 0,
    source: { id: CONNECTOR_ID },
    startedAt: "2026-12-01T10:00:00.000Z",
    status: "failed",
  };
  const other = { ...failed, completedAt: "2026-12-02T10:05:00.000Z", connectorInstanceId: "cin_other", status: "succeeded" };
  const schedulerStore: SchedulerStore = {
    ...createSchedulerStore(),
    listRunHistory: ((limit: number, ids?: readonly string[]) =>
      ids ? [failed].filter((run) => ids.includes(run.connectorInstanceId)) : Array.from({ length: limit }, () => other)) as never,
  };
  const controller = createController({
    connectorPathResolver: () => "/tmp/connector.js",
    detailGapStore: fakeDetailGapStore(new Map()),
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: () => Promise.resolve({ records_emitted: 0, status: "succeeded" }),
    schedulerStore,
  });
  await controller.upsertSchedule(CONNECTOR_ID, { interval_seconds: 3600 }, { connectorInstanceId: INSTANCE_ID });
  const [schedule] = await controller.listSchedules();
  assert.equal(schedule?.last_started_at, failed.startedAt);
  assert.equal(schedule?.last_finished_at, failed.completedAt);
  assert.ok(schedule?.last_error_code);
});

test("a sync that only fetched left-over details does not move the next sync a person is shown", async (t) => {
  closeDb();
  initDb(makeTemporaryDbPath("pdpp-schedule-next-slot-"));
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
  });
  const controller = createController({
    connectorPathResolver: () => "/tmp/connector.js",
    detailGapStore: fakeDetailGapStore(new Map()),
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: () => Promise.resolve({ records_emitted: 0, status: "succeeded" }),
    schedulerStore: createSqliteSchedulerStore(),
  });
  await controller.upsertSchedule(CONNECTOR_ID, { interval_seconds: 3600 }, { connectorInstanceId: INSTANCE_ID });
  const readAt = Date.now() - 40 * 60_000;
  const insert = getDb().prepare(
    "INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, facts_json, scheduler_managed) VALUES (?, ?, ?, '{}', 'succeeded', ?, ?, ?, 1)"
  );
  const add = (runId: string, at: number, facts: string) =>
    insert.run(INSTANCE_ID, CONNECTOR_ID, runId, new Date(at).toISOString(), new Date(at).toISOString(), facts);
  add("run_read", readAt, "{}");
  add("run_details", readAt + 20 * 60_000, '{"recovery_only":true}');
  const schedule = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });
  assert.equal(schedule?.next_due_at, new Date(readAt + 60 * 60_000).toISOString());
});


test("ordinary daily slot projection preserves blocked health and shows the next weekly try after seven daily failures", async (t) => {
  const store = createSchedulerStore();
  const now = Date.now();
  const rows: import("../runtime/scheduler-daily-slot.ts").DailySlotHistoryRow[] = [];
  for (let index = 0; index < 7; index++) {
    const completedAt = new Date(now - (7 - index) * 60_000).toISOString();
    const runId = `fixture-daily-${index}`;
    await store.appendRunHistory({
      attempt: 0, checkpointSummary: null, completedAt, connectorId: CONNECTOR_ID,
      connectorInstanceId: INSTANCE_ID, knownGaps: [], recordsEmitted: 0, runId,
      source: { id: CONNECTOR_ID, kind: "connector" }, startedAt: completedAt,
      status: "failed", terminalReason: "connector_reported_failed",
    });
    rows.unshift({ runId, status: "failed", startedAt: completedAt, completedAt,
      triggerKind: "scheduled", ordinaryRead: true, marker: null, recoveryOnly: false });
  }
  const withDaily: SchedulerStore = { ...store, listDailySlotHistory: () => rows };
  const controller = await buildScheduledController(t, { schedulerStore: withDaily, dailySlotScope: systemScope("invented daily projection test") });
  const schedule = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });
  assert.equal(schedule?.scheduler_backoff?.recommended_health_state, "blocked");
  assert.deepEqual(schedule?.scheduler_backoff?.daily_slot, { state: "waiting", interval_seconds: 86400, slots_started: 0 });
  assert.equal(schedule?.scheduler_backoff?.next_run_at, new Date(Date.parse(rows[0]!.completedAt!) + 86_400_000).toISOString());
  assert.equal(schedule?.next_due_at, schedule?.scheduler_backoff?.next_run_at);

  rows[1] = { ...rows[1]!, marker: { count: 7, at: rows[1]!.completedAt!, failureClass: "connector_reported_failed" } };
  const weekly = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });
  assert.deepEqual(weekly?.scheduler_backoff?.daily_slot, { state: "waiting", interval_seconds: 604800, slots_started: 7 });
  assert.equal(weekly?.scheduler_backoff?.next_run_at, new Date(Date.parse(rows[0]!.completedAt!) + 7 * 86_400_000).toISOString());
  assert.equal(weekly?.next_due_at, weekly?.scheduler_backoff?.next_run_at);
  // A successful leftover-details run is not a successful source reading.
  await store.appendRunHistory({
    attempt: 0, checkpointSummary: null, completedAt: new Date(now).toISOString(),
    connectorId: CONNECTOR_ID, connectorInstanceId: INSTANCE_ID, knownGaps: [], recordsEmitted: 1,
    runId: "fictional-recovery", source: { id: CONNECTOR_ID, kind: "connector" },
    startedAt: new Date(now).toISOString(), status: "succeeded", recoveryOnly: true,
  });
  const afterRecovery = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });
  assert.equal(afterRecovery?.scheduler_backoff?.daily_slot?.state, "waiting");
  assert.equal(afterRecovery?.next_due_at, weekly?.next_due_at);

  rows[0] = { ...rows[0]!, completedAt: new Date(now + 400 * 86_400_000).toISOString() };
  const before = Date.now();
  const due = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });
  const dueAt = Date.parse(due?.next_due_at ?? "");
  assert.ok(dueAt >= before && dueAt <= Date.now(), "the page shows the same due time as the scheduler");
  assert.equal(due?.next_due_at, due?.scheduler_backoff?.next_run_at);

  rows[0] = { ...rows[0]!, ordinaryRead: false, marker: null };
  const vetoed = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });
  assert.equal(vetoed?.scheduler_backoff?.daily_slot, undefined);
  assert.equal(vetoed?.scheduler_backoff?.next_run_at, null);
  assert.equal(vetoed?.next_due_at, null);
  await controller.setScheduleEnabled(CONNECTOR_ID, false, { connectorInstanceId: INSTANCE_ID });
  const disabled = await controller.getSchedule(CONNECTOR_ID, { connectorInstanceId: INSTANCE_ID });
  assert.equal(disabled?.scheduler_backoff, null);
});
