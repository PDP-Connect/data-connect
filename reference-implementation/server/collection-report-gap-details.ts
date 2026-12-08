// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-stream facts about items that did not copy, read from gap rows the summary already
 * holds (no extra query). The console words them in its Details fold; nothing here is worded
 * and nothing here is grouped by day: the day is the owner's, so the console cuts it.
 */

import { type OpenGapCountRow, QUARANTINED_GAP_REASON } from "./stores/connector-detail-gap-store.ts";

/** One open retryable item that did not copy: when it first failed and the try evidence the row holds. */
export interface WaitingItem {
  /** `created_at` of the gap row (ISO): when the item first failed. */
  readonly first_failed_at: string;
  /** The row's `last_attempt_at` (ISO), or null when it holds none. */
  readonly last_attempt_at: string | null;
  /**
   * True when a try is recorded after the first failure, false when the row records none
   * (`attempt_count = 0`, no `last_attempt_at`), null when the row carries no try evidence at all.
   */
  readonly tried: boolean | null;
}

/** Items that cannot be copied, by the reason the row records; `reason: null` holds every row with none worded (set aside, or no reason). */
export interface PermanentReasonBucket {
  readonly count: number;
  readonly reason: string | null;
}

interface GapRowLike {
  readonly attempt_count?: unknown;
  readonly created_at?: unknown;
  readonly last_attempt_at?: unknown;
  readonly reason?: unknown;
  readonly retryable?: unknown;
  readonly status?: unknown;
  readonly stream?: unknown;
}

export interface StreamGapDetails {
  /** Pending rows that can never be retried (`retryable = false`). */
  permanent: GapRowLike[];
  waiting: WaitingItem[];
}

/** SQLite stores `YYYY-MM-DD HH:MM:SS` in UTC; Postgres and the runtime store ISO. */
function isoOf(value: unknown): string | null {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** A terminal row that is set aside (`quarantined`) or lost at the source (`retryable = false`). */
export function isPermanentTerminalRow(row: GapRowLike): boolean {
  return row.status === "terminal" && (row.reason === QUARANTINED_GAP_REASON || row.retryable === false);
}

/** One bucket per recorded reason, plus one (`reason: null`) for rows with none worded. Nothing is dropped when reasons mix. */
export function permanentReasonBuckets(rows: readonly GapRowLike[]): PermanentReasonBucket[] {
  const counts = new Map<string | null, number>();
  for (const row of rows) {
    const reason = typeof row.reason === "string" && row.reason !== "" && row.reason !== QUARANTINED_GAP_REASON ? row.reason : null;
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts].map(([reason, count]) => ({ count, reason }));
}

/** Add `more` into `into`, summing buckets that share a reason. */
export function mergeReasonBuckets(into: readonly PermanentReasonBucket[], more: readonly PermanentReasonBucket[]): PermanentReasonBucket[] {
  const counts = new Map<string | null, number>();
  for (const { reason, count } of [...into, ...more]) counts.set(reason, (counts.get(reason) ?? 0) + count);
  return [...counts].map(([reason, count]) => ({ count, reason }));
}

function tryEvidence(row: GapRowLike): boolean | null {
  if ((typeof row.attempt_count === "number" && row.attempt_count > 0) || (typeof row.last_attempt_at === "string" && row.last_attempt_at !== "")) {
    return true;
  }
  return row.attempt_count === 0 ? false : null;
}

/** Permanent rows and still-waiting items per stream from the pending rows already read, oldest first. */
export function pendingGapDetailsByStream(pending: readonly GapRowLike[]): Map<string, StreamGapDetails> {
  const result = new Map<string, StreamGapDetails>();
  for (const row of pending) {
    if (!row || typeof row !== "object" || row.status !== "pending" || typeof row.stream !== "string" || !row.stream) {
      continue;
    }
    const details = result.get(row.stream) ?? { permanent: [], waiting: [] };
    result.set(row.stream, details);
    if (row.retryable === false) {
      details.permanent.push(row);
      continue;
    }
    const first = isoOf(row.created_at);
    if (first !== null) {
      details.waiting.push({ first_failed_at: first, last_attempt_at: isoOf(row.last_attempt_at), tried: tryEvidence(row) });
    }
  }
  for (const details of result.values()) {
    details.waiting.sort((a, b) => a.first_failed_at.localeCompare(b.first_failed_at));
  }
  return result;
}

/** Exact per-stream totals from one `GROUP BY` over a connection's open gap rows. */
export interface OpenGapStreamCounts {
  /** Pending rows that can be retried. */
  pending: number;
  /** Rows that cannot be copied: set aside, or lost at the source (terminal or pending with `retryable = false`). */
  permanentItems: number;
  permanentReasons: PermanentReasonBucket[];
  /** Terminal rows set aside after repeated tries. */
  setAside: number;
}

export function openGapCountsByStream(rows: readonly OpenGapCountRow[]): Map<string, OpenGapStreamCounts> {
  const result = new Map<string, OpenGapStreamCounts>();
  for (const row of rows) {
    const counts = result.get(row.stream) ?? { pending: 0, permanentItems: 0, permanentReasons: [], setAside: 0 };
    result.set(row.stream, counts);
    const quarantined = row.status === "terminal" && row.reason === QUARANTINED_GAP_REASON;
    const permanent = row.retryable === false || quarantined;
    if (row.status === "pending" && !permanent) {
      counts.pending += row.count;
    } else if (permanent) {
      counts.permanentItems += row.count;
      counts.permanentReasons = mergeReasonBuckets(counts.permanentReasons, [{ count: row.count, reason: quarantined ? null : row.reason }]);
    }
    if (quarantined) counts.setAside += row.count;
  }
  return result;
}
