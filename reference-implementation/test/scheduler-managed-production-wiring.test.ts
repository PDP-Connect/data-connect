// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The managed-run adapter production builds, under stop and disable.
//
// `startServer` builds its scheduler with `createReferenceSchedulerManager`
// (server/index.ts), and that manager carries its own copy of the adapter that
// routes a scheduled managed run through `controller.runNow`; the factory's copy
// (`createRunManagedConnectorViaController`) is tested in
// scheduler-stop-epoch-attempts.test.ts. Both feed the same executor path, so
// both must leave the same trace: nothing, when the controller ends without
// having started a run and the dispatch was invalidated while it was pending.
//
// The production manager runs over a real in-memory store. The controller is a
// stub whose `runNow` is the pending call; the logger hook counts the records the
// scheduler completes ("scheduled connector run completed"), and the last-run
// table is read back for the cadence stamp.

import assert from "node:assert/strict";
import test from "node:test";

import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import { emitSpineEvent } from "../lib/spine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { createReferenceSchedulerManager } from "../server/index.ts";
import { createSqliteConnectorDetailGapStore } from "../server/stores/connector-detail-gap-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { getDefaultSchedulerStore } from "../server/stores/scheduler-store.ts";
import {
  admit,
  CONNECTOR_ID,
  deferred,
  drain,
  eventOrQuiet,
  HANG_GUARD,
  INSTANCE_ID,
  OWNER,
} from "./helpers/scheduler-stop-harness.ts";
import { seedBackgroundSafeConnection, seedEnabledSchedule } from "./helpers/seed-enabled-schedule.ts";

const noop = (): void => undefined;

interface Scenario {
  /** How the pending `controller.runNow` ends. */
  readonly ending: "rejection" | "surface_failed";
  readonly how: "disable" | "none" | "stop";
}

async function runScenario(t: import("node:test").TestContext, { ending, how }: Scenario) {
  initDb(":memory:");
  seedBackgroundSafeConnection(CONNECTOR_ID, INSTANCE_ID, OWNER);
  const store = getDefaultSchedulerStore();
  await seedEnabledSchedule(store, CONNECTOR_ID, INSTANCE_ID);

  const runNowEntered = deferred<void>();
  const runNowGate = deferred<void>();
  const completed = deferred<void>();
  const statuses: string[] = [];
  const logger = {
    debug: noop,
    error: noop,
    info: (fields: { status?: string }, message?: string) => {
      if (message === "scheduled connector run completed") {
        statuses.push(String(fields.status));
        completed.resolve();
      }
    },
    warn: noop,
  };
  const manager = createReferenceSchedulerManager({
    connectorPathResolver: () => "/nonexistent/connector.mjs",
    controller: {
      awaitRun: () => Promise.resolve("succeeded"),
      browserSurfaceLeaseManager: { isManagedConnector: () => true },
      getActiveRun: () => null,
      issueRuntimeOwnerToken: () => Promise.resolve("owner-token"),
      runNow: async () => {
        runNowEntered.resolve();
        await runNowGate.promise;
        if (ending === "rejection") {
          throw new Error("surface acquisition failed");
        }
        return { run_id: "run_surface", status: "surface_failed", trace_id: "trace" };
      },
    } as never,
    logger: logger as never,
    ownerSubjectId: OWNER,
    runtimeContext: {
      referenceBaseUrl: null,
      rsUrl: "http://localhost.invalid",
      selfCallReferenceBaseUrl: null,
      selfCallRsUrl: "http://localhost.invalid",
    },
    schedulerStore: store,
    webPushConfig: {
      enabled: false,
      privateKey: null,
      publicKey: null,
      subject: "mailto:test@example.invalid",
      unavailableCause: "not_configured",
      unavailableReason: "not used by this test",
    },
    webPushSubscriptionStore: { listActiveRaw: () => [] } as never,
  });
  t.after(() => {
    manager.stop();
    closeDb();
  });

  await manager.start();
  await runNowEntered.promise;
  if (how === "stop") {
    manager.stop();
  } else if (how === "disable") {
    store.setScheduleEnabled(INSTANCE_ID, false, new Date().toISOString());
  }
  runNowGate.resolve();
  await eventOrQuiet(completed.promise);
  await drain();
  const stamped = (await store.listLastRunTimes()).length;
  return { stamped, statuses };
}

