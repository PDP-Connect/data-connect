// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The one function that says which time of a record is its own (not when it was
// copied in). Kept apart from rs-client so the browser can import it too; the
// record page reaches it through record-timestamps.ts.

export type SemanticTimestamp = {
  field: string;
  value: string;
} | null;

// Zero-shaped dates and epoch-adjacent instants providers send to mean "no
// date". A `0` (Steam's rtime_last_played for a never-played game) renders as
// 1970-01-01, which reads as real data and sorts to the beginning of the
// owner's timeline — worse than showing no semantic date at all. Mirrors the
// ingest-side guard in reference-implementation/server/semantic-time-coercion.ts.
const SENTINEL_DATE_PREFIXES = ["0000-", "0001-01-01"];
const EPOCH_SENTINEL_WINDOW_MS = 24 * 60 * 60 * 1000;

function isSentinelTimestamp(value: string): boolean {
  const lowered = value.toLowerCase();
  if (SENTINEL_DATE_PREFIXES.some((prefix) => lowered.startsWith(prefix))) {
    return true;
  }
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && Math.abs(parsed) <= EPOCH_SENTINEL_WINDOW_MS;
}

export function pickSemanticTimestamp(
  metadata: { consent_time_field?: string | null; cursor_field?: string | null; event_time_field?: string | null } | null | undefined,
  data: Record<string, unknown> | null | undefined
): SemanticTimestamp {
  if (!(metadata && data)) {
    return null;
  }
  // The server's rule (semanticTimeForStorage): a declared event time alone dates the record; only without one do the others.
  const declared = metadata.event_time_field ? [metadata.event_time_field] : [metadata.consent_time_field, metadata.cursor_field];
  const candidates = declared.filter(
    (field, index, all): field is string =>
      typeof field === "string" && field.length > 0 && all.indexOf(field) === index
  );
  for (const field of candidates) {
    const value = data[field];
    if (typeof value === "string" && value.trim() && !isSentinelTimestamp(value.trim())) {
      return { field, value: value.trim() };
    }
  }
  return null;
}
