// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Dispatch governor for the scheduler.
 *
 * Encapsulates WHEN to dispatch on each tick: evaluates failure back-off,
 * source-pressure cooldown, and recovery-only eligibility for a connector.
 * Called by the tick loop in `startScheduledLoops` (scheduler.ts).
 *
 * Evaluating a tick DECIDES; it emits nothing and marks nothing. The tick's
 * announce-once state, its §10-F escalation and the records it would emit are
 * applied by `commit()` on the evaluation result, which the scheduler calls only
 * after confirming the dispatch is still valid (scheduler not stopped, schedule
 * still enabled). A tick that is dropped before then leaves no trace, so the
 * next valid tick announces afresh.
 *
 * Owns:
 *   - evaluateBackoffDispatch — the main per-tick dispatch decision
 *   - resolveCooldownSkip     — one-shot cooling-off skip dedup
 *   - probeLastSuccessfulRunAt / probeSourcePressureGaps /
 *     probeNonPressureRecoverableCount — fail-open/fail-closed store probes
 *
 * Does NOT own: launchRun / executeRun (run-executor), pre-run gate
 * (scheduler/pre-run-gate.ts), timer ownership (startScheduledLoops in shell).
 */

import { type HistoryImport, historyPauseMs } from "../../lib/history-import.ts";
import { savingStopStep } from "../../lib/sync-cause.ts";
import { QUEUED_BEFORE_UPGRADE_REASON } from "../../server/schedule-generation.ts";
import { filterFreshPressureRows, resolveRecoveryFirstMode } from "../recovery-decision.ts";
import {
  type BackoffDecision,
  computeNextRunWithBackoff,
  endsFailureStreak,
  RUN_CONFIG_STORE_FAILURE_CLASS,
} from "../scheduler-backoff.ts";
import type {
  ConnectorSchedule,
  DispatchEscalationHandler,
  GetForwardEvidenceDebtHandler,
  GetHistoryImportHandler,
  GetLastSuccessfulRunAtHandler,
  GetSavingStopHandler,
  GetNonPressureRecoverableCountHandler,
  GetSourcePressureGapsHandler,
  HasLegacySchedulerEventMarkerHandler,
  RunRecord,
  RunSource,
} from "../scheduler-domain-types.ts";
import {
  computeConnectionSourcePressureCooldown,
  isSourcePressureCooldownDeferring,
  type PendingPressureGap,
  type SourcePressureCooldownDecision,
} from "../scheduler-source-pressure-cooldown.ts";
import { createEscalationLedger, type EscalationLedger } from "./escalation-ledger.ts";
import type { DispatchTicket } from "./admission.ts";
import { resolveSchedulerMarkers } from "./recovery-instance-scope.ts";

// ─── Dep types ───────────────────────────────────────────────────────────────

/**
 * Runtime state cells the dispatch governor reads and mutates.
 * Passed by reference so mutations take effect in the shared runtime.
 */
export interface DispatchGovernorRuntimeState {
  readonly announcedBackoffClass: Map<string, string>;
  readonly announcedBlockedClass: Map<string, string>;
  readonly history: RunRecord[];
  readonly lastRunTime: Map<string, number>;
  readonly notifiedCooldownIdentity: Map<string, string>;
}

export interface DispatchGovernorDeps {
  /** Delivery state of the escalations raised here; defaults to a private ledger. */
  escalationLedger?: EscalationLedger;
  /**
   * The saving stop that ends this source's history (its newest run, on any trigger, with nothing run since), with
   * the automatic-try ordinal that run carries; `null` otherwise. Lets the scheduler resume a stopped sync, including
   * one the person started, which its own history never holds, and keep the count across a restart because the
   * ordinal is stored on the run. Absent means nothing is resumed.
   */
  getSavingStop?: GetSavingStopHandler;
  /** The older history still coming in for this source; `null` when none is. Absent means only the schedule starts runs. */
  getHistoryImport?: GetHistoryImportHandler;
  getForwardEvidenceDebt: GetForwardEvidenceDebtHandler;
  getLastSuccessfulRunAt: GetLastSuccessfulRunAtHandler;
  getNonPressureRecoverableCount: GetNonPressureRecoverableCountHandler;
  getSourcePressureGaps: GetSourcePressureGapsHandler;
  hasLegacySchedulerEventMarker?: HasLegacySchedulerEventMarkerHandler;
  onHumanRequiredStateEscalation: DispatchEscalationHandler;
  runtime: DispatchGovernorRuntimeState;
}

// ─── Local helpers (duplicated from scheduler.ts; pure — no runtime dep) ─────

function buildScheduledRunSource(connectorId: string): RunSource {
  return { id: connectorId, kind: "connector" };
}

function runtimeKey(schedule: Pick<ConnectorSchedule, "connectorId" | "connectorInstanceId">): string {
  return schedule.connectorInstanceId || schedule.connectorId;
}

function normalizeScheduleIntervalMs(intervalMs: number): number {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return 60_000;
  }
  return intervalMs;
}

function refreshPolicyOf(manifest: unknown): unknown {
  return (manifest as { capabilities?: { refresh_policy?: unknown } | null } | null | undefined)?.capabilities?.refresh_policy;
}

function normalizeSchedulerEpochMs(epochMs: number | undefined): number {
  if (epochMs === undefined || !Number.isFinite(epochMs) || epochMs < 0) {
    return 0;
  }
  return epochMs;
}

/**
 * Terminal reasons that mean "the SERVER stopped this run", not "this run ran".
 *
 * Both are written by restart reconciliation, and they are NOT interchangeable
 * in the database, which is why this keys on the terminal reason rather than
 * the status: `controller_terminated_before_run_finished` is stored with
 * `status = 'abandoned'`, while `controller_restarted` is stored with
 * `status = 'failed'` (verified against production `run_history`: 28 rows and
 * 17 rows respectively). A status-only test would silently miss the second.
 */
const CONTROLLER_RESTART_TERMINAL_REASONS: ReadonlySet<string> = new Set([
  // A run that was still waiting for a browser when the app was upgraded: the
  // server dropped it, so it must not delay the schedule's next sync either.
  QUEUED_BEFORE_UPGRADE_REASON,
  "controller_restarted",
  "controller_terminated_before_run_finished",
]);