for (const ending of ["surface_failed", "rejection"] as const) {
  test(`production managed adapter: a controller.runNow ending in ${ending === "rejection" ? "a rejection" : "surface_failed"} is recorded while the dispatch is valid`, HANG_GUARD, async (t) => {
    const { stamped, statuses } = await runScenario(t, { ending, how: "none" });
    // Both are failures to start the run: recorded as failed, and the cadence advances.
    assert.deepEqual({ stamped, statuses }, { stamped: 1, statuses: ["failed"] });
  });

  for (const how of ["stop", "disable"] as const) {
    test(`production managed adapter: a controller.runNow ending in ${ending === "rejection" ? "a rejection" : "surface_failed"} after ${how === "stop" ? "stop()" : "a disable"} records nothing and does not advance the cadence`, HANG_GUARD, async (t) => {
      const { stamped, statuses } = await runScenario(t, { ending, how });
      assert.deepEqual({ records: statuses, stamped }, { records: [], stamped: 0 });
    });
  }
}

// The same production manager over the REAL controller. `controller.runNow`
// awaits several preparation steps (admission, manifest and install checks,
// static-secret credentials, sync state) before its first side effect, the
// active-run row, and awaits that write before the connector launch. A fixture
// holds one of those awaits open: the credential read, or the active-run write.
// Stopping the scheduler or disabling the schedule meanwhile must leave no
// launch, no run record, no active run, no last-run stamp and no completion
// notification. A valid control run still launches exactly once.

type HeldStep = "credentials" | "active-run row";

async function runRealControllerScenario(
  t: import("node:test").TestContext,
  how: "disable" | "none" | "stop",
  held: HeldStep = "credentials",
  failure?: Readonly<Record<string, unknown>>
) {
  initDb(":memory:");
  __resetControllerInteractionStateForTests();
  // The adapter reads the terminal event back as this person.
  await createPeopleStore().adoptInstallOwner(OWNER);
  seedBackgroundSafeConnection(CONNECTOR_ID, INSTANCE_ID, OWNER);
  const store = getDefaultSchedulerStore();
  await seedEnabledSchedule(store, CONNECTOR_ID, INSTANCE_ID);

  const preparationEntered = deferred<void>();
  const preparationGate = deferred<void>();
  const completed = deferred<void>();
  const statuses: string[] = [];
  const launches: string[] = [];
  let activeRunWrites = 0;
  // As the runtime ends a run somebody stopped: `run.cancelled`, with the reason under `reason`.
  const stopped = ["owner_cancelled", "owner_cancel_forced", "system_cancelled"].includes(String(failure?.reason));
  const ended = stopped ? "cancelled" : failure ? "failed" : "succeeded";
  const realController = createController({
    admitRunConnection: admit,
    connectorPathResolver: () => "/nonexistent/connector.mjs",
    logger: { error: noop, warn: noop },
    ownerSubjectId: OWNER,
    resolveStaticSecretRunEnv: async () => {
      if (held === "credentials") {
        preparationEntered.resolve();
        await preparationGate.promise;
      }
      return null;
    },
    // Stands in for the connector runtime: counts the launch and, like a real
    // successful run, emits the terminal event the adapter reads back.
    runConnectorImpl: async (options) => {
      const runId = String(options.runId);
      launches.push(runId);
      await emitSpineEvent({
        actor_id: CONNECTOR_ID,
        actor_type: "runtime",
        data: { connector_instance_id: INSTANCE_ID, records_emitted: 0, ...failure },
        event_type: stopped ? "run.cancelled" : failure ? "run.failed" : "run.completed",
        object_id: runId,
        object_type: "run",
        run_id: runId,
        status: ended,
      });
      return { records_emitted: 0, status: ended };
    },
    schedulerStore: {
      ...store,
      upsertActiveRun: async (record) => {
        activeRunWrites += 1;
        if (held === "active-run row") {
          preparationEntered.resolve();
          await preparationGate.promise;
        }
        return store.upsertActiveRun(record);
      },
    },
  });
  // Production routes a scheduled run through `controller.runNow` when the
  // connector is browser-managed; claim that here so the real `runNow` runs.
  // The manager mints the schedule's owner token before any dispatch, which
  // needs a registered runtime client this database does not have.
  const controller = {
    ...realController,
    browserSurfaceLeaseManager: { isManagedConnector: () => true },
    issueRuntimeOwnerToken: () => Promise.resolve("owner-token"),
  };
  const logger = {
    debug: noop,
    error: noop,
    info: (fields: { status?: string }, message?: string) => {
      if (message === "scheduled connector run completed") {
        statuses.push(String(fields.status));
        completed.resolve();
      }
    },
    warn: noop,
  };
  const manager = createReferenceSchedulerManager({
    connectorPathResolver: () => "/nonexistent/connector.mjs",
    controller: controller as never,
    logger: logger as never,
    ownerSubjectId: OWNER,
    runtimeContext: {
      referenceBaseUrl: null,
      rsUrl: "http://localhost.invalid",
      selfCallReferenceBaseUrl: null,
      selfCallRsUrl: "http://localhost.invalid",
    },
    schedulerStore: store,
    webPushConfig: {
      enabled: false,
      privateKey: null,
      publicKey: null,
      subject: "mailto:test@example.invalid",
      unavailableCause: "not_configured",
      unavailableReason: "not used by this test",
    },
    webPushSubscriptionStore: { listActiveRaw: () => [] } as never,
  });
  t.after(async () => {
    manager.stop();
    await realController.drainActiveRuns(1000);
    __resetControllerInteractionStateForTests();
    closeDb();
  });

  await manager.start();
  await preparationEntered.promise;
  if (how === "stop") {
    manager.stop();
  } else if (how === "disable") {
    store.setScheduleEnabled(INSTANCE_ID, false, new Date().toISOString());
  }
  preparationGate.resolve();
  await (how === "none" ? completed.promise : eventOrQuiet(completed.promise));
  await realController.drainActiveRuns(1000);
  await drain();
  const history = await store.listRunHistory(10);
  return {
    activeRunWrites,
    activeRuns: (await store.listActiveRuns()).length,
    connectorErrors: history.map((record) => record.connectorError ?? null),
    history: history.length,
    launches: launches.length,
    stamped: (await store.listLastRunTimes()).length,
    statuses,
    ...(stopped ? { terminalReasons: history.map((record) => record.terminalReason) } : {}),
  };
}

