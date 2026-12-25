// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared scheduler domain types (type-only leaf).
 *
 * Extracted from `scheduler.ts` so the scheduler shell and its spokes
 * (retry classifier, readiness, back-off, pre-run gate, dispatch governor,
 * run executor) can depend on the shared type vocabulary WITHOUT a static
 * import cycle through `scheduler.ts`. This module is a pure type leaf: it
 * declares only types/interfaces/aliases and imports the few external types
 * it references from their real homes (all `import type`, fully erased at
 * runtime). It must NEVER import a VALUE from `scheduler.ts` or any spoke, and
 * never create a runtime (load-time) import edge. The terminal-reason union
 * (`TerminalReason`) now lives here in full, so this module no longer imports
 * back from the retry classifier; the prior type-graph edge to that spoke is gone.
 */

import type { HistoryImport } from "../lib/history-import.ts";
import type { SourceHold } from "../lib/source-hold.ts";
import type { SchedulerStore } from "../server/stores/scheduler-store.ts";
import type { DispatchTicket } from "./scheduler/admission.ts";
import type { ConnectorEnvironmentBinding } from "./connector-child-environment.ts";
import type { LaunchAuthority } from "./index.ts";
import type { SavedKeyStore } from "./refused-saved-key.ts";
import type { RunBaseLogger } from "./run-logger.ts";
import type { PendingPressureGap } from "./scheduler-source-pressure-cooldown.ts";

// ─── Shared domain types ────────────────────────────────────────────────────

/**
 * `controller_restarted` and `controller_terminated_before_run_finished` are
 * the two reasons written by restart reconciliation, when a process died
 * holding an in-flight run. They describe a decision made ABOUT the run (the
 * server stopped) rather than an outcome OF the run: nothing observed the
 * connector, the credential, or the upstream fail.
 *
 * They were already being written to `run_history` — 45 rows since 2026-08-15
 * (28 and 17 respectively) — but were missing from this union, so no caller
 * could name them without a cast. Adding them is a type-honesty fix, not a new
 * behaviour: `runtime/controller.ts` and `lib/controller-boot.ts` have emitted
 * both strings for some time.
 *
 * Note they are stored with DIFFERENT statuses —
 * `controller_terminated_before_run_finished` with `status='abandoned'` and
 * `controller_restarted` with `status='failed'` — so code distinguishing
 * restart-ended runs must key on the REASON, not the status.
 */
export type TerminalReason =
  | "authentication_error"
  | "connector_protocol_violation"
  | "connector_reported_cancelled"
  | "connector_reported_failed"
  | "controller_restarted"
  | "controller_terminated_before_run_finished"
  | "owner_cancel_forced"
  | "owner_cancelled"
  | "system_cancelled"
  | "run_timed_out"
  | "scheduler_dispatch_wedged"
  | "permission_error";

/**
 * `abandoned` is the status restart reconciliation writes for a run whose
 * owning process died before it could terminalize (`run-history-writer.ts`
 * derives it; `lib/controller-boot.ts` inserts it). It was already the stored
 * value for 28 production rows but was missing from this union, so history
 * hydrated from the store carried a status the type said was impossible.
 */
export type RunStatus = "abandoned" | "cancelled" | "failed" | "skipped" | "succeeded";

export type RefreshOwnerToken = (ownerSubjectId: string) => Promise<string>;

export interface ConnectorError {
  /** Connector-declared DONE.error.code, when the run reported one. */
  readonly code?: string | null;
  readonly message?: string;
  readonly retryable?: boolean | null;
}

export interface RunSource {
  readonly id: string;
  readonly kind: "connector";
}

/**
 * Shape returned by `runtime/index.js`'s `runConnector`. Mirrors the wire
 * contract documented in the Collection Profile spec. Everything outside
 * `status` is best-effort metadata the scheduler forwards into its history.
 */
