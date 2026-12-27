// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Persisted scheduler terminal vocabulary (runtime/scheduler-domain-types.ts: RunStatus). */
const DURABLE_TERMINAL = ["abandoned", "cancelled", "failed", "skipped", "succeeded"] as const;
export type DurableRunTerminalStatus = (typeof DURABLE_TERMINAL)[number];

/** The public connector summary's active statuses, not the raw history's "running". */
const ACTIVE = ["pending", "started", "in_progress"] as const;
const ACTIVE_OR_RAW = [...ACTIVE, "running"] as const;
/** Compatibility spellings still recognized by source history and action satisfaction. */
const WELL = ["succeeded", "success", "completed"] as const;
const WITH_GAPS = ["succeeded_with_gaps"] as const;
const FINISHED = [...WELL, ...WITH_GAPS] as const;
/** Only these inputs may be promoted to "succeeded_with_gaps"; never promote twice. */
const GAP_ELIGIBLE = [...WELL, "finished"] as const;
const WAITING = ["waiting_for_input", "needs_input", "waiting_for_owner"] as const;
const FAILED = ["failed", "error"] as const;
const CANCELLED = ["cancelled", "canceled"] as const;
const DETAIL_STOPPED = [...CANCELLED, "rejected"] as const;
/** A run that began and ended without success. A skipped run never began. */
const UNSUCCESSFUL_TIMELINE = ["failed", "cancelled", "abandoned"] as const;

export const RUN_STATUS_VALUES: readonly string[] = [
  ...new Set([
    ...DURABLE_TERMINAL,
    ...ACTIVE_OR_RAW,
    ...FINISHED,
    ...GAP_ELIGIBLE,
    ...WAITING,
    ...FAILED,
    ...DETAIL_STOPPED,
    "deferred",
  ]),
];

export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set(ACTIVE);
export const ACTIVE_OR_RAW_RUN_STATUSES: ReadonlySet<string> = new Set(ACTIVE_OR_RAW);
export const FINISHED_WELL_RUN_STATUSES: ReadonlySet<string> = new Set(WELL);
export const FINISHED_WITH_GAPS_RUN_STATUSES: ReadonlySet<string> = new Set(WITH_GAPS);
export const FINISHED_RUN_STATUSES: ReadonlySet<string> = new Set(FINISHED);
export const GAP_ELIGIBLE_RUN_STATUSES: ReadonlySet<string> = new Set(GAP_ELIGIBLE);
export const WAITING_FOR_PERSON_RUN_STATUSES: ReadonlySet<string> = new Set(WAITING);
export const FAILED_RUN_STATUSES: ReadonlySet<string> = new Set(FAILED);
export const CANCELLED_RUN_STATUSES: ReadonlySet<string> = new Set(CANCELLED);
export const DETAIL_STOPPED_RUN_STATUSES: ReadonlySet<string> = new Set(DETAIL_STOPPED);
export const UNSUCCESSFUL_SYNC_TIMELINE_STATUSES: readonly string[] = UNSUCCESSFUL_TIMELINE;

type Value = string | null | undefined;

/** The Console sync detail labels, after the raw timeline or handle values are mapped. */
export type SyncDetailTerminalStatus = "succeeded" | "succeeded_with_gaps" | "failed" | "cancelled" | "deferred" | null;

/** The timeline cannot report pre-launch browser-surface endings. */
type UnsuccessfulSyncTimelineStatus = (typeof UNSUCCESSFUL_TIMELINE)[number];
export function isUnsuccessfulSyncTimelineStatus(value: Value): value is UnsuccessfulSyncTimelineStatus {
  return typeof value === "string" && UNSUCCESSFUL_SYNC_TIMELINE_STATUSES.includes(value);
}

/** The run handle also covers browser-surface setup, even before a run starts. */
export function isNonCompletedSyncHandleEnding(value: Value): boolean {
  return (
    isUnsuccessfulSyncTimelineStatus(value) ||
    value === "deferred" ||
    value === "expired" ||
    value === "released" ||
    value === "surface_failed"
  );
}

export function syncDetailStatusFromTimeline(value: Value): SyncDetailTerminalStatus {
  if (value === "completed") {
    return "succeeded";
  }
  if (value === "cancelled") {
    return "cancelled";
  }
  return isUnsuccessfulSyncTimelineStatus(value) ? "failed" : null;
}

export function syncDetailStatusFromRunHandle(value: Value): SyncDetailTerminalStatus {
  const timelineStatus = syncDetailStatusFromTimeline(value);
  if (timelineStatus !== null) {
    return timelineStatus;
  }
  if (value === "deferred") {
    return "deferred";
  }
  return isNonCompletedSyncHandleEnding(value) ? "failed" : null;
}

export type NoAssistanceSyncEndedStatus = UnsuccessfulSyncTimelineStatus | "deferred";

/** Keep the specific ended-copy variants; all other handle statuses use the generic failed copy. */
export function noAssistanceEndingFromRunHandle(value: Value): NoAssistanceSyncEndedStatus {
  switch (value) {
    case "cancelled":
    case "abandoned":
    case "deferred":
      return value;
    default:
      return "failed";
  }
}

type SyncHistoryFallbackOutcome = "finished" | "stopped" | "interrupted" | "could_not_start" | "failed";

