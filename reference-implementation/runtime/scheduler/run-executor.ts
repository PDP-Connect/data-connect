// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Run-executor for the scheduler.
 *
 * Encapsulates executing one connector run attempt through retry/finalization
 * to a terminal RunRecord. Called by `executeRun` in scheduler.ts after the
 * pre-run gate cascade clears.
 *
 * Owns:
 *   - launchRun              — top-level launch: static-secret resolution,
 *                              managed-connector routing, state load, retry loop
 *   - runWithRetries         — retry loop over runSingleAttempt
 *   - runSingleAttempt       — one attempt: invoke connector, classify outcome
 *   - buildAttemptCall       — per-attempt call shape (trigger/automation mode)
 *   - finalizeSuccessOrFailure — persist + notify a success or non-exhausted failure
 *   - finalizeExhaustedFailure — persist + notify when retries are exhausted
 *   - routeScheduledManagedRun — managed-connector scheduled routing via controller
 *   - scheduledManagedConnectorLacksRoutingSeam — defer guard for missing seam
 *
 * Does NOT own: executeRun (the orchestration shell that sequences active-run
 * guard → preRunGate → launchRun), pre-run gate, or dispatch governor.
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  BROWSER_SURFACE_LEASE_STATUSES,
  // biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
} from "@opendatalabs/remote-surface/leases";
import { createTraceContext, emitSpineEvent, type SpineTraceContext } from "../../lib/spine.ts";
import { isSignInPageUnexpected, PRIVATE_DISPLAY_UNAVAILABLE, SIGN_IN_PAGE_UNEXPECTED } from "../../lib/sync-cause.ts";
import { describeRunConfigFailure, RunConfigBlockedError } from "../../server/connector-run-config.ts";
import type { SchedulerRunHistoryRecord } from "../../server/stores/scheduler-store.ts";
import { shouldFanoutAssistanceProgress } from "../../server/web-push-notifications.ts";
import type { ConnectorEnvironmentBinding } from "../connector-child-environment.ts";
import { type LaunchAuthority, runConnector } from "../index.ts";
import {
  type AutomationRefreshPolicy,
  projectRunAutomationPolicy,
  type RunAutomationMode,
  type RunTriggerKind,
} from "../run-automation-policy.ts";
import { type MarkKeyIfRefused, noteSavedKey, type SavedKeyStore } from "../refused-saved-key.ts";
import { createRunLogger, NOOP_RUN_BASE_LOGGER, type RunBaseLogger } from "../run-logger.ts";
import type { DispatchTicket } from "./admission.ts";
import { managedHistoryCount } from "./history-count.ts";
import type {
  AdmitSchedulerLaunch,
  RefreshOwnerToken,
  ConnectorSchedule,
  GetStateHandler,
  AssistanceHandler,
  InteractionHandler,
  IsManagedConnectorHandler,
  RegisterRunCancellationHandler,
  ResolveStaticSecretRunEnv,
  RunCompleteHandler,
  RunConnectorResult,
  RunManagedConnectorViaController,
  RunRecord,
  RunSource,
  SchedulerManifest,
  SchedulerOptions,
  SetStateHandler,
} from "../scheduler-domain-types.ts";
import { BROWSER_WAIT_PREFIX, endsFailureStreak, isBrowserWait } from "../scheduler-backoff.ts";
import {
  type RunConnectorError,
  isRunTokenRefused,
  shouldRetryRunFailure,
} from "../scheduler-retry-classifier.ts";
import { savedCollectionState } from "../saved-collection-state.ts";

// ─── Dep types ───────────────────────────────────────────────────────────────

/**
 * Runtime state cells the run-executor reads and mutates.
 * Passed by reference so mutations take effect in the shared runtime.
 */
export interface RunExecutorRuntimeState {
  readonly announcedBackoffClass: Map<string, string>;
  readonly announcedBlockedClass: Map<string, string>;
  readonly history: RunRecord[];
  running: boolean;
}

export interface RunExecutorDeps {
  /** See `SchedulerOptions.admitLaunch`. */
  admitLaunch?: AdmitSchedulerLaunch | null;
  /** See `SchedulerOptions.liveActiveRunId`. */
  liveActiveRunId?: SchedulerOptions["liveActiveRunId"];
  /** See `SchedulerOptions.refreshOwnerToken`. */
  refreshOwnerToken?: RefreshOwnerToken | null;
  /**
   * The dispatch deadline (`SchedulerOptions.dispatchLivenessCeilingMs`, resolved). A token renewal runs before the
   * attempt's lease and watchdog exist, so this bounds it: a renewal that has not settled by then counts as no token.
   * Absent, 0 or infinite: unbounded, as for the pre-launch gate.
   */
  dispatchLivenessCeilingMs?: number;
  /** Test-only clock seam for token-renewal deadlines; production keeps Node timers. */
  dispatchLivenessTimers?: WatchdogTimers;
  admitRunConnection:
    | ((input: {
        connectorId: string;
        connectorInstanceId: string | null;
        ownerSubjectId: string | null;
      }) => Promise<{ connectorId: string; connectorInstanceId: string; ownerSubjectId: string }>)
    | null;
  approvedEnvironmentBindings?: readonly ConnectorEnvironmentBinding[];
  approvedProxyConnectorIds?: readonly string[];
  blobUploadCredentialHooks?: import("../scheduler-domain-types.ts").SchedulerOptions["blobUploadCredentialHooks"];
  /** Test-only runtime ingest backoff; production keeps the runtime's real delay. */
  ingestRetrySleepForTest?: (ms: number) => Promise<void>;
  /** Optional launch seam for bounded executor tests; production uses the runtime. */
  runConnectorImpl?: typeof invokeRunConnector;
  getState: GetStateHandler;
  /**
   * Admission of an automatic dispatch (see `admitAutomaticStart`). Absent: every
   * ticket is valid, which suits a caller with no schedule table.
   */
  dispatchStillValid?: (ticket: DispatchTicket) => Promise<boolean>;
  isManagedConnector: IsManagedConnectorHandler;
  /**
   * Base structured logger to bind run identity onto (see
   * `runtime/run-logger.ts`). Optional: defaults to `NOOP_RUN_BASE_LOGGER`,
   * so existing callers/tests that construct `RunExecutorDeps` directly are
   * unaffected.
   */
  logger?: RunBaseLogger;
  maxRunWallClockMs: number;
  onAssistance?: AssistanceHandler;
  onInteraction: InteractionHandler;
  /** Test-only completion signal for the durable local-only phase event. */
  onLocalOnlyPhaseLatchedForTest?: () => void;
  /** Test-only observer for the actual connector-child spawn event. */
  onConnectorSpawnedForTest?: (pid: number) => void;
  /** Test-only clock seam for retry backoff; production keeps the configured delay. */
  retryBackoffForTest?: (ms: number) => Promise<void>;
  /** Test-only observer after each connector progress message refreshes the watchdog. */
  onProgressForTest?: () => void;
  onRunComplete: RunCompleteHandler;
  /** `recoveryOnly`: the run only fetched left-over details, so its end is not the anchor of the next slot. */
  persistLastRunTime: (
    connectorId: string,
    connectorInstanceId: string,
    lastRunTimeMs: number,
    recoveryOnly?: boolean
  ) => void;
  recordAndNotify: (record: RunRecord) => RunRecord;
  recordAndNotifyAwaited?: (record: RunRecord) => Promise<RunRecord>;
  referenceBaseUrl: string | null;
  registerRunCancellation: RegisterRunCancellationHandler | null | undefined;
  resolveStaticSecretRunEnv: ResolveStaticSecretRunEnv | null;
  resolveRunFileEnv?: ResolveStaticSecretRunEnv | null;
  savedKeyStore?: SavedKeyStore | null;
  rsUrl: string;
  runManagedConnectorViaController: RunManagedConnectorViaController | null;
  runtime: RunExecutorRuntimeState;
  schedulerStore:
    | Pick<NonNullable<SchedulerOptions["schedulerStore"]>, "appendRunHistory" | "deleteActiveRun" | "upsertActiveRun" | "getLatestSettledRunHistoryForProductByConnectionId">
    | null
    | undefined;
  setState: SetStateHandler;
  /**
   * Timer functions the attempt watchdog arms. Optional: defaults to the
   * global timers, so callers that do not care are unaffected. A test injects a
   * manual implementation to fire the watchdog at a chosen point instead of
   * racing a real wall-clock budget against process startup.
   */
  watchdogTimers?: WatchdogTimers;
}

// ─── Public interface ─────────────────────────────────────────────────────────

interface LaunchOptions {
  recoveryOnly?: boolean;
  savingResumeTry?: number;
  ticket?: DispatchTicket;
  beforeScheduledStart?: () => Promise<boolean>;
}

export interface RunExecutor {
  /**
   * Resolves `null` when nothing started and nothing is recorded: another run of
   * the source is active, or the scheduler or the schedule behind the `ticket`
   * was stopped since the ticket was minted.
   */
  launchRun: (
    schedule: ConnectorSchedule,
    isManual: boolean,
    automationPolicy: ReturnType<typeof projectRunAutomationPolicy>,
    options?: LaunchOptions
  ) => Promise<RunRecord | null>;
}

// ─── Local helpers (pure — no runtime dep) ───────────────────────────────────

function buildScheduledRunSource(connectorId: string): RunSource {
  return { id: connectorId, kind: "connector" };
}

function getManifestRefreshPolicy(manifest: SchedulerManifest | null | undefined): AutomationRefreshPolicy | null {
  const manifestObject = narrowState(manifest);
  const capabilities = manifestObject ? narrowState(manifestObject.capabilities) : null;
  const policy = capabilities ? narrowState(capabilities.refresh_policy) : null;
  return policy as AutomationRefreshPolicy | null;
}

function describeFailedRunResult(result: RunConnectorResult): RunConnectorError {
  return {
    checkpoint_summary: result.checkpoint_summary || null,
    connector_error: result.connector_error || null,
    // `failure_reason` and `terminal_reason` are two SEPARATE classification
    // channels, not a value and its fallback. `shouldRetryRunFailure` checks
    // each against its own set — `NON_RETRYABLE_FAILURE_REASONS` and
    // `NON_RETRYABLE_TERMINAL_REASONS` (scheduler-retry-classifier.ts:60,71)
    // — so folding a terminal reason into this field feeds it to a set that
    // was never meant to see it and silently changes retry classification.
    // `connector_protocol_violation` is forwarded because it is a member of
    // BOTH vocabularies; nothing else is.
    failure_reason:
      result.failure_message ||
      (result.terminal_reason === "connector_protocol_violation" ? result.terminal_reason : null),
    known_gaps: result.known_gaps || null,
    message: result.message || "unknown",
    records_emitted: result.records_emitted ?? 0,
    reported_records_emitted: result.reported_records_emitted ?? null,
    run_id: result.run_id || null,
    runtime_retryable: result.runtime_retryable ?? null,
    terminal_reason: result.terminal_reason || null,
    trace_id: result.trace_id || null,
  };
}

