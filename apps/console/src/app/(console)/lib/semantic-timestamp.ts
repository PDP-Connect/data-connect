// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The one function that says which time of a record is its own (not when it was
// copied in). Kept apart from rs-client so the browser can import it too; the
// record page reaches it through record-timestamps.ts.

import { isSentinelTimestamp } from "@pdpp/operator-ui/lib/search-record-timestamps";

export type SemanticTimestamp = {
  field: string;
  value: string;
} | null;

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
