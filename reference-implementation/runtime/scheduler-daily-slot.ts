// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isFailedRunStatus, isFinishedWellRunStatus } from "@pdpp/display/run-status";

// These are facts about the runtime's observation and the person's existing
// schedule. A connector claim can only veto; no claim grants an automatic try.
export const DAILY_SLOT_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DAILY_SLOT_LIMIT = 7;

// An explicit refusal can only stop the slower schedule. These stable refusal
// kinds are not interpreted as a request for any particular recovery action.
const REFUSAL_KINDS = new Set([
  "authentication_error", "credential_rejected", "sign_in_refused", "sign_in_page_unexpected",
  "permission_error", "approval_required", "manual_action_required", "not_retriable",
  "session_expired", "session_required", "unauthorized", "forbidden",
]);

export function observationVetoesDailyRead(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const observation = value as { retryable?: unknown; recovery_hint?: unknown; code?: unknown; reason?: unknown };
  if ([observation.code, observation.reason].some(kind => typeof kind === "string" && REFUSAL_KINDS.has(kind))) return true;
  if (observation.retryable === false) return true;
  const hint = observation.recovery_hint;
  if (hint === undefined || hint === null) return false;
  if (typeof hint === "string") return hint !== "retry_by_runtime";
  if (typeof hint !== "object") return true;
  const { action, retryable } = hint as { action?: unknown; retryable?: unknown };
  return action !== "retry_by_runtime" || retryable === false;
}

export interface DailySlotStart {
  readonly count: number;
  readonly at: string;
  readonly failureClass: string;
}

// 0.22.0 rejects counts over seven and stops at seven. Leave one try
// available on rollback while keeping the true count for this scheduler.
export function storedDailySlotStart(marker: DailySlotStart) {
  return marker.count < DAILY_SLOT_LIMIT ? marker :
    { ...marker, count: DAILY_SLOT_LIMIT - 1, retryCount: marker.count };
}

export function readDailySlotStart(value: unknown): DailySlotStart | null {
  if (!value || typeof value !== "object") return null;
  const { count: legacyCount, at, failureClass, retryCount } = value as Partial<DailySlotStart> & { retryCount?: unknown };
  const count = retryCount ?? legacyCount;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 1 &&
    typeof at === "string" && Number.isFinite(Date.parse(at)) && typeof failureClass === "string" && failureClass.length > 0
    ? { count, at, failureClass } : null;
}

export interface DailySlotReservation extends DailySlotStart {
  readonly runId: string;
  /** Replace only the interrupted reservation we read. */
  readonly previousAt?: string;
}

export interface DailySlotHistoryRow {
  readonly runId: string | null;
  readonly status: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly triggerKind: string | null;
  readonly ordinaryRead: boolean | null;
  readonly marker: DailySlotStart | null;
  readonly recoveryOnly: boolean;
}

export interface DailySlotPlan {
  readonly mode: "waiting" | "stopped";
  readonly intervalMs: number;
  readonly count: number;
  readonly nextAt: string | null;
  readonly failureClass: string;
  /** Re-anchor a future timestamp once, without launching or advancing the retry. */
  readonly clockCorrection?: DailySlotReservation;
  readonly reservation: DailySlotReservation | null;
}

/** Newest observations first. The stores omit restart interruptions from
 * both the read and the conditional write. A reservation with no subsequent
 * observation can be repeated after its interval, never counted as a failure. */
export function planDailySlot(input: {
  readonly rows: readonly DailySlotHistoryRow[];
  readonly blocked: boolean;
  readonly failureClass: string | null;
  readonly baseIntervalMs: number;
  readonly now: number;
}): DailySlotPlan | null {
  const { rows, blocked, baseIntervalMs, now } = input;
  let marker: DailySlotStart | null = null;
  let lastRun: DailySlotHistoryRow | null = null;
  for (const row of rows) {
    if (row.recoveryOnly) continue;
    if (row.marker) {
      if (!lastRun) lastRun = row;
      marker = row.marker;
      break;
    }
    if (row.triggerKind === "manual" || isFinishedWellRunStatus(row.status)) {
      if (!lastRun) lastRun = row;
      break;
    }
    if (!lastRun && row.status !== "skipped") lastRun = row;
  }
  if (!marker && !blocked) return null;
  const failureClass = marker?.failureClass ?? input.failureClass;
  if (!failureClass) return null;
  const count = marker?.count ?? 0;
  const nextCount = lastRun?.marker ? count : count + 1;
  const intervalMs = Math.max(baseIntervalMs, DAILY_SLOT_INTERVAL_MS * (nextCount > DAILY_SLOT_LIMIT ? 7 : 1));
  const stopped: DailySlotPlan = { intervalMs, mode: "stopped", count, nextAt: null, failureClass, reservation: null };
  if (!lastRun || !isFailedRunStatus(lastRun.status) || lastRun.ordinaryRead !== true) return marker ? stopped : null;
  if (!lastRun.runId) return stopped;
  const ended = Date.parse(lastRun.completedAt ?? lastRun.startedAt ?? "");
  if (!Number.isFinite(ended)) return stopped;
  const markerAt = marker ? Date.parse(marker.at) : ended;
  // A marker on the latest failure was written after that failure, even
  // if the clock at completion was ahead. It replaces that timestamp.
  const anchor = lastRun.marker ? markerAt : Math.max(ended, markerAt);
  const nextAt = new Date(Math.min(now, anchor) + intervalMs).toISOString();
  const claim = {
    count: nextCount, at: new Date(now).toISOString(), failureClass, runId: lastRun.runId,
    ...(lastRun.marker ? { previousAt: lastRun.marker.at } : {}),
  };
  return { mode: "waiting", intervalMs, count, nextAt, failureClass,
    ...(anchor > now ? { clockCorrection: claim } : {}),
    reservation: now >= anchor + intervalMs ? claim : null };
}