/**
 * A run that a server restart ended, rather than one that actually ran.
 *
 * Such a run observed nothing: the process died holding it. It is not evidence
 * that the connector was contacted, so it must not count as "we just ran" when
 * the scheduler decides when to run next.
 */
function isControllerRestartRun(record: RunRecord): boolean {
  const reason = record.terminalReason ?? record.failureReason ?? "";
  return CONTROLLER_RESTART_TERMINAL_REASONS.has(reason);
}

/**
 * Newest run timestamp in history — the fallback schedule anchor.
 *
 * Runs ended by a server restart are SKIPPED. Before this, the loop took the
 * newest `completedAt` with no status or reason filter at all, so a restart
 * reset the interval clock: a source killed 11 hours into a 12-hour cycle
 * waited a fresh 12 hours, because the abandoned run's `completedAt` was the
 * newest row. That compounded the restart damage — the deploy did not merely
 * kill the in-flight run, it then delayed the recovery run by a full interval,
 * which is why sources stayed stale long after a deploy.
 *
 * Genuine failures still anchor normally. Back-off depends on a real failure
 * advancing this clock, and weakening that would turn a failing connector into
 * a hot retry loop. This skips ONLY the restart-ended runs, which carry no
 * observation to back off from.
 */
function newestHistoryEpochMs(history: readonly RunRecord[]): number {
  let newest = 0;
  // biome-ignore lint/style/noIncrementDecrement: The explicit counter update preserves this loop’s evaluation order.
  for (let i = history.length - 1; i >= 0; i--) {
    const record = history[i];
    if (!record) {
      continue;
    }
    if (isControllerRestartRun(record)) {
      continue;
    }
    const parsed = Date.parse(record.completedAt || record.startedAt || "");
    if (Number.isFinite(parsed) && parsed > newest) {
      newest = parsed;
    }
  }
  return newest;
}

function resolveLastRunEpochMs(lastRunTimeMs: number | undefined, history: readonly RunRecord[]): number {
  const fromMap = normalizeSchedulerEpochMs(lastRunTimeMs);
  if (fromMap > 0) {
    return fromMap;
  }
  return newestHistoryEpochMs(history);
}

function resolveScheduleAnchor(lastRun: number, lastSuccessAtMs: number | null, now: number): number {
  return lastSuccessAtMs !== null && lastSuccessAtMs <= now ? Math.max(lastRun, lastSuccessAtMs) : lastRun;
}

function nowIso(): string {
  return new Date().toISOString();
}

// ─── Spine-event prefix constants ────────────────────────────────────────────

const BACKOFF_STARTED_PREFIX = "schedule.back_off.started:";
const GAVE_UP_PREFIX = "schedule.gave_up:";

// ─── Skip-record and event builders ──────────────────────────────────────────

const EPOCH_SUSPICION_CUTOFF_MS = Date.UTC(2000, 0, 1);

function formatNextAttempt(decision: BackoffDecision): string {
  if (decision.recommendedHealthState === "blocked") {
    return "not scheduled (gave_up — manual run-now required)";
  }
  const parsed = Date.parse(decision.nextRunAt);
  if (!Number.isFinite(parsed) || parsed < EPOCH_SUSPICION_CUTOFF_MS) {
    return "unknown (no recorded last-run time)";
  }
  return decision.nextRunAt;
}