test("real controller: a valid scheduled managed run launches exactly once and advances the cadence", HANG_GUARD, async (t) => {
  const outcome = await runRealControllerScenario(t, "none");
  assert.deepEqual(outcome, {
    activeRunWrites: 1,
    activeRuns: 0,
    connectorErrors: [null],
    history: 1,
    launches: 1,
    stamped: 1,
    statuses: ["succeeded"],
  });
});

test("real controller: a scheduled managed run keeps the connector's hints that ask for the person, and no other, in the stored failure", HANG_GUARD, async (t) => {
  const message = "Sign in to Example again.";
  for (const [hint, kept] of [["refresh_credentials", { recovery_hint: "refresh_credentials" }], ["manual_action_required", { recovery_hint: "manual_action_required" }], ["retry_by_runtime", {}]] as const) {
    await t.test(hint, async (sub) => {
      const outcome = await runRealControllerScenario(sub, "none", "credentials", {
        connector_error_message: message,
        connector_error_recovery_hint: hint,
        connector_error_retryable: false,
        reason: "connector_reported_failed",
      });
      assert.deepEqual(outcome.statuses, ["failed"]);
      assert.deepEqual(outcome.connectorErrors, [{ message, retryable: false, ...kept }]);
    });
  }
});

for (const reason of ["owner_cancelled", "owner_cancel_forced", "system_cancelled"]) {
  test(`real controller: a scheduled managed run ended by ${reason} is not started again and is stored as stopped`, HANG_GUARD, async (t) => {
    const outcome = await runRealControllerScenario(t, "none", "credentials", { reason });
    assert.deepEqual([outcome.launches, outcome.statuses, outcome.history], [1, ["cancelled"], 1]);
    assert.deepEqual(outcome.terminalReasons, [reason]);
  });
}

for (const held of ["credentials", "active-run row"] as const) {
  for (const how of ["stop", "disable"] as const) {
    test(`real controller: ${how === "stop" ? "stop()" : "a disable"} while runNow awaits the ${held} leaves no launch and no trace`, HANG_GUARD, async (t) => {
      const outcome = await runRealControllerScenario(t, how, held);
      assert.deepEqual(outcome, {
        // The one admission comes just before the launch, so the active-run row was
        // written and is cleared again when admission refuses.
        activeRunWrites: 1,
        activeRuns: 0,
        connectorErrors: [],
        history: 0,
        launches: 0,
        stamped: 0,
        statuses: [],
      });
    });
  }
}