export interface RunConnectorResult {
  readonly checkpoint_summary?: Record<string, unknown> | null;
  readonly connector_error?: ConnectorError | null;
  /**
   * Concise runtime-authored explanation of why the run failed (e.g. "Run
   * exceeded a connector assistance timeout."). Present on
   * `RuntimeRunConnectorResult` (runtime/index.ts) since
   * persist-connector-failure-diagnostics, but omitted from this narrower
   * scheduler-facing type until 2026-08-18 — the omission meant every
   * `run_history.failure_reason` DB column stayed permanently null
   * (buildSuccessOrFailureRecord hardcoded `failureReason: null`, unable to
   * read a field its own parameter type didn't declare), even though the
   * runtime always computed and emitted this text on the terminal spine
   * event. See chatgpt-ingest-and-assistance-failure-modes-2026-08-18.
   */
  readonly failure_message?: string | null;
  readonly known_gaps?: readonly Record<string, unknown>[] | null;
  readonly message?: string;
  readonly records_emitted?: number;
  readonly reported_records_emitted?: number | null;
  readonly run_id?: string | null;
  /** Runtime-owned network diagnostic verdict, if the connector supplied no error. */
  readonly runtime_retryable?: boolean | null;
  readonly state?: unknown;
  readonly status: RunStatus;
  readonly terminal_reason?: TerminalReason | null;
  readonly trace_id?: string | null;
}

/**
 * Manifest fragment scheduler actually touches. The broader manifest type
 * lives in the connector-contract package; we don't need it here because
 * the scheduler forwards the manifest through to runConnector verbatim.
 */
export type SchedulerManifest = Record<string, unknown>;

export interface ConnectorSchedule {
  readonly connectorId: string;
  readonly connectorInstanceId?: string;
  readonly connectorPath: string;
  readonly intervalMs: number;
  readonly manifest: SchedulerManifest;
  readonly maxRetries?: number;
  /** Owner admitted with this exact connection at scheduler refresh. */
  readonly ownerSubjectId: string;
  readonly ownerToken: string;
}

export interface SchedulerReadinessResult {
  readonly ready: boolean;
  readonly reason?: string;
}

export type SchedulerReadinessChecker = (
  schedule: ConnectorSchedule
) => Promise<SchedulerReadinessResult | null | undefined> | SchedulerReadinessResult | null | undefined;

export interface RunRecord {
  readonly attempt: number;
  readonly checkpointSummary: Record<string, unknown> | null;
  readonly completedAt: string;
  readonly connectorError?: ConnectorError | null;
  readonly connectorId: string;
  readonly connectorInstanceId?: string | null;
  readonly error?: string;
  readonly failureReason?: string | null;
  readonly knownGaps: readonly Record<string, unknown>[];
  readonly recordsEmitted: number;
  readonly reportedRecordsEmitted?: number | null;
  readonly runId?: string | null;
  readonly source: RunSource;
  readonly startedAt: string;
  readonly status: RunStatus;
  readonly terminalReason?: TerminalReason | null;
  readonly traceId?: string | null;
}

export type InteractionHandler = (...args: unknown[]) => unknown;
/** A request the person answers outside DataConnect, with the run it belongs to. */
export interface ScheduledAssistance {
  readonly connector_display_name: string;
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly run_id: string | null;
  readonly [field: string]: unknown;
}
/** Called when a scheduled run asks for a step in another app. Not awaited; it handles its own failure. */
export type AssistanceHandler = (assistance: ScheduledAssistance) => void;
export type RunCompleteHandler = (record: RunRecord) => void;
export type GetStateHandler = (connectorId: string, connectorInstanceId?: string) => Promise<unknown>;
export type SetStateHandler = (connectorId: string, state: unknown, connectorInstanceId?: string) => Promise<void>;
/** Whether the source may start by itself, read from its stored runs and saved key (`lib/source-hold.ts`). */
export type GetSourceHoldHandler = (connectorId: string, connectorInstanceId: string) => Promise<SourceHold>;
/** Whether another source whose last run crashed DataConnect is running now, whoever started it. */
export type HasMarkedRunInProgressHandler = (exceptConnectorInstanceId: string) => Promise<boolean>;
/** Whether the source is running now, whoever started it. */
export type IsRunActiveHandler = (connectorId: string, connectorInstanceId: string) => boolean;

