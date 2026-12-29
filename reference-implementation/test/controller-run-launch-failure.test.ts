// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the run-now launch-failure honesty fixes added by
 * openspec/changes/surface-run-handle-resolvability:
 *
 *   - the controller's run-now catch path (the "phantom 202" window: a
 *     throw before the runtime's `run.started` emit) records a typed
 *     terminal `run.failed` event with reason `launch_failed`, so a
 *     202-returned run handle always resolves;
 *   - the swallow log includes the run id and trace id;
 *   - post-spawn rejections that already carry a runtime-recorded
 *     terminal event are NOT double-terminated;
 *   - `findActiveRunByRunId` resolves the run while it is in flight and
 *     returns null after the run settles.
 *
 * Uses an injected `runConnectorImpl` (no connector child is spawned),
 * mirroring controller-cancel-run.test.js.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { normalizeBindingDeclarations, planBindingPlacement } from "../runtime/binding-declarations.ts";
import { emitSpineEvent, getRunTerminalEvent, listSpineEventsPage } from "../lib/spine.ts";
import {
  __resetControllerInteractionStateForTests,
  createController,
  type PendingInteractionProjection,
} from "../runtime/controller.ts";
import type { RuntimeRunConnectorResult } from "../runtime/index.ts";
import { createScheduler } from "../runtime/scheduler.ts";
import type { RunRecord } from "../runtime/scheduler-domain-types.ts";
import { resolveRunConnectorOptions } from "../server/connector-run-config.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import {
  createRunManagedConnectorViaController,
  projectManagedRuntimeFailure,
} from "../server/scheduler-manager-factory.ts";
import {
  type ConfigRevision,
  getDefaultConnectorInstanceConfigStore,
} from "../server/stores/connector-instance-config-store.ts";
import { type ActiveRunRecord, createSqliteSchedulerStore, type SchedulerStore } from "../server/stores/scheduler-store.ts";
import { seedBackgroundSafeConnection, seedEnabledSchedule } from "./helpers/seed-enabled-schedule.ts";

const REGEXP_1 = /run_id=run_launch_crash/;
const REGEXP_2 = /executable missing/;
const REGEXP_3 = /executable missing/;

const CONNECTOR_ID = "https://registry.pdpp.dev/connectors/launch-failure-test";
const MANIFEST = {
  connector_id: CONNECTOR_ID,
  name: "Launch Failure Test",
  streams: [],
  version: "1.0.0",
};

const TERMINAL_EVENT_TYPES = new Set(["run.completed", "run.failed", "run.cancelled", "run.abandoned"]);

test("managed runtime failure projection preserves runtime facts without accepting connector retry claims", () => {
  const terminalData = {
    failure_message: "The connector configuration store could not be read.",
    reason: "store_unreadable",
    runtime_failure: { retryable: true },
  };
  assert.deepEqual(projectManagedRuntimeFailure(terminalData, null), {
    failure_message: terminalData.failure_message,
    failure_reason: "store_unreadable",
    runtime_retryable: true,
  });
  assert.equal(
    projectManagedRuntimeFailure({ ...terminalData, runtime_failure: { retryable: false } }, null).runtime_retryable,
    false
  );
  assert.equal(
    projectManagedRuntimeFailure({ ...terminalData, runtime_failure: undefined }, null).runtime_retryable,
    null
  );
  assert.equal(projectManagedRuntimeFailure(terminalData, { retryable: true }).runtime_retryable, null);
  assert.deepEqual(
    projectManagedRuntimeFailure({ failure_message: 42, reason: 42, runtime_failure: { retryable: "true" } }, null),
    { failure_message: null, failure_reason: null, runtime_retryable: null }
  );
});

function createSchedulerStore(): SchedulerStore {
  const activeRuns = new Map<string, ActiveRunRecord>();
  return {
    appendRunHistory: () => undefined,
    createSchedule: () => undefined,
    deleteActiveRun: (connectorInstanceId, runId) => {
      if (activeRuns.get(connectorInstanceId)?.run_id === runId) {
        activeRuns.delete(connectorInstanceId);
      }
    },
    deleteSchedule: () => undefined,
    getActiveRun: (connectorInstanceId) => activeRuns.get(connectorInstanceId) ?? null,
    getLatestRunHistoryForConnection: () => null,
    getSchedule: () => null,
    listActiveRuns: () => [...activeRuns.values()],
    listLastRunTimes: () => [],
    listRunHistory: () => [],
    listSchedules: () => [],
    setScheduleEnabled: () => undefined,
    updateSchedule: () => undefined,
    upsertActiveRun: (record) => {
      activeRuns.set(record.connector_instance_id ?? record.connector_id, record);
      return true;
    },
    upsertLastRunTime: () => undefined,
  };
}

