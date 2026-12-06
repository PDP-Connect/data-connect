// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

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
      Object.values(fields).some((field) => object(field).x_pdpp_role === "event-time")) {
      timedKinds.add(stream.name);
    }
  }
  // A storage cursor, date column, or ingest timestamp is not an event declaration.
  return records.filter((record) => timedKinds.has(record.stream)).slice(0, limit);
}
