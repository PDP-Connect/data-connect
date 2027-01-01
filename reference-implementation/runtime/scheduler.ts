// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Simple Proactive Scheduler (Experiment)
 *
 * Coordinates scheduled connector runs: picks connectors that are due
 * for collection, invokes the existing runConnector() function, manages
 * run history, and handles basic retry on failure.
 *
 * This is a runtime/orchestrator concern. It uses the Collection Profile's
 * runConnector() function as a black box and adds scheduling, retry, and
 * multi-connector coordination on top.
 *
 * The experiment tests whether orchestration creates interoperability
 * surface or stays cleanly in the runtime layer.
 *
 * Status: Experimental (reference architecture, non-normative)
 *
 * Key question: does orchestrating multiple connector runs require any
 * new wire-level contract, or is it purely a runtime concern?
 */

import { newestRun } from "../lib/history-import.ts";
import type { SchedulerRunHistoryRecord } from "../server/stores/scheduler-store.ts";
import {
  type AutomationRefreshPolicy,
  projectRunAutomationPolicy,
  type RunTriggerKind,
} from "./run-automation-policy.ts";
import { createRunLogger, NOOP_RUN_BASE_LOGGER } from "./run-logger.ts";
import type { DailySlotReservation } from "./scheduler-daily-slot.ts";
import { SOURCE_HISTORY_ROWS } from "./scheduler-backoff.ts";
import { createDispatchGovernor } from "./scheduler/dispatch-governor.ts";
import { admitAutomaticStart, bindDispatchEscalation, type DispatchTicket, readEligibleScheduledManifest } from "./scheduler/admission.ts";
import { createEscalationLedger } from "./scheduler/escalation-ledger.ts";
import { createPreRunGate, type EndingGateDecision, NEEDS_HUMAN_SKIP_ERROR } from "./scheduler/pre-run-gate.ts";
import { createRunExecutor } from "./scheduler/run-executor.ts";
import { resolveNonNegativeMsOrInfinity } from "./scheduler-config.ts";
import type { TerminalReason } from "./scheduler-retry-classifier.ts";

// ─── Shared domain types ────────────────────────────────────────────────────
//
// The shared domain-type vocabulary lives in `scheduler-domain-types.ts`, a
// type-only leaf, so the scheduler shell and its spokes can depend on it
// without a static import cycle back through this module. Imported here for
// the shell's own use, and re-exported below to preserve this module's public
// type surface (e.g. `controller.ts` imports `RunRecord` from here).

import type {
  AdmitSchedulerLaunch,
  ConnectorError,
  ConnectorSchedule,
  HasLegacySchedulerEventMarkerHandler,
  RunRecord,
  RunSource,
  SchedulerManifest,
  SchedulerOptions,
} from "./scheduler-domain-types.ts";

export type {
  ConnectorError,
  ConnectorSchedule,
  GetNextDetailTurnAtHandler,
  GetSourceHoldHandler,
  GetSourcePressureGapsHandler,
  GetStateHandler,
  HasLegacySchedulerEventMarkerHandler,
  HasMarkedRunInProgressHandler,
  HasUnresolvedAttentionHandler,
  HumanRequiredStateEscalationHandler,
  InteractionHandler,
  IsManagedConnectorHandler,
  IsRunActiveHandler,
  RegisterRunCancellationHandler,
  ResolveStaticSecretRunEnv,
  RunCompleteHandler,
  RunConnectorResult,
  RunManagedConnectorViaController,
  RunRecord,
  RunSource,
  RunStatus,
  SchedulerManifest,
  SchedulerOptions,
  SchedulerReadinessChecker,
  SchedulerReadinessResult,
  SetStateHandler,
  UnresolvedAttentionEvidence,
} from "./scheduler-domain-types.ts";

export interface SchedulerStats {
  readonly [connectorId: string]: {
    readonly failed: number;
    readonly lastRun: RunRecord | null;
    readonly succeeded: number;
    readonly totalRecords: number;
    readonly totalRuns: number;
  };
}

export interface Scheduler {
  getHistory: () => RunRecord[];
  getStats: () => SchedulerStats;
  /**
   * Takes over a run that the scheduler before this one started and that ended only now, so that the source's next sync
   * and its failures in a row count from it. The run is already stored.
   */
  noteRunEnded: (record: RunRecord) => void;
  start: () => void;
  /**
   * Replaces this scheduler with another over the same schedules: stops
   * dispatching at once and leaves what it admitted alone. Work it queued for an
   * browser surface still belongs to schedules that carry on.
   */
  retire: () => void;
  /**
   * Stops dispatching at once and gives each schedule a fresh generation, so
   * work admitted before the stop can no longer start. Resolves when that is
   * durable, and never rejects: a failed write comes back as
   * `{ invalidated: false }` for the caller to surface. Until a later `start()`
   * lands the write, the store refuses those schedules (see `invalidationPending`).
   */
  stop: () => Promise<StopResult>;
}

export type StopResult = { readonly invalidated: true } | { readonly invalidated: false; readonly error: string };

// biome-ignore lint/performance/noBarrelFile: intentional facade — scheduler.ts is the single public entry point and re-exports the retry classifier's public surface so consumers keep one import path.
export * from "./scheduler-retry-classifier.ts";

// ─── Helpers ────────────────────────────────────────────────────────────────

// The pauses between tries to read the stored history, about five minutes together, and the pause from then on.
const HYDRATION_RETRY_PAUSES_MS = [10_000, 20_000, 40_000, 80_000, 150_000];
const HYDRATION_BACKGROUND_RETRY_MS = 5 * 60_000;
// From this long after the start, the schedule runs although the history is still unread.
const HYDRATION_GIVE_UP_MS = 5 * 60_000;

export function schedulerHydrationFailureMessage(
  message: string,
  { retryMs, scheduling }: { readonly retryMs: number; readonly scheduling: boolean }
): string {
  const now = scheduling ? "Scheduled syncs go on without it" : "Nothing is scheduled yet";
  return `[scheduler] could not read the stored sync history: ${message}. ${now}; reading it again in ${retryMs / 1000} seconds.`;
}

function buildScheduledRunSource(connectorId: string): RunSource {
  return { id: connectorId, kind: "connector" };
}

function runtimeKey(schedule: Pick<ConnectorSchedule, "connectorId" | "connectorInstanceId">): string {
  return schedule.connectorInstanceId || schedule.connectorId;
}

function getManifestRefreshPolicy(manifest: SchedulerManifest | null | undefined): AutomationRefreshPolicy | null {
  const capabilities =
    manifest && typeof manifest === "object" ? (manifest as { capabilities?: unknown }).capabilities : null;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return null;
  }
  const policy = (capabilities as { refresh_policy?: unknown }).refresh_policy;
  return policy && typeof policy === "object" && !Array.isArray(policy) ? (policy as AutomationRefreshPolicy) : null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeScheduleIntervalMs(intervalMs: number): number {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return 60_000;
  }
  return intervalMs;
}