export interface RunCancellationRegistration {
  readonly cancel: () => void;
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly ownerSubjectId: string;
  readonly runId: string;
}

export type RegisterRunCancellationHandler = (registration: RunCancellationRegistration) => (() => void) | undefined;

/**
 * Probe for durable unresolved owner/operator attention keyed to a
 * connection/source. When this returns a non-null evidence object, the
 * scheduler treats the schedule as paused-for-attention: it does not
 * launch another automatic run, it emits at most one skip record per
 * attention identity, and it does not replay missed ticks once the
 * evidence is gone.
 *
 * The `key` is an opaque, owner-controlled string (typically the
 * `dedupe_key` or `attention_id` of the unresolved request) that the
 * scheduler uses to dedupe its own skip records. Two consecutive probes
 * returning the same `key` are treated as the same attention; a probe
 * returning a different `key` re-arms the skip emitter so the operator
 * sees a fresh audit line.
 *
 * The handler MAY return null/undefined or throw to signal "no relevant
 * attention or unable to determine". A throw is treated as "no evidence"
 * — the scheduler must never silently suppress launches when the durable
 * store is unreachable, because that would itself hide a real freshness
 * problem.
 */
export interface UnresolvedAttentionEvidence {
  readonly key: string;
  readonly reason?: string | null;
}
export type HasUnresolvedAttentionHandler = (
  connectorId: string,
  connectorInstanceId?: string
) => Promise<UnresolvedAttentionEvidence | null | undefined> | UnresolvedAttentionEvidence | null | undefined;

/**
 * Probe for durable pending *source-pressure* detail gaps keyed to a
 * connection/source. When this returns a non-empty list of pending gaps whose
 * reason is account/source pressure (e.g. ChatGPT `upstream_pressure` /
 * `rate_limited`), the scheduler applies a decaying inter-run cooldown so an
 * unattended cadence does not keep re-hitting a hot upstream bucket while the
 * prior run's deferred work is still waiting to recover.
 *
 * Unlike `hasUnresolvedAttention`, this is not a hard pause: it only delays the
 * next *automatic* dispatch until the computed retry time arrives and surfaces
 * `cooling_off` while that retry is still too early. Ordinary manual runs use
 * the same future-only safety gate unless explicitly forced. A run that
 * recovers the gaps empties the pending set, which relaxes the cooldown on the
 * next tick.
 *
 * The handler MAY return an empty array, null/undefined, or throw to signal
 * "no pressure or unable to determine". A throw is treated as "no evidence" —
 * the scheduler must never silently suppress launches when the durable store
 * is unreachable, because that would itself hide a real freshness problem.
 */
export type GetSourcePressureGapsHandler = (
  connectorId: string,
  connectorInstanceId?: string
) => Promise<readonly PendingPressureGap[] | null | undefined> | readonly PendingPressureGap[] | null | undefined;

/**
 * Counts durable pending detail gaps whose reason is NOT source pressure
 * (everything outside `SOURCE_PRESSURE_GAP_REASONS` — e.g. `run_cap_deferred`
 * / `retry_exhausted`). Drives recovery-only eligibility (SLVP-ideal §4.3): a
 * source-pressure cooldown defers the forward walk but MUST NOT block recovery
 * of these non-pressure gaps. Returns a bounded scalar count; never record
 * bodies. Defaults to a no-op `() => 0` so a host that does not wire it keeps
 * the legacy (whole-dispatch-gated) behaviour.
 */
export type GetNonPressureRecoverableCountHandler = (
  connectorId: string,
  connectorInstanceId?: string
) => Promise<number> | number;

