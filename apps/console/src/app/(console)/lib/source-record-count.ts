// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { recordCountLabel } from "./record-count-label.ts";

import type { RefConnectorStreamRecord, RefConnectorSummary, RefCountState } from "./ref-client.ts";
import { knownStreamRecordCount } from "./stream-evidence-state.ts";
import { formatTotalRecordsLabel, isTotalRecordsAuthoritative } from "./total-records-label.ts";

/** Canonical positive counts win; a conflicting positive tally prevents a false empty claim. */
export function sourceStreamRecordCount(record: Pick<RefConnectorStreamRecord, "record_count" | "retained_record_count" | "count_state">): number | null {
  const canonical = knownStreamRecordCount(record);
  if (canonical !== null && canonical > 0) return canonical;
  const held = record.retained_record_count;
  return typeof held === "number" && held > 0 ? held : canonical;
}

export function sourceRecordCount(source: Pick<RefConnectorSummary, "total_records" | "total_records_state" | "stream_records">): {
  count: number | null;
  /** Positive holdings evidence or the carried API amount, never an exact total. */
  countHint?: number | null;
  conflicting: boolean;
  state: RefCountState | undefined;
} {
  const records = source.stream_records ?? [];
  const counts = records.map(sourceStreamRecordCount);
  const held = counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
  const conflicting = records.some((record) => (record.retained_record_count ?? 0) > 0 && (knownStreamRecordCount(record) ?? 0) <= 0);
  const canonical = isTotalRecordsAuthoritative(source.total_records_state) ? source.total_records : null;
  const count = conflicting ? Math.max(canonical ?? 0, held) : canonical;
  // An unavailable stream does not contribute a measured zero. Keep the
  // amount separately so count-only readers cannot render it as exact.
  if (records.some((record) => knownStreamRecordCount(record) == null)) {
    const state = isTotalRecordsAuthoritative(source.total_records_state) ? "unknown" : source.total_records_state;
    return { count: null, countHint: count, conflicting, state };
  }
  return { count, conflicting, state: count === null ? source.total_records_state : count === 0 ? "known_zero" : "known" };
}

/**
 * No record is known and none is being recounted. A total no stream has proven yet counts as none here, so a delete
 * that relies on this must also ask the server to refuse when it finds records.
 */
export function sourceHoldsNoRecords(source: Parameters<typeof sourceRecordCount>[0]): boolean {
  const { count, countHint, state } = sourceRecordCount(source);
  // A total that is being recounted proves nothing, whatever its last value was.
  const reported = source.total_records_state === "stale" ? null : source.total_records;
  return (count ?? countHint ?? reported) === 0 && state !== "stale" && state !== "unknown";
}

/**
 * The total the server reported, kept with the state that says how far to trust it: the server's own state, or
 * "unknown" when a stream has not reported. Read the number only together with this state.
 */
export function sourceApiTotal(source: Pick<RefConnectorSummary, "total_records" | "total_records_state" | "stream_records">): {
  total_records: number;
  total_records_state: RefCountState | undefined;
} {
  const { state } = sourceRecordCount(source);
  return {
    total_records: source.total_records,
    total_records_state: isTotalRecordsAuthoritative(state) ? source.total_records_state : state,
  };
}

/** A row's count always carries its unit; absent evidence leaves the figure empty. */
export function sourceRecordCountLabel(source: Parameters<typeof sourceRecordCount>[0]): string | undefined {
  const { count, state } = sourceRecordCount(source);
  return count === null || !isTotalRecordsAuthoritative(state) ? undefined : recordCountLabel(count);
}

/** The last measured count while its recount is pending, zero included: the shared words say it is being recounted. */
export function sourceStaleRecordCountLabel(source: Parameters<typeof sourceRecordCount>[0]): string | undefined {
  const last = source.total_records_state === "stale" && Number.isFinite(source.total_records) ? source.total_records : null;
  return last === null ? undefined : formatTotalRecordsLabel(last, source.total_records_state, { one: "record", other: "records" });
}
