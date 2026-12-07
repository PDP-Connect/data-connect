// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-stream facts about items that did not copy, read from gap rows the summary already
 * holds (no extra query). The console words them in its Details fold; nothing here is worded.
 */

import { QUARANTINED_GAP_REASON } from "./stores/connector-detail-gap-store.ts";

/** Most days listed per stream; older days come first, so the longest-waiting items always show. */
export const WAITING_DAY_GROUPS_PER_STREAM = 5;

/** Open items that first failed on one day, and whether a try followed that failure. */
export interface WaitingItemsGroup {
  /** The earliest `created_at` in the group (ISO): when the first of them failed. */
  readonly first_failed_at: string;
  readonly count: number;
  /** True when a try is recorded after the first failure (`attempt_count > 0` or a `last_attempt_at`). */
  readonly tried: boolean;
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
  /** Items that cannot be copied: lost at the source (`retryable = false`). */
  permanentItems: number;
  /** The one reason code all of them share, when they share one; never `quarantined`. */
  permanentReason: string | null;
  /** Open retryable items, grouped by the UTC day they first failed and by tried or not, oldest first. */
  waiting: WaitingItemsGroup[];
}

/** SQLite stores `YYYY-MM-DD HH:MM:SS` in UTC; Postgres and the runtime store ISO. */
function createdAtMs(value: unknown): number | null {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** A terminal row that is set aside (`quarantined`) or lost at the source (`retryable = false`). */
export function isPermanentTerminalRow(row: GapRowLike): boolean {
  return row.status === "terminal" && (row.reason === QUARANTINED_GAP_REASON || row.retryable === false);
}

/** The shared reason of a group of permanent rows, or null when they differ or have none. */
export function sharedPermanentReason(rows: readonly GapRowLike[]): string | null {
  const reasons = new Set(rows.map(row => (typeof row.reason === "string" && row.reason !== QUARANTINED_GAP_REASON ? row.reason : "")));
  const [only] = [...reasons];
  return reasons.size === 1 && only ? only : null;
}

function hasTry(row: GapRowLike): boolean {
  return (typeof row.attempt_count === "number" && row.attempt_count > 0) ||
    (typeof row.last_attempt_at === "string" && row.last_attempt_at !== "");
}

type Group = { first: string; count: number; tried: boolean };

/** Permanent and still-waiting facts per stream from the pending rows already read. */
export function pendingGapDetailsByStream(pending: readonly GapRowLike[]): Map<string, StreamGapDetails> {
  const permanentRows = new Map<string, GapRowLike[]>();
  const groups = new Map<string, Map<string, Group>>();
  const result = new Map<string, StreamGapDetails>();
  const entry = (stream: string): StreamGapDetails => {
    const existing = result.get(stream);
    if (existing) return existing;
    const fresh: StreamGapDetails = { permanentItems: 0, permanentReason: null, waiting: [] };
    result.set(stream, fresh);
    return fresh;
  };
  for (const row of pending) {
    if (!row || typeof row !== "object" || row.status !== "pending" || typeof row.stream !== "string" || !row.stream) {
      continue;
    }
    const details = entry(row.stream);
    if (row.retryable === false) {
      details.permanentItems += 1;
      permanentRows.set(row.stream, [...(permanentRows.get(row.stream) ?? []), row]);
      continue;
    }
    const started = createdAtMs(row.created_at);
    if (started === null) {
      continue;
    }
    const at = new Date(started).toISOString();
    const tried = hasTry(row);
    const key = `${at.slice(0, 10)}:${tried ? "tried" : "untried"}`;
    const streamGroups = groups.get(row.stream) ?? new Map<string, Group>();
    const group = streamGroups.get(key) ?? { first: at, count: 0, tried };
    group.count += 1;
    if (at < group.first) group.first = at;
    streamGroups.set(key, group);
    groups.set(row.stream, streamGroups);
  }
  for (const [stream, rows] of permanentRows) {
    entry(stream).permanentReason = sharedPermanentReason(rows);
  }
  for (const [stream, streamGroups] of groups) {
    entry(stream).waiting = [...streamGroups.values()]
      .sort((a, b) => a.first.localeCompare(b.first))
      .slice(0, WAITING_DAY_GROUPS_PER_STREAM)
      .map(({ first, count, tried }) => ({ first_failed_at: first, count, tried }));
  }
  return result;
}
