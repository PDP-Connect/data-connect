// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reference scheduler lifecycle factory.
 *
 * Concept: builds, starts, stops, and refreshes the connector scheduler from
 * injected dependencies.
 *
 * Invariant: owns the scheduler lifecycle; receives controller, logger,
 * runtimeContext, store factories, and projection helpers via DI; no
 * startServer-internal reach-back (no import from index.js).
 */

import { emitSpineEvent, getRunTerminalEvent } from "../lib/spine.ts";
import { SCHEDULED_OWNER_WAIT_EVENT } from "../lib/scheduled-owner-waits.ts";
import { isHealthRelevant as isAttentionHealthRelevant } from "../runtime/attention.ts";
import { attentionIdFor } from "../runtime/attention-writer.ts";
import type { ConnectorEnvironmentPolicy } from "../runtime/connector-child-environment.ts";
import { getScheduleIneligibilityReason, resolveDefaultConnectorPath } from "../runtime/controller.ts";
import { hasForwardEvidenceDebt, isRecoverableDetailGapRow } from "../runtime/recovery-decision.ts";
import { matchesRecoveryInstance } from "../runtime/scheduler/recovery-instance-scope.ts";
import type {
  ConnectorError,
  ConnectorSchedule,
  Scheduler,
  SchedulerManifest,
  SchedulerOptions,
  TerminalReason,
  UnresolvedAttentionEvidence,
} from "../runtime/scheduler.ts";
import { createScheduler } from "../runtime/scheduler.ts";
import type { AssistanceHandler, ScheduledAssistance } from "../runtime/scheduler-domain-types.ts";
import { SOURCE_PRESSURE_GAP_REASONS } from "../runtime/scheduler-source-pressure-cooldown.ts";
import { getConnectorManifest } from "./auth.ts";
import { buildConnectionScopedRunEnvResolver } from "./connection-scoped-run-env.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { getConnectorSummaryEvidence, reconcileDirtyConnectorSummaryEvidence } from "./connector-summary-read-model.ts";
import { unresolvedOwnerActionEvidenceFromSummary } from "./owner-action-gate.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "./owner-auth.ts";
import { systemScope } from "./person-scope.ts";
import { getSyncState, putSyncState } from "./records.ts";
import { getConnectorAttentionProjection, getConnectorSummaryForRoute } from "./ref-control.ts";
import { createSourceHolds } from "./source-holds.ts";
import { getDefaultConnectorAttentionStore } from "./stores/connector-attention-store.ts";
import { getDefaultConnectorDetailGapStore } from "./stores/connector-detail-gap-store.ts";
import { admitOwnerRunConnection, isExpectedMissingConnectorInstance } from "./stores/connector-instance-store.ts";
import { getDefaultSchedulerStore, type SchedulerStore } from "./stores/scheduler-store.ts";
import type { StaticSecretCredentialStore } from "./stores/static-secret-run-credentials.ts";
import {
  buildSchedulerPushText,
  createWebPushSubscriptionStore,
  fanoutAssistanceWebPush,
  fanoutEscalationWebPush,
  fanoutPendingInteractionWebPush,
  resolveWebPushConfig,
} from "./web-push-notifications.ts";

// Handle statuses with which `controller.runNow` returns without starting a run.
const NO_START_HANDLE_STATUSES = Object.freeze([
  "not_started",
  "run_browser_surface_queued",
  "browser_surface_probe_failed",
  "browser_surface_lost",
  "surface_failed",
]);

