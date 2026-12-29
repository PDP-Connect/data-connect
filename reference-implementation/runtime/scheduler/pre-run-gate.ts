// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pre-run gate cascade for the scheduler.
 *
 * Encapsulates the pre-launch gate sequence that `executeRun` runs before
 * dispatching a connector. The cascade order is the invariant:
 *   already running → missing key → durable attention → automation policy → readiness → source hold.
 *
 * Extracted from `createScheduler` in scheduler.ts as a narrow factory so
 * the gate logic can be read and tested without owning the full scheduler closure.
 *
 * Every gate DECIDES; none of them emits. A gate that ends the dispatch with a
 * recorded skip returns the skip as a `commit` (see `GateDecision`), and the
 * scheduler runs it only after confirming the dispatch is still valid. A gate
 * that is dropped therefore leaves no record, no dedup mark and no escalation.
 */

import { getRunConfigRepairAttention } from "../../server/connector-run-config.ts";
import type { SourceHold } from "../../lib/source-hold.ts";
import { type AutomationRefreshPolicy, projectRunAutomationPolicy } from "../run-automation-policy.ts";
import type {
  ConnectorSchedule,
  GetSourceHoldHandler,
  HasMarkedRunInProgressHandler,
  HasUnresolvedAttentionHandler,
  IsRunActiveHandler,
  RunRecord,
  RunSource,
  SchedulerManifest,
  SchedulerReadinessChecker,
  UnresolvedAttentionEvidence,
} from "../scheduler-domain-types.ts";

// ─── Dep types ───────────────────────────────────────────────────────────────

/**
 * Runtime state cells the gate functions read and mutate.
 * Passed by reference so mutations take effect in the shared runtime.
 */
export interface PreRunGateRuntimeState {
  readonly notifiedAttentionSkips: Map<string, string>;
  readonly notifiedNeedsHumanSkips: Set<string>;
  readonly notifiedNotReadySkips: Map<string, string>;
}

export interface PreRunGateDeps {
  getSourceHold: GetSourceHoldHandler;
  hasMarkedRunInProgress: HasMarkedRunInProgressHandler;
  hasUnresolvedAttention: HasUnresolvedAttentionHandler;
  isRunActive: IsRunActiveHandler;
  readinessChecker: SchedulerReadinessChecker;
  recordAndNotify: (record: RunRecord) => RunRecord;
  runtime: PreRunGateRuntimeState;
  /** Tells the person that the source waits for them. It handles its own failure. */
  tellPerson: (connectorId: string, connectorInstanceId: string) => void;
  /** Whether the source's newest stored entry is already the skip that `buildNeedsHumanSkip` makes. */
  wasToldBefore: (connectorInstanceId: string) => Promise<boolean>;
}

// ─── Gate decision type ──────────────────────────────────────────────────────

/**
 * What a pre-run gate decided, with its effects held back.
 *
 *   - `proceed`: the gate is clear; the next gate runs. `marked` says the source crashed DataConnect last time, so it
 *     needs the one place such a source may run in (see `markedRun` in scheduler.ts).
 *   - `silent`: the dispatch ends with no record (this skip was already announced, or the source only waits its turn).
 *   - `skip`: the dispatch ends with a recorded skip. Announcing it is a side
 *     effect of the dispatch, so nothing has happened yet: `commit()` marks the
 *     announce-once state and records the skip.
 *     The caller runs it exactly once, and only after the dispatch is confirmed
 *     still valid (scheduler not stopped, schedule still enabled). A decision
 *     that is dropped leaves no trace, so the next valid tick decides afresh.
 *
 * Resets of announce-once state that mirror what the gate observed (attention
 * resolved, readiness restored, source hold ended) are held back too. They ride
 * on the decision's optional `commit`, which the caller runs, once, only while
 * the dispatch is valid: an abandoned evaluation (one that outlived the liveness
 * ceiling) is never committed, so its stale observation cannot reset the state a
 * newer evaluation has since committed. `silent` and `proceed` commits record
 * nothing.
 */