function resolveMaxRunWallClockMs(value: number | undefined, envValue: string | undefined): number {
  return resolveNonNegativeMsOrInfinity(
    value,
    envValue,
    14_400_000, // 4 hours
    "maxRunWallClockMs",
    "PDPP_MAX_RUN_WALL_CLOCK_MS"
  );
}

// The connector-attempt watchdog (`maxRunWallClockMs`, hours-scale) only
// bounds `runExecutor.launchRun` -- the actual connector child. It has no
// visibility into `executeRun`'s OUTER wrapper: the pre-run gate (an
// injected, provider-neutral `readinessChecker`/`getState` async callback
// with no built-in timeout) and grant-state check run BEFORE launchRun is
// ever reached. If that wrapper's promise never settles, `executeRun`'s
// `finally` (which deletes the `runtime.activeRuns` entry) never runs
// either, and every future tick's `dispatchIfDue` guard sees the key as
// permanently occupied -- silent, no skip record, no back-off entry,
// forever, until process restart. This ceiling is a much shorter,
// independent budget for that outer wrapper specifically; it makes no
// assumption about which provider or connector is involved.
// 0 and Infinity both mean "disabled" (matches raceDispatchLivenessDeadline's
// own <= 0 check) -- 0 is accepted, not rejected, so the two callers agree.
function resolveDispatchLivenessCeilingMs(value: number | undefined, envValue: string | undefined): number {
  return resolveNonNegativeMsOrInfinity(
    value,
    envValue,
    1_800_000, // 30 minutes -- generous for an in-memory gate plus one readiness probe.
    "dispatchLivenessCeilingMs",
    "PDPP_DISPATCH_LIVENESS_CEILING_MS"
  );
}

/** Sentinel distinguishing "the deadline elapsed" from any real `GateDecision`. */
const DISPATCH_LIVENESS_TIMEOUT = Symbol("dispatch-liveness-timeout");

/**
 * Races `pending` against `ceilingMs`. On timeout, returns the sentinel;
 * `pending` keeps running, unawaited -- there is no cancellation primitive
 * for an arbitrary injected callback's promise. Nothing else ever awaits
 * `pending` again, so a late resolution has no observable effect.
 */
function raceDispatchLivenessDeadline<T>(
  pending: Promise<T>,
  ceilingMs: number
): Promise<T | typeof DISPATCH_LIVENESS_TIMEOUT> {
  if (!Number.isFinite(ceilingMs) || ceilingMs <= 0) {
    return pending;
  }
  let timer: NodeJS.Timeout;
  const deadline = new Promise<typeof DISPATCH_LIVENESS_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(DISPATCH_LIVENESS_TIMEOUT), ceilingMs);
    timer.unref?.();
  });
  return Promise.race([pending, deadline]).finally(() => clearTimeout(timer));
}

function dispatchWedgedRecord(connectorId: string, connectorInstanceId: string | undefined): RunRecord {
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: "scheduler_dispatch_wedged: pre-launch dispatch gate did not settle within its liveness ceiling",
    // Same token as `terminalReason`, duplicated on `failureReason` because the
    // product health read model surfaces `failureReason ?? error` as the run's
    // `failure_reason`/health reasonCode -- without it the wedge classifies by
    // the prose `error` sentence above instead of a typed code.
    failureReason: "scheduler_dispatch_wedged",
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "failed",
    terminalReason: "scheduler_dispatch_wedged",
  };
}

/** Reasons a run ends because of a fault inside DataConnect. The console says so in words (`lib/sync-cause.ts`). */
const DATACONNECT_FAULT_CODES: ReadonlySet<string> = new Set([
  "authentication_error",
  "ingest_envelope_contract_violation",
  "ingest_response_invalid",
  "permission_error",
  "scheduler_dispatch_wedged",
  "store_unreadable",
]);

// ─── Core runtime state ─────────────────────────────────────────────────────

interface SchedulerRuntime {
  readonly activeRuns: Set<string>;
  // Per-connector reason-class for which we've already emitted a back-off
  // skip in the current streak. Cleared when the streak breaks (success or
  // different reason class), which lets the dashboard show one fresh
  // back-off banner per failure pattern instead of one per interval tick.
  readonly announcedBackoffClass: Map<string, string>;
  // Per-connector reason-class for which we've already emitted a
  // `schedule.gave_up` spine event. Parallel to `announcedBackoffClass`:
  // cleared on a successful run for the connector so a future
  // degradation can re-promote (and re-announce) blocked status.
  readonly announcedBlockedClass: Map<string, string>;
  readonly history: RunRecord[];
  readonly lastRecoveryTime: Map<string, number>;
  readonly lastRunTime: Map<string, number>;
  // Tracks the durable attention key (from `hasUnresolvedAttention`) for
  // which we last emitted a suppression skip record. Keyed by
  // connector_instance_id. A different key means a fresh attention
  // identity and re-arms the emitter; an absent key (attention resolved)
  // clears the entry so the next observed suppression emits a new skip.
  readonly notifiedAttentionSkips: Map<string, string>;
  // Tracks the source-pressure cooldown identity (from
  // `computeConnectionSourcePressureCooldown`) for which we last emitted a
  // cooling-off skip record. Keyed by connector_instance_id. A different identity means
  // the pressure picture changed (gap count or persistence) and re-arms the
  // emitter; an absent identity (pressure recovered) clears the entry so the
  // next observed cooldown emits a fresh skip.
  readonly notifiedCooldownIdentity: Map<string, string>;
  // The one source now running by itself although it crashed DataConnect last
  // time: a second one waits, because two together could take each other down.
  // Set in the same step as the launch, so two due together cannot both pass.
  markedRun: string | null;
  // Tracks sources for which we have already emitted one needs-human skip
  // record. Cleared when the source may start again, so a later hold emits a
  // fresh skip.
  readonly notifiedNeedsHumanSkips: Set<string>;
  readonly notifiedNotReadySkips: Map<string, string>;
  running: boolean;
  readonly timers: ReturnType<typeof globalThis.setInterval>[];
}

function buildRuntime(): SchedulerRuntime {
  return {
    activeRuns: new Set(),
    announcedBackoffClass: new Map(),
    announcedBlockedClass: new Map(),
    history: [],
    lastRecoveryTime: new Map(),
    lastRunTime: new Map(),
    markedRun: null,
    notifiedAttentionSkips: new Map(),
    notifiedCooldownIdentity: new Map(),
    notifiedNeedsHumanSkips: new Set(),
    notifiedNotReadySkips: new Map(),
    running: false,
    timers: [],
  };
}