function schedulerStatusFromRuntimeResult(status: string | null | undefined): "cancelled" | "failed" | "succeeded" {
  if (status === "succeeded" || status === "cancelled") {
    return status;
  }
  return "failed";
}

function backoffDelayMs(attempt: number): number {
  // Exponential backoff capped at 30 s: 1 s, 2 s, 4 s, ...
  return Math.min(1000 * 2 ** (attempt - 1), 30_000);
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// True when a thrown error's message indicates the run was refused by the
// admission gate (admitRunConnection), rather than failing inside the
// connector itself. Both coerceRunError branches below reclassify this
// case to failure_reason/terminal_reason "permission_error" so it is never
// mistaken for a retryable connector defect.
function isAdmissionDeniedMessage(message: string): boolean {
  return message.includes("admitted run connection") || message.includes("admission did not authorize");
}

function coerceRunError(err: unknown): RunConnectorError {
  if (err instanceof RunConfigBlockedError) {
    return {
      failure_reason: err.reason,
      message: err.message,
      runtime_retryable: describeRunConfigFailure(err.reason)?.retryable ?? false,
    };
  }
  if (err && typeof err === "object") {
    const candidate = err as RunConnectorError;
    const message = candidate.message ?? (err instanceof Error ? err.message : "unknown");
    return {
      ...candidate,
      message,
      ...(isAdmissionDeniedMessage(message)
        ? { failure_reason: "permission_error", terminal_reason: "permission_error" as const }
        : {}),
    };
  }
  const message = typeof err === "string" ? err : "unknown";
  return isAdmissionDeniedMessage(message)
    ? { failure_reason: "permission_error", message, terminal_reason: "permission_error" }
    : { message };
}

function nowIso(): string {
  return new Date().toISOString();
}

function narrowState(state: unknown): Record<string, unknown> | null {
  if (state && typeof state === "object" && !Array.isArray(state)) {
    return state as Record<string, unknown>;
  }
  return null;
}

// `onProgress` is typed `unknown` at this boundary (see RunConnectorCall);
// only `phase_boundary` is read from it, so narrowing is intentionally this
// narrow rather than casting the whole payload to a wider connector-message type.
function extractPhaseBoundary(msg: unknown): { phase_boundary?: string } | undefined {
  const record = narrowState(msg);
  if (!record || typeof record.phase_boundary !== "string") {
    return;
  }
  return { phase_boundary: record.phase_boundary };
}

function displayNameForScheduledConnector(manifest: SchedulerManifest, connectorId: string): string {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  return typeof manifest?.display_name === "string" && manifest.display_name.trim()
    ? manifest.display_name.trim()
    : connectorId;
}

function withSchedulerInteractionContext(
  interaction: unknown,
  {
    connectorDisplayName,
    connectorId,
    connectorInstanceId,
    runId,
  }: { connectorDisplayName: string; connectorId: string; connectorInstanceId?: string; runId: string | null }
): unknown {
  if (!interaction || typeof interaction !== "object" || Array.isArray(interaction)) {
    return interaction;
  }
  return {
    ...interaction,
    connector_id: connectorId,
    ...(connectorInstanceId ? { connector_instance_id: connectorInstanceId } : {}),
    connector_display_name: connectorDisplayName,
    run_id: runId,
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

// ─── RunConnectorCall (internal) ──────────────────────────────────────────────

/** What stays the same over every attempt of one launch. */
interface RunAdmission {
  readonly beforeScheduledStart: LaunchOptions["beforeScheduledStart"];
  readonly markKeyIfRefused: MarkKeyIfRefused;
  readonly stillAdmitted: () => Promise<boolean>;
  readonly ticket: DispatchTicket | undefined;
}

interface RunConnectorCall {
  admitRunConnection?: Exclude<RunExecutorDeps["admitRunConnection"], null>;
  approvedEnvironmentBindings?: readonly ConnectorEnvironmentBinding[];
  approvedProxyConnectorIds?: readonly string[];
  automationMode?: RunAutomationMode;
  blobUploadToken?: string | null;
  cancelSignal?: AbortSignal | null;
  collectionMode: "full_refresh" | "incremental";
  connectorId: string;
  connectorInstanceId?: string;
  connectorPath: string;
  ingestRetrySleep?: (ms: number) => Promise<void>;
  manifest: SchedulerManifest;
  onInteraction: InteractionHandler;
  // `runtime/index.ts` (still JS) always calls this with the connector's raw
  // PROGRESS payload, typed `unknown` here to match RuntimeRunConnectorOptions
  // (runtime/index.d.ts). `msg.phase_boundary` (see
  // connector-protocol-phase-boundary.d.ts) is the only field this layer
  // reads from it, via the watchdog wrapper in createActiveRunAttemptLease,
  // which narrows before use.
  onProgress: (msg?: unknown) => void;
  onStarted?: (run: { run_id?: string | null; scenario_id?: string | null; trace_id?: string | null }) => void;
  onConnectorSpawnedForTest?: (pid: number) => void;
  ownerSubjectId: string;
  ownerToken: string;
  recoveryOnly?: boolean;
  referenceBaseUrl?: string | null;
  rsUrl: string;
  runEndsAt?: string;
  runId?: string;
  /** Which automatic try at resuming a sync that DataConnect could not save this run is; absent for any other run. */
  savingResumeTry?: number;
  state: Record<string, unknown> | null;
  staticSecretEnv?: Record<string, string> | null;
  usesUploadedFiles?: boolean;
  traceContext?: SpineTraceContext;
  triggerKind?: RunTriggerKind;
  withLaunchAuthority?: LaunchAuthority;
}

/** A run before its try reads the saved position: only a try that holds the source may read it. */
type LaunchCall = Omit<RunConnectorCall, "collectionMode" | "state">;

interface StartedRunInfo {
  runId: string;
  scenarioId: string;
  traceId: string;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readStartedRunInfo(run: Parameters<NonNullable<RunConnectorCall["onStarted"]>>[0]): StartedRunInfo | null {
  const runId = nonEmptyString(run?.run_id);
  if (!runId) {
    return null;
  }
  const traceId = nonEmptyString(run?.trace_id);
  if (!traceId) {
    return null;
  }
  return {
    runId,
    scenarioId: nonEmptyString(run?.scenario_id) ?? "default",
    traceId,
  };
}

async function invokeRunConnector(call: RunConnectorCall): Promise<RunConnectorResult> {
  // `runConnector` is still JS; its parameter signature is refined through
  // `runtime/index.d.ts`. The return shape is validated by the callers
  // (retry classifier + record builders) — they only read documented fields.
  // `withLaunchAuthority` is set per attempt from `admitLaunch`; the runtime
  // refuses a call that arrives without it.
  const raw = await runConnector(call);
  return raw as RunConnectorResult;
}

// ─── Attempt watchdog ─────────────────────────────────────────────────────────

/**
 * The watchdog's only timer need: run `callback` after `ms`, and be able to
 * cancel it. `setTimeout` returns the canceller, so the seam owns no handle
 * type and an implementation is never forced to fabricate a Node timer.
 */
export interface WatchdogTimers {
  setTimeout: (callback: () => void, ms: number) => () => void;
}

// The production default. `unref` keeps a pending watchdog from holding the
// process open on its own.
const GLOBAL_WATCHDOG_TIMERS: WatchdogTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref();
    return () => clearTimeout(handle);
  },
};

interface AttemptWatchdog {
  readonly endsAt: string | undefined;
  cancel: () => void;
  clear: () => void;
  /**
   * Called on every PROGRESS message. `extra` carries the connector's
   * `phase_boundary` marker (see connector-protocol-phase-boundary.d.ts) when
   * present — used to detect the local-only-phase transition below. Returns
   * `true` exactly once, on the call that latches the local-only phase, so
   * the caller can emit a durable record of the suppression on that single
   * edge rather than on every subsequent PROGRESS message. A disarmed safety
   * timer must not be an invisible decision: before this, `phase_boundary`
   * appeared in ZERO spine events across every run, so an operator seeing a
   * run exceed its ceiling could not tell "legitimately local-only" from
   * "the watchdog failed".
   */
  markProgress: (extra?: { phase_boundary?: string }) => boolean;
  readonly signal: AbortSignal;
  timedOut: () => boolean;
}

// A non-finite or non-positive budget means "no wall-clock ceiling" — the
// watchdog must never arm its timer in that case. Named once so the arm
// gate and the constructor's initial-arm decision cannot drift apart.
function isBoundedWallClock(maxRunWallClockMs: number): boolean {
  return Number.isFinite(maxRunWallClockMs) && maxRunWallClockMs > 0;
}

// `setTimeout` cannot delay past 2^31 - 1 ms: Node fires it almost at once.
// `budget * 4` can also overflow to Infinity, which reads as "unbounded", so a
// huge finite budget would silently lose its ceiling.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function clampTimerDelay(ms: number): number {
  return Math.min(Math.max(1, Math.trunc(ms)), MAX_TIMER_DELAY_MS);
}

export function createAttemptWatchdog(
  maxRunWallClockMs: number,
  timers: WatchdogTimers = GLOBAL_WATCHDOG_TIMERS
): AttemptWatchdog {
  const cancellation = new AbortController();
  let timedOut = false;
  let cancelTimer: (() => void) | null = null;
  let endsAt: string | undefined;
  const armTimer = (delayMs: number) => {
    cancelTimer?.();
    endsAt = new Date(Date.now() + delayMs).toISOString();
    cancelTimer = timers.setTimeout(() => {
      timedOut = true;
      cancellation.abort("run_timed_out");
    }, delayMs);
  };
  // Local-only work no longer has provider progress to reset the primary
  // watchdog. Keep the exemption bounded: four primary budgets is long enough
  // for the existing local materialization path while still guaranteeing that
  // a connector that stops making progress cannot survive until restart.
  const localOnlyPhaseMaxRunWallClockMs = isBoundedWallClock(maxRunWallClockMs)
    ? clampTimerDelay(maxRunWallClockMs * 4)
    : maxRunWallClockMs;
  // Set once a connector reports `phase_boundary: "local_only_phase_started"`
  // and never cleared for the rest of this attempt. `maxRunWallClockMs` is
  // sized for provider-rate-limited walks (external API pagination); once a
  // connector declares it has moved to purely local work (e.g. reading its
  // own already-downloaded archive into the store), that budget no longer
  // describes what the run is bound by, and re-arming the timer against it
  // would truncate durable local work exactly like the provider walk it was
  // never meant to bound. See run_1787407222861 (a Slack local sqlite→Postgres
  // ingest killed by this timer after slackdump's own external walk had
  // already finished).
  let localOnlyPhase = false;

  const arm = () => {
    if (!isBoundedWallClock(maxRunWallClockMs) || timedOut || localOnlyPhase || cancellation.signal.aborted) {
      return;
    }
    armTimer(clampTimerDelay(maxRunWallClockMs));
  };

  // Suppression is only real while a primary timer could still fire: with an
  // opt-out budget, after the watchdog fired, or after an owner cancel there is
  // nothing to suppress, and the caller must not record that it did.
  const canSuppressPrimaryBudget = () =>
    isBoundedWallClock(maxRunWallClockMs) && !timedOut && !cancellation.signal.aborted;

  const armLocalOnlyPhaseCeiling = () => {
    if (
      !isBoundedWallClock(localOnlyPhaseMaxRunWallClockMs) ||
      timedOut ||
      cancellation.signal.aborted
    ) {
      return;
    }
    armTimer(clampTimerDelay(localOnlyPhaseMaxRunWallClockMs));
  };

  if (isBoundedWallClock(maxRunWallClockMs)) {
    arm();
  }

  return {
    get endsAt() {
      return endsAt;
    },
    cancel() {
      if (!cancellation.signal.aborted) {
        cancellation.abort("owner_cancelled");
      }
    },
    clear() {
      cancelTimer?.();
      cancelTimer = null;
    },
    markProgress(extra) {
      if (extra?.phase_boundary === "local_only_phase_started" && !localOnlyPhase && canSuppressPrimaryBudget()) {
        localOnlyPhase = true;
        armLocalOnlyPhaseCeiling();
        // TRUE only on the latching call — the caller emits the durable trace.
        return true;
      }
      arm();
      return false;
    },
    signal: cancellation.signal,
    timedOut() {
      return timedOut;
    },
  };
}

function runTimedOutError(result: RunConnectorResult, maxRunWallClockMs: number): RunConnectorError {
  const message = `Scheduler run exceeded the ${maxRunWallClockMs}ms progress watchdog budget.`;
  return {
    // `result` is the connector's actual terminal RunConnectorResult at the
    // moment the watchdog killed it — runtime/index.ts's buildClosedRunResult
    // already computed real records_emitted/known_gaps/checkpoint_summary from
    // durable ingest accounting before resolving. A prior revision of this
    // function synthesized a fresh object carrying only classification fields
    // (failure_reason/terminal_reason/message/run_id/trace_id), which silently
    // discarded those already-correct counts and reported records_emitted: 0 /
    // known_gaps: [] / checkpoint_summary: null on every timed-out run
    // regardless of how much work it durably completed before being killed.
    checkpoint_summary: result.checkpoint_summary || null,
    connector_error: result.connector_error || null,
    failure_reason: "run_timed_out",
    known_gaps: result.known_gaps || null,
    message,
    records_emitted: result.records_emitted ?? 0,
    reported_records_emitted: result.reported_records_emitted ?? null,
    run_id: result.run_id ?? null,
    terminal_reason: "run_timed_out",
    trace_id: result.trace_id ?? null,
  };
}

// ─── Record builders ──────────────────────────────────────────────────────────

function buildSuccessOrFailureRecord({
  connectorId,
  connectorInstanceId,
  result,
  startedAt,
  attempt,
}: {
  attempt: number;
  connectorId: string;
  connectorInstanceId?: string;
  result: RunConnectorResult;
  startedAt: string;
}): RunRecord {
  return {
    attempt,
    checkpointSummary: result.checkpoint_summary || null,
    completedAt: nowIso(),
    connectorError: result.connector_error || null,
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    // Was hardcoded `null` unconditionally — every scheduled run's
    // run_history.failure_reason column stayed empty even on failure,
    // leaving `terminal_reason` (a coarse bucket) as the only classification
    // on record and `connector_error_json` as the only other evidence. The
    // runtime always computes a concise, run-specific failure_message (e.g.
    // "Run exceeded a connector assistance timeout.") and already emits it on
    // the terminal spine event; this was simply never read here.
    //
    // Deliberately does NOT fall back to `terminal_reason`. The two are
    // independent columns that callers read side by side — a run whose only
    // classification is its terminal bucket records `failureReason: null` and
    // `terminalReason: <bucket>`, and collapsing them would make the pair
    // report the same fact twice while erasing "there was no distinct
    // message." See `describeFailedRunResult` above for why the same
    // collapse is additionally unsafe on the retry-classification path.
    failureReason: result.status === "failed" &&
      (isSignInPageUnexpected(result.connector_error?.code, result.connector_error?.message) ||
       isSignInPageUnexpected(result.connector_error?.code, result.failure_message))
        ? SIGN_IN_PAGE_UNEXPECTED : result.failure_message || null,
    knownGaps: result.known_gaps || [],
    ...(typeof result.ordinary_schedule_read === "boolean" ? { factsJson: { ordinary_schedule_read: result.ordinary_schedule_read } } : {}),
    recordsEmitted: result.records_emitted || 0,
    reportedRecordsEmitted: result.reported_records_emitted ?? null,
    runId: result.run_id || null,
    source: buildScheduledRunSource(connectorId),
    startedAt,
    status: schedulerStatusFromRuntimeResult(result.status),
    terminalReason: result.terminal_reason || null,
    traceId: result.trace_id || null,
  };
}

function buildExhaustedFailureRecord({
  connectorId,
  connectorInstanceId,
  lastError,
  attempt,
}: {
  attempt: number;
  connectorId: string;
  connectorInstanceId?: string;
  lastError: RunConnectorError | null;
}): RunRecord {
  return {
    attempt,
    checkpointSummary: lastError?.checkpoint_summary || null,
    completedAt: nowIso(),
    connectorError: lastError?.connector_error || null,
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: lastError?.message || "unknown",
    failureReason: isSignInPageUnexpected(lastError?.connector_error?.code, lastError?.connector_error?.message) ||
      isSignInPageUnexpected(lastError?.connector_error?.code, lastError?.failure_reason)
      ? SIGN_IN_PAGE_UNEXPECTED : lastError?.failure_reason || null,
    knownGaps: lastError?.known_gaps || [],
    recordsEmitted: lastError?.records_emitted ?? 0,
    reportedRecordsEmitted: lastError?.reported_records_emitted ?? null,
    runId: lastError?.run_id || null,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "failed",
    terminalReason: lastError?.terminal_reason || null,
    traceId: lastError?.trace_id || null,
  };
}

function buildCredentialResolutionFailure(
  connectorId: string,
  message: string,
  connectorInstanceId?: string
): RunRecord {
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `static_secret_credential_unavailable: ${message}`,
    failureReason: "static_secret_credential_unavailable",
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "failed",
  };
}