// A minimal, production-shaped admission fixture: mints a deterministic
// default-account connector_instance_id per (ownerSubjectId, connectorId) and
// refuses any other claimed id — the same authority shape
// `admitOwnerRunConnection` enforces in production, without a real store.
function fakeAdmitRunConnection(): (input: {
  connectorId: string;
  connectorInstanceId: string | null;
  ownerSubjectId: string | null;
}) => Promise<{ connectorId: string; connectorInstanceId: string; ownerSubjectId: string }> {
  return ({ connectorId, connectorInstanceId, ownerSubjectId: requestedOwnerSubjectId }) => {
    const ownerSubjectId = requestedOwnerSubjectId || "owner_local";
    const exactId = connectorInstanceId ?? `cin_${ownerSubjectId}_${connectorId.replace(/[^a-z0-9]+/gi, "_")}`;
    return Promise.resolve({ connectorId, connectorInstanceId: exactId, ownerSubjectId });
  };
}

async function freshDb(t: TestContext): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-launch-failure-"));
  closeDb();
  initDb(join(directory, "pdpp.sqlite"));
  await createPeopleStore().adoptInstallOwner("owner_local");
  __resetControllerInteractionStateForTests();
  t.after(() => {
    __resetControllerInteractionStateForTests();
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  });
}

async function scheduleConfigLaunches(t: TestContext) {
  await freshDb(t);
  const connectorInstanceId = "cin_config_launch";
  seedBackgroundSafeConnection(CONNECTOR_ID, connectorInstanceId, "owner_local");
  const schedulerStore = createSqliteSchedulerStore();
  // An automatic launch is admitted only while its schedule is enabled in the store.
  await seedEnabledSchedule(schedulerStore, CONNECTOR_ID, connectorInstanceId);
  const records: RunRecord[] = [];
  const launches: { at: number; runId: string }[] = [];
  const manifest = {
    ...MANIFEST,
    capabilities: { refresh_policy: { background_safe: true, recommended_mode: "automatic" as const } },
  };
  const controller = createController({
    admitRunConnection: fakeAdmitRunConnection(),
    connectorPathResolver: () => "fixture-connector.js",
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: async (opts) => {
      assert.ok(opts.runId);
      launches.push({ at: Date.now(), runId: opts.runId });
      await resolveRunConnectorOptions({ connectorInstanceId: opts.connectorInstanceId });
      await emitSpineEvent({
        actor_id: CONNECTOR_ID,
        actor_type: "runtime",
        data: { connector_instance_id: connectorInstanceId, records_emitted: 0 },
        event_type: "run.completed",
        object_id: opts.runId,
        object_type: "run",
        run_id: opts.runId,
        status: "completed",
      });
      return { records_emitted: 0, status: "succeeded" };
    },
    schedulerStore,
  });
  const scheduler = createScheduler({
    connectors: [
      {
        connectorId: CONNECTOR_ID,
        connectorInstanceId,
        connectorPath: "fixture-connector.js",
        intervalMs: 25,
        manifest,
        maxRetries: 1,
        ownerSubjectId: "owner_local",
        ownerToken: "owner-token",
      },
    ],
    onInteraction: () => undefined,
    onRunComplete: (record) => records.push(record),
    readinessChecker: () => ({ ready: true }),
    runManagedConnectorViaController: createRunManagedConnectorViaController({
      ...controller,
      browserSurfaceLeaseManager: { isManagedConnector: () => true },
      runNow: async (id, opts) => {
        const handle = await controller.runNow(id, { ...opts, manifest });
        assert.ok(handle.status);
        return { ...handle, status: handle.status };
      },
    }) ?? null,
    schedulerStore,
  });
  t.after(() => scheduler.stop());
  return { connectorInstanceId, launches, records, scheduler, schedulerStore };
}