/**
 * Returns whether this connection currently has forward-evidence debt: its
 * durable terminal-facts evidence is missing, historical, or older than
 * `forwardEvidenceMaxAgeMs(scheduleIntervalMs)` (`recovery-decision.ts`).
 * Bounds recovery-first selection (`resolveRecoveryFirstMode`'s
 * `forwardEvidenceDebt` input) so an unbounded non-pressure recovery backlog
 * can never starve forward (fact-carrying) collection indefinitely. Defaults
 * to `() => false` so a host that does not wire it keeps the pre-bound
 * recovery-first behaviour (never treated as debt, matching the legacy
 * unbounded default).
 */
export type GetForwardEvidenceDebtHandler = (
  connectorId: string,
  connectorInstanceId: string,
  scheduleIntervalMs: number
) => Promise<boolean> | boolean;

/** The saving stop that ends a source's history, with its automatic-try ordinal (see `getSavingStop`), or null when there is none. */
export type GetSavingStopHandler = (
  connectorId: string,
  connectorInstanceId: string,
  ownerSubjectId: string
) => Promise<{ readonly endedAt: number; readonly tries: number } | null> | { readonly endedAt: number; readonly tries: number } | null;

/** The older history still coming in for one source (see `historyImport`), or null when none is under way. */
export type GetHistoryImportHandler = (
  connectorInstanceId: string,
  ownerSubjectId: string
) => Promise<HistoryImport | null> | HistoryImport | null;

/**
 * Returns the epoch ms of the most recent GENUINELY-SUCCESSFUL run for this
 * connection from a durable cross-path projection (the spine run timeline),
 * regardless of which path dispatched it. The scheduler's own `runtime.history`
 * only contains runs it dispatched, so a manual/owner `controller.runNow`
 * success is invisible to it; this probe lets the back-off gate recognize such
 * a success and clear a stale failure streak. `null` when no successful run is
 * known. A probe failure is treated as "no evidence" (return `null`) — the same
 * fail-open stance as the attention/pressure probes: it must never *fabricate*
 * a success (which would suppress a legitimate back-off), only surface a real
 * one to break a wedge.
 */
export type GetLastSuccessfulRunAtHandler = (
  connectorId: string,
  connectorInstanceId: string,
  ownerSubjectId: string
) => Promise<number | null> | number | null;

export type HasLegacySchedulerEventMarkerHandler = (
  connectorId: string,
  connectorInstanceId: string,
  prefix: string,
  reasonClass: string,
  sinceCompletedAt: string | null
) => Promise<boolean> | boolean;

/**
 * Returns true when the connector is a managed (browser-surface-leased)
 * connector. The scheduler uses this to DEFER a scheduled tick when the
 * managed-routing seam (`runManagedConnectorViaController`) is not currently
 * wired, rather than cold-dispatching the connector through the bare
 * `runConnector` path. A cold dispatch launches a fresh headless browser with
 * an empty profile (no warm Cloudflare clearance), which a bot-detecting
 * provider challenges and fails — and each such failure deepens the failure
 * back-off. Deferring (skip this tick, retry next) mirrors the existing
 * surface-unavailable defer. Defaults to "not managed" so non-managed hosts
 * and tests are unaffected.
 */
export type IsManagedConnectorHandler = (connectorId: string) => boolean;

/**
 * Resolves the connection-scoped static-secret env fragment for one scheduled
 * launch. Mirrors the controller's `resolveStaticSecretRunEnv` contract
 * (controller.ts `CreateControllerOptions`): return the env fragment when the
 * connection has an active stored credential, `null` only when the connector is
 * not handled by the static-secret setup family, and THROW (fail closed) when
 * the configured connection has no active recoverable credential — the launch
 * is then refused rather than started against a stale or deployment-wide
 * provider-account secret.
 */