function toStoredRunRecord(record: RunRecord): SchedulerRunHistoryRecord {
  const stored: SchedulerRunHistoryRecord = {
    attempt: record.attempt,
    checkpointSummary: record.checkpointSummary,
    completedAt: record.completedAt,
    connectorError: record.connectorError ? { ...record.connectorError } : null,
    connectorId: record.connectorId,
    connectorInstanceId: record.connectorInstanceId ?? null,
    failureReason: record.failureReason ?? null,
    ...(record.factsJson === undefined ? {} : { factsJson: record.factsJson }),
    knownGaps: record.knownGaps,
    ...(record.recoveryOnly ? { recoveryOnly: true } : {}),
    recordsEmitted: record.recordsEmitted,
    ...(record.recordsEmittedUnknown ? { recordsEmittedUnknown: true } : {}),
    reportedRecordsEmitted: record.reportedRecordsEmitted ?? null,
    runId: record.runId ?? null,
    source: { ...record.source },
    startedAt: record.startedAt,
    status: record.status,
    terminalReason: record.terminalReason ?? null,
    traceId: record.traceId ?? null,
  };
  if (record.error !== undefined) {
    return { ...stored, error: record.error };
  }
  return stored;
}

function fromStoredRunRecord(record: SchedulerRunHistoryRecord): RunRecord {
  let sourceId = record.connectorId;
  if (typeof record.source.id === "string") {
    sourceId = record.source.id;
  }
  const restored: RunRecord = {
    attempt: record.attempt,
    checkpointSummary: record.checkpointSummary,
    completedAt: record.completedAt,
    connectorId: record.connectorId,
    connectorInstanceId: record.connectorInstanceId ?? null,
    failureReason: record.failureReason ?? null,
    ...(record.factsJson === undefined ? {} : { factsJson: record.factsJson }),
    knownGaps: record.knownGaps,
    recordsEmitted: record.recordsEmitted,
    reportedRecordsEmitted: record.reportedRecordsEmitted ?? null,
    runId: record.runId ?? null,
    source: {
      id: sourceId,
      kind: "connector",
    },
    startedAt: record.startedAt,
    status: record.status,
    terminalReason: (record.terminalReason ?? null) as TerminalReason | null,
    traceId: record.traceId ?? null,
  };
  return {
    ...restored,
    ...(record.connectorError === undefined ? {} : { connectorError: record.connectorError as ConnectorError | null }),
    ...(record.error === undefined ? {} : { error: record.error }),
  };
}

// ─── Skip-record builders ───────────────────────────────────────────────────

/**
 * Fail-closed refusal record: the connection HAS a stored static-secret
 * credential the resolver could not turn into a run env (revoked, deleted, or
 * unrecoverable). The launch is refused — no connector child is spawned — so
 * the run can never fall through to a stale or process-global secret. The
 * message carries the resolver's typed error text, which never contains
 * secret bytes (see connector-instance-credential-store fail-closed errors).
 */

// ─── Spine-event transition markers ─────────────────────────────────────────
//
// Per brief §3.6, three new one-shot spine event types augment (do not
// replace) the existing back-off skip records. In this runtime the spine
// surface is the `RunRecord` history that's persisted via
// `appendRunHistory` and fanned out through `onRunComplete` — adding new
// `error` prefixes is the schema-free way to slot in new event types
// (the brief explicitly chose this path; no DB migration required).
//
// Marker prefixes:
//   - `schedule.back_off.started: <json>`   — one-shot on streak start
//   - `schedule.back_off.cleared: <json>`   — one-shot on streak reset
//   - `schedule.gave_up: <json>`            — one-shot on cooling_off → blocked

export * from "./scheduler-readiness.ts";

import { defaultReadinessChecker } from "./scheduler-readiness.ts";

// ─── createScheduler ────────────────────────────────────────────────────────

/**
 * `createScheduler` for the server: `admitLaunch` is required, so a server
 * cannot build a scheduler whose direct launches skip the install check.
 * `SchedulerOptions` keeps it optional for tests that run scripts from temp
 * directories; without it the runtime refuses the launch.
 */
export function createProductionScheduler(
  opts: SchedulerOptions & { readonly admitLaunch: AdmitSchedulerLaunch; readonly dailySlotScope: NonNullable<SchedulerOptions["dailySlotScope"]> }
): Scheduler {
  return createScheduler(opts);
}

/**
 * Create a scheduler that manages periodic connector runs.
 */