async function waitForScheduledConfig(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "scheduled config outcome did not arrive");
    // biome-ignore lint/performance/noAwaitInLoops: Poll until the scheduler observes the fixture change.
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("an unreadable config store records a typed terminal and retries with scheduler backoff", async (t) => {
  const { connectorInstanceId, launches, records, scheduler, schedulerStore } = await scheduleConfigLaunches(t);
  t.mock.method(getDefaultConnectorInstanceConfigStore(), "getActiveRevision", () =>
    Promise.reject(new Error("fixture storage unavailable"))
  );
  scheduler.start();
  await waitForScheduledConfig(() => records.length > 0);
  scheduler.stop();

  assert.equal(launches.length, 2);
  const [initial, retry] = launches;
  assert.ok(initial && retry);
  assert.ok(retry.at - initial.at >= 950, "the retry uses the normal one-second backoff");
  const terminal = await getRunTerminalEvent(initial.runId, "owner_local");
  assert.equal(terminal?.event_type, "run.failed");
  assert.equal(terminal?.data?.reason, "store_unreadable");
  assert.equal(records[0]?.attempt, 2);
  assert.equal(records[0]?.connectorError, null, "a runtime store failure is not a connector terminal claim");
  const stored = await schedulerStore.getLatestRunHistoryForConnection(connectorInstanceId, "failed");
  assert.equal(stored?.failureReason, "store_unreadable");
  assert.equal(stored?.error, "The connector configuration store could not be read.");
});

test("automatic runs skip an invalid revision once and resume when the active revision changes", async (t) => {
  const { connectorInstanceId, launches, records, scheduler, schedulerStore } = await scheduleConfigLaunches(t);
  let active = { config: [], revision: 1 } as unknown as ConfigRevision;
  let reads = 0;
  t.mock.method(getDefaultConnectorInstanceConfigStore(), "getActiveRevision", () => {
    reads += 1;
    // The first due tick sees a usable configuration at preflight. The
    // launch sees the invalid revision, which must stop the in-tick retries.
    return Promise.resolve(reads === 1 ? null : active);
  });
  scheduler.start();
  await waitForScheduledConfig(() => records.length >= 2);
  const [refusal, pending] = records;
  assert.equal(refusal?.status, "failed");
  assert.equal(refusal?.failureReason, "invalid_active_config");
  assert.equal(refusal?.attempt, 1, "the invalid revision does not retry in the same tick");
  assert.equal(refusal?.connectorError, null, "a runtime config refusal is not a connector terminal claim");
  assert.equal(pending?.status, "skipped");
  assert.ok(pending?.error?.includes("invalid_active_config:1"));
  await waitForScheduledConfig(() => reads >= 5);
  assert.equal(launches.length, 1);
  assert.equal(records.length, 2, "repeat ticks do not record the same repair again");

  const [initial] = launches;
  assert.ok(initial);
  const terminal = await getRunTerminalEvent(initial.runId, "owner_local");
  assert.equal(terminal?.event_type, "run.failed");
  assert.equal(terminal?.data?.reason, "invalid_active_config");
  assert.ok(String(terminal?.data?.failure_message).includes("Confirm a replacement"));
  const stored = await schedulerStore.getLatestRunHistoryForConnection(connectorInstanceId, "failed");
  assert.equal(stored?.error, "Confirm a replacement connector configuration before retrying.");

  active = { ...active, config: {}, revision: 2 };
  await waitForScheduledConfig(() => records.length >= 3);
  scheduler.stop();
  assert.equal(records[2]?.status, "succeeded");
  assert.equal(launches.length, 2);
});

function countTerminalEvents(runId: string) {
  const page = listSpineEventsPage("run", runId, { subjectId: "owner_local", limit: 100 });
  return page.events.filter((event) => TERMINAL_EVENT_TYPES.has(event.event_type)).length;
}

// A fake launch that rejects only when the test triggers it, so the test
// can observe in-flight state deterministically before the crash.
function deferredLaunchCrash(message: string) {
  let rejectRun!: (reason: Error) => void;
  const settled = new Promise<RuntimeRunConnectorResult>((_resolve, reject) => {
    rejectRun = reject;
  });
  return {
    crash: () => rejectRun(new Error(message)),
    impl: () => settled,
  };
}