interface Logger {
  debug: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

interface Controller {
  awaitRun: (runId: string) => Promise<string>;
  blobUploadCredentialHooks?: SchedulerOptions["blobUploadCredentialHooks"];
  browserSurfaceLeaseManager?: {
    isManagedConnector: (connectorId: string) => boolean;
  };
  getActiveRun: (connectorId: string, options: { connectorInstanceId: string }) => unknown;
  issueRuntimeOwnerToken: (ownerSubjectId?: string) => Promise<string>;
  runNow: (
    connectorId: string,
    options: {
      connectorInstanceId: string;
      scheduleGeneration?: string;
      ownerSubjectId: string;
      ownerToken: string;
      priorityClass: "background";
      recoveryOnly?: boolean;
      savingResumeTry?: number;
      triggerKind: "scheduled";
      rsUrl?: string;
      referenceBaseUrl?: string | null;
    }
  ) => Promise<ManagedRunHandle>;
}

interface ManagedRunHandle {
  readonly checkpoint_summary?: Record<string, unknown> | null;
  readonly connector_error?: Record<string, unknown> | null;
  readonly failure_reason?: string | null;
  readonly known_gaps?: readonly Record<string, unknown>[] | null;
  readonly run_id: string;
  readonly status: string;
  readonly terminal_reason?: string | null;
  readonly trace_id: string;
}

interface TerminalEvent {
  readonly data?: unknown;
}

type ConnectorInstanceStore = Parameters<typeof admitOwnerRunConnection>[0]["connectorInstanceStore"];

type ConnectorInstanceCredentialStore = StaticSecretCredentialStore;

interface PendingGapReadOptions {
  readonly connectorInstanceId?: string;
  readonly excludeReasons?: readonly string[];
  readonly limit: number;
  readonly reasons?: readonly string[];
  readonly recoverableOnly?: boolean;
}

interface GapStore {
  listPendingGapsForConnector: (connectorId: string, options: PendingGapReadOptions) => Promise<readonly GapRow[]>;
  listPendingGapsForConnectorInstance?: (
    connectorId: string,
    connectorInstanceId: string,
    options: PendingGapReadOptions
  ) => Promise<readonly GapRow[]>;
}

const RECOVERY_PROBE_READ_LIMIT = 200;

/**
 * One connection's pending gaps for a recovery probe. Eligibility (recoverable,
 * and the pressure / non-pressure reason split) is applied in SQL before the
 * LIMIT, scoped to this connection, so older permanent loss, other connections'
 * rows or the other reason class cannot fill the page and hide the work the probe
 * is about. A store without the per-connection read falls back to the
 * connector-wide read (the callers still filter by instance and reason).
 */
function readProbeGaps(
  store: GapStore,
  connectorId: string,
  instanceKey: string,
  reasonScope: { readonly excludeReasons?: readonly string[]; readonly reasons?: readonly string[] }
): Promise<readonly GapRow[]> {
  const options: PendingGapReadOptions = {
    ...reasonScope,
    connectorInstanceId: instanceKey,
    limit: RECOVERY_PROBE_READ_LIMIT,
    recoverableOnly: true,
  };
  return typeof store.listPendingGapsForConnectorInstance === "function"
    ? store.listPendingGapsForConnectorInstance(connectorId, instanceKey, options)
    : store.listPendingGapsForConnector(connectorId, options);
}

interface GapRow {
  readonly attempt_count?: unknown;
  readonly connector_instance_id?: unknown;
  readonly last_attempt_at?: unknown;
  readonly next_attempt_after?: unknown;
  readonly reason?: unknown;
  readonly retryable?: boolean | null;
  readonly updated_at?: unknown;
}

interface Interaction {
  readonly connector_display_name?: unknown;
  readonly connector_id?: unknown;
  readonly request_id?: unknown;
  readonly run_id?: unknown;
  readonly [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === "[object Object]";
}

interface SchedulerManagerOptions {
  readonly connectorEnvironmentPolicy?: ConnectorEnvironmentPolicy;
  readonly connectorPathResolver: ConnectorPathResolver;
  readonly controller: Controller;
  readonly createConnectorInstanceCredentialStore: () => ConnectorInstanceCredentialStore;
  readonly createConnectorInstanceStore: () => ConnectorInstanceStore;
  readonly getLatestConnectorRunSummary: (
    connectorId: string,
    ownerSubjectId: string,
    status: string,
    connectorInstanceId?: string | null
  ) => Promise<{ last_at?: string | null } | null>;
  readonly getManifestRefreshPolicy: (
    manifest: SchedulerManifest
  ) => Parameters<typeof getScheduleIneligibilityReason>[0];
  readonly logger: Logger;
  readonly ownerSubjectId: string;
  readonly runtimeContext: {
    rsUrl: string;
    referenceBaseUrl: string | null;
    selfCallRsUrl?: string | null;
    selfCallReferenceBaseUrl?: string | null;
  };
  readonly schedulerStore: NonNullable<SchedulerOptions["schedulerStore"]> & Pick<SchedulerStore, "listActiveRuns"> & {
    listSchedules: () => Promise<readonly ScheduleRow[]> | readonly ScheduleRow[];
  };
  readonly storageTargetForConnectorNamespace: (namespace: { connectorId: string; connectorInstanceId?: string }) => {
    connector_id: string;
    connector_instance_id?: string;
  };
  readonly webPushConfig: ReturnType<typeof resolveWebPushConfig>;
  readonly webPushSubscriptionStore: ReturnType<typeof createWebPushSubscriptionStore>;
}

interface ScheduleRow {
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly enabled: boolean;
  readonly interval_seconds: number;
}

interface PressureGap {
  readonly attemptCount: number | null;
  readonly lastPressureAt: string | null;
  readonly nextAttemptAfter: string | null;
  readonly reason: string;
}

function lastPressureAt(row: GapRow): string | null {
  if (typeof row.last_attempt_at === "string") {
    return row.last_attempt_at;
  }
  if (typeof row.updated_at === "string") {
    return row.updated_at;
  }
  return null;
}

export function mapPressureGaps(
  rows: readonly GapRow[],
  instanceKey: string,
  defaultInstanceId: string
): PressureGap[] {
  const gaps: PressureGap[] = [];
  for (const row of rows) {
    if (!isRecoverableDetailGapRow(row)) {
      continue;
    }
    if (typeof row.reason !== "string" || !SOURCE_PRESSURE_GAP_REASONS.has(row.reason)) {
      continue;
    }
    if (!matchesRecoveryInstance(row.connector_instance_id, instanceKey, defaultInstanceId)) {
      continue;
    }
    gaps.push({
      attemptCount: typeof row.attempt_count === "number" ? row.attempt_count : null,
      lastPressureAt: lastPressureAt(row),
      nextAttemptAfter: typeof row.next_attempt_after === "string" ? row.next_attempt_after : null,
      reason: row.reason,
    });
  }
  return gaps;
}

export function countNonPressureGaps(rows: readonly GapRow[], instanceKey: string, defaultInstanceId: string): number {
  let count = 0;
  for (const row of rows) {
    if (!isRecoverableDetailGapRow(row)) {
      continue;
    }
    if (typeof row.reason === "string" && SOURCE_PRESSURE_GAP_REASONS.has(row.reason)) {
      continue;
    }
    if (!matchesRecoveryInstance(row.connector_instance_id, instanceKey, defaultInstanceId)) {
      continue;
    }
    count += 1;
  }
  return count;
}

/**
 * Durable non-pressure recovery probe for one connection: how many pending gaps
 * are drainable recovery work. Shared by both scheduler wirings so the bounded
 * read and its predicates have exactly one definition.
 */
export async function probeNonPressureRecoverableCount(
  store: GapStore,
  connectorId: string,
  connectorInstanceId: string | undefined
): Promise<number> {
  const instanceKey = connectorInstanceId || connectorId;
  const rows = await readProbeGaps(store, connectorId, instanceKey, {
    excludeReasons: [...SOURCE_PRESSURE_GAP_REASONS],
  });
  return countNonPressureGaps(rows ?? [], instanceKey, connectorId);
}

/** Durable source-pressure projection for one connection's cross-run cooldown. */
export async function probeSourcePressureGaps(
  store: GapStore,
  connectorId: string,
  connectorInstanceId: string | undefined
): Promise<PressureGap[]> {
  const instanceKey = connectorInstanceId || connectorId;
  const rows = await readProbeGaps(store, connectorId, instanceKey, { reasons: [...SOURCE_PRESSURE_GAP_REASONS] });
  return mapPressureGaps(rows ?? [], instanceKey, connectorId);
}

function relevantAttentionRecord(records: readonly Parameters<typeof isAttentionHealthRelevant>[0][], nowIso: string) {
  for (const record of records) {
    if (isAttentionHealthRelevant(record, nowIso)) {
      return { key: record.dedupe_key || record.id, reason: record.reason_code ?? null };
    }
  }
  return null;
}

// Reports one skipped schedule row at the level its cause deserves. A schedule
// row naming a connection that no longer exists is expected and fully handled —
// the row is skipped and the scheduler keeps running — so it reports at debug
// WITHOUT a stack. Reporting it at warn with a stack made every boot emit one
// stack trace per such row, which trains the reader to ignore the message. A
// genuine fault (owner/connector mismatch, inactive instance, store failure)
// still reports at warn with its stack.
function logScheduleRefreshSkip(
  logger: Logger,
  schedule: { connector_id?: string; connector_instance_id?: string } | null | undefined,
  err: unknown
): void {
  if (isExpectedMissingConnectorInstance(err)) {
    logger.debug(
      {
        connector_id: schedule?.connector_id,
        connector_instance_id: schedule?.connector_instance_id ?? null,
        reason: "connector_instance_not_found",
      },
      "skipping scheduled connector whose connection no longer exists"
    );
    return;
  }
  logger.warn({ connector_id: schedule?.connector_id, err }, "skipping scheduled connector during scheduler refresh");
}

async function resolveOwnerActionEvidence(
  connectorId: string,
  connectorInstanceId: string | undefined,
  controller: Controller,
  logger: Logger
): Promise<UnresolvedAttentionEvidence | null> {
  const routeId = connectorInstanceId || connectorId;
  try {
    const summary = await getConnectorSummaryForRoute(
      routeId,
      controller as unknown as Parameters<typeof getConnectorSummaryForRoute>[1]
    );
    return unresolvedOwnerActionEvidenceFromSummary(
      summary as Parameters<typeof unresolvedOwnerActionEvidenceFromSummary>[0],
      routeId
    ) as UnresolvedAttentionEvidence | null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`[scheduler] owner-action projection failed for ${connectorId}/${routeId}: ${message}`);
    return null;
  }
}

/** The controller as `getConnectorSummaryForRoute` consumes it. */
type EscalationController = Parameters<typeof getConnectorSummaryForRoute>[1];

/** The logger as `fanoutEscalationWebPush` consumes it. */
type EscalationLogger = NonNullable<Parameters<typeof fanoutEscalationWebPush>[0]["log"]>;

interface EscalationProjection {
  readonly connectionUrl: string;
  readonly connectorDisplayName: string;
  /** `null` when no verdict is available; the push is then not verdict-gated. */
  readonly renderedVerdict: object | null;
}

async function projectEscalation(
  connectorId: string,
  connectorInstanceId: string,
  controller: EscalationController,
  logger: EscalationLogger
): Promise<EscalationProjection> {
  const routeId = connectorInstanceId || connectorId;
  try {
    const summary = await getConnectorSummaryForRoute(routeId, controller);
    if (summary) {
      return {
        connectionUrl: `/sources/${encodeURIComponent(summary.connection_id || routeId)}`,
        connectorDisplayName: buildSchedulerPushText({ connector_display_name: summary.connector_display_name, connector_id: connectorId }).connectorDisplayName,
        renderedVerdict:
          summary.rendered_verdict && typeof summary.rendered_verdict === "object" ? summary.rendered_verdict : null,
      };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn?.(
      `[scheduler] verdict projection failed for escalation ${connectorId}/${routeId}; delivering the push without a verdict: ${message}`
    );
  }
  return { connectionUrl: "/deployment", connectorDisplayName: connectorId, renderedVerdict: null };
}

interface EscalationDeliveryDeps {
  readonly controller: EscalationController;
  readonly logger: EscalationLogger;
  readonly ownerSubjectId: unknown;
  /**
   * Who gets the push. Without it the escalation goes to `ownerSubjectId` alone.
   * With it (the server's per-person wiring) it goes to the people who hold the
   * connection; `ownerSubjectId: null` means the connection is unattributed, so
   * the push is shared and carries no verdict.
   */
  readonly resolveRecipients?: (
    connectorId: string,
    connectorInstanceId: string | null
  ) => Promise<{ readonly ownerSubjectId: string | null; readonly recipients: readonly string[] }>;
  /** Test seam; defaults to the controller-backed verdict projection. */
  readonly project?: typeof projectEscalation;
  readonly webPushConfig: NonNullable<Parameters<typeof fanoutEscalationWebPush>[0]["config"]>;
  readonly webPushSubscriptionStore: NonNullable<Parameters<typeof fanoutEscalationWebPush>[0]["store"]>;
}

// §10-F: push escalation on transition into human-required state.
// Fires ONCE per failure streak (dedup lives in the scheduler's
// announcedBlockedClass), once when a run ends and leaves its source waiting
// for a person, and once when a start finds that a source's sync crashed the
// server for the last time before it waits. Errors are swallowed
// so a push delivery failure never crashes the scheduler loop.
//
// The one consumer of the scheduler's escalation callback: both scheduler
// wirings (this factory's manager and the one `startServer` builds) install it,
// so the `shouldDeliver` re-check below holds in production.
export function createEscalationDelivery({
  controller,
  logger,
  ownerSubjectId,
  project = projectEscalation,
  resolveRecipients,
  webPushConfig,
  webPushSubscriptionStore,
}: EscalationDeliveryDeps): NonNullable<SchedulerOptions["onHumanRequiredStateEscalation"]> {
  return async ({ connectorId, connectorInstanceId, reason, shouldDeliver }) => {
    const target = resolveRecipients
      ? await resolveRecipients(connectorId, connectorInstanceId ?? null)
      : { ownerSubjectId: ownerSubjectId as string | null, recipients: [ownerSubjectId as string] };
    if (target.recipients.length === 0) {
      return undefined;
    }
    const projection = target.ownerSubjectId
      ? await project(connectorId, connectorInstanceId, controller, logger)
      : { connectionUrl: "/deployment", connectorDisplayName: connectorId, renderedVerdict: null };
    // The projection awaited: the scheduler may have been stopped or the
    // schedule disabled since the escalation was raised.
    if (shouldDeliver && !(await shouldDeliver())) {
      return "dropped";
    }
    try {
      await Promise.all(
        target.recipients.map((recipient) =>
          fanoutEscalationWebPush({
            config: webPushConfig,
            connectionUrl: projection.connectionUrl,
            connectorDisplayName: projection.connectorDisplayName,
            log: logger,
            ownerSubjectId: recipient,
            reason,
            shared: !target.ownerSubjectId,
            store: webPushSubscriptionStore,
            // Without a verdict the push is not gated on one (an explicit `null`
            // would make the fan-out suppress it).
            ...(projection.renderedVerdict === null ? {} : { renderedVerdict: projection.renderedVerdict }),
          })
        )
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn?.(`[scheduler] §10-F escalation push failed for ${connectorId} (${reason}): ${message}`);
    }
    return undefined;
  };
}

/**
 * Sends the notice of a scheduled run that asks for a step in another app, as the run controller does for a run a person
 * starts. Both scheduler wirings install it.
 */
export function createAssistanceDelivery({
  logger,
  resolveRecipients,
  webPushConfig,
  webPushSubscriptionStore,
}: Pick<EscalationDeliveryDeps, "logger" | "webPushConfig" | "webPushSubscriptionStore"> &
  Required<Pick<EscalationDeliveryDeps, "resolveRecipients">>): AssistanceHandler {
  async function deliver(assistance: ScheduledAssistance): Promise<void> {
    const { connector_id: connectorId, connector_instance_id: connectorInstanceId, run_id: runId } = assistance;
    if (!runId) {
      return;
    }
    const target = await resolveRecipients(connectorId, connectorInstanceId);
    const requestId = assistance.assistance_request_id;
    const attentionStore = getDefaultConnectorAttentionStore();
    const recordOutcome =
      target.ownerSubjectId && typeof requestId === "string"
        ? async ({ state, reason }: { state: string; reason?: string | null }) => {
            await attentionStore.recordNotificationOutcomeById?.({
              attentionId: attentionIdFor(connectorInstanceId, runId, requestId),
              now: new Date().toISOString(),
              outcome: state,
              reason: reason || null,
            });
          }
        : null;
    await Promise.all(
      target.recipients.map((recipient) =>
        fanoutAssistanceWebPush({
          assistance,
          config: webPushConfig,
          connectorDisplayName: target.ownerSubjectId ? assistance.connector_display_name : connectorId,
          log: logger,
          ownerSubjectId: recipient,
          recordOutcome,
          runId,
          store: webPushSubscriptionStore,
        })
      )
    );
  }
  return (assistance) => {
    deliver(assistance).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn?.(`[scheduler] web push for a request of run ${assistance.run_id} failed: ${message}`);
    });
  };
}

type ConnectorPathResolver = (
  connectorId: string,
  manifest: SchedulerManifest,
  options?: { priorityClass: "background" }
) => string | null | Promise<string | null>;

/** Both managed adapters preserve the controller's runtime facts without minting a connector error. */
export function projectManagedRuntimeFailure(
  terminalData: Record<string, unknown>,
  connectorError: object | null
) {
  const runtimeFailure = terminalData.runtime_failure;
  return {
    failure_message: typeof terminalData.failure_message === "string" ? terminalData.failure_message : null,
    failure_reason: typeof terminalData.reason === "string" ? terminalData.reason : null,
    runtime_retryable:
      connectorError === null &&
      runtimeFailure &&
      typeof runtimeFailure === "object" &&
      typeof (runtimeFailure as { retryable?: unknown }).retryable === "boolean"
        ? (runtimeFailure as { retryable: boolean }).retryable
        : null,
  };
}

function projectManagedControllerTerminalRun(
  handle: ManagedRunHandle,
  terminalStatus: string,
  terminalEvent: TerminalEvent | null
) {
  const terminalData =
    terminalEvent?.data && typeof terminalEvent.data === "object"
      ? (terminalEvent.data as Record<string, unknown>)
      : {};
  // The runtime writes the connector error to the terminal event as flat
  // `connector_error_*` fields, never as a nested `connector_error` object, so
  // the object form below is `null` for every real run. Carry ONLY the code
  // from the flat form: the streak walk (`scheduler-backoff.ts`) needs it to
  // recognize a certified stream-scoped failure. `message` and `retryable`
  // stay absent on purpose; adding them would change which managed failures
  // `shouldRetryRunFailure` retries in-tick, which is out of scope here.
  const connectorErrorCode =
    typeof terminalData.connector_error_code === "string" && terminalData.connector_error_code.length > 0
      ? terminalData.connector_error_code
      : null;
  const connectorError =
    terminalData.connector_error && typeof terminalData.connector_error === "object"
      ? (terminalData.connector_error as ConnectorError)
      : connectorErrorCode === null
        ? null
        : ({ code: connectorErrorCode } as ConnectorError);
  // Same flat-field shape for the checkpoint outcome: the runtime reports it as
  // `checkpoint_commit_status`; scheduler records read `commit_status`.
  const checkpointSummary =
    typeof terminalData.checkpoint_commit_status === "string"
      ? { commit_status: terminalData.checkpoint_commit_status }
      : null;
  const knownGaps = Array.isArray(terminalData.known_gaps)
    ? terminalData.known_gaps.filter((gap): gap is Record<string, unknown> => Boolean(gap && typeof gap === "object"))
    : [];
  const terminalReason =
    typeof terminalData.terminal_reason === "string" ? (terminalData.terminal_reason as TerminalReason) : null;
  return {
    checkpoint_summary: checkpointSummary,
    connector_error: connectorError,
    ...projectManagedRuntimeFailure(terminalData, connectorError),
    known_gaps: knownGaps,
    run_id: handle.run_id,
    status: terminalStatus,
    terminal_reason: terminalReason,
    trace_id: handle.trace_id,
  };
}

export function createRunManagedConnectorViaController(
  controller: Controller
): SchedulerOptions["runManagedConnectorViaController"] {
  const leaseManager = controller.browserSurfaceLeaseManager;
  if (!leaseManager) {
    return null;
  }

  return async (connectorId, opts) => {
    if (!leaseManager.isManagedConnector(connectorId)) {
      // Not a managed connector — signal launchRun to use the direct
      // runConnector path (no lease needed).
      return null;
    }
    const handle = await controller.runNow(connectorId, {
      ...(opts.scheduleGeneration === undefined ? {} : { scheduleGeneration: opts.scheduleGeneration }),
      connectorInstanceId: opts.connectorInstanceId,
      ownerSubjectId: opts.ownerSubjectId,
      ownerToken: opts.ownerToken,
      priorityClass: opts.priorityClass,
      recoveryOnly: opts.recoveryOnly === true,
      ...(opts.savingResumeTry ? { savingResumeTry: opts.savingResumeTry } : {}),
      triggerKind: opts.triggerKind,
      ...(opts.rsUrl === undefined ? {} : { rsUrl: opts.rsUrl }),
      ...(opts.referenceBaseUrl === undefined ? {} : { referenceBaseUrl: opts.referenceBaseUrl }),
    });
    // Early-exit statuses (not_started, browser_surface_queued, surface_failed,
    // etc.) mean no run was started — return the handle as-is for the
    // scheduler's no-start path.
    if (handle.status && NO_START_HANDLE_STATUSES.includes(handle.status)) {
      return handle as Awaited<ReturnType<NonNullable<SchedulerOptions["runManagedConnectorViaController"]>>>;
    }
    // From here the run exists: whatever ends it is the outcome of an attempt.
    opts.onStarted?.();
    // Run was dispatched (status "started"). Await its real terminal
    // outcome so the scheduler records the true succeeded/failed status
    // and its failure-streak / back-off machinery fires correctly.
    // controller.awaitRun races activeRunPromises[runId] (the .finally()
    // cleanup chain) against the run's own watchdog settlement, then reads
    // the spine terminal event — see awaitRun's own doc comment for why
    // that race exists. This call cannot hang even if runConnectorImpl
    // itself never settles: the watchdog (maxRunWallClockMs) force-finalizes
    // the run and resolves the race independently of the raw promise.
    const terminalStatus = await controller.awaitRun(handle.run_id);
    const terminalEvent = (await getRunTerminalEvent(handle.run_id, opts.ownerSubjectId)) as TerminalEvent | null;
    return projectManagedControllerTerminalRun(handle, terminalStatus, terminalEvent);
  };
}

export function createReferenceSchedulerManager({
  controller,
  connectorEnvironmentPolicy,
  logger,
  runtimeContext,
  schedulerStore = getDefaultSchedulerStore(),
  connectorPathResolver = resolveDefaultConnectorPath,
  ownerSubjectId = OWNER_AUTH_DEFAULT_SUBJECT_ID,
  webPushConfig = resolveWebPushConfig(),
  webPushSubscriptionStore = createWebPushSubscriptionStore(),
  // DI: index.js helpers used by the factory that also live elsewhere in index.js
  createConnectorInstanceStore,
  createConnectorInstanceCredentialStore,
  storageTargetForConnectorNamespace,
  getLatestConnectorRunSummary,
  getManifestRefreshPolicy,
}: SchedulerManagerOptions) {
  const sourceHolds = createSourceHolds(schedulerStore);
  let scheduler: Scheduler | null = null;
  let stopped = false;
  let refreshChain = Promise.resolve();

  // The SAME connection-scoped setup-material resolver the controller uses for
  // manual runs, bound to the scheduler's owner subject. Scheduled and manual
  // runs MUST resolve credentials/import bindings identically: a connection row
  // satisfies both, and a scheduled launch never falls back to process-global
  // setup material when a connection-scoped binding exists.
  const connectionScopedRunEnvResolver = buildConnectionScopedRunEnvResolver({
    createConnectorInstanceCredentialStore,
    createConnectorInstanceStore,
  });
  const resolveScheduledConnectionScopedRunEnv = ({
    connectorId,
    connectorInstanceId,
    ownerSubjectId: requestedOwnerSubjectId,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    ownerSubjectId: string;
  }) =>
    connectionScopedRunEnvResolver({
      connectorId,
      connectorInstanceId,
      ownerSubjectId: requestedOwnerSubjectId,
    });

  async function buildConnectors() {
    const schedules = await Promise.resolve(schedulerStore.listSchedules());
    const enabledSchedules = schedules.filter((schedule) => schedule?.enabled === true);
    const connectors = await enabledSchedules.reduce(async (connectorsPromise, schedule) => {
      const builtConnectors = await connectorsPromise;
      const connector = await (async (): Promise<ConnectorSchedule | null> => {
        try {
          // Canonicalize at the autonomous-scheduler boundary. A legacy /
          // migration `connector_schedules` row can carry a URL-shaped or
          // legacy-alias `connector_id`: the controller's `upsertSchedule`
          // canonicalizes on write, but rows seeded before that slice (or by a
          // non-controller path) do not. Forwarding it verbatim makes the
          // scheduler emit the spine run source / actor_id and persist
          // run-history + last-run rows under the non-canonical id, mismatching
          // the canonical key the read/admission paths key on. Normalize once
          // here, mirroring the established `canonicalConnectorKey(x) ?? x`
          // pattern (see index.js:1236, 1310). The manifest still resolves via
          // alias fallback, so eligible connectors still run.
          const connectorId = canonicalConnectorKey(schedule.connector_id) ?? schedule.connector_id;
          const manifest = (await getConnectorManifest(connectorId)) as SchedulerManifest | null;
          if (!manifest) {
            return null;
          }
          const scheduleIneligibilityReason = getScheduleIneligibilityReason(getManifestRefreshPolicy(manifest));
          if (scheduleIneligibilityReason) {
            logger.warn(
              { connector_id: connectorId, reason: scheduleIneligibilityReason },
              "skipping scheduled connector because refresh policy is not background-safe"
            );
            return null;
          }
          const connectorPath = await Promise.resolve(
            connectorPathResolver(connectorId, manifest, { priorityClass: "background" })
          );
          if (!connectorPath) {
            logger.warn({ connector_id: connectorId }, "skipping scheduled connector without runnable implementation");
            return null;
          }
          return {
            connectorId,
            connectorInstanceId: schedule.connector_instance_id,
            connectorPath,
            intervalMs: Math.max(1, schedule.interval_seconds) * 1000,
            manifest,
            ownerSubjectId,
            ownerToken: await controller.issueRuntimeOwnerToken(ownerSubjectId),
          };
        } catch (err) {
          logScheduleRefreshSkip(logger, schedule, err);
          return null;
        }
      })();
      if (connector) {
        builtConnectors.push(connector);
      }
      return builtConnectors;
    }, Promise.resolve<ConnectorSchedule[]>([]));
    return connectors;
  }

  async function restart() {
    if (stopped) {
      return;
    }
    // The new scheduler takes over the same schedules, so what the old one queued
    // for a browser surface stays valid; only an explicit stop() invalidates it.
    scheduler?.retire();
    scheduler = null;
    const connectors = await buildConnectors();
    if (stopped || connectors.length === 0) {
      return;
    }
    const managedRunner = createRunManagedConnectorViaController(controller);
    const schedulerReferenceBaseUrl =
      "selfCallReferenceBaseUrl" in runtimeContext
        ? runtimeContext.selfCallReferenceBaseUrl
        : runtimeContext.referenceBaseUrl;
    const schedulerRsUrl = "selfCallRsUrl" in runtimeContext ? runtimeContext.selfCallRsUrl : runtimeContext.rsUrl;
    scheduler = createScheduler({
      ...(controller.blobUploadCredentialHooks ? { blobUploadCredentialHooks: controller.blobUploadCredentialHooks } : {}),
      // A refused run token is replaced before the retry; see `SchedulerOptions.refreshOwnerToken`.
      refreshOwnerToken: (subjectId) => controller.issueRuntimeOwnerToken(subjectId),
      admitRunConnection: async ({ connectorId, connectorInstanceId, ownerSubjectId: requestedOwnerSubjectId }) => {
        if (typeof requestedOwnerSubjectId !== "string" || requestedOwnerSubjectId.trim().length === 0) {
          throw new Error("scheduler ownerSubjectId is required for connection admission");
        }
        const namespace = await admitOwnerRunConnection({
          connectorId,
          connectorInstanceId,
          connectorInstanceStore: createConnectorInstanceStore(),
          ownerSubjectId: requestedOwnerSubjectId,
        });
        return {
          connectorId: namespace.connectorId,
          connectorInstanceId: namespace.connectorInstanceId,
          ownerSubjectId: namespace.ownerSubjectId,
        };
      },
      connectors,
      ...(connectorEnvironmentPolicy?.approvedBindings.length
        ? { approvedEnvironmentBindings: connectorEnvironmentPolicy.approvedBindings }
        : {}),
      ...(connectorEnvironmentPolicy?.approvedProxyConnectorIds.length
        ? { approvedProxyConnectorIds: connectorEnvironmentPolicy.approvedProxyConnectorIds }
        : {}),
      referenceBaseUrl: schedulerReferenceBaseUrl,
      resolveStaticSecretRunEnv: resolveScheduledConnectionScopedRunEnv,
      ...(schedulerRsUrl ? { rsUrl: schedulerRsUrl } : {}),
      schedulerStore,
      // Route managed-connector scheduled runs through controller.runNow so
      // they acquire the neko browser-surface lease (warm persistent profile,
      // cf_clearance cookie present) instead of launching a fresh headless
      // Chromium with an empty profile that Cloudflare challenges 100%.
      //
      // The callback returns null for non-managed connectors so launchRun
      // falls through to the existing runConnector path unchanged.
      //
      // Lease release is inherited via runNow's own .finally() →
      // finalizeRunCleanup → releaseBrowserSurfaceLeaseAfterRun chain.
      // No separate release is added here (double-release risk).
      //
      // controller_active_runs mutual exclusion: validateRunNowPreconditions
      // throws run_already_active when a run is already in-flight; the
      // scheduler's own runtime.activeRuns guard prevents double-dispatch
      // from within the scheduler.
      ...(managedRunner === undefined ? {} : { runManagedConnectorViaController: managedRunner }),
      getForwardEvidenceDebt: async (connectorId, connectorInstanceId, scheduleIntervalMs) => {
        // Forward-evidence-debt bound for recovery-first selection
        // (fix-pre-provenance-terminal-generation-semantics): bounds the
        // otherwise-unbounded recovery-first priority so an existing
        // non-pressure recovery backlog can never starve forward (fact-
        // carrying) collection indefinitely.
        //
        // Reconciles just this one connection (the same scoped, cheap repair
        // every other single-connection read uses) so the debt predicate
        // reads a genuinely current evidence row, then passes the WHOLE row
        // through — the predicate itself derives the newest per-stream
        // `evidence_as_of` from `stream_latest_facts`, never the
        // observation-timestamp `terminal_facts.as_of`.
        //
        // Fail-CLOSED to `false` (no debt) on error: a false positive would
        // divert every failing tick to forward collection instead of
        // draining recovery, which is a strictly worse failure mode than
        // occasionally missing one debt-bounded forward run.
        try {
          const instanceId = connectorInstanceId || connectorId;
          const repairScope = systemScope("repair summary evidence for connections the scheduler ran");
          await reconcileDirtyConnectorSummaryEvidence(repairScope, [instanceId]);
          const evidence = await getConnectorSummaryEvidence(repairScope, instanceId);
          return hasForwardEvidenceDebt(evidence, Date.now(), scheduleIntervalMs);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error({ err: message }, `[scheduler] forward-evidence-debt probe failed for ${connectorId}`);
          return false;
        }
      },
      // Durable cross-path "latest successful run at" probe, read from the spine
      // run timeline so it sees EVERY success — including manual/owner
      // `controller.runNow` runs, which write a `run_history` row via the
      // generalized run.started/terminal writer (server/stores/
      // run-history-writer.ts) but are NOT `scheduler_managed` and so stay
      // invisible to `listRunHistory`'s cadence/backoff callers. Lets
      // the back-off gate clear a stale failure streak when a genuine success
      // has occurred since, so automation resumes. Returns null on no success or
      // probe error (never fabricates a success that would suppress back-off).
      getLastSuccessfulRunAt: async (connectorId, connectorInstanceId, scheduledOwnerSubjectId) => {
        try {
          const summary = await getLatestConnectorRunSummary(connectorId, scheduledOwnerSubjectId, "succeeded", connectorInstanceId);
          const at = summary?.last_at ? Date.parse(summary.last_at) : Number.NaN;
          return Number.isFinite(at) ? at : null;
        } catch (err) {
          logger.error(
            { err: err instanceof Error ? err.message : String(err) },
            `[scheduler] last-success spine probe failed for ${connectorId}`
          );
          return null;
        }
      },
      getNonPressureRecoverableCount: async (connectorId, connectorInstanceId) => {
        // Durable non-pressure recovery probe for the cross-run eligibility split
        // (SLVP-ideal §4.3). Counts pending detail gaps for this connector instance
        // whose reason is NOT in SOURCE_PRESSURE_GAP_REASONS (i.e. run_cap_deferred,
        // retry_exhausted, temporary_unavailable, null, etc.). A non-zero count
        // allows a recovery-only launch while a source-pressure cooldown is active —
        // draining non-congested work without touching the forward walk.
        //
        // Uses the same `listPendingGapsForConnector` read as the pressure probe so
        // both probes share a single bounded scan. Instance scoping mirrors the
        // pressure probe: `listPendingGapsForConnector` spans every instance of the
        // connector type; the `connector_instance_id` filter keeps cooldown
        // per-source.
        //
        // Fail-CLOSED to 0 on error: unlike the pressure probe (which fails open so
        // an unreadable store cannot silently pause a schedule), a false positive here
        // would launch a recovery run INTO an active cooldown window. When unsure
        // whether recovery work exists, do not bypass the cooldown — the next clean
        // tick recovers it.
        try {
          const store = getDefaultConnectorDetailGapStore() as unknown as GapStore;
          return await probeNonPressureRecoverableCount(store, connectorId, connectorInstanceId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error({ err: message }, `[scheduler] non-pressure recovery probe failed for ${connectorId}`);
          return 0;
        }
      },
      getSourcePressureGaps: async (connectorId, connectorInstanceId) => {
        // Durable source-pressure projection for the cross-run cooldown. Reads
        // pending detail gaps from `connector_detail_gaps`, keeps only the
        // account/source-pressure reasons (ChatGPT `upstream_pressure` /
        // `rate_limited`), and maps them to the lane-agnostic shape the
        // scheduler cooldown consumes. The read is bounded and reason-filtered;
        // it never returns record bodies, locators, or secrets — only the
        // reason, recovery-attempt count, and an optional next-attempt floor.
        //
        // A probe failure is surfaced as "no pressure" (empty list) so an
        // unreadable gap store cannot silently pause a schedule — same
        // fail-open stance as the attention probe above.
        const store = getDefaultConnectorDetailGapStore() as unknown as GapStore;
        return await probeSourcePressureGaps(store, connectorId, connectorInstanceId);
      },
      getState: async (connectorId, connectorInstanceId) => {
        // Read scheduler state from the connection-instance namespace by
        // construction: getSyncState keys storage off its storage-target
        // argument, and a bare connectorId string falls back to the
        // default-account instance id (the connectorInstanceId option is
        // ignored). Pass the explicit object target so each connection's
        // schedule reads its own durable state.
        const stored = await getSyncState(
          storageTargetForConnectorNamespace({
            connectorId,
            ...(connectorInstanceId === undefined ? {} : { connectorInstanceId }),
          })
        );
        const { state } = stored;
        return state;
      },
      hasUnresolvedAttention: async (connectorId, connectorInstanceId) => {
        // Durable attention projection: this probe consults the structured
        // attention_request store, so a scheduled tick recognizes unresolved
        // owner action and does not launch a doomed run. The projection is read-bounded
        // (`listOpenAttentionForConnection` clamps `limit` to 50) and
        // returns the most-recently-updated open record first.
        const projection = await getConnectorAttentionProjection(
          connectorId,
          connectorInstanceId === undefined ? {} : { connectorInstanceId }
        );
        if (projection.unreliable) {
          // Probe failure must not silently suppress launches — surface
          // the schedule as eligible so a freshness gap is preferred over
          // an invisible pause.
          return null;
        }
        const recordEvidence = relevantAttentionRecord(projection.records, new Date().toISOString());
        if (recordEvidence) {
          return recordEvidence;
        }
        return resolveOwnerActionEvidence(connectorId, connectorInstanceId, controller, logger);
      },
      // Recognize managed (browser-surface-leased) connectors so the scheduler
      // can DEFER a scheduled tick when the managed-routing seam above is not
      // wired yet (controller boot race), instead of cold-dispatching a fresh
      // headless browser that Cloudflare challenges and fails — each cold
      // failure deepening the back-off (the live wedge). Mirrors the predicate
      // controller.runNow uses to decide whether to acquire a managed surface.
      isManagedConnector: (connectorId) =>
        Boolean(controller.browserSurfaceLeaseManager?.isManagedConnector(connectorId)),
      // Whether the source may start by itself: read before every automatic start and once after it, from the same rows
      // as the page.
      getSourceHold: async (connectorId, connectorInstanceId) =>
        (await sourceHolds.read([{ connectorId, connectorInstanceId }])).get(connectorInstanceId) ?? {
          marked: false,
          start: "now",
        },
      hasMarkedRunInProgress: sourceHolds.markedRunInProgress,
      isRunActive: (connectorId, connectorInstanceId) =>
        Boolean(controller.getActiveRun(connectorId, { connectorInstanceId })),
      // §10-F: push escalation on transition into human-required state.
      // Fires ONCE per failure streak (dedup lives in the scheduler's
      // announcedBlockedClass) and once when a run ends and leaves its source
      // waiting for a person. Errors are swallowed
      // so a push delivery failure never crashes the scheduler loop.
      onAssistance: createAssistanceDelivery({
        logger,
        resolveRecipients: async () => ({ ownerSubjectId, recipients: [ownerSubjectId] }),
        webPushConfig,
        webPushSubscriptionStore,
      }),
      onHumanRequiredStateEscalation: createEscalationDelivery({
        controller: controller as unknown as EscalationController,
        logger,
        ownerSubjectId,
        webPushConfig,
        webPushSubscriptionStore,
      }),
      onInteraction: async (interaction: unknown) => {
        const interactionRecord: Interaction = isRecord(interaction) ? interaction : {};
        const connectorDisplayName = buildSchedulerPushText(interactionRecord, interactionRecord).connectorDisplayName;
        const runId = typeof interactionRecord.run_id === "string" ? interactionRecord.run_id : null;
        const waitConnection = typeof interactionRecord.connector_instance_id === "string" ? interactionRecord.connector_instance_id : null;
        if (runId && waitConnection) {
          // Record the fact before notification delivery; never store the prompt or response.
          try {
            await emitSpineEvent({
              event_type: SCHEDULED_OWNER_WAIT_EVENT, run_id: runId,
              ...(typeof interactionRecord.connector_id === "string" ? { connector_id: interactionRecord.connector_id } : {}),
              data: { connector_instance_id: waitConnection },
            });
          } catch {
            logger.warn?.("[PDPP] Could not record a scheduled run's owner wait; recommendation remains unknown");
          }
        }
        if (runId) {
          try {
            await fanoutPendingInteractionWebPush({
              config: webPushConfig,
              connectorDisplayName,
              interaction: interactionRecord,
              log: logger,
              ownerSubjectId,
              // Record the durable notification outcome on the structured
              // attention row the runtime writer just upserted. The attention
              // id is the runtime writer's default id for this connection, run
              // and request (`attentionIdFor`) — kept deterministic so the
              // scheduler seam (which does not own the per-run writer
              // instance) can address it. An interaction that names no
              // connection records no outcome: the row's id needs one.
              recordOutcome: async ({ state, reason }: { state: string; reason?: string | null }) => {
                const requestId =
                  typeof interactionRecord.request_id === "string" ? interactionRecord.request_id : null;
                const connectorInstanceId =
                  typeof interactionRecord.connector_instance_id === "string"
                    ? interactionRecord.connector_instance_id
                    : null;
                if (!(requestId && connectorInstanceId)) {
                  return;
                }
                const attentionStore = getDefaultConnectorAttentionStore();
                if (typeof attentionStore.recordNotificationOutcomeById !== "function") {
                  return;
                }
                await attentionStore.recordNotificationOutcomeById({
                  attentionId: attentionIdFor(connectorInstanceId, runId, requestId),
                  now: new Date().toISOString(),
                  outcome: state,
                  reason: reason || null,
                });
              },
              // Scheduled interactions are cancelled at once, so the scheduler
              // does not wait unattended. Notify the
              // owner, but route to the durable run context rather than a
              // transient stream that may already be closed.
              routeTo: "run",
              runId,
              store: webPushSubscriptionStore,
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logger.warn(`[scheduler] web push fire for run ${runId} failed: ${message}`);
          }
        }
        return {
          request_id: interactionRecord.request_id,
          status: "cancelled",
          type: "INTERACTION_RESPONSE",
        };
      },
      onRunComplete: (record) => {
        logger.info(
          {
            connector_id: record.connectorId,
            connector_instance_id: record.connectorInstanceId || record.connectorId,
            run_id: record.runId || null,
            status: record.status,
            trace_id: record.traceId || null,
          },
          "scheduled connector run completed"
        );
      },
      setState: async (connectorId, state, connectorInstanceId) => {
        await putSyncState(
          storageTargetForConnectorNamespace({
            connectorId,
            ...(connectorInstanceId === undefined ? {} : { connectorInstanceId }),
          }),
          isRecord(state) ? state : {}
        );
      },
    });
    scheduler.start();
    logger.info({ schedules: connectors.length }, "reference scheduler started");
  }

  function refresh() {
    refreshChain = refreshChain.then(restart, restart);
    return refreshChain;
  }

  function stop() {
    stopped = true;
    const stopping = scheduler?.stop();
    scheduler = null;
    void stopping?.then((result) => {
      if (!result.invalidated) {
        // Not durable: the store refuses these schedules until a later start lands it.
        logger.error({ err: result.error }, "scheduler stop did not invalidate the work it had admitted");
      }
    });
  }

  return { refresh, start: refresh, stop };
}