function buildBackoffSkip(connectorId: string, decision: BackoffDecision, connectorInstanceId?: string): RunRecord {
  const reason = decision.reasonClass ?? "unknown";
  const failures = decision.consecutiveFailures;
  const next = formatNextAttempt(decision);
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `scheduler_backoff_applied: ${failures} consecutive ${reason} failures; next attempt at ${next}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

function buildBackoffStartedEvent(
  connectorId: string,
  decision: BackoffDecision,
  connectorInstanceId?: string
): RunRecord {
  const payload = JSON.stringify({
    consecutive_failures: decision.consecutiveFailures,
    next_attempt_at: decision.nextRunAt,
    reason_class: decision.reasonClass,
  });
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `${BACKOFF_STARTED_PREFIX} ${payload}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

function buildGaveUpEvent(
  connectorId: string,
  decision: BackoffDecision,
  lastSuccessAt: string | null,
  connectorInstanceId?: string
): RunRecord {
  const payload = JSON.stringify({
    final_consecutive_failures: decision.consecutiveFailures,
    last_success_at: lastSuccessAt,
    reason_class: decision.reasonClass,
  });
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `${GAVE_UP_PREFIX} ${payload}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

function buildSourcePressureCooldownSkip(
  connectorId: string,
  decision: SourcePressureCooldownDecision,
  connectorInstanceId?: string
): RunRecord {
  const next = decision.nextRunAt;
  const gaps = decision.pendingPressureGapCount;
  const attempts = decision.maxAttemptCount;
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `source_pressure_cooldown_applied: ${gaps} pending source-pressure gap(s), persistence ${attempts}; next attempt at ${next}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

function findLastSuccessAt(history: readonly RunRecord[], connectorKey: string): string | null {
  // biome-ignore lint/style/noIncrementDecrement: The explicit counter update preserves this loop’s evaluation order.
  for (let i = history.length - 1; i >= 0; i--) {
    const record = history[i];
    if (
      record &&
      (record.connectorInstanceId || record.connectorId) === connectorKey &&
      record.status === "succeeded"
    ) {
      return record.completedAt;
    }
  }
  return null;
}

function readSchedulerEventReasonClass(record: RunRecord, prefix: string): string | null {
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const error = record.error;
  if (!error?.startsWith(prefix)) {
    return null;
  }
  try {
    const payload = JSON.parse(error.slice(prefix.length).trim()) as { reason_class?: unknown };
    return typeof payload.reason_class === "string" ? payload.reason_class : null;
  } catch {
    return null;
  }
}

function currentStreakHasSchedulerEvent(history: readonly RunRecord[], prefix: string, reasonClass: string): boolean {
  // The current streak starts after the newest record that ends one: a success
  // or certified partial progress (the same boundary the counter walk uses).
  const lastBoundaryIndex = history.findLastIndex(endsFailureStreak);
  return history
    .slice(lastBoundaryIndex + 1)
    .some((record) => readSchedulerEventReasonClass(record, prefix) === reasonClass);
}

/**
 * §10-B: consecutive no-progress cooldown-cycle count for a connection,
 * derived from the max recovery attempt_count across pending source-pressure gaps.
 */
function maxPressureGapAttemptCount(gaps: readonly PendingPressureGap[]): number {
  let max = 0;
  for (const gap of gaps ?? []) {
    const attempt = typeof gap?.attemptCount === "number" && Number.isFinite(gap.attemptCount) ? gap.attemptCount : 0;
    if (attempt > max) {
      max = attempt;
    }
  }
  return max;
}

function filterFreshPendingPressureGaps(gaps: readonly PendingPressureGap[], now: number): PendingPressureGap[] {
  const rows = (gaps ?? []).map((gap, index) => ({
    attempt_count: gap.attemptCount ?? null,
    index,
    last_attempt_at: gap.lastPressureAt ?? null,
    next_attempt_after: gap.nextAttemptAfter ?? null,
    reason: gap.reason,
  }));
  const freshIndices = new Set(filterFreshPressureRows(rows, now).map((row) => row.index));
  return (gaps ?? []).filter((_, index) => freshIndices.has(index));
}

// ─── Pure back-off decision (decide/apply separation) ─────────────────────────

/**
 * Inputs to the PURE back-off dispatch decision. Everything the decision reads
 * is passed as a plain value — including the CURRENT one-shot dedup state
 * (`announcedBackoff`/`announcedBlocked`) and the persisted-in-history streak
 * markers — so the function performs no `runtime.*` reads/writes, no async, and
 * no event emission. This lets the ORDER-DEPENDENCE flow as data (the returned
 * `DecideBackoffDispatchValue`) rather than as mutation of shared locals.
 */
export interface DecideBackoffDispatchInputs {
  /** Current `announcedBackoffClass.get(key)`. */
  readonly announcedBackoff: string | undefined;
  /** Current `announcedBlockedClass.get(key)`. */
  readonly announcedBlocked: string | undefined;
  /** `decision.backoffApplied`. */
  readonly backoffApplied: boolean;
  /** `decision.recommendedHealthState === "blocked"`. */
  readonly blocked: boolean;
  /** Pre-computed forward-walk eligibility BEFORE the blocked override. */
  readonly eligible: boolean;
  /** Whether the current streak already persisted a `back_off.started` marker. */
  readonly persistedBackoffStarted: boolean;
  /** Whether the current streak already persisted a `gave_up` marker. */
  readonly persistedGaveUp: boolean;
  /** `decision.reasonClass` (null/undefined when no class is attributed). */
  readonly reasonClass: string | null | undefined;
  /** Pre-computed recovery-only flag BEFORE the blocked override. */
  readonly recoveryOnly: boolean;
}

/**
 * A one-shot transition the decision says WOULD fire this tick, as data. The
 * effectful shell turns each into the matching RunRecord(s) / callback:
 *   - `backoff_started` → a back-off skip record + a `back_off.started` event.
 *   - `gave_up`         → a `gave_up` event + the §10-F escalation callback
 *                         (coupled by design: same once-per-streak window).
 */
export type BackoffDispatchTransition = { kind: "backoff_started" } | { kind: "gave_up" };

/**
 * Map mutation the decision prescribes for a dedup cell:
 *   - `set`    → set the cell to `reasonClass`.
 *   - `delete` → delete the cell (streak broken).
 *   - `keep`   → leave the cell untouched.
 */
export type DedupCellMutation = "set" | "delete" | "keep";

/**
 * The PURE decision value: the post-override dispatch flags, the dedup-map
 * mutations to apply, and the ordered one-shot transitions to fire.
 */
export interface DecideBackoffDispatchValue {
  readonly announcedBackoffMutation: DedupCellMutation;
  readonly announcedBlockedMutation: DedupCellMutation;
  readonly eligible: boolean;
  readonly recoveryOnly: boolean;
  readonly transitions: readonly BackoffDispatchTransition[];
}

function shouldEmitBackoffTransition(
  announcedReasonClass: string | undefined,
  reasonClass: string,
  persistedTransition: boolean
): boolean {
  return !(announcedReasonClass === reasonClass || persistedTransition);
}

/**
 * PURE dispatch-decision core. Reproduces the exact back-off/blocked branching
 * that `evaluateBackoffDispatch` used to inline, but reads/writes nothing:
 * dedup state comes in as inputs, dedup mutations and one-shot transitions go
 * out as data. Total over all inputs. Oracle-testable.
 *
 * Branch table (must match the original inline logic byte-for-byte):
 *   - backoffApplied && reasonClass:
 *       announcedBackoff cell → `set` (always, both gate arms).
 *       emit `backoff_started` iff NOT (announced === reasonClass || persistedBackoffStarted).
 *       if blocked:
 *         announcedBlocked cell → `set` (always, both gate arms).
 *         emit `gave_up` (+ escalation) iff NOT (announcedBlocked === reasonClass || persistedGaveUp).
 *         override eligible=false, recoveryOnly=false (unconditionally).
 *   - !backoffApplied: announcedBackoff cell → `delete` (streak broken).
 *   - backoffApplied && !reasonClass: no mutation, no transition (both cells `keep`).
 */
export function decideBackoffDispatch(inputs: DecideBackoffDispatchInputs): DecideBackoffDispatchValue {
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const reasonClass = inputs.reasonClass;
  const transitions: BackoffDispatchTransition[] = [];
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  let eligible = inputs.eligible;
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  let recoveryOnly = inputs.recoveryOnly;
  let announcedBackoffMutation: DedupCellMutation = "keep";
  let announcedBlockedMutation: DedupCellMutation = "keep";

  if (inputs.backoffApplied && reasonClass) {
    // Back-off skip + `back_off.started` transition marker, one per streak.
    announcedBackoffMutation = "set";
    const shouldEmitBackoffStarted = shouldEmitBackoffTransition(
      inputs.announcedBackoff,
      reasonClass,
      inputs.persistedBackoffStarted
    );
    if (shouldEmitBackoffStarted) {
      transitions.push({ kind: "backoff_started" });
    }

    if (inputs.blocked) {
      // One-shot `gave_up` (+ §10-F escalation) per (connector, reason_class) streak.
      announcedBlockedMutation = "set";
      const shouldEmitGaveUp = shouldEmitBackoffTransition(
        inputs.announcedBlocked,
        reasonClass,
        inputs.persistedGaveUp
      );
      if (shouldEmitGaveUp) {
        transitions.push({ kind: "gave_up" });
      }
      // Auto-dispatch is suppressed for blocked connectors (even recovery-only).
      eligible = false;
      recoveryOnly = false;
    }
  }

  return { announcedBackoffMutation, announcedBlockedMutation, eligible, recoveryOnly, transitions };
}

// ─── Public interface ─────────────────────────────────────────────────────────

/** The records a committed tick emits: transition markers first, then the audit skip. */
export interface GovernorEmission {
  eventsToEmit: RunRecord[];
  /**
   * Gives back the announce-once cells of records the caller did not emit (the
   * scheduler was stopped part-way through the batch): each cell goes back to the
   * value it had before the commit, unless something newer has replaced it. The
   * next valid tick then announces those records.
   */
  release: (unemitted: readonly RunRecord[]) => void;
  skipToEmit: RunRecord | null;
}

export interface EvaluateBackoffDispatchResult {
  /**
   * Applies this tick: marks its announce-once cells, raises its §10-F
   * escalation and returns the records to emit. Call it once, at the moment the
   * caller acts on the tick, and only for a dispatch that is still valid.
   *
   * The announce-once state is read again here, not taken from the evaluation:
   * an overlapping tick may have announced the same streak while the caller was
   * awaiting its validity check, and the check-and-mark must stay one step.
   * Hence the returned records can differ from the preview below, never by more
   * than an announcement another tick already made.
   */
  commit: () => GovernorEmission;
  decision: BackoffDecision;
  eligible: boolean;
  /** Preview: what committing now would emit. Nothing has been marked or raised. */
  eventsToEmit: RunRecord[];
  /** True when the run may only drain non-source-pressure recovery gaps (SLVP-ideal §4.3). */
  recoveryOnly: boolean;
  /**
   * Set when the dispatch resumes a sync that stopped because DataConnect could not save, and nothing else made it
   * due: which automatic try it is (1, 2, 3). The run records it, and that record is how the chain is counted.
   */
  savingResumeTry?: number;
  /** Preview: see `eventsToEmit`. */
  skipToEmit: RunRecord | null;
}

export interface DispatchGovernor {
  /**
   * `ticket` is the admission ticket of the automatic dispatch being evaluated;
   * the escalation `commit()` raises is bound to it. Without one the scheduler
   * drops the escalation: nothing identifies the dispatch that raised it.
   */
  evaluateBackoffDispatch: (
    schedule: ConnectorSchedule,
    now: number,
    ticket?: DispatchTicket
  ) => Promise<EvaluateBackoffDispatchResult>;
  resolveCooldownSkip: (
    schedule: ConnectorSchedule,
    key: string,
    cooldown: SourcePressureCooldownDecision,
    cooldownDefers: boolean,
    existingSkip: RunRecord | null
  ) => RunRecord | null;
}

// ─── Tick plan types ─────────────────────────────────────────────────────────

/**
 * What the cooling-off dedup would do. `identity` is the value the cell takes
 * when the plan is applied; `null` clears it (pressure recovered, so a future
 * pressure window announces afresh).
 */
interface CooldownPlan {
  readonly identity: string | null;
  readonly skip: RunRecord | null;
}

/** Everything one tick's dispatch evaluation needs once its probes are done. */
interface TickInputs {
  readonly cooldown: SourcePressureCooldownDecision;
  readonly cooldownDefers: boolean;
  readonly decision: BackoffDecision;
  /** Forward-walk eligibility BEFORE the blocked override. */
  readonly eligible: boolean;
  readonly history: readonly RunRecord[];
  readonly key: string;
  readonly markerEvidence: Awaited<ReturnType<typeof resolveSchedulerMarkers>>;
  /** Recovery-only flag BEFORE the blocked override. */
  readonly recoveryOnly: boolean;
  readonly schedule: ConnectorSchedule;
}

interface TickPlan {
  readonly backoffStartedEvent: RunRecord | null;
  /** True when the streak is blocked right now (a blocked streak keeps its undelivered push). */
  readonly blockedNow: boolean;
  readonly gaveUpEvent: RunRecord | null;
  /** Marks this plan's announce-once cells (back-off, blocked, cooling-off). */
  readonly applyDedup: () => void;
  readonly eligible: boolean;
  readonly escalate: boolean;
  readonly eventsToEmit: RunRecord[];
  readonly recoveryOnly: boolean;
  readonly skipToEmit: RunRecord | null;
}

// ─── Factory ─────────────────────────────────────────────────────────────────

export function createDispatchGovernor(deps: DispatchGovernorDeps): DispatchGovernor {
  const {
    escalationLedger: ledger = createEscalationLedger(),
    getSavingStop,
    getHistoryImport,
    getForwardEvidenceDebt,
    getLastSuccessfulRunAt,
    hasLegacySchedulerEventMarker = async () => false,
    getNonPressureRecoverableCount,
    getSourcePressureGaps,
    onHumanRequiredStateEscalation,
    runtime,
  } = deps;

  // Read the durable cross-path "latest successful run at" projection so the
  // back-off gate can clear a stale failure streak when a genuine success has
  // occurred since (on ANY trigger, including a manual `controller.runNow` the
  // scheduler never recorded in its own history). A probe failure returns
  // `null` (no evidence) — this probe may only ever SURFACE a real success to
  // break a wedge, never fabricate one (which would suppress a legitimate
  // back-off).
  // A look-up that fails resumes nothing: the next tick asks again.
  async function probeSavingStop(connectorId: string, connectorInstanceId: string, ownerSubjectId: string) {
    try {
      const stop = await getSavingStop?.(connectorId, connectorInstanceId, ownerSubjectId);
      return stop && Number.isFinite(stop.endedAt) ? stop : null;
    } catch {
      return null;
    }
  }

  // A look-up that fails starts nothing early: the ordinary schedule still holds and the next tick asks again.
  async function probeHistoryImport(connectorInstanceId: string, schedule: ConnectorSchedule): Promise<HistoryImport | null> {
    try {
      return (await getHistoryImport?.(connectorInstanceId, schedule.ownerSubjectId)) ?? null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] history-import probe failed for ${connectorInstanceId}: ${message}`);
      return null;
    }
  }

  async function probeLastSuccessfulRunAt(connectorId: string, connectorInstanceId: string, ownerSubjectId: string): Promise<number | null> {
    try {
      const observed = await getLastSuccessfulRunAt(connectorId, connectorInstanceId, ownerSubjectId);
      return typeof observed === "number" && Number.isFinite(observed) ? observed : null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] last-success probe failed for ${connectorId}: ${message}`);
      return null;
    }
  }

  // Read durable pending source-pressure gaps for the cross-run cooldown.
  // A probe failure is treated as "no pressure" — the same fail-open stance as
  // the attention probe: silently suppressing launches when the durable store
  // is unreachable would itself hide a freshness problem.
  async function probeSourcePressureGaps(
    connectorId: string,
    connectorInstanceId: string
  ): Promise<readonly PendingPressureGap[]> {
    try {
      const observed = await getSourcePressureGaps(connectorId, connectorInstanceId);
      return Array.isArray(observed) ? observed : [];
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] source-pressure gap probe failed for ${connectorId}: ${message}`);
      return [];
    }
  }

  // Count durable pending detail gaps whose reason is NOT source pressure
  // (SLVP-ideal §4.3). These are the `run_cap_deferred`/`retry_exhausted` gaps
  // the source-pressure cooldown must NOT govern. A non-zero count makes a
  // cooldown-deferred tick eligible for a recovery-only launch.
  //
  // Fail-CLOSED to 0 (no recovery launch) on probe error: unlike the pressure
  // probe (which fails open so an unreadable store cannot silently pause a
  // schedule), here a false positive would launch a run INTO an active cooldown
  // window. When unsure whether recovery work exists, do not bypass the
  // cooldown — the next clean tick recovers it.
  async function probeNonPressureRecoverableCount(connectorId: string, connectorInstanceId: string): Promise<number> {
    try {
      const observed = await getNonPressureRecoverableCount(connectorId, connectorInstanceId);
      return Number.isFinite(observed) && observed > 0 ? observed : 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] non-pressure recovery probe failed for ${connectorId}: ${message}`);
      return 0;
    }
  }

  // Read whether this connection currently has forward-evidence debt (its
  // terminal facts are not current, or are older than
  // `forwardEvidenceMaxAgeMs`) — the bound on recovery-first selection
  // (`resolveRecoveryFirstMode`'s `forwardEvidenceDebt` input; design:
  // recovery-first SHALL NOT starve forward evidence).
  //
  // Fail-CLOSED to `false` (no debt) on probe error, mirroring the
  // non-pressure recovery probe's stance: a false positive here would divert
  // a tick to forward collection on every failure of this probe, which is a
  // strictly worse failure mode than occasionally missing one debt-bounded
  // forward run. The next clean tick re-evaluates.
  async function probeForwardEvidenceDebt(
    connectorId: string,
    connectorInstanceId: string,
    scheduleIntervalMs: number
  ): Promise<boolean> {
    try {
      return Boolean(await getForwardEvidenceDebt(connectorId, connectorInstanceId, scheduleIntervalMs));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] forward-evidence-debt probe failed for ${connectorId}: ${message}`);
      return false;
    }
  }

  // Decide whether this tick should emit a one-shot source-pressure cooling-off
  // skip record, against the CURRENT per-connection dedup map. Pure: the map is
  // read, never written.
  function planCooldownSkip(
    schedule: ConnectorSchedule,
    key: string,
    cooldown: SourcePressureCooldownDecision,
    cooldownDefers: boolean,
    existingSkip: RunRecord | null
  ): CooldownPlan {
    if (!(cooldownDefers && cooldown.identity)) {
      // Pressure recovered (no pending pressure gaps): clear the announcement
      // so a future pressure window emits a fresh cooling-off skip. Also
      // re-arm once the current cooldown is due, because a run may create a new
      // cooldown window with the same pressure identity.
      return { identity: null, skip: existingSkip };
    }
    const alreadyAnnounced = runtime.notifiedCooldownIdentity.get(key) === cooldown.identity;
    if (existingSkip || alreadyAnnounced) {
      return { identity: cooldown.identity, skip: existingSkip };
    }
    return {
      identity: cooldown.identity,
      skip: buildSourcePressureCooldownSkip(schedule.connectorId, cooldown, schedule.connectorInstanceId),
    };
  }

  function applyCooldownPlan(key: string, plan: CooldownPlan): void {
    if (plan.identity === null) {
      runtime.notifiedCooldownIdentity.delete(key);
    } else {
      runtime.notifiedCooldownIdentity.set(key, plan.identity);
    }
  }

  // Decides AND applies, for callers that act on the skip at once. Manages the
  // per-connection dedup map so the audit log shows one record per pressure
  // identity and re-arms when pressure clears. Returns the (possibly unchanged)
  // skip record the caller should emit.
  function resolveCooldownSkip(
    schedule: ConnectorSchedule,
    key: string,
    cooldown: SourcePressureCooldownDecision,
    cooldownDefers: boolean,
    existingSkip: RunRecord | null
  ): RunRecord | null {
    const plan = planCooldownSkip(schedule, key, cooldown, cooldownDefers, existingSkip);
    applyCooldownPlan(key, plan);
    return plan.skip;
  }

  // Turns the pure back-off decision's `transitions` into the concrete RunRecords
  // and says whether the §10-F escalation is due. Pure: it marks nothing and
  // raises nothing (see `commitTick`). The escalation is coupled to the `gave_up`
  // transition, so it still fires in the SAME once-per-streak window.
  function buildBackoffOutputs(
    value: DecideBackoffDispatchValue,
    schedule: ConnectorSchedule,
    decision: BackoffDecision,
    history: readonly RunRecord[]
  ): {
    backoffStartedEvent: RunRecord | null;
    escalate: boolean;
    eventsToEmit: RunRecord[];
    gaveUpEvent: RunRecord | null;
    skipToEmit: RunRecord | null;
  } {
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    const connectorId = schedule.connectorId;
    const key = runtimeKey(schedule);
    let skipToEmit: RunRecord | null = null;
    let escalate = false;
    let backoffStartedEvent: RunRecord | null = null;
    let gaveUpEvent: RunRecord | null = null;
    const eventsToEmit: RunRecord[] = [];
    for (const transition of value.transitions) {
      if (transition.kind === "backoff_started") {
        skipToEmit = buildBackoffSkip(connectorId, decision, schedule.connectorInstanceId);
        backoffStartedEvent = buildBackoffStartedEvent(connectorId, decision, schedule.connectorInstanceId);
        eventsToEmit.push(backoffStartedEvent);
      } else {
        gaveUpEvent = buildGaveUpEvent(
          connectorId,
          decision,
          findLastSuccessAt(history, key),
          schedule.connectorInstanceId
        );
        eventsToEmit.push(gaveUpEvent);
        // §10-F: first entry into blocked state — one push escalation.
        escalate = true;
      }
    }
    return { backoffStartedEvent, escalate, eventsToEmit, gaveUpEvent, skipToEmit };
  }

  // Applies the announce-once cell mutations the pure decision prescribes.
  function applyBackoffDedup(value: DecideBackoffDispatchValue, key: string, reasonClass: string | null | undefined) {
    if (value.announcedBackoffMutation === "set" && reasonClass) {
      runtime.announcedBackoffClass.set(key, reasonClass);
    } else if (value.announcedBackoffMutation === "delete") {
      runtime.announcedBackoffClass.delete(key);
    }
    if (value.announcedBlockedMutation === "set" && reasonClass) {
      runtime.announcedBlockedClass.set(key, reasonClass);
    }
  }

  // Decide (pure) what the tick does against the CURRENT announce-once state.
  // The pure core reads the dedup cells as inputs and returns the dispatch flags,
  // the cell mutations and the one-shot transitions as data; nothing is marked,
  // emitted or raised until the plan is applied (`commitTick`).
  function planTick(tick: TickInputs): TickPlan {
    const { cooldown, cooldownDefers, decision, history, key, markerEvidence, schedule } = tick;
    const backoffDecision = decideBackoffDispatch({
      announcedBackoff: runtime.announcedBackoffClass.get(key),
      announcedBlocked: runtime.announcedBlockedClass.get(key),
      backoffApplied: decision.backoffApplied,
      blocked: decision.recommendedHealthState === "blocked",
      eligible: tick.eligible,
      persistedBackoffStarted: markerEvidence.backoffStarted,
      persistedGaveUp: markerEvidence.gaveUp,
      reasonClass: decision.reasonClass,
      recoveryOnly: tick.recoveryOnly,
    });
    const outputs = buildBackoffOutputs(backoffDecision, schedule, decision, history);
    const { eventsToEmit, skipToEmit: backoffSkip } = outputs;
    // A blocked streak whose `gave_up` push was dropped is escalated again; the
    // `gave_up` record itself is announced once.
    const blocked = decision.recommendedHealthState === "blocked";
    const escalate =
      outputs.escalate ||
      (blocked && backoffDecision.announcedBlockedMutation === "set" && ledger.isUndelivered("blocked", key));

    // Source-pressure cooldown is layered on top of failure back-off. Pending
    // pressure gaps alone do not defer forever; only a future `nextRunAt` does.
    // `planCooldownSkip` emits at most one cooling-off skip per pressure
    // identity while the retry is too early, but only when back-off has not
    // already emitted its own skip this tick (back-off is the stronger signal
    // and already explains the quiet; double-emitting would be noise).
    // A recovery-only launch does NOT emit a cooling-off skip: the dispatch is
    // proceeding (to drain non-pressure work), so a "skipped, cooling off"
    // audit line would be dishonest. The cooldown skip is only for ticks that
    // genuinely defer. Forward-walk remains deferred; the skip rationale still
    // holds when we are NOT launching recovery.
    const cooldownPlan = backoffDecision.recoveryOnly
      ? null
      : planCooldownSkip(schedule, key, cooldown, cooldownDefers, backoffSkip);

    return {
      backoffStartedEvent: outputs.backoffStartedEvent,
      blockedNow: blocked && backoffDecision.announcedBlockedMutation === "set",
      gaveUpEvent: outputs.gaveUpEvent,
      applyDedup: () => {
        applyBackoffDedup(backoffDecision, key, decision.reasonClass);
        if (cooldownPlan) {
          applyCooldownPlan(key, cooldownPlan);
        }
      },
      eligible: backoffDecision.eligible,
      escalate,
      eventsToEmit,
      recoveryOnly: backoffDecision.recoveryOnly,
      skipToEmit: cooldownPlan ? cooldownPlan.skip : backoffSkip,
    };
  }

  // Applies one tick: plans it against the dedup state as it is NOW, marks the
  // plan's cells, raises its §10-F escalation and returns the records. The
  // escalation is fire-and-forget with its errors swallowed, matching the
  // scheduler's stance on observer failures (never block dispatch).
  function commitTick(tick: TickInputs, ticket: DispatchTicket | undefined): GovernorEmission {
    const plan = planTick(tick);
    const { key } = tick;
    const before = {
      backoff: runtime.announcedBackoffClass.get(key),
      blocked: runtime.announcedBlockedClass.get(key),
      cooldown: runtime.notifiedCooldownIdentity.get(key),
    };
    plan.applyDedup();
    const after = {
      backoff: runtime.announcedBackoffClass.get(key),
      blocked: runtime.announcedBlockedClass.get(key),
      cooldown: runtime.notifiedCooldownIdentity.get(key),
    };
    const { connectorId } = tick.schedule;
    if (plan.escalate) {
      ledger.raise(
        onHumanRequiredStateEscalation,
        { connectorId, connectorInstanceId: tick.schedule.connectorInstanceId ?? connectorId, reason: "blocked" },
        ticket
      );
    } else if (!plan.blockedNow) {
      ledger.clear("blocked", key);
    }
    const restore = <T>(cells: Map<string, T>, was: T | undefined, set: T | undefined): void => {
      if (cells.get(key) !== set) {
        return;
      }
      if (was === undefined) {
        cells.delete(key);
      } else {
        cells.set(key, was);
      }
    };
    return {
      eventsToEmit: plan.eventsToEmit,
      release: (unemitted) => {
        for (const record of unemitted) {
          if (record === plan.backoffStartedEvent) {
            restore(runtime.announcedBackoffClass, before.backoff, after.backoff);
          }
          if (record === plan.gaveUpEvent) {
            restore(runtime.announcedBlockedClass, before.blocked, after.blocked);
          }
          if (record === plan.skipToEmit) {
            restore(runtime.notifiedCooldownIdentity, before.cooldown, after.cooldown);
          }
        }
      },
      skipToEmit: plan.skipToEmit,
    };
  }

  // Pure dispatch-gate: given the current history + lastRun for a
  // connector, decide whether the next automatic tick should run, skip
  // silently (already announced), or emit a back-off skip record. Pulled
  // out so the interval body stays short and so tests can drive it
  // directly without touching real timers.
  //
  // In addition to the always-firing back-off skip record (one per
  // streak), this gate may emit two transition spine-event markers:
  //   - `schedule.back_off.started` — once when a fresh streak engages.
  //   - `schedule.gave_up`          — once when the streak crosses the
  //                                   `BLOCKED_PROMOTION_THRESHOLD` and
  //                                   the scheduler stops auto-dispatching.
  // The auto-dispatch suppression on `blocked` is the one behavioural
  // change relative to Worker C: manual `runNow` still works (the brief
  // is explicit about this), but the interval loop will not call
  // `executeRun` for a connector whose `recommendedHealthState` is
  // `"blocked"`.
  async function evaluateBackoffDispatch(
    schedule: ConnectorSchedule,
    now: number,
    ticket?: DispatchTicket
  ): Promise<EvaluateBackoffDispatchResult> {
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    const connectorId = schedule.connectorId;
    const key = runtimeKey(schedule);
    const history = runtime.history.filter((r) => (r.connectorInstanceId || r.connectorId) === key);
    // `scheduler_last_run_times` and `run_history` (renamed from
    // `scheduler_run_history`) are persisted through separate writes. If a
    // process is killed between them — or if an older runtime never wrote
    // `last_run_time` at all — we hydrate history with failed records but
    // no last-run timestamp. Computing
    // `nextRunAt = 0 + effectiveIntervalMs` then surfaces a 1970 date in
    // the audit log. Fall back to the newest history record's
    // `completedAt` so the next-attempt math has a real anchor.
    const lastRun = resolveLastRunEpochMs(runtime.lastRunTime.get(key), history);
    const scheduleIntervalMs = normalizeScheduleIntervalMs(schedule.intervalMs);
    // Durable cross-path success: a manual/owner `controller.runNow` success is
    // invisible to `history` (only the scheduler's own dispatches land there).
    // Threading it into the back-off math lets a genuine recent success clear an
    // otherwise-immortal failure streak so automation resumes — the live wedge.
    const lastSuccessAtMs = await probeLastSuccessfulRunAt(connectorId, key, schedule.ownerSubjectId);
    const decision = computeNextRunWithBackoff(history, scheduleIntervalMs, lastRun, { lastSuccessAtMs });
    // Runs a restart cut short are left out of `lastRun`, so that a restart does not delay the next sync. When it keeps
    // happening while older history comes in, the part itself may take DataConnect down. The schedule then counts from
    // the last such run, or a source that is due would start again after every restart, without a pause.
    const olderHistory = await probeHistoryImport(key, schedule);
    const scheduleAnchor = Math.max(
      resolveScheduleAnchor(lastRun, lastSuccessAtMs, now),
      olderHistory?.cutShortAgain ? olderHistory.endedAt : 0
    );

    // Cross-run source-pressure cooldown. Independent of failure back-off: a
    // connection that *succeeded* but deferred work under upstream pressure
    // has no failure streak, so back-off alone would fire on the normal
    // interval and re-hit the still-hot bucket. The cooldown reads the durable
    // pending pressure gaps and defers the next automatic dispatch on its own
    // capped curve. We take whichever governor defers the run further.
    const pendingPressureGaps = await probeSourcePressureGaps(connectorId, key);
    const freshPressureGaps = filterFreshPendingPressureGaps(pendingPressureGaps, now);
    // §10-B no-progress escalation is now WIRED (was dead before): resolve the
    // connector's cooldown profile (never null) and feed the consecutive
    // no-progress cycle count. A pending pressure gap's recovery attempt_count IS
    // the per-cycle counter — it increments once per cooldown cycle that fails to
    // recover the gap, and resets when the gap recovers (the pressure set empties
    // and the cooldown relaxes), so it equals "consecutive cycles with zero gap
    // recovery". This threads ADDITIVELY: it only sharpens the health-state
    // recommendation, never the dispatch/drain decision below.
    const consecutiveCooldownCycles = maxPressureGapAttemptCount(freshPressureGaps);
    const cooldown = await computeConnectionSourcePressureCooldown(
      connectorId,
      freshPressureGaps,
      scheduleIntervalMs,
      scheduleAnchor,
      { consecutiveCooldownCycles }
    );
    const cooldownDefers = isSourcePressureCooldownDeferring(cooldown, now);

    const elapsed = now - scheduleAnchor;
    const intervalElapsed = elapsed >= decision.effectiveIntervalMs;
    // Forward-walk eligibility: gated by BOTH the failure-backoff interval AND
    // the source-pressure cooldown. New source-touching work (the forward walk
    // and its list-phase fetches) must respect both governors.
    let eligible = intervalElapsed && !cooldownDefers;

    // ─── Recovery-only eligibility (SLVP-ideal §4.3) ────────────────────────
    // Recovery of NON-source-pressure pending gaps (`run_cap_deferred` /
    // `retry_exhausted`) is a separate, work-conserving sub-flow. NEITHER
    // governor has a claim over it:
    //   - the source-pressure cooldown is reason-discriminated (reads only
    //     `upstream_pressure`/`rate_limited`), so it must not block non-pressure
    //     recovery (the live 942-gap head-of-line-blocking stall);
    //   - the failure-backoff `effectiveIntervalMs` is ALSO not a valid gate
    //     here. On this live connection a stale failure streak (months-old
    //     `failed` runs, never cleared because every tick since only `skipped`)
    //     inflated `effectiveIntervalMs` to 16h, deadlocking the connection:
    //     the backoff blocks the run, so no successful run ever clears the
    //     streak. Draining already-deferred non-pressure gaps cannot worsen a
    //     failure streak or re-pressure a hot bucket, so it must proceed on a
    //     minimal RECOVERY CADENCE (one base schedule interval), independent of
    //     both governors. The connector drains recovery-before-forward-walk and
    //     returns BEFORE the forward walk (riding the same pacer/circuit, so it
    //     still backs off on 429 and re-defers — not a raw-fetch bypass).
    // A genuinely `blocked` connection is still excluded below (nothing safe to
    // recover until the owner re-auths).
    //
    // Recovery-first: bounded existing recovery work takes priority over new
    // forward-walk work, not just over an otherwise-ineligible tick. Without
    // this, a tick where BOTH the forward walk is due AND eligible non-pressure
    // recovery gaps exist always launches ordinary forward collection — the
    // live 10,264-gap Gmail stall, where a due manual/ordinary run claimed a
    // fresh forward-walk page and made no bounded recovery progress for
    // 5+ minutes while a huge non-pressure backlog sat untouched. Checking the
    // recovery probe unconditionally on `recoveryCadenceElapsed` (rather than
    // only `!eligible`) lets bounded recovery win the tick whenever it is due,
    // regardless of ordinary forward-walk eligibility; forward collection still
    // runs normally once no eligible recovery remains (probe returns 0).
    // Recovery also needs the configuration store, so an outage backs off
    // both kinds of launch on the same schedule.
    const recoveryCadenceElapsed =
      decision.reasonClass === RUN_CONFIG_STORE_FAILURE_CLASS ? intervalElapsed : elapsed >= scheduleIntervalMs;
    let recoveryOnly = false;
    if (recoveryCadenceElapsed) {
      const nonPressureRecoverable = await probeNonPressureRecoverableCount(connectorId, key);
      const nonPressureRecoveryEligible = nonPressureRecoverable > 0;
      // Forward-evidence-debt bound (fix-pre-provenance-terminal-generation-
      // semantics): only probed when recovery would otherwise win the tick —
      // an unbounded recovery-first default could starve forward evidence
      // indefinitely (live: Gmail's last fact-carrying forward run was 5+
      // days and ~640 runs ago). Debt diverts THIS tick to forward
      // collection; recovery-first resumes once fresh evidence lands.
      const forwardEvidenceDebt = nonPressureRecoveryEligible
        ? await probeForwardEvidenceDebt(connectorId, key, scheduleIntervalMs)
        : false;
      // Shared policy (recovery-decision.ts): a scheduled tick is always an
      // implicit, unscoped dispatch, so eligible non-pressure recovery work
      // wins the tick over fresh forward-walk work, unless forward evidence
      // is already in debt.
      const recoveryFirst = resolveRecoveryFirstMode({ forwardEvidenceDebt, nonPressureRecoveryEligible });
      if (recoveryFirst) {
        eligible = true;
        recoveryOnly = true;
      } else if (nonPressureRecoveryEligible && forwardEvidenceDebt && !eligible) {
        // Debt selected forward collection over recovery-first, but forward
        // is NOT otherwise eligible this tick (`eligible` here is still just
        // `intervalElapsed && !cooldownDefers` — the failure-backoff/cooldown
        // gate, computed above `recoveryOnly`'s block). Dispatching nothing
        // would regress the documented recovery-cadence anti-deadlock (a
        // failure-streak-inflated `effectiveIntervalMs` can run to 16h+,
        // during which this branch would otherwise fire on every tick): the
        // debt bound may only PREFER forward when forward is genuinely
        // permitted; it must never become a backoff/cooldown bypass for
        // forward work, and it must never halt recovery's own independent
        // cadence. Fall back to recovery-only exactly as if no debt existed.
        eligible = true;
        recoveryOnly = true;
      }
    }

    // A sync that stopped because DataConnect could not save is DataConnect's fault, not the source's and not the
    // person's to repeat: resume it after a pause, whatever started it and whenever the schedule's next check is. The
    // pauses grow and run out (`SAVING_RESUME_DELAYS_MS`); once the last try has failed nothing resumes it, and the
    // page says so. The ordinal is read from the stopped run's stored record, so a restart in the middle keeps it.
    // The run this starts is stamped with the next ordinal, so the chain is provenance carried by the runs the
    // scheduler itself resumed: a run a person or the ordinary schedule starts carries none and begins a new chain.
    let savingResumeTry = 0;
    if (!eligible && !cooldownDefers) {
      const savingStop = await probeSavingStop(connectorId, key, schedule.ownerSubjectId);
      const step = savingStop ? savingStopStep(savingStop.tries) : null;
      if (savingStop && step?.nextDelayMs != null && now - savingStop.endedAt >= step.nextDelayMs) {
        eligible = true;
        savingResumeTry = savingStop.tries + 1;
      }
    }

    // A long history is read in parts. While the newest run says more is waiting, start the next part after the
    // source's own minimum interval instead of the schedule's next check. A failed or stopped run ends this (the
    // schedule and its back-off take over), and a source-pressure cooldown holds it like any other forward run. A
    // source that slowed the last part down, is likely to need a person, or whose last runs were cut short waits for
    // the schedule's check as well.
    const pauseMs = historyPauseMs(refreshPolicyOf(schedule.manifest));
    if (
      !eligible &&
      !cooldownDefers &&
      pauseMs !== null &&
      olderHistory?.state === "continuing" &&
      !olderHistory.running &&
      !olderHistory.slowedDown &&
      !olderHistory.cutShortAgain &&
      now - Math.max(olderHistory.endedAt, scheduleAnchor) >= pauseMs
    ) {
      eligible = true;
      // Details an earlier part left waiting take every second run, so neither they nor the history starve.
      recoveryOnly = !olderHistory.lastWasRecovery && (await probeNonPressureRecoverableCount(connectorId, key)) > 0;
    }

    const markerEvidence = await resolveSchedulerMarkers(
      hasLegacySchedulerEventMarker,
      connectorId,
      key,
      history,
      decision.reasonClass ?? "",
      currentStreakHasSchedulerEvent(history, BACKOFF_STARTED_PREFIX, decision.reasonClass ?? ""),
      currentStreakHasSchedulerEvent(history, GAVE_UP_PREFIX, decision.reasonClass ?? "")
    );
    const tick: TickInputs = {
      cooldown,
      cooldownDefers,
      decision,
      eligible,
      history,
      key,
      markerEvidence,
      recoveryOnly,
      schedule,
    };
    const preview = planTick(tick);
    return {
      commit: () => commitTick(tick, ticket),
      decision,
      eligible: preview.eligible,
      eventsToEmit: preview.eventsToEmit,
      recoveryOnly: preview.recoveryOnly,
      ...(preview.eligible && savingResumeTry > 0 ? { savingResumeTry } : {}),
      skipToEmit: preview.skipToEmit,
    };
  }

  return { evaluateBackoffDispatch, resolveCooldownSkip };
}