test("launch crash before run.started emits a typed launch_failed terminal and logs run/trace ids", async (t) => {
  await freshDb(t);

  const errorLines: string[] = [];
  const launch = deferredLaunchCrash("could not spawn connector child: executable missing");
  const controller = createController({
    admitRunConnection: fakeAdmitRunConnection(),
    connectorPathResolver: () => "/tmp/connector.js",
    logger: {
      error: (message) => {
        errorLines.push(message);
      },
      warn: () => undefined,
    },
    runConnectorImpl: launch.impl,
    schedulerStore: createSchedulerStore(),
  });

  const handle = await controller.runNow(CONNECTOR_ID, {
    connectorInstanceId: "cin_launch",
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_launch_crash",
  });
  assert.equal(handle.run_id, "run_launch_crash");
  assert.equal(handle.status, "started", "202-shaped handle returned before the crash");

  // In flight: the run-id-keyed lookup resolves the active run.
  const inFlight = controller.findActiveRunByRunId("run_launch_crash");
  assert.equal(inFlight?.run_id, "run_launch_crash");
  assert.equal(inFlight?.connector_id, CONNECTOR_ID);
  assert.equal(inFlight?.trace_id, handle.trace_id);

  launch.crash();
  await controller.drainActiveRuns(1000);

  // The phantom window is closed: a typed terminal event exists.
  const terminal = await getRunTerminalEvent("run_launch_crash", "owner_local");
  assert.equal(terminal?.status, "failed");
  assert.equal(terminal?.data?.reason, "launch_failed");
  assert.equal(terminal?.data?.failure_reason, "launch_failed");
  assert.equal(terminal?.data?.records_emitted, 0);
  assert.match(String(terminal?.data?.message), REGEXP_2);
  assert.equal(terminal?.actor_id, CONNECTOR_ID);
  assert.equal(terminal?.trace_id, handle.trace_id);
  assert.equal(countTerminalEvents("run_launch_crash"), 1, "exactly one terminal event");

  // Flight state cleared after settle.
  assert.equal(controller.findActiveRunByRunId("run_launch_crash"), null);

  // Swallow log carries the run handle, not just the connector id.
  const line = errorLines.find((entry) => String(entry).includes("run_launch_crash"));
  assert.ok(line, `a failure log line names the run id (got: ${JSON.stringify(errorLines)})`);
  assert.match(String(line), REGEXP_1);
  assert.match(String(line), new RegExp(`trace_id=${handle.trace_id}`));
  assert.match(String(line), REGEXP_3);
});

test("launch-failure terminal message is bounded", async (t) => {
  await freshDb(t);

  const controller = createController({
    admitRunConnection: fakeAdmitRunConnection(),
    connectorPathResolver: () => "/tmp/connector.js",
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: () => Promise.reject(new Error("x".repeat(5000))),
    schedulerStore: createSchedulerStore(),
  });

  await controller.runNow(CONNECTOR_ID, {
    connectorInstanceId: "cin_bounded",
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_launch_bounded",
  });
  await controller.drainActiveRuns(1000);

  const terminal = await getRunTerminalEvent("run_launch_bounded", "owner_local");
  assert.equal(terminal?.status, "failed");
  const message = String(terminal?.data?.message);
  assert.ok(message.length <= 501, `message bounded (got length ${message.length})`);
});