/** The one refusal here that is not about the saved sign-in: the pages say what to enter (`lib/sync-cause.ts`). */
const APP_SETTINGS_MISSING = "provider_app_settings_missing";

function buildRunAdmissionFailure(connectorId: string, message: string, connectorInstanceId?: string): RunRecord {
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `run_connection_admission_failed: ${message}`,
    failureReason: "permission_error",
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "failed",
  };
}

const OWNER_REPAIR_CREDENTIAL_CODES = new Set(["credential_not_found", "credential_revoked", "credential_rejected"]);

function ownerRepairCredentialCode(err: unknown): string | null {
  if (!err || typeof err !== "object" || !("code" in err)) {
    return null;
  }
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && OWNER_REPAIR_CREDENTIAL_CODES.has(code) ? code : null;
}

function buildCredentialResolutionOwnerActionSkip(
  connectorId: string,
  code: string,
  message: string,
  connectorInstanceId?: string
): RunRecord {
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `needs_human_attention: ${code}: ${message}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

function buildBackoffClearedEvent(connectorId: string, resumedAt: string, connectorInstanceId?: string): RunRecord {
  const payload = JSON.stringify({ resumed_at: resumedAt });
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `schedule.back_off.cleared: ${payload}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

function buildBrowserSurfaceUnavailableSkip(
  connectorId: string,
  status: string,
  connectorInstanceId?: string
): RunRecord {
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `${BROWSER_WAIT_PREFIX}${status}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

/**
 * A managed connector's `runNow` early-returns with a raw
 * `BrowserSurfaceLeaseStatus` (`run-coordinator.ts`'s `buildBrowserSurfaceEarlyReturn`)
 * whenever the run never reached the connector at all — no browser surface
 * was available, one was still starting, or an already-waiting lease's grace
 * period expired. None of that is a connector execution outcome: nothing was
 * dispatched, so there is no collection evidence to report and no failure to
 * retry. `"cancelled"` is excluded: an owner-initiated cancel is already
 * handled as its own distinct `RunRecord.status` (see
 * `schedulerStatusFromRuntimeResult`), not a surface-unavailable skip.
 * `"leased"` is excluded: a leased surface is exactly the one status where
 * the connector goes on to actually run.
 *
 * Generic and connector-agnostic by construction: sourced directly from the
 * remote-surface package's own status vocabulary
 * (`BROWSER_SURFACE_LEASE_STATUSES`) rather than a hand-maintained string
 * list, so it can never drift out of sync with the lease statuses
 * `run-coordinator.ts` can actually return. The previous hand-maintained set
 * both mis-cased one entry (`"run_browser_surface_queued"`, which is never
 * a value `runNowResult.status` can hold — the real value is
 * `"waiting_for_browser_surface"`) and omitted `"deferred"`/
 * `"waiting_for_browser_surface"`/`"expired"`/`"released"` outright, so any
 * of those early-exit statuses fell through to
 * `buildManagedRunTerminalRecord` and were misclassified `"failed"` —
 * corrupting the connection's coverage axis (worst-wins degrade) for a run
 * that never touched the provider.
 */
const BROWSER_SURFACE_UNAVAILABLE_STATUSES: ReadonlySet<string> = new Set<string>(
  BROWSER_SURFACE_LEASE_STATUSES.filter((status) => status !== "cancelled" && status !== "leased")
);

function messageIndicatesRunAlreadyActive(normalizedMessage: string): boolean {
  return normalizedMessage.includes("run_already_active") || normalizedMessage.includes("already has an active run");
}

function messageIndicatesBrowserSurfaceLeaseActive(normalizedMessage: string): boolean {
  return (
    normalizedMessage.includes("idx_pg_browser_surface_leases_one_non_terminal_run") ||
    normalizedMessage.includes("browser_surface_leases") ||
    normalizedMessage.includes("non_terminal_run")
  );
}

function controllerRunNowDeferReason(err: unknown): string | null {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
  if (code === "run_browser_surface_queued") return "waiting_for_browser_surface";
  if (code === "run_already_active") {
    return "run_already_active";
  }
  const message = err instanceof Error ? err.message : String(err);
  const normalized = message.toLowerCase();
  if (messageIndicatesRunAlreadyActive(normalized)) {
    return "run_already_active";
  }
  if (messageIndicatesBrowserSurfaceLeaseActive(normalized)) {
    return "browser_surface_lease_active";
  }
  return null;
}

/**
 * `routeScheduledManagedRun` result for a dispatch that was invalidated before
 * the controller started a run, or that found another run of the source active. Not `null`: that means "not a managed connector",
 * and sends the dispatch to the direct route.
 */
const MANAGED_DISPATCH_DROPPED = Symbol("managed-dispatch-dropped");

// ─── Factory ─────────────────────────────────────────────────────────────────

export function createRunExecutor(deps: RunExecutorDeps): RunExecutor {
  const {
    admitLaunch,
    liveActiveRunId,
    refreshOwnerToken = null,
    dispatchLivenessCeilingMs = Number.POSITIVE_INFINITY,
    dispatchLivenessTimers,
    admitRunConnection,
    approvedEnvironmentBindings,
    approvedProxyConnectorIds,
    blobUploadCredentialHooks,
    ingestRetrySleepForTest,
    getState,
    runConnectorImpl = invokeRunConnector,
    dispatchStillValid,
    isManagedConnector,
    logger: baseLogger = NOOP_RUN_BASE_LOGGER,
    maxRunWallClockMs,
    onAssistance,
    onInteraction,
    onConnectorSpawnedForTest,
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
    watchdogTimers,
  } = deps;

  async function appendRunHistoryBestEffort(record: RunRecord, connectorId: string): Promise<void> {
    if (!schedulerStore) {
      return;
    }
    // A synchronous store (SQLite) throws instead of rejecting; both are best-effort.
    try {
      await schedulerStore.appendRunHistory(toStoredRunRecord(record));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] failed to persist run history for ${connectorId}: ${message}`);
      createRunLogger(baseLogger, {
        connectorId,
        connectorInstanceId: record.connectorInstanceId,
        runId: record.runId,
      }).error(`failed to persist run history: ${message}`, { phase: "run_history_persist" });
    }
  }

  // Appends `record` to in-memory + durable history and stamps the
  // connector's run time. The store append is best-effort, but its
  // settlement is awaited so a later transition cannot overtake this row.
  async function persistRunHistory(record: RunRecord, connectorId: string, connectorInstanceId: string): Promise<void> {
    runtime.history.push(record);
    await appendRunHistoryBestEffort(record, connectorId);
    persistLastRunTime(connectorId, connectorInstanceId, Date.now(), record.recoveryOnly);
  }

  async function recordAndNotifyDurably(record: RunRecord): Promise<RunRecord> {
    if (recordAndNotifyAwaited) {
      return recordAndNotifyAwaited(record);
    }
    if (!schedulerStore) {
      return recordAndNotify(record);
    }
    runtime.history.push(record);
    await appendRunHistoryBestEffort(record, record.connectorId);
    onRunComplete(record);
    return record;
  }

  // Emits a one-shot `schedule.back_off.cleared` transition marker iff this
  // success ended an announced back-off (or blocked) streak, and resets both
  // announce-once maps so a future degradation can re-promote (and
  // re-announce). The `evaluateBackoffDispatch` gate also clears
  // `announcedBackoffClass` when it next observes no back-off applied, but
  // doing it here keeps the timeline event ordering tight (success →
  // cleared in the same tick). `wasAnnouncedBackoff`/`wasAnnouncedBlocked`
  // must be captured BEFORE this call by the caller, since a success is
  // about to be recorded and this checks the PRE-success streak state.
  async function emitBackoffClearedIfStreakEnded(
    record: RunRecord,
    connectorId: string,
    connectorInstanceId: string,
    wasAnnouncedBackoff: boolean,
    wasAnnouncedBlocked: boolean
  ): Promise<void> {
    // A certified partial-progress run ends the streak for the counter, so it
    // must also reset the announce-once cells, or the next real blockage of the
    // same class would be suppressed as already announced.
    // A run for left-over details did not read the source, so its success ends no streak.
    if (record.recoveryOnly || !endsFailureStreak(record) || !(wasAnnouncedBackoff || wasAnnouncedBlocked)) {
      return;
    }
    runtime.announcedBackoffClass.delete(connectorInstanceId);
    runtime.announcedBlockedClass.delete(connectorInstanceId);
    await recordAndNotifyDurably(buildBackoffClearedEvent(connectorId, record.completedAt, connectorInstanceId));
  }

  async function finalizeSuccessOrFailure(
    schedule: ConnectorSchedule,
    result: RunConnectorResult,
    startedAt: string,
    attempt: number,
    recoveryOnly: boolean
  ): Promise<RunRecord> {
    const { connectorId, connectorInstanceId = connectorId } = schedule;
    const record: RunRecord = {
      ...buildSuccessOrFailureRecord({
        attempt,
        connectorId,
        connectorInstanceId,
        result,
        startedAt,
      }),
      ...(recoveryOnly ? { recoveryOnly } : {}),
    };

    // Capture pre-success streak state so the post-record streak-cleared
    // check below observes state as of BEFORE this success, not after.
    const wasAnnouncedBackoff = runtime.announcedBackoffClass.has(connectorInstanceId);
    const wasAnnouncedBlocked = runtime.announcedBlockedClass.has(connectorInstanceId);

    await persistRunHistory(record, connectorId, connectorInstanceId);

    if (result.status === "succeeded" && result.state !== undefined) {
      await setState(connectorId, result.state, connectorInstanceId);
    }

    onRunComplete(record);
    await emitBackoffClearedIfStreakEnded(
      record,
      connectorId,
      connectorInstanceId,
      wasAnnouncedBackoff,
      wasAnnouncedBlocked
    );

    return record;
  }

  // A single attempt's outcome: either "done" (return this record) or
  // "retry" (loop again) or "give-up" (break and fall through to the
  // exhausted-failure branch). Factoring the per-attempt classification
  // out keeps `runWithRetries` a short state machine.
  type AttemptOutcome =
    | { kind: "done"; record: RunRecord }
    // The connector did not start: the dispatch was invalidated, or another run of this source holds it.
    | { kind: "dropped" }
    | { kind: "give-up"; error: RunConnectorError | null }
    | { kind: "retry"; error: RunConnectorError };

  // The durable active-run store is only usable when both methods this
  // lease needs are present; a partially-implemented store (e.g. a test
  // double or an older store version) is treated the same as "no store".
  function selectActiveRunStore(): RunExecutorDeps["schedulerStore"] | null {
    return schedulerStore &&
      typeof schedulerStore.upsertActiveRun === "function" &&
      typeof schedulerStore.deleteActiveRun === "function"
      ? schedulerStore
      : null;
  }

  // An explicit contention refusal is separate from failure to read or write
  // the reservation store. Neither permits an untracked connector to start.
  async function reserveActiveRunRow(
    activeRunStore: RunExecutorDeps["schedulerStore"] | null,
    connectorId: string,
    connectorInstanceId: string,
    attempt: number,
    runId: string,
    startedAt: string,
    traceContext: SpineTraceContext
  ): Promise<"admitted" | "contended" | "store_error"> {
    if (!activeRunStore) {
      return "admitted";
    }
    try {
      const upserted = await activeRunStore.upsertActiveRun({
        connector_id: connectorId,
        connector_instance_id: connectorInstanceId,
        run_generation: attempt,
        run_id: runId,
        scenario_id: traceContext.scenario_id,
        started_at: startedAt,
        trace_id: traceContext.trace_id,
      });
      return upserted === false ? "contended" : "admitted";
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] failed to reserve active run for ${connectorId}: ${message}`);
      createRunLogger(baseLogger, { connectorId, connectorInstanceId, runId }).error(
        `failed to reserve active run: ${message}`,
        { phase: "active_run_reserve" }
      );
      return "store_error";
    }
  }

  // The run already logged as holding each connection, so that one long run does not write a line per tick.
  const loggedHolder = new Map<string, string>();

  /** Whether the run that holds the stored active-run row still lives. A row of an ended run is cleared. */
  async function heldByLiveRun(connectorId: string, connectorInstanceId: string): Promise<boolean> {
    if (!liveActiveRunId) {
      return true;
    }
    const log = createRunLogger(baseLogger, { connectorId, connectorInstanceId, runId: null });
    try {
      const holder = await liveActiveRunId(connectorInstanceId);
      if (holder !== null && loggedHolder.get(connectorInstanceId) !== holder) {
        loggedHolder.set(connectorInstanceId, holder);
        log.warn("scheduled run not started: another run of this source has not ended", { active_run_id: holder });
      }
      return holder !== null;
    } catch (err) {
      log.warn("scheduled run not started: could not tell whether the run of this source has ended", { err: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // Wraps the caller's onStarted so it also registers this attempt's
  // cancellation handle once the connector reports a real run id/trace id.
  // The unregister handle is written into `unregisterCancellationBox` (owned
  // by the caller) rather than returned, since onStarted fires later,
  // asynchronously, from inside the connector run — the caller's `clear()`
  // needs a box it can read after this callback may have already run.
  function registerAttemptCancellation(
    originalOnStarted: RunConnectorCall["onStarted"],
    admitted: boolean,
    watchdog: AttemptWatchdog,
    connectorId: string,
    connectorInstanceId: string,
    ownerSubjectId: string,
    unregisterCancellationBox: { value: (() => void) | null }
  ): NonNullable<RunConnectorCall["onStarted"]> {
    return (run) => {
      originalOnStarted?.(run);
      // Only a genuinely admitted attempt with a real run id/trace id gets a
      // cancellation handle — an unadmitted attempt has no watchdog worth
      // cancelling, and readStartedRunInfo must not even run for it.
      const startedRun = admitted ? readStartedRunInfo(run) : null;
      if (!startedRun) {
        return;
      }
      unregisterCancellationBox.value =
        registerRunCancellation?.({
          cancel: () => watchdog.cancel(),
          connectorId,
          connectorInstanceId,
          ownerSubjectId,
          runId: startedRun.runId,
        }) ?? null;
    };
  }

  // Durable record that a suppressed safety timer happened: nothing else
  // persists this decision (see run-executor.ts's `localOnlyPhase` comment),
  // so an operator watching a run exceed `maxRunWallClockMs` has no way to
  // tell "legitimately in a local-only phase" from "the watchdog failed to
  // fire" without reading source. Fire-and-forget with log-and-continue on
  // failure, matching `reserveActiveRunRow`/`activeRunStore.deleteActiveRun`
  // — a lost spine write must not fail or delay the run itself.
  function emitLocalOnlyPhaseLatchedEvent(
    connectorId: string,
    connectorInstanceId: string,
    runId: string,
    traceContext: SpineTraceContext,
    startedAt: string,
    onAttemptSettled?: () => void
  ): void {
    const notifyAttemptSettled = () => {
      try {
        onAttemptSettled?.();
      } catch {
        // The test observer must not affect the run's outcome.
      }
    };
    emitSpineEvent({
      actor_id: connectorId,
      actor_type: "runtime",
      data: {
        connector_instance_id: connectorInstanceId,
        disarmed_timer_ms: maxRunWallClockMs,
        elapsed_ms: Date.now() - Date.parse(startedAt),
        phase_boundary: "local_only_phase_started",
      },
      event_type: "run.local_only_phase_started",
      object_id: runId,
      object_type: "run",
      run_id: runId,
      scenario_id: traceContext.scenario_id,
      source_id: connectorId,
      source_kind: "connector",
      trace_id: traceContext.trace_id,
    }).then(
      notifyAttemptSettled,
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[scheduler] failed to emit local_only_phase_started spine event for ${connectorId}: ${message}`);
        createRunLogger(baseLogger, { connectorId, connectorInstanceId, runId }).error(
          `failed to emit local_only_phase_started spine event: ${message}`,
          { phase: "local_only_phase_started" }
        );
        notifyAttemptSettled();
      }
    );
  }

  // Per-attempt blob upload credential for runs this scheduler launches through
  // `runConnector` directly. Controller-routed runs mint their own.
  function mintAttemptBlobUploadToken(schedule: ConnectorSchedule, call: LaunchCall, runId: string): string | null {
    if (!blobUploadCredentialHooks) {
      return null;
    }
    const token = randomBytes(32).toString("hex");
    try {
      blobUploadCredentialHooks.register({
        connectorId: schedule.connectorId,
        connectorInstanceId: schedule.connectorInstanceId ?? schedule.connectorId,
        ownerSubjectId: call.ownerSubjectId,
        runId,
        token,
      });
    } catch {
      // Do not expose arbitrary hook errors or continue without upload authority.
      throw Object.assign(new Error("blob_upload_credential_unavailable"), {
        failure_reason: "permission_error",
        terminal_reason: "permission_error" as const,
        run_id: runId,
        trace_id: call.traceContext?.trace_id ?? null,
      });
    }
    return token;
  }

  function revokeAttemptBlobUploadToken(runId: string): void {
    try {
      blobUploadCredentialHooks?.revoke({ runId });
    } catch {
      // Cleanup remains best-effort, but a failed revoke must be observable.
      console.error(`[scheduler] blob upload credential revoke failed for ${runId}`);
    }
  }

  // The durable active-run lease + wall-clock watchdog for one attempt. Wraps the
  // caller's LaunchCall so `onStarted` persists an active-run row and
  // `onProgress` feeds the watchdog; `clear()` (run in runSingleAttempt's finally)
  // awaits the pending upsert then deletes the row.
  async function createActiveRunAttemptLease(
    schedule: ConnectorSchedule,
    call: LaunchCall,
    attempt: number,
    startedAt: string
  ): Promise<{
    call: LaunchCall;
    reservation: "admitted" | "contended" | "store_error";
    watchdog: ReturnType<typeof createAttemptWatchdog>;
    clear: () => Promise<void>;
  }> {
    const { connectorId, connectorInstanceId = connectorId } = schedule;
    const originalOnProgress = call.onProgress;
    const activeRunStore = selectActiveRunStore();
    const watchdog = createAttemptWatchdog(maxRunWallClockMs, watchdogTimers);
    // A cryptographically strong UUID keeps this fallback globally
    // collision-resistant: run_id is the sole uniqueness key for the durable
    // STREAM_EVIDENCE claim registry, and a millisecond-granularity fallback
    // can collide across unrelated concurrent runs. In practice
    // buildAttemptCall always populates call.runId before this is reached,
    // so this is a defensive fallback for direct callers of this function.
    const runId = call.runId || `run_${randomUUID()}`;
    const traceContext = call.traceContext ?? createTraceContext();
    const reserve = () =>
      reserveActiveRunRow(activeRunStore, connectorId, connectorInstanceId, attempt, runId, startedAt, traceContext);
    let reservation = await reserve();
    if (reservation === "contended" && !(await heldByLiveRun(connectorId, connectorInstanceId))) {
      reservation = await reserve();
    }
    const admitted = reservation === "admitted";
    const unregisterCancellationBox: { value: (() => void) | null } = { value: null };

    const leasedCall: LaunchCall = {
      ...call,
      blobUploadToken: null,
      cancelSignal: watchdog.signal,
      onProgress: (msg) => {
        const suppressedWallClock = watchdog.markProgress(extractPhaseBoundary(msg));
        if (suppressedWallClock) {
          emitLocalOnlyPhaseLatchedEvent(
            connectorId,
            connectorInstanceId,
            runId,
            traceContext,
            startedAt,
            deps.onLocalOnlyPhaseLatchedForTest
          );
        }
        originalOnProgress(msg);
        try {
          deps.onProgressForTest?.();
        } catch {
          // A test observer cannot change scheduler behavior.
        }
        if (suppressedWallClock) {
          // The run just disarmed its own wall-clock watchdog. Record it through
          // the SAME progress channel the timeline already persists, so the
          // decision leaves a trace instead of being reconstructable only by
          // reading source inside a container.
          originalOnProgress({
            message: `runtime.wall_clock_watchdog_suppressed {"reason":"local_only_phase_started","disarmed_budget_ms":${String(maxRunWallClockMs)}}`,
            stream: null,
          } as Parameters<typeof originalOnProgress>[0]);
        }
      },
      onStarted: registerAttemptCancellation(
        call.onStarted,
        admitted,
        watchdog,
        connectorId,
        connectorInstanceId,
        schedule.ownerSubjectId,
        unregisterCancellationBox
      ),
      runId,
      traceContext,
    };

    const clear = async (): Promise<void> => {
      try {
        unregisterCancellationBox.value?.();
      } catch {
        console.error(`[scheduler] cancellation unregister failed for ${runId}`);
      } finally {
        unregisterCancellationBox.value = null;
        watchdog.clear();
        // Also revoke if register partly mutated its registry before throwing.
        revokeAttemptBlobUploadToken(runId);
      }
      if (admitted && activeRunStore) {
        await Promise.resolve(activeRunStore.deleteActiveRun(connectorInstanceId, runId)).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[scheduler] failed to clear active run ${runId} for ${connectorId}: ${message}`);
          createRunLogger(baseLogger, { connectorId, connectorInstanceId, runId }).error(
            `failed to clear active run: ${message}`,
            { phase: "active_run_clear" }
          );
        });
      }
    };

    return { reservation, call: leasedCall, clear, watchdog };
  }

  // A failure the scheduler retries. A refused run token is retried only when a
  // new token can be had: the same one would be refused again.
  function mayRetryRunFailure(err: RunConnectorError | null | undefined): boolean {
    return shouldRetryRunFailure(err) && (!isRunTokenRefused(err) || refreshOwnerToken !== null);
  }

  // The token a scheduled run starts with: a live one for the owner. If none can be had the schedule's own
  // token is sent, and a refusal of it is then handled like any refused run token.
  async function ownerTokenForRun(ownerSubjectId: string, scheduled: string): Promise<string> {
    return (await ownerTokenForRetry(ownerSubjectId, scheduled)) ?? scheduled;
  }

  // The token to send on the next attempt: a new one after the server refused the last. Null when none could be had,
  // which ends the retries: the renewal failed, came back empty, came back as the token just refused, or did not
  // settle within the dispatch deadline (it runs before the attempt's lease and watchdog, so nothing else bounds it).
  async function ownerTokenForRetry(ownerSubjectId: string | undefined, current: string): Promise<string | null> {
    if (!refreshOwnerToken || ownerSubjectId === undefined) {
      return null;
    }
    let cancelTimer: (() => void) | undefined;
    try {
      const renewal = Promise.resolve(refreshOwnerToken(ownerSubjectId));
      const next =
        Number.isFinite(dispatchLivenessCeilingMs) && dispatchLivenessCeilingMs > 0
          ? await Promise.race([
              renewal,
              new Promise<null>((resolve) => {
                cancelTimer = (dispatchLivenessTimers ?? GLOBAL_WATCHDOG_TIMERS).setTimeout(
                  () => resolve(null),
                  dispatchLivenessCeilingMs
                );
              }),
            ])
          : await renewal;
      return next && next !== current ? next : null;
    } catch {
      return null;
    } finally {
      cancelTimer?.();
    }
  }

  async function runSingleAttempt(
    schedule: ConnectorSchedule,
    call: LaunchCall,
    attempt: number,
    { markKeyIfRefused, stillAdmitted, beforeScheduledStart }: RunAdmission
  ): Promise<AttemptOutcome> {
    const { maxRetries = 2 } = schedule;
    const startedAt = nowIso();
    const lease = await createActiveRunAttemptLease(schedule, call, attempt, startedAt);
    const { watchdog } = lease;

    try {
      // Lease acquisition awaits the durable store, so the scheduler may have
      // been stopped or the schedule disabled meanwhile; the same goes for the
      // state read below. `finally` releases the lease on a drop.
      if (!(await stillAdmitted())) {
        return { kind: "dropped" };
      }
      if (lease.reservation === "store_error") {
        return {
          kind: "give-up",
          error: {
            failure_reason: "store_unreadable",
            message: "Failed to reserve active run in scheduler storage.",
          },
        };
      }
      if (lease.reservation === "contended") {
        return { kind: "dropped" };
      }
      // Read for each try, and only now: while the run is reserved, a start date that moves back is refused, so no
      // position it removes can be read here and saved again.
      const state = savedCollectionState(
        await getState(schedule.connectorId, schedule.connectorInstanceId ?? schedule.connectorId)
      );
      if (!(await stillAdmitted())) {
        return { kind: "dropped" };
      }
      if (admitLaunch) {
        // Start what is installed now, under the lifecycle lock; the path and
        // manifest captured when the schedule was built may be a replaced version.
        const admission = await admitLaunch(schedule);
        lease.call.connectorPath = admission.connectorPath;
        lease.call.manifest = admission.manifest;
        lease.call.withLaunchAuthority = admission.withLaunchAuthority(lease.call.cancelSignal ?? undefined);
      }
      if (beforeScheduledStart && !(await beforeScheduledStart())) return { kind: "dropped" };
      if (resolveRunFileEnv && lease.call.runId) {
        const fileEnv = await resolveRunFileEnv({
          connectorId: schedule.connectorId,
          connectorInstanceId: schedule.connectorInstanceId ?? schedule.connectorId,
          ownerSubjectId: call.ownerSubjectId,
          runId: lease.call.runId,
        });
        if (fileEnv) {
          lease.call.staticSecretEnv = fileEnv;
          lease.call.usesUploadedFiles = true;
        }
        if (!(await stillAdmitted())) return { kind: "dropped" };
      }
      lease.call.blobUploadToken = mintAttemptBlobUploadToken(schedule, lease.call, lease.call.runId!);
      const runEndsAt = watchdog.endsAt;
      const result = await runConnectorImpl({
        ...lease.call,
        collectionMode: state ? "incremental" : "full_refresh",
        // The connector can plan against the current attempt deadline. Later
        // progress can extend this watchdog after the child has started.
        ...(runEndsAt ? { runEndsAt } : {}),
        state,
      });
      await markKeyIfRefused({ env: lease.call.staticSecretEnv ?? null, result });
      if (watchdog.timedOut()) {
        return { error: runTimedOutError(result, maxRunWallClockMs), kind: "give-up" };
      }
      const candidateError: RunConnectorError = {
        connector_error: result.connector_error || null,
        failure_reason: result.terminal_reason === "connector_protocol_violation" ? result.terminal_reason : null,
        known_gaps: result.known_gaps || null,
        runtime_retryable: result.runtime_retryable ?? null,
        terminal_reason: result.terminal_reason || null,
      };

      if (result.status !== "succeeded" && result.status !== "cancelled" && attempt <= maxRetries && mayRetryRunFailure(candidateError)) {
        return { error: describeFailedRunResult(result), kind: "retry" };
      }

      const record = await finalizeSuccessOrFailure(schedule, result, startedAt, attempt, call.recoveryOnly === true);
      return { kind: "done", record };
    } catch (err) {
      const error = coerceRunError(err);
      if (attempt <= maxRetries && mayRetryRunFailure(error)) {
        return { error, kind: "retry" };
      }
      return { error, kind: "give-up" };
    } finally {
      await lease.clear();
    }
  }

  function buildAttemptCall(schedule: ConnectorSchedule, call: LaunchCall, attempt: number): LaunchCall {
    const attemptTriggerKind: RunTriggerKind = attempt === 1 ? (call.triggerKind ?? "scheduled") : "retry";
    const attemptPolicy = projectRunAutomationPolicy({
      ownerAssisted: schedule.ownerAssisted === true,
      refreshPolicy: getManifestRefreshPolicy(schedule.manifest),
      triggerKind: attemptTriggerKind,
    });
    return {
      ...call,
      automationMode: attemptPolicy.automation_mode,
      // A cryptographically strong UUID keeps this fallback globally
      // collision-resistant across concurrently dispatched schedules (two
      // connectors triggered in the same scheduler tick, both on their first
      // attempt, previously produced an identical run_<ms>_1 id). The
      // `_${attempt}` suffix is kept for attempt-number diagnostics.
      runId: call.runId ?? `run_${randomUUID()}_${attempt}`,
      traceContext: call.traceContext ?? createTraceContext(),
      triggerKind: attemptPolicy.trigger_kind,
    };
  }

  // Drains the durable failure record for an exhausted-retries run: history,
  // store append, last-run timestamp, terminal-grant handling, completion
  // notification. Pulled out so `runWithRetries` only orchestrates the retry
  // loop and trusts this helper for the failure tail.
  async function finalizeExhaustedFailure(
    schedule: ConnectorSchedule,
    lastError: RunConnectorError | null,
    attempt: number,
    recoveryOnly: boolean
  ): Promise<RunRecord> {
    const { connectorId, connectorInstanceId = connectorId } = schedule;
    const failRecord: RunRecord = {
      ...buildExhaustedFailureRecord({
        attempt,
        connectorId,
        connectorInstanceId,
        lastError,
      }),
      ...(recoveryOnly ? { recoveryOnly } : {}),
    };
    // persistRunHistory stamps the run time, so a store_unreadable give-up is not retried at once.
    await persistRunHistory(failRecord, connectorId, connectorInstanceId);
    onRunComplete(failRecord);
    return failRecord;
  }

  // `admission` is the automatic-dispatch guard: it is consulted before every
  // attempt (the first and each retry, after the back-off sleep) and again after
  // the attempt's lease is acquired. A dispatch dropped before any attempt ran
  // resolves `null` and records nothing; one dropped between retries records the
  // failure of the attempt that did run.
  async function runWithRetries(
    schedule: ConnectorSchedule,
    call: LaunchCall,
    admission: RunAdmission
  ): Promise<RunRecord | null> {
    const { maxRetries = 2 } = schedule;
    let attempt = 0;
    let lastError: RunConnectorError | null = null;
    let attemptCall = call;

    while (attempt <= maxRetries) {
      // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
      if (!(runtime.running && (await admission.stillAdmitted()))) {
        break;
      }
      // biome-ignore lint/style/noIncrementDecrement: The explicit counter update preserves this loop’s evaluation order.
      attempt++;

      // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
      const outcome = await runSingleAttempt(
        schedule,
        buildAttemptCall(schedule, attemptCall, attempt),
        attempt,
        admission
      );
      if (outcome.kind === "done") {
        return outcome.record;
      }
      if (outcome.kind === "dropped") {
        attempt -= 1;
        break;
      }
      lastError = outcome.error;
      if (outcome.kind === "give-up") {
        break;
      }
      if (isRunTokenRefused(lastError)) {
        // biome-ignore lint/performance/noAwaitInLoops: The new token must be in hand before the next attempt starts.
        const nextOwnerToken = await ownerTokenForRetry(schedule.ownerSubjectId, attemptCall.ownerToken);
        if (nextOwnerToken === null) {
          break;
        }
        attemptCall = { ...attemptCall, ownerToken: nextOwnerToken };
      }
      await (deps.retryBackoffForTest ?? sleep)(backoffDelayMs(attempt));
    }

    if (attempt === 0) {
      return null;
    }
    return finalizeExhaustedFailure(schedule, lastError, attempt, call.recoveryOnly === true);
  }

  function scheduledManagedConnectorLacksRoutingSeam(
    isManual: boolean,
    via: RunManagedConnectorViaController | null | undefined,
    connectorId: string
  ): boolean {
    return !(isManual || via) && isManagedConnector(connectorId);
  }

  // Routes a scheduled managed-connector run through controller.runNow and
  // maps every outcome (contention, controller failure, surface unavailable,
  // terminal success/failure) to a RunRecord. Returns null when runNowResult
  // is null, signalling that the connector is not managed and launchRun should
  // fall through to the runWithRetries path.
  // Failure RunRecord for a managed run whose controller `runNow` THREW a
  // non-deferrable error. Extracted from routeScheduledManagedRun verbatim.
  function buildManagedRunControllerFailure(
    connectorId: string,
    connectorInstanceId: string,
    startedAt: string,
    message: string,
    attempt = 1,
    recoveryOnly = false
  ): RunRecord {
    return {
      attempt,
      ...(recoveryOnly ? { recoveryOnly } : {}),
      checkpointSummary: null,
      completedAt: nowIso(),
      connectorId,
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      connectorInstanceId: connectorInstanceId ?? null,
      error: `controller_run_now_failed: ${message}`,
      knownGaps: [],
      recordsEmitted: 0,
      source: buildScheduledRunSource(connectorId),
      startedAt,
      status: "failed",
    };
  }

  // Terminal RunRecord for a managed run whose controller `runNow` RETURNED a
  // result (succeeded/failed). Extracted from routeScheduledManagedRun verbatim.
  function buildManagedRunTerminalRecord(
    connectorId: string,
    connectorInstanceId: string,
    startedAt: string,
    runNowResult: NonNullable<Awaited<ReturnType<RunManagedConnectorViaController>>>,
    attempt = 1,
    recoveryOnly = false
  ): RunRecord {
    return {
      attempt,
      ...(recoveryOnly ? { recoveryOnly } : {}),
      checkpointSummary: runNowResult.checkpoint_summary || null,
      completedAt: nowIso(),
      connectorError: runNowResult.connector_error || null,
      connectorId,
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      connectorInstanceId: connectorInstanceId ?? null,
      ...(runNowResult.failure_message ? { error: runNowResult.failure_message } : {}),
      failureReason: runNowResult.failure_reason || null,
      knownGaps: runNowResult.known_gaps || [],
      ...managedHistoryCount(runNowResult.records_emitted),
      runId: runNowResult.run_id ?? null,
      source: buildScheduledRunSource(connectorId),
      startedAt,
      status: schedulerStatusFromRuntimeResult(runNowResult.status),
      terminalReason: runNowResult.terminal_reason || null,
      traceId: runNowResult.trace_id ?? null,
    };
  }

  // Lease states can change on every look while the source is still
  // waiting. Keep one entry until an attempt ends for this same source.
  async function noteBrowserWait(connectorId: string, key: string, reason: string, stillAdmitted: () => Promise<boolean>): Promise<RunRecord | typeof MANAGED_DISPATCH_DROPPED> {
    const latest = runtime.history.findLast(record =>
      (record.connectorInstanceId || record.connectorId) === key && (record.status !== "skipped" || isBrowserWait(record))
    );
    // Hydration deliberately leaves out skips. Look up the last wait
    // or attempt separately so it never takes a failure's history slot.
    const stored = await schedulerStore?.getLatestSettledRunHistoryForProductByConnectionId?.(key, undefined, BROWSER_WAIT_PREFIX);
    if (stored ? isBrowserWait(stored) : latest && isBrowserWait(latest)) return MANAGED_DISPATCH_DROPPED;
    if (!(await stillAdmitted())) return MANAGED_DISPATCH_DROPPED;
    return recordAndNotifyDurably(buildBrowserSurfaceUnavailableSkip(connectorId, reason, key));
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This protocol transition owns ordered state invariants that must remain local.
  async function routeScheduledManagedRun(
    via: RunManagedConnectorViaController,
    connectorId: string,
    connectorInstanceId: string,
    ownerToken: string,
    ownerSubjectId: string,
    options: LaunchOptions & {
      maxRetries?: number;
      stillAdmitted: () => Promise<boolean>;
    }
  ): Promise<RunRecord | typeof MANAGED_DISPATCH_DROPPED | null> {
    const maxRetries =
      options.maxRetries !== undefined && Number.isFinite(options.maxRetries)
        ? Math.max(0, Math.trunc(options.maxRetries))
        : 2;
    const recoveryOnly = options.recoveryOnly === true;
    let attempt = 0;
    let attemptOwnerToken = ownerToken;

    while (attempt <= maxRetries) {
      // biome-ignore lint/style/noIncrementDecrement: The explicit counter update preserves this loop’s evaluation order.
      attempt++;
      const startedAt = nowIso();
      let runNowResult: Awaited<ReturnType<RunManagedConnectorViaController>>;
      let runStarted = false;
      try {
        // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
        runNowResult = await via(connectorId, {
          connectorInstanceId,
          onStarted: () => {
            runStarted = true;
          },
          ownerSubjectId,
          ownerToken: attemptOwnerToken,
          priorityClass: "background",
          recoveryOnly,
          ...(options.savingResumeTry ? { savingResumeTry: options.savingResumeTry } : {}),
          referenceBaseUrl,
          rsUrl,
          ...(options.beforeScheduledStart ? { beforeScheduledStart: options.beforeScheduledStart } : {}),
          ...(options.ticket ? { scheduleGeneration: options.ticket.generation } : {}),
          triggerKind: "scheduled",
        });
      } catch (err) {
        // A rejection before the controller started a run is a no-start outcome of
        // this dispatch, not the outcome of an attempt. The controller call was
        // pending while the owner may have stopped the scheduler or disabled the
        // schedule, so recording it (and advancing the cadence) needs the dispatch
        // to be valid still. A run that did start is an attempt and is recorded.
        if (!runStarted && !(await options.stillAdmitted())) {
          return MANAGED_DISPATCH_DROPPED;
        }
        const deferReason = controllerRunNowDeferReason(err);
        if (deferReason === "run_already_active") {
          return MANAGED_DISPATCH_DROPPED;
        }
        if (deferReason) {
          return noteBrowserWait(connectorId, connectorInstanceId, deferReason, options.stillAdmitted);
        }
        const message = err instanceof Error ? err.message : String(err);
        persistLastRunTime(connectorId, connectorInstanceId, Date.now(), recoveryOnly);
        return recordAndNotify(
          buildManagedRunControllerFailure(connectorId, connectorInstanceId, startedAt, message, attempt, recoveryOnly)
        );
      }

      if (runNowResult === null) {
        return null;
      }
      // The controller refused the run at its final admission: nothing started.
      if (runNowResult.status === "not_started") {
        return MANAGED_DISPATCH_DROPPED;
      }

      // Startup failure is actionable; capacity waits below remain skips. Either
      // way no run was started, so recording it needs the dispatch to be valid.
      const surfaceFailed = runNowResult.status === "surface_failed";
      if (
        (surfaceFailed || BROWSER_SURFACE_UNAVAILABLE_STATUSES.has(runNowResult.status)) &&
        !(await options.stillAdmitted())
      ) {
        return MANAGED_DISPATCH_DROPPED;
      }
      if (surfaceFailed) {
        const failure = runNowResult.browser_surface_failure;
        persistLastRunTime(connectorId, connectorInstanceId, Date.now(), recoveryOnly);
        return recordAndNotifyDurably({
          ...buildManagedRunTerminalRecord(connectorId, connectorInstanceId, startedAt, runNowResult, attempt, recoveryOnly),
          error: failure
            ? `browser_surface_failed: ${failure.code}: ${failure.message}`
            : "browser_surface_failed: surface_failed",
          failureReason:
            runNowResult.failure_reason ??
            (failure?.code === PRIVATE_DISPLAY_UNAVAILABLE ? failure.code : "surface_start_failed"),
        });
      }

      if (BROWSER_SURFACE_UNAVAILABLE_STATUSES.has(runNowResult.status)) {
        return noteBrowserWait(connectorId, connectorInstanceId, runNowResult.status, options.stillAdmitted);
      }

      if (
        runNowResult.status !== "succeeded" &&
        // Somebody stopped it, whatever reason the event gives.
        runNowResult.status !== "cancelled" &&
        attempt <= maxRetries &&
        mayRetryRunFailure({
          connector_error: runNowResult.connector_error || null,
          failure_reason: runNowResult.failure_reason || null,
          known_gaps: runNowResult.known_gaps || null,
          runtime_retryable: runNowResult.runtime_retryable ?? null,
          terminal_reason: runNowResult.terminal_reason || null,
        })
      ) {
        // A refused token is replaced before the retry; with none to be had the
        // attempt is recorded as it ended.
        const nextOwnerToken = isRunTokenRefused(runNowResult)
          ? await ownerTokenForRetry(ownerSubjectId, attemptOwnerToken)
          : attemptOwnerToken;
        // A stopped scheduler, or a schedule disabled or stopped meanwhile, must
        // not start another run: record the attempt that already ran instead of
        // retrying. The controller admits the retry again at its own start.
        if (nextOwnerToken !== null) {
          await (deps.retryBackoffForTest ?? sleep)(backoffDelayMs(attempt));
          if (await options.stillAdmitted()) {
            attemptOwnerToken = nextOwnerToken;
            continue;
          }
        }
      }

      persistLastRunTime(connectorId, connectorInstanceId, Date.now(), recoveryOnly);
      const wasAnnouncedBackoff = runtime.announcedBackoffClass.has(connectorInstanceId);
      const wasAnnouncedBlocked = runtime.announcedBlockedClass.has(connectorInstanceId);
      const record = await recordAndNotifyDurably(
        buildManagedRunTerminalRecord(connectorId, connectorInstanceId, startedAt, runNowResult, attempt, recoveryOnly)
      );
      await emitBackoffClearedIfStreakEnded(
        record,
        connectorId,
        connectorInstanceId,
        wasAnnouncedBackoff,
        wasAnnouncedBlocked
      );
      return record;
    }

    throw new Error("unreachable managed run retry state");
  }

  // Phase 2 of launchRun: resolve connection-scoped static-secret credentials
  // BEFORE launching — parity with the manual path (`controller.ts::runNow`).
  // True static-secret connections must supply a source-scoped credential
  // through this seam; a resolver throw is fail-closed so the scheduler refuses
  // the launch rather than falling through to a deployment-wide provider-account
  // secret. Browser-session sources may return null when no optional stored
  // login credential exists; the connector can still reuse/repair the browser
  // session according to its automation policy.
  //
  // Returns EITHER the resolved env OR the resolver's failure. launchRun applies
  // the failure (`recordCredentialFailure`) only after its final admission guard,
  // and hands the resulting record to recordAndNotify exactly once.
  async function resolveLaunchCredentials(
    connectorId: string,
    connectorInstanceId: string,
    ownerSubjectId: string,
    manifest: SchedulerManifest
  ): Promise<{ env: Record<string, string> | null; markKeyIfRefused: MarkKeyIfRefused } | { failure: unknown }> {
    const markKeyIfRefused = await noteSavedKey(savedKeyStore, connectorInstanceId, manifest, (message) =>
      createRunLogger(baseLogger, { connectorId, connectorInstanceId, runId: null }).warn(
        "could not check or mark the saved key of a scheduled run",
        { err: message }
      )
    );
    if (!resolveStaticSecretRunEnv) {
      return { env: null, markKeyIfRefused };
    }
    try {
      const env = await resolveStaticSecretRunEnv({ connectorId, connectorInstanceId, ownerSubjectId });
      return { env, markKeyIfRefused };
    } catch (err) {
      // Pure: the lookup may have been abandoned by a stop or disable, so the
      // caller applies the failure's side effects only after its final guard.
      return { failure: err };
    }
  }

  // Stamps the cadence for a credential failure and builds its record.
  function recordCredentialFailure(
    connectorId: string,
    connectorInstanceId: string,
    isManual: boolean,
    recoveryOnly: boolean,
    err: unknown
  ): RunRecord {
    const message = err instanceof Error ? err.message : String(err);
    persistLastRunTime(connectorId, connectorInstanceId, Date.now(), recoveryOnly);
    const ownerRepairCode = ownerRepairCredentialCode(err);
    if (!isManual && ownerRepairCode) {
      return buildCredentialResolutionOwnerActionSkip(connectorId, ownerRepairCode, message, connectorInstanceId);
    }
    const failure: RunRecord = {
      ...buildCredentialResolutionFailure(connectorId, message, connectorInstanceId),
      ...(recoveryOnly ? { recoveryOnly } : {}),
    };
    return (err as { code?: unknown } | null)?.code === APP_SETTINGS_MISSING
      ? { ...failure, error: `${APP_SETTINGS_MISSING}: ${message}`, failureReason: APP_SETTINGS_MISSING }
      : failure;
  }

  async function admitScheduledRunConnection(
    connectorId: string,
    connectorInstanceId: string,
    ownerSubjectId: string
  ): Promise<void> {
    if (!admitRunConnection) {
      if (resolveStaticSecretRunEnv) {
        throw new Error("scheduler run connection admission is required before credential resolution");
      }
      return;
    }
    const admittedConnection = await admitRunConnection({
      connectorId,
      connectorInstanceId,
      ownerSubjectId,
    });
    if (
      admittedConnection.connectorId !== connectorId ||
      admittedConnection.connectorInstanceId !== connectorInstanceId ||
      admittedConnection.ownerSubjectId !== ownerSubjectId
    ) {
      throw new Error("scheduler run admission did not authorize the claimed owner connection");
    }
  }

  // Phase 3 of launchRun: build the onInteraction wrapper that adds the run's
  // identity. The wrapper closes over a mutable `currentRunId` box because the run
  // id is set later, by runWithRetries' onStarted.
  function buildLaunchInteraction(
    schedule: ConnectorSchedule,
    currentRunIdBox: { value: string | null }
  ): InteractionHandler {
    const { connectorId, connectorInstanceId = connectorId, manifest } = schedule;
    const connectorDisplayName = displayNameForScheduledConnector(manifest, connectorId);

    return (interaction) =>
      onInteraction(
        withSchedulerInteractionContext(interaction, {
          connectorDisplayName,
          connectorId,
          connectorInstanceId,
          runId: currentRunIdBox.value,
        })
      );
  }

  function launchRun(
    schedule: ConnectorSchedule,
    isManual: boolean,
    automationPolicy: ReturnType<typeof projectRunAutomationPolicy>,
    options: LaunchOptions = {}
  ): Promise<RunRecord | null> {
    const { connectorId, connectorInstanceId = connectorId, ownerSubjectId } = schedule;
    if (typeof ownerSubjectId !== "string" || ownerSubjectId.trim().length === 0) {
      const failure = buildCredentialResolutionFailure(
        connectorId,
        "scheduler ownerSubjectId is required and must be nonblank",
        connectorInstanceId
      );
      // A configuration fault, but still a record written by the dispatch: an
      // automatic one writes it only while it is valid.
      return scheduledLaunchAdmitted(isManual, options.ticket).then((admitted) =>
        admitted ? recordAndNotify(failure) : null
      );
    }
    return launchRunWithValidatedOwner(schedule, isManual, automationPolicy, options);
  }

  // Admission of an AUTOMATIC launch, run immediately before the run is created
  // or the controller is called: the ticket must still be valid (scheduler
  // running, schedule enabled under the same generation). Manual runs are never
  // gated: the owner asked for them now. A launch with no ticket was not
  // dispatched by a scheduler tick and has no generation to compare.
  function scheduledLaunchAdmitted(isManual: boolean, ticket: DispatchTicket | undefined): Promise<boolean> {
    if (isManual || !ticket) {
      return Promise.resolve(true);
    }
    return dispatchStillValid?.(ticket) ?? Promise.resolve(true);
  }

  async function launchRunWithValidatedOwner(
    schedule: ConnectorSchedule,
    isManual: boolean,
    automationPolicy: ReturnType<typeof projectRunAutomationPolicy>,
    options: LaunchOptions = {}
  ): Promise<RunRecord | null> {
    const recoveryOnly = options.recoveryOnly === true;
    const { savingResumeTry, ticket } = options;
    // Each await below is a gap in which the scheduler may be stopped or
    // replaced; an invalidated automatic dispatch is dropped with no run, no
    // record and no retry.
    const stillAdmitted = (): Promise<boolean> => scheduledLaunchAdmitted(isManual, ticket);
    const {
      connectorId,
      connectorInstanceId = connectorId,
      connectorPath,
      manifest,
      ownerSubjectId,
    } = schedule;

    try {
      await admitScheduledRunConnection(connectorId, connectorInstanceId, ownerSubjectId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return (await stillAdmitted())
        ? recordAndNotify({
            ...buildRunAdmissionFailure(connectorId, message, connectorInstanceId),
            ...(recoveryOnly ? { recoveryOnly } : {}),
          })
        : null;
    }
    if (!(await stillAdmitted())) {
      return null;
    }

    const credentials = await resolveLaunchCredentials(connectorId, connectorInstanceId, ownerSubjectId, manifest);
    if (!(await stillAdmitted())) {
      return null;
    }
    if ("failure" in credentials) {
      return recordAndNotify(
        recordCredentialFailure(connectorId, connectorInstanceId, isManual, recoveryOnly, credentials.failure)
      );
    }
    const staticSecretEnv = credentials.env;

    const currentRunIdBox: { value: string | null } = { value: null };
    const wrappedInteraction = buildLaunchInteraction(schedule, currentRunIdBox);
    // ── Restart-race guard: managed connector with no routing seam → DEFER ────
    //
    // A managed (browser-surface-leased) connector MUST run through
    // `controller.runNow` so it acquires the warm neko surface (persistent
    // profile with a valid Cloudflare clearance cookie). If the managed-routing
    // seam (`runManagedConnectorViaController`) is not wired — e.g. the
    // controller's `browserSurfaceLeaseManager` was not yet available when
    // `createScheduler` ran, so the callback was constructed as `null` — a
    // SCHEDULED run would otherwise fall through to the cold `runConnector`
    // path below: fresh headless Chromium, empty profile, no clearance cookie →
    // a bot-detecting provider challenges and fails it, and every such cold
    // failure deepens the failure back-off (the live wedge's failure streak).
    //
    // Treat a missing seam exactly like a surface-capacity shortfall: a
    // DEFERRED SKIP (skip this tick, retry the next) rather than a cold launch.
    // The next tick — once the seam is wired — routes warm. Manual runs are
    // unaffected: the owner explicitly asked to retry now and bypasses this
    // gate entirely (and the manual path has its own surface acquisition).
    if (scheduledManagedConnectorLacksRoutingSeam(isManual, runManagedConnectorViaController, connectorId)) {
      const wait = await noteBrowserWait(connectorId, connectorInstanceId, "surface_routing_unavailable", stillAdmitted);
      return wait === MANAGED_DISPATCH_DROPPED ? null : wait;
    }

    // The schedule's own token was minted when the schedule was built and may have expired or been
    // revoked since; each run asks for a live one, as a run started by the owner does. This comes after the
    // deferral above, so a tick that will not run mints nothing, and the mint is one more await in which the
    // scheduler may have been stopped or the schedule disabled.
    const ownerToken = await ownerTokenForRun(ownerSubjectId, schedule.ownerToken);
    if (!(await stillAdmitted())) {
      return null;
    }

    // ── Managed-connector scheduled run: route through controller.runNow ──────
    //
    // Manual runs already go through controller.runNow (the owner calls the
    // /_ref/run-now endpoint, which calls controller.runNow directly). For
    // SCHEDULED runs the scheduler previously called runConnector directly,
    // bypassing the managed-neko browser-surface lease. That meant:
    //   - No warm neko surface was acquired.
    //   - Chromium launched fresh with an EMPTY profile (no cf_clearance cookie).
    //   - Cloudflare challenged 100% of scheduled runs.
    //
    // Fix: route scheduled runs for managed connectors through controller.runNow,
    // which calls acquireManagedBrowserSurfaceForRun and hands the connector
    // the warm, persistent neko surface env. The callback embeds the
    // isManagedConnector check so non-managed connectors fall through unchanged.
    //
    // Lease release: controller.runNow wraps the connector spawn in:
    //   .finally(() => finalizeRunCleanup({...}))
    // which calls releaseBrowserSurfaceLeaseAfterRun → releaseBrowserSurfaceLease.
    // This release fires on EVERY exit path (success, failure, crash) so the
    // scheduler must NOT add a separate release call — that would double-release.
    //
    // controller_active_runs mutual exclusion: validateRunNowPreconditions checks
    // activeRuns.get(key) and throws run_already_active (ControllerError) when a
    // run is already in-flight for this connector. The scheduler's own
    // runtime.activeRuns.has(key) guard in executeRun prevents double-dispatch
    // from within the scheduler. Both guards stay intact.
    if (runManagedConnectorViaController && !isManual) {
      // Null return means connector is not managed — fall through to runWithRetries.
      const managedRunOptions: Parameters<typeof routeScheduledManagedRun>[5] = { ...options, recoveryOnly, stillAdmitted };
      if (schedule.maxRetries !== undefined) {
        managedRunOptions.maxRetries = schedule.maxRetries;
      }
      const managed = await routeScheduledManagedRun(
        runManagedConnectorViaController,
        connectorId,
        connectorInstanceId,
        ownerToken,
        ownerSubjectId,
        managedRunOptions
      );
      if (managed === MANAGED_DISPATCH_DROPPED) {
        return null;
      }
      if (managed !== null) {
        return managed;
      }
    }

    return await runWithRetries(schedule, {
      ...(admitRunConnection ? { admitRunConnection } : {}),
      ...(approvedEnvironmentBindings ? { approvedEnvironmentBindings } : {}),
      ...(approvedProxyConnectorIds ? { approvedProxyConnectorIds } : {}),
      automationMode: automationPolicy.automation_mode,
      connectorId,
      connectorInstanceId,
      connectorPath,
      ...(ingestRetrySleepForTest ? { ingestRetrySleep: ingestRetrySleepForTest } : {}),
      manifest,
      onInteraction: wrappedInteraction,
      onProgress: (message) => {
        // Everything else is stored by the runtime itself.
        if (shouldFanoutAssistanceProgress(message as Record<string, unknown> | undefined)) {
          onAssistance?.({
            ...(message as Record<string, unknown>),
            connector_display_name: displayNameForScheduledConnector(manifest, connectorId),
            connector_id: connectorId,
            connector_instance_id: connectorInstanceId,
            run_id: currentRunIdBox.value,
          });
        }
      },
      onStarted: (run) => {
        currentRunIdBox.value = typeof run?.run_id === "string" ? run.run_id : null;
      },
      ...(onConnectorSpawnedForTest ? { onConnectorSpawnedForTest } : {}),
      ownerSubjectId,
      ownerToken,
      recoveryOnly,
      referenceBaseUrl,
      rsUrl,
      ...(savingResumeTry ? { savingResumeTry } : {}),
      staticSecretEnv,
      triggerKind: automationPolicy.trigger_kind,
    }, { markKeyIfRefused: credentials.markKeyIfRefused, stillAdmitted, ticket, beforeScheduledStart: options.beforeScheduledStart });
  }

  return { launchRun: launchRun as RunExecutor["launchRun"] };
}