export function createScheduler(opts: SchedulerOptions): Scheduler {
  if ((opts.setInterval === undefined) !== (opts.clearInterval === undefined)) {
    throw new Error("scheduler interval injection requires both setInterval and clearInterval");
  }
  const {
    clearInterval: clearDispatchInterval = globalThis.clearInterval,
    approvedEnvironmentBindings,
    approvedProxyConnectorIds,
    admitRunConnection = null,
    connectors,
    rsUrl = process.env.RS_URL || "http://localhost:7663",
    referenceBaseUrl = null,
    onInteraction,
    onAssistance = () => {
      // no-op
    },
    onHumanRequiredStateEscalation = () => {
      // no-op: §10-F escalation is optional; existing callers unaffected
    },
    onRunComplete: notifyRunComplete = () => {
      // no-op
    },
    schedulerStore,
    dailySlotScope,
    readinessChecker = (schedule) => defaultReadinessChecker(schedule, approvedEnvironmentBindings),
    getState = async () => null,
    setState = async () => {
      // no-op
    },
    getSourceHold = async () => ({ marked: false, start: "now" }),
    hasMarkedRunInProgress = async () => false,
    isRunActive = () => false,
    hasUnresolvedAttention = () => null,
    getSourcePressureGaps = () => [],
    getNextDetailTurnAt = async () => null,
    getSavingStop = async () => null,
    getHistoryImport = async () => [],
    isManagedConnector = () => false,
    logger: baseLogger = NOOP_RUN_BASE_LOGGER,
    maxRunWallClockMs,
    dispatchLivenessCeilingMs,
    registerRunCancellation,
    onDispatchSettled,
    onRunSettledForTest,
    onStartDecisionForTest,
    onConnectorSpawnedForTest,
    retryBackoffForTest,
    dispatchLivenessTimers,
    ingestRetrySleepForTest,
    onProgressForTest,
    watchdogTimers,
    setInterval: setDispatchInterval = globalThis.setInterval,
    now: schedulerNow = Date.now,
    resolveStaticSecretRunEnv = null,
    resolveRunFileEnv = null,
    savedKeyStore = null,
    runManagedConnectorViaController = null,
    admitLaunch = null,
    liveActiveRunId = null,
    blobUploadCredentialHooks = null,
    refreshOwnerToken = null,
  } = opts;

  const schedulerMaxRunWallClockMs = resolveMaxRunWallClockMs(
    maxRunWallClockMs,
    process.env.PDPP_MAX_RUN_WALL_CLOCK_MS
  );
  const schedulerDispatchLivenessCeilingMs = resolveDispatchLivenessCeilingMs(
    dispatchLivenessCeilingMs,
    process.env.PDPP_DISPATCH_LIVENESS_CEILING_MS
  );

  const runtime = buildRuntime();
  // The read of the stored history, shared by every start. A failed one is dropped, so that it is read again.
  let hydration: Promise<void> | null = null;
  let historyRead = !schedulerStore;
  // When this start was asked for, and which start it is: what an earlier one left waiting does nothing.
  let startedAtMs = 0;
  let startNumber = 0;
  let retired = false;
  const hydrationWaits = new Set<() => void>();
  // The history writes begun so far. A run's own end must be stored before it is read back.
  let historyWrites: Promise<unknown> = Promise.resolve();
  // `stop()` gives each of this scheduler's schedules a fresh durable
  // generation; `start()` waits for that write before it ticks. An automatic
  // dispatch holds the generation it was admitted under (its ticket), so one that
  // was already past a gate when the scheduler was stopped, or that is still
  // queued for a browser surface, can no longer start.
  let stopInvalidation: Promise<StopResult> = Promise.resolve({ invalidated: true });

  function logRunHistoryPersistFailure(record: RunRecord, message: string): void {
    createRunLogger(baseLogger, {
      connectorId: record.connectorId,
      connectorInstanceId: record.connectorInstanceId,
      runId: record.runId,
    }).error(`failed to persist run history: ${message}`, { phase: "run_history_persist" });
  }

  // The run records whose reason is a fault inside DataConnect, not in the source or in anything the person did. The
  // person is told it is DataConnect's fault, so the log carries what a bug report needs: the code, the run, the
  // attempt, and the recorded message (redacted by the run logger).
  function onRunComplete(record: RunRecord): void {
    const code = record.terminalReason ?? record.failureReason ?? null;
    if (record.status === "failed" && code !== null && DATACONNECT_FAULT_CODES.has(code)) {
      createRunLogger(baseLogger, {
        connectorId: record.connectorId,
        connectorInstanceId: record.connectorInstanceId,
        runId: record.runId,
      }).error(record.error ?? code, {
        attempt: record.attempt,
        failure_reason: record.failureReason ?? null,
        phase: "run_failed_in_dataconnect",
        records_emitted: record.recordsEmitted,
        terminal_reason: record.terminalReason ?? null,
        trace_id: record.traceId ?? null,
      });
    }
    notifyRunComplete(record);
  }

  function runIdentity(record: RunRecord): string {
    return JSON.stringify([record.connectorInstanceId || record.connectorId, record.runId, Date.parse(record.startedAt), record.attempt]);
  }

  // Memory holds as much of each source's history as a restart would load.
  function remember(record: RunRecord): void {
    const key = record.connectorInstanceId || record.connectorId;
    runtime.history.push(record);
    const ofSource = runtime.history.filter((r) => (r.connectorInstanceId || r.connectorId) === key);
    if (ofSource.length > SOURCE_HISTORY_ROWS) {
      runtime.history.splice(runtime.history.indexOf(ofSource[0]!), 1);
    }
  }

  function recordAndNotify(record: RunRecord): RunRecord {
    remember(record);
    if (schedulerStore) {
      const write = Promise.resolve(schedulerStore.appendRunHistory(toStoredRunRecord(record))).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[scheduler] failed to persist run history for ${record.connectorId}: ${message}`);
        logRunHistoryPersistFailure(record, message);
      });
      historyWrites = historyWrites.then(() => write);
    }
    onRunComplete(record);
    return record;
  }

  function noteRunEnded(record: RunRecord): void {
    if (record.status === "skipped") {
      return;
    }
    // The run is stored already, so the history this scheduler read at its start can hold it.
    if (!runtime.history.some((known) => runIdentity(known) === runIdentity(record))) {
      remember(record);
    }
    const ended = Date.parse(record.completedAt);
    const times = record.recoveryOnly ? runtime.lastRecoveryTime : runtime.lastRunTime;
    times.set(record.connectorInstanceId || record.connectorId, Number.isNaN(ended) ? Date.now() : ended);
  }

  async function recordAndNotifyAwaited(record: RunRecord): Promise<RunRecord> {
    remember(record);
    if (schedulerStore) {
      await Promise.resolve(schedulerStore.appendRunHistory(toStoredRunRecord(record))).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[scheduler] failed to persist run history for ${record.connectorId}: ${message}`);
        logRunHistoryPersistFailure(record, message);
      });
    }
    onRunComplete(record);
    return record;
  }

  function hydratePersistence(): Promise<void> {
    hydration ??= readPersistedState().catch((err: unknown) => {
      hydration = null;
      throw err;
    });
    return hydration;
  }

  // Runs may have been recorded before this read worked. What they left in memory is newer than what is stored.
  async function readPersistedState(): Promise<void> {
    if (!schedulerStore) {
      return;
    }
    const [history, lastRunTimes] = await Promise.all([
      Promise.resolve(schedulerStore.listRunHistory(SOURCE_HISTORY_ROWS, connectors.map(runtimeKey))),
      Promise.resolve(schedulerStore.listLastRunTimes()),
    ]);
    const recent = runtime.history.splice(0);
    const recorded = new Set(recent.map(runIdentity));
    runtime.history.push(...history.map(fromStoredRunRecord).filter((record) => !recorded.has(runIdentity(record))));
    for (const record of recent) {
      remember(record);
    }
    for (const row of lastRunTimes) {
      const key = row.connector_instance_id || row.connector_id;
      if (!runtime.lastRunTime.has(key)) {
        runtime.lastRunTime.set(key, row.last_run_time_ms);
      }
    }
    historyRead = true;
  }

  // A run that read the source is the anchor of its next slot. A run for left-over details comes between two slots and
  // must not move the next one, so its time is kept apart; its stored run keeps it across a restart.
  function persistLastRunTime(
    connectorId: string,
    connectorInstanceId: string,
    lastRunTimeMs: number,
    recoveryOnly = false
  ): void {
    if (recoveryOnly) {
      runtime.lastRecoveryTime.set(connectorInstanceId, lastRunTimeMs);
      return;
    }
    runtime.lastRunTime.set(connectorInstanceId, lastRunTimeMs);
    if (!schedulerStore) {
      return;
    }
    Promise.resolve(schedulerStore.upsertLastRunTime(connectorInstanceId, lastRunTimeMs, nowIso(), connectorId)).catch(
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[scheduler] failed to persist last_run_time for ${connectorId}: ${message}`);
      }
    );
  }

  const readSchedule = schedulerStore?.getSchedule
    ? (connectorInstanceId: string) => schedulerStore.getSchedule?.(connectorInstanceId) ?? null
    : undefined;

  // A dispatch is valid while the scheduler runs and the schedule still has the
  // generation it was admitted under. A scheduler without a schedule table has no
  // durable generation to compare, so only the running flag applies.
  const dispatchStillValid = async (ticket: DispatchTicket): Promise<boolean> =>
    runtime.running && (!readSchedule || ((await admitAutomaticStart(readSchedule, ticket)) && runtime.running));

  // An automatic dispatch with no ticket was never admitted.
  const isTicketValid = (ticket: DispatchTicket | undefined): Promise<boolean> =>
    ticket ? dispatchStillValid(ticket) : Promise.resolve(false);

  // Mints the ticket an automatic dispatch carries, or null when the schedule is
  // not enabled (or unreadable) at this tick.
  async function admitDispatch(schedule: ConnectorSchedule): Promise<DispatchTicket | null> {
    const connectorInstanceId = runtimeKey(schedule);
    if (!readSchedule) {
      return runtime.running ? { connectorInstanceId, generation: "" } : null;
    }
    try {
      const row = await readSchedule(connectorInstanceId);
      if (schedule.ownerAssisted && !row?.owner_assisted) return null;
      return row?.enabled === true && runtime.running ? { connectorInstanceId, generation: row.generation } : null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] failed to read schedule ${connectorInstanceId}; skipping tick: ${message}`);
      return null;
    }
  }

  // Escalations raised here come from the governor while it applies an
  // automatic dispatch's decision, with the ticket that dispatch
  // was admitted under. The handler's own `shouldDeliver` re-check (called
  // right before its push) covers a stop or disable during its own awaits.
  const raiseDispatchEscalation = bindDispatchEscalation(onHumanRequiredStateEscalation, dispatchStillValid);

  const escalationLedger = createEscalationLedger();

  const preRunGate = createPreRunGate({
    getSourceHold,
    hasMarkedRunInProgress,
    hasUnresolvedAttention,
    isRunActive,
    readinessChecker,
    recordAndNotify,
    runtime,
    tellPerson: (connectorId, connectorInstanceId) => void tellPerson(connectorId, connectorInstanceId),
    wasToldBefore: async (connectorInstanceId) => {
      const newest = await schedulerStore?.getLatestSettledRunHistoryForProductByConnectionId?.(
        connectorInstanceId,
        nowIso()
      );
      return newest?.status === "skipped" && newest.error === NEEDS_HUMAN_SKIP_ERROR;
    },
  });

  // The sources whose request for a person was already pushed while the run asked it.
  const pushedRequests = new Set<string>();

  const runExecutor = createRunExecutor({
    refreshOwnerToken,
    dispatchLivenessCeilingMs: schedulerDispatchLivenessCeilingMs,
    admitLaunch,
    liveActiveRunId,
    admitRunConnection,
    blobUploadCredentialHooks,
    ...(approvedEnvironmentBindings ? { approvedEnvironmentBindings } : {}),
    ...(approvedProxyConnectorIds ? { approvedProxyConnectorIds } : {}),
    getState,
    isManagedConnector,
    logger: baseLogger,
    maxRunWallClockMs: schedulerMaxRunWallClockMs,
    onInteraction: (interaction) => {
      pushedRequests.add(String((interaction as { connector_instance_id?: unknown }).connector_instance_id));
      return onInteraction(interaction);
    },
    onAssistance: (assistance) => {
      pushedRequests.add(assistance.connector_instance_id);
      onAssistance(assistance);
    },
    ...(onConnectorSpawnedForTest ? { onConnectorSpawnedForTest } : {}),
    ...(retryBackoffForTest ? { retryBackoffForTest } : {}),
    ...(dispatchLivenessTimers ? { dispatchLivenessTimers } : {}),
    ...(ingestRetrySleepForTest ? { ingestRetrySleepForTest } : {}),
    ...(onProgressForTest ? { onProgressForTest } : {}),
    onRunComplete,
    persistLastRunTime,
    recordAndNotify,
    recordAndNotifyAwaited,
    referenceBaseUrl,
    registerRunCancellation,
    resolveStaticSecretRunEnv,
    resolveRunFileEnv,
    savedKeyStore,
    rsUrl,
    runManagedConnectorViaController,
    runtime,
    schedulerStore,
    setState,
    dispatchStillValid,
    ...(watchdogTimers ? { watchdogTimers } : {}),
  });

  // Settles a gate decision that ends the dispatch. A skip is a side effect of
  // the dispatch, so it is committed (recorded, announce-once state marked)
  // only while the dispatch is still valid: scheduler running
  // AND schedule still enabled with the admitted generation. A dropped skip leaves
  // no trace, and the next valid tick decides it afresh. A manual run is the
  // owner's own request and is never gated.
  async function settleGateDecision(
    decision: EndingGateDecision,
    ticket: DispatchTicket | undefined,
    isManual: boolean
  ): Promise<RunRecord | null> {
    if (decision.kind === "silent" && !decision.commit) {
      return null;
    }
    if (!isManual && !(await isTicketValid(ticket))) {
      return null;
    }
    if (decision.kind === "silent") {
      decision.commit?.();
      return null;
    }
    return decision.commit();
  }

  // The gate's injected callbacks (readinessChecker, getState) have no built-in
  // timeout and nothing can cancel them, so on timeout we just stop awaiting:
  // `executeRun`'s `finally` still clears `activeRuns` normally. The abandoned
  // gate can still resolve later, but it only ever returns a decision (see
  // `GateDecision`): it records nothing and marks no skip as announced. Nobody awaits or commits that late decision, so a late
  // resolution cannot trigger a second emission or launch.
  async function runBoundedPreflight(
    schedule: ConnectorSchedule,
    key: string,
    automationPolicy: ReturnType<typeof projectRunAutomationPolicy>,
    ticket: DispatchTicket | undefined
  ): Promise<{ readonly marked: boolean } | { readonly ended: RunRecord | null }> {
    const preflight = await raceDispatchLivenessDeadline(
      preRunGate.runAutomaticPreflight(schedule, key, automationPolicy),
      schedulerDispatchLivenessCeilingMs
    );
    if (preflight !== DISPATCH_LIVENESS_TIMEOUT) {
      if (preflight.kind !== "proceed") {
        return { ended: await settleGateDecision(preflight, ticket, false) };
      }
      // Resets of announce-once state are applied only for a dispatch that is
      // still valid and whose evaluation was not abandoned.
      if (preflight.commit) {
        if (!(await isTicketValid(ticket))) {
          return { ended: null };
        }
        preflight.commit();
      }
      return { marked: preflight.marked === true };
    }
    // Recording the wedge is a side effect of the dispatch: skip it when the
    // schedule was disabled while the gate was stuck.
    return {
      ended: (await isTicketValid(ticket))
        ? recordAndNotify(dispatchWedgedRecord(schedule.connectorId, schedule.connectorInstanceId))
        : null,
    };
  }

  const scheduleIsOn = async (connectorInstanceId: string): Promise<boolean> =>
    !readSchedule || (await readSchedule(connectorInstanceId))?.enabled === true;

  async function tellPerson(connectorId: string, connectorInstanceId: string): Promise<void> {
    try {
      await onHumanRequiredStateEscalation({
        connectorId,
        connectorInstanceId,
        reason: "needs_attention",
        shouldDeliver: () => scheduleIsOn(connectorInstanceId),
      });
    } catch (err) {
      logTellFailure(connectorId, err);
    }
  }

  function logTellFailure(connectorId: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[scheduler] could not tell the person that ${connectorId} waits for them: ${message}`);
  }

  // Tells the person once, when an automatic run ends and leaves its source waiting for them. A request the run already
  // pushed when it asked is not told again; a browser-surface run pushes its own requests in the controller.
  async function tellPersonIfHeld(schedule: ConnectorSchedule, key: string): Promise<void> {
    const { connectorId } = schedule;
    const requestPushed = pushedRequests.delete(key) || schedule.ownerAssisted || isManagedConnector(connectorId);
    try {
      await historyWrites;
      const hold = await getSourceHold(connectorId, key);
      if (hold.start !== "person" || (requestPushed && hold.reason === "asked")) {
        return;
      }
      if (hold.reason === "key_missing") {
        // The same single notice as for a key that went bad without a run.
        const decision = await preRunGate.gateMissingKey(connectorId, key, key);
        if (decision.kind !== "proceed" && (await scheduleIsOn(key))) {
          decision.commit?.();
        }
        return;
      }
      await tellPerson(connectorId, key);
    } catch (err) {
      logTellFailure(connectorId, err);
    }
  }

  // A failed or stalled registry read grants no permission and uses no attempt.
  async function currentScheduledManifest(schedule: ConnectorSchedule) {
    if (!opts.readRegisteredManifest) return schedule.manifest;
    const manifest = await raceDispatchLivenessDeadline(
      readEligibleScheduledManifest(opts.readRegisteredManifest, schedule.connectorId, schedule.ownerAssisted === true),
      schedulerDispatchLivenessCeilingMs
    );
    return manifest === DISPATCH_LIVENESS_TIMEOUT ? null : manifest;
  }

  // The executor holds the active-run row and any browser it needs.
  // A refresh preserves queued work, but a stop fences the old ticket.
  async function admitPreparedStart(
    schedule: ConnectorSchedule,
    ticket: DispatchTicket,
    retry: DailySlotReservation | undefined,
    started: number
  ): Promise<boolean> {
    const current = () => started === startNumber && (runtime.running || (retired && !!readSchedule));
    const valid = async () => current() && (!readSchedule || await admitAutomaticStart(readSchedule, ticket)) && current();
    // A browser queue or preparation can outlive the declaration checked at preflight.
    if (!(await currentScheduledManifest(schedule)) || !(await valid())) return false;
    if (!retry) return true;
    if (!dailySlotScope || !schedulerStore?.reserveDailySlot) return false;
    const { runId, previous, count, failureClass } = retry;
    try {
      const won = await schedulerStore.reserveDailySlot(dailySlotScope, ticket.connectorInstanceId, runId,
        { at: new Date(schedulerNow()).toISOString(), count, failureClass }, previous);
      // The owner can pause or edit the schedule during the write.
      return won && await valid();
    } catch (err) {
      // A failed write says nothing about the source. Returning false
      // releases the active run without recording an attempt.
      console.error("[scheduler] could not claim scheduled retry", err);
      return false;
    }
  }

  async function executeRun(
    schedule: ConnectorSchedule,
    isManual = false,
    options: { recoveryOnly?: boolean; savingResumeTry?: number; ticket?: DispatchTicket; dailySlot?: DailySlotReservation } = {}
  ): Promise<RunRecord | null> {
    const started = startNumber;
    const { connectorInstanceId } = schedule;
    if (!connectorInstanceId) {
      throw new Error("scheduler requires an admitted connectorInstanceId before creating a run");
    }
    const key = connectorInstanceId;
    const recoveryOnly = options.recoveryOnly === true;
    const triggerKind: RunTriggerKind = isManual ? "manual" : "scheduled";
    if (runtime.activeRuns.has(key)) {
      return null;
    }
    runtime.activeRuns.add(key);
    const endRunObservation = opts.beginRunObservation?.();

    try {
      const manifest = isManual || !opts.readRegisteredManifest ? schedule.manifest : await currentScheduledManifest(schedule);
      if (!manifest) return null;
      const automationPolicy = projectRunAutomationPolicy({
        ownerAssisted: schedule.ownerAssisted === true,
        refreshPolicy: getManifestRefreshPolicy(manifest),
        triggerKind,
      });
      if (!isManual) {
        const preflight = await runBoundedPreflight(schedule, key, automationPolicy, options.ticket);
        if ("ended" in preflight) {
          return preflight.ended;
        }
        if (preflight.marked) {
          if (runtime.markedRun !== null) {
            return null;
          }
          runtime.markedRun = key;
        }
      }
      const { ticket, dailySlot } = options;
      if (dailySlot && !ticket) return null;
      // Not deadlined: `launchRun` owns its own much longer connector-attempt
      // watchdog (`maxRunWallClockMs`, hours-scale) once actually launched.
      const record = await runExecutor.launchRun(options.dailySlot ? { ...schedule, maxRetries: 0 } : schedule, isManual, automationPolicy, {
        recoveryOnly,
        ...(!isManual && ticket && (opts.readRegisteredManifest || dailySlot) ? {
          beforeScheduledStart: () => admitPreparedStart(schedule, ticket, dailySlot, started),
        } : {}),
        ...(options.savingResumeTry ? { savingResumeTry: options.savingResumeTry } : {}),
        ...(options.ticket ? { ticket: options.ticket } : {}),
      });
      if (!isManual && record && record.status !== "skipped") {
        // Not awaited: a slow push must not hold the source or the marked place. It handles its own failure.
        void tellPersonIfHeld(schedule, key);
      }
      return record;
    } finally {
      endRunObservation?.();
      runtime.activeRuns.delete(key);
      if (runtime.markedRun === key) {
        runtime.markedRun = null;
      }
      try {
        onRunSettledForTest?.(key);
      } catch {
        // A test observer cannot change scheduler behavior.
      }
    }
  }

  // Waits for the last stop's invalidation and retries any that failed; a
  // scheduler whose schedules still hold generations that stopped work could use
  // does not arm.
  async function armAfterStop(): Promise<boolean> {
    await stopInvalidation;
    try {
      await schedulerStore?.reconcileScheduleInvalidations?.();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] not starting: a stop's invalidation is still not durable: ${message}`);
      return false;
    }
  }

  function start(): void {
    try {
      onStartDecisionForTest?.(runtime.running);
    } catch {
      // A test observer cannot change scheduler behavior.
    }
    if (runtime.running) {
      return;
    }
    retired = false;
    runtime.running = true;
    startedAtMs = schedulerNow();
    startNumber += 1;
    const started = startNumber;
    armAfterStop().then((armed) => {
      if (!armed) {
        runtime.running = false;
        return;
      }
      // Stopped, or started again, while the start waited: a wait set now would outlive the stop.
      if (!runtime.running || started !== startNumber) {
        return;
      }
      if (!historyRead) {
        // A read that keeps failing, or never ends, must not stop every sync for good.
        waitFor(HYDRATION_GIVE_UP_MS, () => {
          console.error(
            "[scheduler] the stored sync history is still not read. Scheduled syncs start without it: each source no sooner than its own interval after its newest run, or after this schedule started when that run is unknown. The longer pauses that past failures give may be missing, and a source whose own records cannot be read either may still wait. Reading it goes on in the background."
          );
          startScheduledLoops();
        });
      }
      return startOnceHydrated(started, 0);
    });
  }

  // Runs `act` once, unless the scheduler is stopped first.
  function waitFor(ms: number, act: () => void): void {
    const cancel = () => {
      clearDispatchInterval(timer);
      hydrationWaits.delete(cancel);
    };
    const timer = setDispatchInterval(() => {
      cancel();
      act();
    }, ms);
    hydrationWaits.add(cancel);
  }

  function cancelHydrationWaits(): void {
    for (const cancel of [...hydrationWaits]) {
      cancel();
    }
  }

  // Without the stored history every source is due at once and no back-off holds, so the schedule waits for it, for a
  // while. See `HYDRATION_GIVE_UP_MS` for after that.
  function startOnceHydrated(started: number, failures: number): Promise<void> {
    const current = () => runtime.running && started === startNumber;
    return hydratePersistence()
      .then(() => {
        if (!current()) {
          return;
        }
        cancelHydrationWaits();
        if (failures > 0) {
          console.error("[scheduler] the stored sync history has been read; schedules use it now.");
        }
        startScheduledLoops();
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!current()) {
          console.error(`[scheduler] could not read the stored sync history: ${message}`);
          return;
        }
        const retryMs = HYDRATION_RETRY_PAUSES_MS[failures] ?? HYDRATION_BACKGROUND_RETRY_MS;
        console.error(
          schedulerHydrationFailureMessage(message, { retryMs, scheduling: runtime.timers.length > 0 })
        );
        waitFor(retryMs, () => {
          startOnceHydrated(started, failures + 1);
        });
      });
  }

  // Applies the governor's tick and emits its lifecycle events and skip record,
  // and reports whether the tick ends here (the dispatch was dropped or a skip
  // was emitted). These outputs are side effects of the dispatch, so they need
  // the dispatch to be still valid, and committing the tick is
  // what marks its announce-once state and raises its escalation: a dropped tick
  // marks and raises nothing. A tick with nothing to emit needs no durable read.
  async function emitGovernorOutputs(
    ticket: DispatchTicket,
    dispatch: Awaited<ReturnType<typeof dispatchGovernor.evaluateBackoffDispatch>>
  ): Promise<boolean> {
    const hasOutputs = dispatch.eventsToEmit.length > 0 || dispatch.skipToEmit !== null;
    if (hasOutputs && !(await dispatchStillValid(ticket))) {
      return true;
    }
    const emission = dispatch.commit();
    // Emit transition markers (back_off.started, gave_up) before
    // the audit skip so the dashboard sees the lifecycle event
    // ordering: "streak detected → cooling_off pill renders →
    // (maybe) blocked pill renders → audit skip explains why we
    // went quiet". Each entry is one-shot per streak so the
    // history doesn't drown in duplicates on every tick.
    //
    // `recordAndNotify` runs the `onRunComplete` observer synchronously, and an
    // observer may stop the scheduler. Each record is therefore emitted only while
    // the scheduler still runs, and the records left over are released: their
    // announce-once state is unmarked so a later valid tick announces them.
    const pending = [...emission.eventsToEmit, ...(emission.skipToEmit ? [emission.skipToEmit] : [])];
    for (const [index, record] of pending.entries()) {
      if (!runtime.running) {
        emission.release(pending.slice(index));
        return true;
      }
      // One-shot back-off announcement. We record + persist + notify
      // exactly like other skip records so the UI/audit can see why
      // the connector went quiet. We do NOT executeRun in this case
      // because by definition the back-off window has not elapsed.
      recordAndNotify(record);
    }
    if (emission.skipToEmit) {
      return true;
    }
    return false;
  }

  const dispatchGovernor = createDispatchGovernor({
    ...(dailySlotScope && schedulerStore?.listDailySlotHistory ? { getDailySlotHistory: (key: string) => schedulerStore.listDailySlotHistory!(dailySlotScope, key) } : {}),
    getSavingStop,
    getHistoryImport,
    getNextDetailTurnAt,
    getSourcePressureGaps,
    hasLegacySchedulerEventMarker: async (...args: Parameters<HasLegacySchedulerEventMarkerHandler>) =>
      (await schedulerStore?.hasLegacySchedulerEventMarker?.(...args)) ?? false,
    escalationLedger,
    onHumanRequiredStateEscalation: raiseDispatchEscalation,
    runtime,
  });

  // With the stored history unread, the source's newest runs, looked up on their own, say when it was last tried. A
  // schedule change builds a new scheduler, so a wait counted only from the start could begin again for good. Without
  // that answer too, the source waits one interval from the start.
  async function isTooSoonWithoutHistory(schedule: ConnectorSchedule): Promise<boolean> {
    let triedAt: number | undefined;
    try {
      triedAt = newestRun(await getHistoryImport(runtimeKey(schedule), schedule.ownerSubjectId))?.endedAt;
    } catch {
      // Unknown, as with no rows.
    }
    const now = schedulerNow();
    // A time in the future means the clock was set back since, and says nothing.
    const since = triedAt !== undefined && triedAt <= now ? triedAt : startedAtMs;
    return now - since < normalizeScheduleIntervalMs(schedule.intervalMs);
  }

  function startScheduledLoops(): void {
    if (runtime.timers.length > 0) {
      return;
    }
    async function dispatchIfDue(schedule: ConnectorSchedule): Promise<void> {
      // Why: the time since the last run keeps growing while a run is in
      // flight, so an unguarded tick keeps probing the store about the SAME
      // connector instance every tick. A probe that wrote there contended with
      // the run's own writes on `withConnectorInstanceWrite`'s per-instance
      // mutex and turned successful batches into retryable
      // `connector_instance_busy` / `ingest_batch_storage_error` failures
      // (live GroupMe UAT incident run_1786410860909_1; see
      // scheduler-active-run-suppresses-dispatch-probes.test.ts).
      // How: mirror the guard `executeRun` already applies one step later —
      // skip dispatch evaluation entirely for an instance with a run already
      // in `runtime.activeRuns`. Connector-agnostic; no observable scheduling
      // change for an instance that isn't running (`executeRun` would have
      // no-oped on this key anyway).
      //
      // A wedged pre-run gate does not leave this key stuck: `executeRun`
      // deadlines it (see `dispatchLivenessCeilingMs`) and always clears
      // the key on timeout, so this guard re-opens on its own.
      if (runtime.activeRuns.has(runtimeKey(schedule))) {
        return;
      }
      if (!historyRead && (await isTooSoonWithoutHistory(schedule))) {
        return;
      }
      const ticket = await admitDispatch(schedule);
      if (!ticket) {
        return;
      }
      let dispatch: Awaited<ReturnType<typeof dispatchGovernor.evaluateBackoffDispatch>>;
      try {
        dispatch = await dispatchGovernor.evaluateBackoffDispatch(schedule, schedulerNow(), ticket);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[scheduler] failed to evaluate back-off for ${schedule.connectorId}: ${message}`);
        return;
      }
      // The governor's source-pressure probe is async: the scheduler may have
      // been stopped or replaced while it was pending. Drop the tick silently.
      if (!(await dispatchStillValid(ticket))) {
        return;
      }
      const { eligible, recoveryOnly, savingResumeTry, dailySlot } = dispatch;
      if (await emitGovernorOutputs(ticket, dispatch)) {
        return;
      }
      if (eligible) {
        executeRun(schedule, false, { recoveryOnly, ...(savingResumeTry ? { savingResumeTry } : {}), ...(dailySlot?.reservation ? { dailySlot: dailySlot.reservation } : {}), ticket }).catch(() => {
          // Errors are already surfaced into the run record via onRunComplete;
          // swallow here so the scheduler loop doesn't bubble an unhandled
          // rejection out of the interval callback.
        });
      }
    }

    // `dispatchIfDue` is async (it awaits the durable source-pressure gap
    // probe). Its body already try/catches the evaluator and swallows
    // `executeRun` rejections, but a throw from the post-await skip emission
    // would otherwise surface as an unhandled rejection out of the interval
    // callback — swallow it here, matching the `executeRun` stance.
    const tick = (schedule: ConnectorSchedule): void => {
      const pendingDispatch = dispatchIfDue(schedule)
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[scheduler] dispatch tick failed for ${schedule.connectorId}: ${message}`);
        });
      if (onDispatchSettled) {
        void pendingDispatch.finally(() => {
          try {
            onDispatchSettled();
          } catch {
            // A test observer cannot change dispatch behavior.
          }
        });
      }
    };

    for (const schedule of connectors) {
      // Check immediately, then on interval. Startup uses the same persisted
      // last-run/back-off gate as every later tick; restarting the server must
      // not bypass a connector's configured interval.
      tick(schedule);

      const timer = setDispatchInterval(
        () => {
          if (!runtime.running) {
            return;
          }
          tick(schedule);
        },
        Math.min(normalizeScheduleIntervalMs(schedule.intervalMs), 60_000)
      );

      runtime.timers.push(timer);
    }
  }

  // Stops dispatching; false when it was not running.
  function haltDispatching(): boolean {
    if (!runtime.running) {
      return false;
    }
    runtime.running = false;
    cancelHydrationWaits();
    for (const timer of runtime.timers) {
      clearDispatchInterval(timer);
    }
    runtime.timers.length = 0;
    return true;
  }

  async function invalidateAdmittedWork(): Promise<StopResult> {
    const bump = schedulerStore?.bumpScheduleGenerations?.bind(schedulerStore);
    if (!bump) {
      return { invalidated: true };
    }
    try {
      await bump(connectors.map(runtimeKey));
      return { invalidated: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] failed to invalidate admitted work on stop: ${message}`);
      return { error: message, invalidated: false };
    }
  }

  function retire(): void {
    if (haltDispatching()) retired = true;
  }

  function stop(): Promise<StopResult> {
    // Work admitted before this stop (a dispatch past its gates, a run queued for an
    // browser surface) must not start after a later start, so the schedules take a
    // fresh generation. `start()` waits for this write.
    if (haltDispatching()) {
      stopInvalidation = invalidateAdmittedWork();
    }
    return stopInvalidation;
  }

  function getHistory(): RunRecord[] {
    return [...runtime.history];
  }

  function getStats(): SchedulerStats {
    const stats: Record<string, SchedulerStats[string]> = {};
    for (const schedule of connectors) {
      const key = runtimeKey(schedule);
      const runs = runtime.history.filter((r) => (r.connectorInstanceId || r.connectorId) === key);
      stats[key] = {
        failed: runs.filter((r) => r.status === "failed").length,
        lastRun: runs.at(-1) ?? null,
        succeeded: runs.filter((r) => r.status === "succeeded").length,
        totalRecords: runs.reduce((sum, r) => sum + r.recordsEmitted, 0),
        totalRuns: runs.length,
      };
    }
    return stats;
  }

  return { getHistory, getStats, noteRunEnded, retire, start, stop };
}

// ─── Observations for the post-experiment memo ──────────────────────────────
//
// 1. Did this fit cleanly as runtime/reference architecture?
//    → YES. The scheduler uses runConnector() as a black box. It adds:
//      scheduling (interval-based), retry (exponential backoff), state
//      management (get/set callbacks), multi-connector coordination,
//      and history tracking. None of these affect the wire protocol.
//
// 2. Did it expose a real interoperability contract?
//    → NO. The scheduler is between the orchestrator and the local runtime.
//      Two independently-built PDPP servers would not need to agree on
//      scheduling, retry, or coordination — those are deployment choices.
//
// 3. What about grants?
//    → The scheduler does not track grants: a scheduled run uses the owner's
//      token, so nothing here sets a grant mode or disables a schedule for an
//      ended grant. Run-level grant support (`grantId`, grant-scoped state,
//      Collection Profile) lives in the runtime, not in this scheduler. A
//      refusal that names a grant is an ordinary final failure.
//
// 4. What would make orchestration need spec treatment?
//    → If multiple PDPP servers needed to coordinate collection across a
//      shared connector pool (distributed scheduling), that would need a
//      coordination protocol. But PDPP personal servers are per-user —
//      there's no shared pool. Orchestration stays local.
//
// 5. What is still NOT in this experiment that a production orchestrator needs?
//    → Credential management, richer observability (metrics and structured
//      logging), and connector update management. The experiment now handles
//      per-connector run locking and predictable start/stop semantics.