export type ResolveStaticSecretRunEnv = (args: {
  connectorId: string;
  connectorInstanceId: string;
  ownerSubjectId: string;
}) => Promise<Record<string, string> | null>;

/**
 * Called ONCE per transition into a human-required state:
 *   - 'blocked':          the failure back-off ladder reached gave_up
 *                         (scheduler stops auto-dispatching; owner must act).
 *   - 'needs_attention':  an automatic run just ended and left the source waiting
 *                         for a person (`SourceHold`), so no further run starts by itself.
 *
 * 'blocked' is announced once per streak (announcedBlockedClass). 'needs_attention' needs no
 * announce-once state: no automatic run follows the one that raised it until the person acts.
 * Defaults to a no-op so existing callers are unaffected.
 *
 * Ref: docs/research/slvp-ideal-whole-system-spec-2026-06-11.md §10-F
 */
export type HumanRequiredStateEscalationHandler = (info: {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly reason: "blocked" | "needs_attention";
  /**
   * Present on escalations raised by an automatic dispatch. A handler that
   * awaits before its side effect (e.g. a push) calls it immediately before
   * that side effect and skips delivery when it resolves false: the scheduler
   * was stopped or the schedule disabled in the meantime.
   */
  readonly shouldDeliver?: () => Promise<boolean>;
}) => EscalationOutcome | Promise<EscalationOutcome>;

/**
 * What a handler reports for an escalation. `"dropped"` means nothing was
 * delivered (the dispatch was stale), so the scheduler raises it again on a later
 * valid tick; anything else counts as delivered or attempted.
 */
export type EscalationOutcome = void | "dropped";

/**
 * How the dispatch governor raises an escalation: the escalation plus the admission ticket of the automatic dispatch that raised it,
 * passed explicitly by the caller. The scheduler binds the escalation to that
 * ticket and drops it when there is none (nothing to bind it to), so no
 * escalation is ever attributed to a dispatch that did not raise it.
 */
export type DispatchEscalationHandler = (
  info: Omit<Parameters<HumanRequiredStateEscalationHandler>[0], "shouldDeliver">,
  ticket: DispatchTicket | undefined
) => EscalationOutcome | Promise<EscalationOutcome>;

/**
 * Routes a managed-connector scheduled run through `controller.runNow` so it
 * acquires the managed neko browser-surface lease (with a persistent CF profile)
 * instead of launching a fresh headless Chromium with an empty profile.
 *
 * Called ONLY when the connector is managed (i.e. the controller would call
 * `acquireManagedBrowserSurfaceForRun`). Non-managed connectors fall through to
 * the existing `runConnector` path unchanged.
 *
 * The function MUST call `controller.runNow(connectorId, opts)` and await it.
 * Because `runNow` wraps the connector spawn in `.finally(() => finalizeRunCleanup(...))`
 * the surface lease is released on every exit path — success, failure, and crash.
 * Do NOT add a separate release call in the scheduler.
 *
 * Return value: the run handle enriched with the REAL terminal status.
 *
 * The callback is responsible for awaiting the run's actual completion (via
 * `controller.awaitRun`) before returning, so the status field reflects the
 * genuine outcome ("succeeded" | "failed") — not the intermediate "started"
 * handle that `controller.runNow` returns immediately.
 *
 * Early-exit statuses (browser_surface_queued, browser_surface_probe_failed,
 * browser_surface_lost, surface_failed, not_started) are returned without
 * awaiting, since no run was started and there is nothing to await.
 * `not_started` means admission refused the run.
 *
 * Returning null signals that this connector is not managed; launchRun falls
 * through to the direct runConnector path unchanged.
 */
