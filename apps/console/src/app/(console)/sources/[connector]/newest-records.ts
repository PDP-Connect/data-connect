// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseFieldRole } from "@pdpp/display";

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function selectNewestRecords<T extends { readonly stream: string }>(
  records: readonly T[],
  declarations: readonly unknown[],
  limit: number,
): T[] {
  const timedKinds = new Set<string>();
  for (const declaration of declarations) {
    const stream = object(declaration);
    const fields = object(object(stream.schema).properties);
    if (typeof stream.name === "string" &&
      Object.values(fields).some((field) => parseFieldRole(object(field).x_pdpp_role) === "event-time")) {
      timedKinds.add(stream.name);
    }
  }
  // When no kind declares when its records happened (or the schema is unknown), there is nothing to
  // tell events from facts by, so the list stays as it was rather than claiming there are no records.
  if (timedKinds.size === 0) return records.slice(0, limit);
  // A storage cursor, date column, or ingest timestamp is not an event declaration.
  const timed = records.filter((record) => timedKinds.has(record.stream));
  // Kinds can exist while this source's records are only undated facts (a profile, a contact
  // list): the timed filter would empty a list that has records, so the list stays as it was
  // rather than claiming there are no records. Only a source with zero records is empty.
  return (timed.length > 0 ? timed : records).slice(0, limit);
}