/** One-sync history fallback: a completed timeline takes priority over the handle's ending. */
export function syncHistoryFallbackOutcome(handle: Value, timeline: Value): SyncHistoryFallbackOutcome {
  if (handle === "completed" || timeline === "completed") {
    return "finished";
  }
  switch (handle) {
    case "cancelled":
      return "stopped";
    case "abandoned":
      return "interrupted";
    case "deferred":
    case "surface_failed":
      return "could_not_start";
    default:
      return "failed";
  }
}

export function describeSyncDetailTerminalLabel(status: NonNullable<SyncDetailTerminalStatus>): string {
  switch (status) {
    case "succeeded_with_gaps":
      return "succeeded with gaps";
    case "succeeded":
    case "failed":
    case "cancelled":
    case "deferred":
      return status;
    default: {
      const exhaustive: never = status;
      throw new Error(`Unhandled terminal run status ${exhaustive}`);
    }
  }
}

export function describeSettledSyncDetailStatus(status: SyncDetailTerminalStatus): string {
  switch (status) {
    case "cancelled":
      return "This sync was cancelled.";
    case "failed":
      return "This sync did not finish.";
    case "deferred":
      return "This sync could not start.";
    default:
      return "This sync finished.";
  }
}

const EXCLUDED_FROM_RUNNING_SYNC_LIST: ReadonlySet<string> = new Set([
  "cancelled",
  "completed",
  "deferred",
  "failed",
  "rejected",
  "succeeded",
]);

/** Legacy running-list exclusion policy, not an assertion that every other status is active. */
export function isExcludedFromRunningSyncList(value: Value): boolean {
  return typeof value === "string" && EXCLUDED_FROM_RUNNING_SYNC_LIST.has(value);
}

export function isActiveRunStatus(value: Value): value is (typeof ACTIVE)[number] {
  return typeof value === "string" && ACTIVE_RUN_STATUSES.has(value);
}
export function isActiveOrRawRunStatus(value: Value): value is (typeof ACTIVE_OR_RAW)[number] {
  return typeof value === "string" && ACTIVE_OR_RAW_RUN_STATUSES.has(value);
}
export function isFinishedWellRunStatus(value: Value): value is (typeof WELL)[number] {
  return typeof value === "string" && FINISHED_WELL_RUN_STATUSES.has(value);
}
export function isFinishedWithGapsRunStatus(value: Value): value is (typeof WITH_GAPS)[number] {
  return typeof value === "string" && FINISHED_WITH_GAPS_RUN_STATUSES.has(value);
}
export function isFinishedRunStatus(value: Value): value is (typeof FINISHED)[number] {
  return typeof value === "string" && FINISHED_RUN_STATUSES.has(value);
}
export function isGapEligibleRunStatus(value: Value): value is (typeof GAP_ELIGIBLE)[number] {
  return typeof value === "string" && GAP_ELIGIBLE_RUN_STATUSES.has(value);
}
export function isWaitingForPersonRunStatus(value: Value): value is (typeof WAITING)[number] {
  return typeof value === "string" && WAITING_FOR_PERSON_RUN_STATUSES.has(value);
}
export function isFailedRunStatus(value: Value): value is (typeof FAILED)[number] {
  return typeof value === "string" && FAILED_RUN_STATUSES.has(value);
}
export function isCancelledRunStatus(value: Value): value is (typeof CANCELLED)[number] {
  return typeof value === "string" && CANCELLED_RUN_STATUSES.has(value);
}
export function isDetailStoppedRunStatus(value: Value): value is (typeof DETAIL_STOPPED)[number] {
  return typeof value === "string" && DETAIL_STOPPED_RUN_STATUSES.has(value);
}

/** Strict persisted statuses; the history writer must not normalize aliases when storing failure facts. */
export function isPersistedRunSucceeded(value: Value): value is "succeeded" {
  return value === "succeeded";
}
export function isPersistedRunFailed(value: Value): value is "failed" {
  return value === "failed";
}

/** The exact canonical failed/cancelled pair; compatibility spellings belong to broader policies. */
export function isFailedOrCancelledPersistedRunStatus(value: Value): boolean {
  return isPersistedRunFailed(value) || value === "cancelled";
}

/** Coverage proof recognizes the historical "success" alias, not "completed" or partial success. */
export function isCoverageSuccessRunStatus(value: Value): boolean {
  return isPersistedRunSucceeded(value) || value === "success";
}
export function isCoverageFailureRunStatus(value: Value): boolean {
  return isFailedOrCancelledPersistedRunStatus(value) || value === "abandoned";
}
export function classifyCoverageRunStatus(value: Value): "failed" | "succeeded" | null {
  if (isCoverageSuccessRunStatus(value)) {
    return "succeeded";
  }
  if (isCoverageFailureRunStatus(value)) {
    return "failed";
  }
  return null;
}

/** Setup history treats these legacy and pre-launch endings as failed, without changing the stored status. */
export function isSetupHistoryFailureRunStatus(value: Value): boolean {
  return (
    isFailedRunStatus(value) ||
    isCancelledRunStatus(value) ||
    value === "abandoned" ||
    value === "errored" ||
    value === "surface_failed"
  );
}

/** Operator run rows tint only the three previously recognized statuses; this is not general badge tone. */
export function isOperatorRunDangerStatus(value: Value): boolean {
  return isFailedOrCancelledPersistedRunStatus(value) || value === "rejected";
}