interface ManagedConnectorRun {
  readonly browser_surface_failure?: { readonly code: string; readonly message: string };
  readonly checkpoint_summary?: Record<string, unknown> | null;
  readonly connector_error?: ConnectorError | null;
  readonly failure_message?: string | null;
  readonly failure_reason?: string | null;
  readonly known_gaps?: readonly Record<string, unknown>[] | null;
  readonly run_id: string;
  /**
   * The runtime's own retry verdict, present when the run has no connector
   * terminal error. Connector retry claims never set this field.
   */
  readonly runtime_retryable?: boolean | null;
  readonly status: string;
  readonly terminal_reason?: TerminalReason | null;
  readonly trace_id: string;
}

/**
 * What a launch that does not go through `controller.runNow` starts: the
 * implementation installed at admission, and the guard that holds the connector
 * lifecycle lock across the spawn (`signal` is the attempt's cancellation).
 * Throws when nothing is runnable. The schedule it is asked about carries the
 * implementation captured when the schedule was built, which may be stale.
 */
export interface SchedulerLaunchAdmission {
  readonly connectorPath: string;
  readonly manifest: SchedulerManifest;
  readonly withLaunchAuthority: (signal?: AbortSignal) => LaunchAuthority;
}

export type AdmitSchedulerLaunch = (
  schedule: Pick<ConnectorSchedule, "connectorId" | "connectorInstanceId" | "connectorPath" | "manifest">
) => Promise<SchedulerLaunchAdmission>;

export type RunManagedConnectorViaController = (
  connectorId: string,
  opts: {
    connectorInstanceId: string;
    /**
     * The adapter calls this once `controller.runNow` has started a run, before it
     * awaits the run's outcome. Until then a rejection or a surface-unavailable
     * status is a no-start outcome: the scheduler records it only while the
     * dispatch is still valid. From then on the run is an attempt, and whatever
     * ends it is recorded. An adapter that never calls it has all its outcomes
     * treated as no-start outcomes.
     */
    onStarted?: () => void;
    ownerSubjectId: string;
    ownerToken: string;
    priorityClass: "background";
    recoveryOnly?: boolean;
    /** Which automatic try at resuming a sync that DataConnect could not save this run is; absent for any other run. */
    savingResumeTry?: number;
    /**
     * The schedule generation the dispatch was admitted under. The adapter passes
     * it to `controller.runNow`, which refuses to start the run (`not_started`)
     * unless the schedule still has it. Absent for a scheduler with no schedule table.
     */
    scheduleGeneration?: string;
    triggerKind: "scheduled";
    runId?: string;
    traceContext?: unknown;
    rsUrl?: string;
    referenceBaseUrl?: string | null;
  }
) => ManagedConnectorRun | null | Promise<ManagedConnectorRun | null>;