test("post-spawn rejection with a runtime-recorded terminal event is not double-terminated", async (t) => {
  await freshDb(t);

  // Fake runtime behaviour for the connector-exit failure path: record the
  // terminal `run.failed` (as runtime/index.ts does), then reject.
  const controller = createController({
    admitRunConnection: fakeAdmitRunConnection(),
    connectorPathResolver: () => "/tmp/connector.js",
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: async (opts) => {
      await emitSpineEvent({
        actor_id: CONNECTOR_ID,
        actor_type: "runtime",
        data: {
          connection_id: opts.connectorInstanceId,
          connector_instance_id: opts.connectorInstanceId,
          reason: "connector_reported_failed",
          records_emitted: 0,
          source: { id: CONNECTOR_ID, kind: "connector" },
        },
        event_type: "run.failed",
        object_id: opts.runId ?? null,
        object_type: "run",
        run_id: opts.runId ?? null,
        status: "failed",
        trace_id: opts.traceContext?.trace_id ?? null,
      });
      throw new Error("connector exited non-zero");
    },
    schedulerStore: createSchedulerStore(),
  });

  await controller.runNow(CONNECTOR_ID, {
    connectorInstanceId: "cin_post_spawn",
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_post_spawn",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(countTerminalEvents("run_post_spawn"), 1, "runtime terminal is preserved, no controller duplicate");
  const terminal = await getRunTerminalEvent("run_post_spawn", "owner_local");
  assert.equal(terminal?.data?.reason, "connector_reported_failed", "original runtime reason wins");
  assert.equal(
    (terminal?.data as Record<string, unknown> | undefined)?.connector_instance_id,
    "cin_post_spawn",
    "runtime terminal carries the connection identity used by scoped duplicate suppression"
  );
});

test("resolved OTP clears the controller broker while the run is active and admits the next interaction", async (t) => {
  await freshDb(t);

  let controller!: ReturnType<typeof createController>;
  const observed: {
    pendingAfterResolution: PendingInteractionProjection | null;
    pendingBeforeResolution: PendingInteractionProjection | null;
    pendingSecondInteraction: PendingInteractionProjection | null;
    runActiveAfterResolution: boolean;
  } = {
    pendingAfterResolution: null,
    pendingBeforeResolution: null,
    pendingSecondInteraction: null,
    runActiveAfterResolution: false,
  };
  controller = createController({
    admitRunConnection: fakeAdmitRunConnection(),
    connectorPathResolver: () => "/tmp/connector.js",
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: async (opts) => {
      const firstResponse = opts.onInteraction?.({ kind: "otp", request_id: "otp_first" }) as Promise<unknown>;
      await new Promise((resolve) => setImmediate(resolve));
      observed.pendingBeforeResolution = controller.getPendingInteraction("run_otp_broker");
      opts.onProgress?.({
        assistance_request_id: "otp_first",
        status: "resolved",
        type: "ASSISTANCE_STATUS",
      });
      observed.pendingAfterResolution = controller.getPendingInteraction("run_otp_broker");
      observed.runActiveAfterResolution = Boolean(controller.findActiveRunByRunId("run_otp_broker"));
      if (observed.pendingAfterResolution) {
        controller.respondToInteraction("run_otp_broker");
      }
      await firstResponse;

      const secondResponse = opts.onInteraction?.({ kind: "otp", request_id: "otp_second" }) as Promise<unknown>;
      observed.pendingSecondInteraction = controller.getPendingInteraction("run_otp_broker");
      if (observed.pendingSecondInteraction?.interaction_id === "otp_second") {
        controller.respondToInteraction("run_otp_broker", { data: { code: "123456" }, status: "success" });
      }
      await secondResponse;

      return { records_emitted: 0, status: "succeeded" };
    },
    schedulerStore: createSchedulerStore(),
  });

  await controller.runNow(CONNECTOR_ID, {
    connectorInstanceId: "cin_otp_broker",
    manifest: MANIFEST,
    ownerToken: "owner-token",
    runId: "run_otp_broker",
  });
  await controller.drainActiveRuns(1000);

  assert.equal(observed.pendingBeforeResolution?.interaction_id, "otp_first");
  assert.equal(observed.pendingAfterResolution, null);
  assert.equal(observed.runActiveAfterResolution, true, "run remains active after automatic OTP resolution");
  assert.equal(observed.pendingSecondInteraction?.interaction_id, "otp_second");
});

// biome-ignore lint/suspicious/useAwait: Async callback preserves the dependency contract and rejection timing.
test("findActiveRunByRunId returns null for unknown or empty run ids", async (t) => {
  await freshDb(t);
  const controller = createController({
    connectorPathResolver: () => "/tmp/connector.js",
    logger: { error: () => undefined, warn: () => undefined },
    runConnectorImpl: () => Promise.resolve({ records_emitted: 0, status: "succeeded" }),
    schedulerStore: createSchedulerStore(),
  });
  assert.equal(controller.findActiveRunByRunId("run_unknown"), null);
  assert.equal(controller.findActiveRunByRunId(""), null);
});

test("a connector version this server refuses to run is recorded as one that needs an update", async (t) => {
  await freshDb(t);
  const controller = createController({
    admitRunConnection: fakeAdmitRunConnection(),
    connectorPathResolver: () => "fixture-connector.js",
    runConnectorImpl: () => {
      planBindingPlacement(normalizeBindingDeclarations({ network: { required: true, constraints: { hosts: ["example.com"] } } }));
      throw new Error("the constrained binding was placed");
    },
    schedulerStore: createSchedulerStore(),
  });
  await controller.runNow(CONNECTOR_ID, { manifest: MANIFEST, ownerToken: "test-owner-token", runId: "run_refused_binding" });
  await controller.drainActiveRuns?.(1000);

  const terminal = await getRunTerminalEvent("run_refused_binding", "owner_local");
  assert.equal((terminal?.data as { reason?: unknown } | undefined)?.reason, "unsupported_required_binding");
});
