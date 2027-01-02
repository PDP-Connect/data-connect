// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { DeclaredFieldRoles } from "@pdpp/display";
import { readStoredTime } from "@pdpp/display/date-words";

export interface SearchTimestampMetadata {
  consent_time_field?: string | null;
  /** The range operators the manifest declares for the consent time field (`gte`, `lt`, ...); empty when none. */
  consent_time_range_operators?: readonly string[] | null;
  cursor_field?: string | null;
  event_time_field?: string | null;
  event_time_range_operators?: readonly string[] | null;
}

export interface SearchDisplayTimestamp {
  /** Empty when the answer does not say when the record was saved. */
  emittedAt: string;
  /**
   * The canonical source field name behind a semantic `value` (for example
   * `diagnosed_at`), or `null` on the `emitted_at` fallback. Use this, never
   * `label`, to decide whether the field may be shown.
   */
  field: string | null;
  /**
   * True when `value` is a declared semantic/authored timestamp (from
   * `consent_time_field` / `cursor_field`); false when it fell back to
   * `emitted_at`. Structural — consumers MUST NOT infer this by comparing
   * `value` to `emittedAt`, because an authored time can legitimately equal
   * the ingest time.
   */
  isSemantic: boolean;
  label: string;
  value: string;
}

const UNDERSCORE_RE = /_/g;

export function searchTimestampMetadataKey(connectorId: string, stream: string): string {
  return `${connectorId}::${stream}`;
}

export function lookupSearchTimestampMetadata(
  metadataByKey: ReadonlyMap<string, SearchTimestampMetadata>,
  connectorId: string,
  stream: string
): SearchTimestampMetadata | null {
  return metadataByKey.get(searchTimestampMetadataKey(connectorId, stream)) ?? null;
}

/** The field a stream declares as its event time. The server dates stored records by the same rule (declaredRecordEventTimeField). */
export function declaredEventTimeField(
  properties: Readonly<Record<string, unknown>> | undefined,
  capabilities?: Readonly<Record<string, { role?: unknown; schema?: unknown }>>
): string | null {
  const roles: string[] = [];
  for (const field of new Set([...Object.keys(properties ?? {}), ...Object.keys(capabilities ?? {})])) {
    const property = properties?.[field] ?? capabilities?.[field]?.schema;
    const role = capabilities?.[field]?.role ?? (property && typeof property === "object" && "x_pdpp_role" in property ? property.x_pdpp_role : undefined);
    if (role === "event-time") roles.push(field);
  }
  return roles.sort()[0] ?? null;
}

function humanizeFieldName(field: string): string {
  return field.replace(UNDERSCORE_RE, " ");
}

// Below this, a numeric timestamp is treated as Unix SECONDS; at or above it, as
// Unix MILLISECONDS. 1e12 seconds is the year 33658 and 1e12 ms is 2001 — any real
// record date is unambiguous against this boundary.
const EPOCH_MS_THRESHOLD = 1e12;

// Zero-shaped dates and epoch-adjacent instants providers send to mean "no
// date". A `0` (Steam's rtime_last_played for a never-played game) renders as
// 1970-01-01, which reads as real data and sorts to the beginning of the
// owner's timeline — worse than showing no semantic date at all. Mirrors the
// ingest-side guard in reference-implementation/server/semantic-time-coercion.ts.
const SENTINEL_DATE_PREFIXES = ["0000-", "0001-01-01"];
const EPOCH_SENTINEL_WINDOW_MS = 24 * 60 * 60 * 1000;

export function isSentinelTimestamp(value: string): boolean {
  const lowered = value.toLowerCase();
  if (SENTINEL_DATE_PREFIXES.some((prefix) => lowered.startsWith(prefix))) {
    return true;
  }
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && Math.abs(parsed) <= EPOCH_SENTINEL_WINDOW_MS;
}

/**
 * Keep a readable stored string as written. A numeric Unix epoch is already
 * an instant and is serialized to ISO. Unreadable values defer to emitted_at.
 */
function coerceTimestampValue(value: unknown): string | null {
  if (typeof value === "string") {
    return readStoredTime(value).kind === "unreadable" || isSentinelTimestamp(value.trim()) ? null : value;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value >= EPOCH_MS_THRESHOLD ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) || Math.abs(ms) <= EPOCH_SENTINEL_WINDOW_MS ? null : date.toISOString();
  }
  return null;
}

function pickDeclaredTimestamp(
  metadata: SearchTimestampMetadata | null | undefined,
  data: Record<string, unknown> | null | undefined
): { field: string; value: string } | null {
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
    const value = coerceTimestampValue(data[field]);
    if (value) {
      return { field, value };
    }
  }
  return null;
}

export function pickSearchDisplayTimestamp({
  data,
  emittedAt = "",
  metadata,
}: {
  data: Record<string, unknown> | null | undefined;
  /** Absent when the search answer has no `emitted_at`. */
  emittedAt?: string | undefined;
  metadata: SearchTimestampMetadata | null | undefined;
}): SearchDisplayTimestamp {
  const semantic = pickDeclaredTimestamp(metadata, data);
  if (semantic) {
    return {
      emittedAt,
      field: semantic.field,
      isSemantic: true,
      label: humanizeFieldName(semantic.field),
      value: semantic.value,
    };
  }
  return { emittedAt, field: null, isSemantic: false, label: "emitted", value: emittedAt };
}

/** The declared event time is more precise than a calendar-only index value. */
export function recordEventTime(
  semanticTime: string,
  data: Record<string, unknown>,
  roles: DeclaredFieldRoles | undefined
): string {
  if (readStoredTime(semanticTime).kind !== "calendar-day" || !roles) {
    return semanticTime;
  }
  for (const [field, role] of Object.entries(roles)) {
    if (role !== "event-time") continue;
    const raw = data[field];
    const value = typeof raw === "string" ? raw : coerceTimestampValue(raw);
    const time = readStoredTime(value);
    if (value !== null && (time.kind === "instant" || time.kind === "wall-time")) return value;
  }
  return semanticTime;
}