export interface SchedulerOptions {
  /** Test clock hooks for periodic dispatch; production defaults to Node timers. */
  setInterval?: typeof globalThis.setInterval;
  clearInterval?: typeof globalThis.clearInterval;
  /** Test clock for the schedule due/backoff decision; defaults to Date.now. */
  now?: () => number;
  /** Test observer for a dispatch tick after its async work settles. */
  onDispatchSettled?: () => void;
  /** Test observer after an admitted run clears its active-run guard. */
  onRunSettledForTest?: (connectorInstanceId: string) => void;
  /** Test observer for whether start() found the scheduler already running. */
  onStartDecisionForTest?: (alreadyRunning: boolean) => void;
  /** Test-only clock seam for retry backoff; production keeps the configured delay. */
  retryBackoffForTest?: (ms: number) => Promise<void>;
  /** Test-only clock seam for token-renewal deadlines; production keeps Node timers. */
  dispatchLivenessTimers?: { setTimeout: (callback: () => void, ms: number) => () => void };
  /** Test-only runtime ingest backoff; production keeps the runtime's real delay. */
  ingestRetrySleepForTest?: (ms: number) => Promise<void>;
  /** Test-only observer after each connector progress message refreshes the watchdog. */
  onProgressForTest?: () => void;
  /** Test-only watchdog timer seam; production keeps the executor's Node timer. */
  watchdogTimers?: { setTimeout: (callback: () => void, ms: number) => () => void };
  /** Test-only notification when a directly launched connector child has spawned. */
  onConnectorSpawnedForTest?: (pid: number) => void;
  admitRunConnection?: (input: {
    connectorId: string;
    connectorInstanceId: string | null;
    ownerSubjectId: string | null;
  }) => Promise<{ connectorId: string; connectorInstanceId: string; ownerSubjectId: string }>;
  /** Operator-owned logical connector-input bindings for direct scheduled runs. */
  approvedEnvironmentBindings?: readonly ConnectorEnvironmentBinding[];
  /** Operator-authorized connector IDs that may receive ambient proxy aliases. */
  approvedProxyConnectorIds?: readonly string[];
  connectors: readonly ConnectorSchedule[];
  /**
   * Deadline on `executeRun`'s pre-run gate (`readinessChecker`/`getState`),
   * which runs BEFORE `runExecutor.launchRun` and has no built-in timeout of
   * its own. On timeout, `executeRun` emits one typed
   * `scheduler_dispatch_wedged` failed record and returns; its `finally`
   * clears `runtime.activeRuns` normally.
   *
   * Defaults to `PDPP_DISPATCH_LIVENESS_CEILING_MS` when set, otherwise 30
   * minutes. `0` or `Infinity` disables the deadline.
   */
  dispatchLivenessCeilingMs?: number;
  /**
   * Durable cross-path "latest successful run at" projection. Lets the back-off
   * gate clear a stale failure streak when a genuine success (any trigger,
   * including manual `controller.runNow`) has occurred since the streak's newest
   * failure. Optional: defaults to "no external success known" (legacy
   * in-history-only streak walk).
   */
  getSavingStop?: GetSavingStopHandler;
  /** Lets the scheduler start the next part of a long history before the schedule's next check. */
  getHistoryImport?: GetHistoryImportHandler;
  getForwardEvidenceDebt?: GetForwardEvidenceDebtHandler;
  getLastSuccessfulRunAt?: GetLastSuccessfulRunAtHandler;
  getNonPressureRecoverableCount?: GetNonPressureRecoverableCountHandler;
  /** Asked before every automatic start and once after it. Optional: defaults to "may start". */
  getSourceHold?: GetSourceHoldHandler;
  getSourcePressureGaps?: GetSourcePressureGapsHandler;
  getState?: GetStateHandler;
  /** Asked only for a source that is itself marked. Optional: defaults to "none". */
  hasMarkedRunInProgress?: HasMarkedRunInProgressHandler;
  hasUnresolvedAttention?: HasUnresolvedAttentionHandler;
  /**
   * Predicate: is this connector managed (browser-surface-leased)? Used to DEFER
   * a managed connector's scheduled tick when the managed-routing seam is not
   * wired, instead of cold-dispatching it. Optional: defaults to "not managed".
   */
  isManagedConnector?: IsManagedConnectorHandler;
  /** Optional: defaults to "not running", which leaves the check to the run reservation. */
  isRunActive?: IsRunActiveHandler;
  /**
   * Base structured logger (a real Pino instance in production; see
   * `server/transport.ts` `buildLogger`) to bind run identity onto via
   * `runtime/run-logger.ts` `createRunLogger`. Optional: defaults to a
   * silent no-op, so every existing caller/test that does not inject one is
   * unaffected. This is the seam that lets scheduler/run-executor failures —
   * previously `console.error`-only with no `run_id` — reach the same
   * structured JSON log stream the rest of the server already writes to.
   */
  logger?: RunBaseLogger;
  /**
   * Maximum no-progress budget for a direct scheduler connector attempt.
   *
   * Defaults to `PDPP_MAX_RUN_WALL_CLOCK_MS` when set, otherwise four hours.
   * `0` or `Infinity` disables the scheduler attempt watchdog. An empty or
   * whitespace-only `PDPP_MAX_RUN_WALL_CLOCK_MS` is treated as UNSET (falls
   * to the four-hour default), never as `0` -- `Number("")` coerces to `0`,
   * and this budget treats `0` as "disabled," so a blank env var must not
   * silently disable the watchdog. Valid connector progress resets the
   * budget, so long-running attempts are allowed when they continue
   * publishing progress. Managed browser-surface runs route through
   * controller.runNow and use the controller watchdog.
   */
  maxRunWallClockMs?: number;
  onAssistance?: AssistanceHandler;
  onHumanRequiredStateEscalation?: HumanRequiredStateEscalationHandler;
  onInteraction: InteractionHandler;
  onRunComplete?: RunCompleteHandler;
  readinessChecker?: SchedulerReadinessChecker;
  referenceBaseUrl?: string | null;
  registerRunCancellation?: RegisterRunCancellationHandler;
  resolveStaticSecretRunEnv?: ResolveStaticSecretRunEnv | null;
  /**
   * Where a run launched here marks the saved key it used when the provider
   * refuses it (`refused-saved-key.ts`). Absent: no key is marked.
   */
  savedKeyStore?: SavedKeyStore | null;
  rsUrl?: string;
  /**
   * Admits each attempt that `runConnector` launches directly: the scheduler
   * starts the implementation installed at that moment, under the lifecycle
   * lock, never a path captured when the schedule was built. Absent: the
   * runtime refuses the launch, since it requires a launch authority.
   */
  admitLaunch?: AdmitSchedulerLaunch | null;
  /**
   * Returns a live owner token for a schedule's owner. A schedule's own
   * `ownerToken` is minted once, when the schedule is built, so it can expire or
   * be revoked while the schedule lives. Each scheduled run asks for a live token
   * here before it starts, and a run whose token the server refused (401
   * `authentication_error`) is retried only after this supplies a new one.
   * Absent: the schedule's token is sent, and that refusal is not retried, since
   * the same refused token would be sent again.
   */
  refreshOwnerToken?: RefreshOwnerToken | null;
  /**
   * When provided, managed-connector scheduled runs are routed through
   * `controller.runNow` (which acquires the neko browser-surface lease with
   * a warm, persistent CF profile) instead of launching a bare headless
   * Chromium via `runConnector` directly.
   *
   * Non-managed connectors are NOT affected — they fall through to the existing
   * `runConnector` path. The `isManagedConnector` check lives in `launchRun`.
   *
   * Injected the same way as `resolveStaticSecretRunEnv`: optional in the
   * interface so existing callers (tests that don't exercise managed surfaces)
   * remain unaffected.
   */
  runManagedConnectorViaController?: RunManagedConnectorViaController | null;
  /**
   * Mints a run-scoped blob upload credential for each attempt that
   * `runConnector` launches directly (non-managed scheduled runs). The child
   * gets it as `PDPP_BLOB_UPLOAD_TOKEN`; it is revoked when the attempt ends.
   * Absent: the child gets no blob upload credential.
   */
  blobUploadCredentialHooks?: import("../server/run-blob-upload-credentials.ts").RunBlobUploadCredentialHooks | null;
  schedulerStore?: Pick<
    SchedulerStore,
    | "appendRunHistory"
    | "deleteActiveRun"
    | "listLastRunTimes"
    | "listRunHistory"
    | "hasLegacySchedulerEventMarker"
    | "upsertActiveRun"
    | "upsertLastRunTime"
  > &
    // Optional so fakes without a schedule table keep working. When present, a
    // tick mints its admission ticket from the schedule row, and every launch
    // re-reads the row so a disable or a stop is honoured even by a stale dispatch.
    Partial<
      Pick<
        SchedulerStore,
        | "bumpScheduleGenerations"
        | "getLatestSettledRunHistoryForProductByConnectionId"
        | "getSchedule"
        | "reconcileScheduleInvalidations"
      >
    >;
  setState?: SetStateHandler;
}