export type GateDecision =
  | { readonly commit?: () => void; readonly kind: "proceed"; readonly marked?: boolean }
  | { readonly commit?: () => void; readonly kind: "silent" }
  | { readonly commit: () => RunRecord; readonly kind: "skip" };

/** A decision that ends the dispatch: everything but `proceed`. */
export type EndingGateDecision = Exclude<GateDecision, { readonly kind: "proceed" }>;

const PROCEED: GateDecision = Object.freeze({ kind: "proceed" });

function proceedWith(commit: () => void): GateDecision {
  return { commit, kind: "proceed" };
}
const SILENT: GateDecision = Object.freeze({ kind: "silent" });

function skipWith(commit: () => RunRecord): GateDecision {
  return { commit, kind: "skip" };
}

// ─── Local helpers (mirrored from scheduler.ts; kept in sync by extraction) ──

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

function buildUnresolvedAttentionSkip(
  connectorId: string,
  evidence: UnresolvedAttentionEvidence,
  connectorInstanceId?: string
): RunRecord {
  const tail = evidence.reason ? `: ${evidence.reason} (${evidence.key})` : `: ${evidence.key}`;
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `attention_unresolved${tail}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

export const NEEDS_HUMAN_SKIP_ERROR = "needs_human_attention: automatic run skipped until owner provides input";

function buildNeedsHumanSkip(connectorId: string, connectorInstanceId?: string): RunRecord {
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: NEEDS_HUMAN_SKIP_ERROR,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

function buildNotReadySkip(connectorId: string, reason: string, connectorInstanceId?: string): RunRecord {
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `not_ready: ${reason}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

function buildAutomationPolicySkip(
  connectorId: string,
  reason: string | null,
  connectorInstanceId?: string
): RunRecord {
  return {
    attempt: 0,
    checkpointSummary: null,
    completedAt: nowIso(),
    connectorId,
    connectorInstanceId: connectorInstanceId ?? null,
    error: `automation_policy_blocked: ${reason || "automatic run is not allowed by connector policy"}`,
    knownGaps: [],
    recordsEmitted: 0,
    source: buildScheduledRunSource(connectorId),
    startedAt: nowIso(),
    status: "skipped",
  };
}

// ─── Factory ─────────────────────────────────────────────────────────────────

export interface PreRunGate {
  decideNotReady: (schedule: ConnectorSchedule) => Promise<GateDecision>;
  gateAttention: (connectorId: string, connectorInstanceId: string, key: string) => Promise<GateDecision>;
  gateAutomationPolicy: (
    connectorId: string,
    connectorInstanceId: string,
    key: string,
    policy: ReturnType<typeof projectRunAutomationPolicy>
  ) => GateDecision;
  gateMissingKey: (connectorId: string, connectorInstanceId: string, key: string) => Promise<GateDecision>;
  gateSourceHold: (connectorId: string, connectorInstanceId: string, key: string) => Promise<GateDecision>;
  probeUnresolvedAttention: (
    connectorId: string,
    connectorInstanceId: string
  ) => Promise<UnresolvedAttentionEvidence | null>;
  runAutomaticPreflight: (
    schedule: ConnectorSchedule,
    key: string,
    automationPolicy: ReturnType<typeof projectRunAutomationPolicy>
  ) => Promise<GateDecision>;
}

export function createPreRunGate(deps: PreRunGateDeps): PreRunGate {
  const {
    getSourceHold,
    hasMarkedRunInProgress,
    hasUnresolvedAttention,
    isRunActive,
    readinessChecker,
    runtime,
    recordAndNotify,
    tellPerson,
    wasToldBefore,
  } = deps;

  async function probeUnresolvedAttention(
    connectorId: string,
    connectorInstanceId: string
  ): Promise<UnresolvedAttentionEvidence | null> {
    try {
      const observed = await hasUnresolvedAttention(connectorId, connectorInstanceId);
      return observed ?? null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] attention probe failed for ${connectorId}: ${message}`);
      return null;
    }
  }

  async function decideNotReady(schedule: ConnectorSchedule): Promise<GateDecision> {
    const readiness = await readinessChecker(schedule);
    const key = runtimeKey(schedule);
    if (!readiness || readiness.ready) {
      return runtime.notifiedNotReadySkips.has(key)
        ? proceedWith(() => {
            runtime.notifiedNotReadySkips.delete(key);
          })
        : PROCEED;
    }
    const projection = projectRunAutomationPolicy({
      deploymentReadiness: {
        ready: false,
        reason: readiness.reason || "scheduled connector runtime prerequisites are not currently satisfied",
      },
      ownerAssisted: schedule.ownerAssisted === true,
      refreshPolicy: getManifestRefreshPolicy(schedule.manifest),
      triggerKind: "scheduled",
    });
    const reason = projection.reason || "scheduled connector runtime prerequisites are not currently satisfied";
    if (runtime.notifiedNotReadySkips.get(key) === reason) {
      return SILENT;
    }
    return skipWith(() => {
      runtime.notifiedNotReadySkips.set(key, reason);
      return recordAndNotify(buildNotReadySkip(schedule.connectorId, reason, schedule.connectorInstanceId));
    });
  }

  async function gateAttention(connectorId: string, connectorInstanceId: string, key: string): Promise<GateDecision> {
    const attentionEvidence =
      (await probeUnresolvedAttention(connectorId, connectorInstanceId)) ??
      (await getRunConfigRepairAttention(connectorInstanceId));
    if (!attentionEvidence?.key) {
      return runtime.notifiedAttentionSkips.has(key)
        ? proceedWith(() => {
            runtime.notifiedAttentionSkips.delete(key);
          })
        : PROCEED;
    }
    const attentionKey = attentionEvidence.key;
    if (runtime.notifiedAttentionSkips.get(key) === attentionKey) {
      return SILENT;
    }
    return skipWith(() => {
      runtime.notifiedAttentionSkips.set(key, attentionKey);
      return recordAndNotify(buildUnresolvedAttentionSkip(connectorId, attentionEvidence, connectorInstanceId));
    });
  }

  function gateAutomationPolicy(
    connectorId: string,
    connectorInstanceId: string,
    key: string,
    policy: ReturnType<typeof projectRunAutomationPolicy>
  ): GateDecision {
    if (policy.allowed_to_start) {
      return PROCEED;
    }
    const reason = policy.reason || "automatic run is not allowed by connector policy";
    const dedupeReason = `automation_policy_blocked:${reason}`;
    if (runtime.notifiedNotReadySkips.get(key) === dedupeReason) {
      return SILENT;
    }
    return skipWith(() => {
      runtime.notifiedNotReadySkips.set(key, dedupeReason);
      return recordAndNotify(buildAutomationPolicySkip(connectorId, reason, connectorInstanceId));
    });
  }

  async function readSourceHold(connectorId: string, connectorInstanceId: string): Promise<SourceHold | null> {
    try {
      return await getSourceHold(connectorId, connectorInstanceId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] source hold read failed for ${connectorId}: ${message}`);
      return null;
    }
  }

  /**
   * Records once why the schedule went quiet. A hold that a run led to raised its push when that run ended. A key goes
   * bad without a run, so that push is raised here; the stored skip keeps a restart from raising it again.
   */
  async function waitForPerson(
    hold: SourceHold & { readonly start: "person" },
    connectorId: string,
    connectorInstanceId: string,
    key: string
  ): Promise<GateDecision> {
    if (runtime.notifiedNeedsHumanSkips.has(key)) {
      return SILENT;
    }
    const keyMissing = hold.reason === "key_missing";
    if (keyMissing && (await wasToldBefore(connectorInstanceId))) {
      return {
        commit: () => {
          runtime.notifiedNeedsHumanSkips.add(key);
        },
        kind: "silent",
      };
    }
    return skipWith(() => {
      runtime.notifiedNeedsHumanSkips.add(key);
      if (keyMissing) {
        tellPerson(connectorId, connectorInstanceId);
      }
      return recordAndNotify(buildNeedsHumanSkip(connectorId, connectorInstanceId));
    });
  }

  /** Comes before the attention gate, which also stops a source without a good key but tells nobody. */
  async function gateMissingKey(connectorId: string, connectorInstanceId: string, key: string): Promise<GateDecision> {
    const hold = await readSourceHold(connectorId, connectorInstanceId);
    return hold?.start === "person" && hold.reason === "key_missing"
      ? waitForPerson(hold, connectorId, connectorInstanceId, key)
      : PROCEED;
  }

  async function gateSourceHold(connectorId: string, connectorInstanceId: string, key: string, ownerAssisted = false): Promise<GateDecision> {
    const hold = await readSourceHold(connectorId, connectorInstanceId);
    // An unreadable history is no evidence the person answered. Try the read again next tick.
    if (!hold) return ownerAssisted ? SILENT : PROCEED;
    if (hold.start === "person") {
      return waitForPerson(hold, connectorId, connectorInstanceId, key);
    }
    if (hold.start === "later" || (hold.marked && (await hasMarkedRunInProgress(connectorInstanceId)))) {
      return SILENT;
    }
    return {
      ...(runtime.notifiedNeedsHumanSkips.has(key)
        ? {
            commit: () => {
              runtime.notifiedNeedsHumanSkips.delete(key);
            },
          }
        : {}),
      kind: "proceed",
      marked: hold.marked,
    };
  }

  async function runAutomaticPreflight(
    schedule: ConnectorSchedule,
    key: string,
    automationPolicy: ReturnType<typeof projectRunAutomationPolicy>
  ): Promise<GateDecision> {
    const { connectorId, connectorInstanceId = connectorId } = schedule;
    // Someone else's run of this source is not a skipped sync: nothing is recorded, and the next tick asks again.
    if (isRunActive(connectorId, connectorInstanceId)) {
      return SILENT;
    }

    // Resets from the stages that cleared ride on whichever decision ends the
    // cascade, so they are committed (or abandoned) together with it.
    const resets: Array<() => void> = [];
    const settle = (decision: GateDecision): GateDecision => {
      if (resets.length === 0) {
        return decision;
      }
      const runResets = (): void => {
        for (const reset of resets) {
          reset();
        }
      };
      if (decision.kind === "skip") {
        const { commit } = decision;
        return skipWith(() => {
          runResets();
          return commit();
        });
      }
      const { commit } = decision;
      const combined = (): void => {
        runResets();
        commit?.();
      };
      return { ...decision, commit: combined };
    };
    const stage = (decision: GateDecision): GateDecision | null => {
      if (decision.kind === "proceed") {
        if (decision.commit) {
          resets.push(decision.commit);
        }
        return null;
      }
      return settle(decision);
    };

    const ended =
      stage(await gateMissingKey(connectorId, connectorInstanceId, key)) ??
      stage(await gateAttention(connectorId, connectorInstanceId, key)) ??
      stage(gateAutomationPolicy(connectorId, connectorInstanceId, key, automationPolicy)) ??
      stage(await decideNotReady(schedule));
    return ended ?? settle(await gateSourceHold(connectorId, connectorInstanceId, key, schedule.ownerAssisted));
  }

  return {
    decideNotReady,
    gateAttention,
    gateAutomationPolicy,
    gateMissingKey,
    gateSourceHold,
    probeUnresolvedAttention,
    runAutomaticPreflight,
  };
}