// Which run the production scheduler starts for a source on a six-hour schedule that has a detail left behind, over
// the stored runs and details themselves (runtime/recovery-due.ts has the rule, sync-every-slot.test.ts a whole week).
for (const [what, lastReadHoursAgo, detailRunTouched, expected] of [
  ["a due slot reads the source although a detail waits", 7, null, false],
  ["between two slots the waiting detail gets its turn", 2, null, true],
  ["a detail of a kind the last such run did not touch starts nothing", 2, [], null],
  ["a detail of a kind that run did touch gets another turn", 2, ["items"], true],
] as const) {
  test(`production scheduler: ${what}`, HANG_GUARD, async (t) => {
    initDb(":memory:");
    await createPeopleStore().adoptInstallOwner(OWNER);
    seedBackgroundSafeConnection(CONNECTOR_ID, INSTANCE_ID, OWNER);
    const store = getDefaultSchedulerStore();
    await seedEnabledSchedule(store, CONNECTOR_ID, INSTANCE_ID);
    await store.updateSchedule(INSTANCE_ID, { enabled: true, interval_seconds: 6 * 3600, jitter_seconds: 0, updated_at: new Date().toISOString() });
    await createSqliteConnectorDetailGapStore().upsertPendingGap({
      connectorId: CONNECTOR_ID,
      connectorInstanceId: INSTANCE_ID,
      detailLocator: { id: "left", kind: "item" },
      grantId: "grant_1",
      reason: "temporary_unavailable",
      recordKey: "left",
      stream: "items",
    });
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    getDb().prepare("UPDATE connector_detail_gaps SET created_at = ?, updated_at = ?").run(hoursAgo(1000), hoursAgo(1000));
    const add = (runId: string, at: string, facts: object) =>
      getDb()
        .prepare(
          "INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, facts_json, scheduler_managed) VALUES (?, ?, ?, '{}', 'succeeded', ?, ?, ?, 1)"
        )
        .run(INSTANCE_ID, CONNECTOR_ID, runId, at, at, JSON.stringify(facts));
    const readAt = hoursAgo(lastReadHoursAgo);
    add("run_read", readAt, {});
    await store.upsertLastRunTime(INSTANCE_ID, Date.parse(readAt), readAt, CONNECTOR_ID);
    if (detailRunTouched) {
      add("run_details", hoursAgo(1), { recovery_only: true, recovery_streams: detailRunTouched });
    }

    const started = deferred<void>();
    const modes: unknown[] = [];
    const manager = createReferenceSchedulerManager({
      connectorPathResolver: () => "/nonexistent/connector.mjs",
      controller: {
        awaitRun: () => Promise.resolve("succeeded"),
        browserSurfaceLeaseManager: { isManagedConnector: () => true },
        getActiveRun: () => null,
        issueRuntimeOwnerToken: () => Promise.resolve("owner-token"),
        runNow: (_connectorId: string, options: { recoveryOnly?: boolean }) => {
          modes.push(options.recoveryOnly === true);
          started.resolve();
          return Promise.reject(new Error("this test only looks at what is started"));
        },
      } as never,
      logger: { debug: noop, error: noop, info: noop, warn: noop } as never,
      ownerSubjectId: OWNER,
      runtimeContext: {
        referenceBaseUrl: null,
        rsUrl: "http://localhost.invalid",
        selfCallReferenceBaseUrl: null,
        selfCallRsUrl: "http://localhost.invalid",
      },
      schedulerStore: store,
      webPushConfig: {
        enabled: false,
        privateKey: null,
        publicKey: null,
        subject: "mailto:test@example.invalid",
        unavailableCause: "not_configured",
        unavailableReason: "not used by this test",
      },
      webPushSubscriptionStore: { listActiveRaw: () => [] } as never,
    });
    t.after(() => {
      manager.stop();
      closeDb();
    });
    await manager.start();
    // The same wait in every case, so that "starts nothing" is not a wait that was too short.
    await eventOrQuiet(started.promise);
    assert.deepEqual(modes.slice(0, 1), expected === null ? [] : [expected]);
    const [stamp] = await store.listLastRunTimes();
    assert.equal(stamp?.last_run_time_ms === Date.parse(readAt), expected !== false, "only a run that reads moves the next slot");
  });
}
