// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).sort().join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * SQLite lists the records a filter or a time limit allows in the plan. The
 * list changes with every new record, while the filter and the grant it comes
 * from do not. So it must not decide whether a page belongs to a search.
 */
export function planEntriesForAuthorityKey(entries: readonly object[]): object[] {
  return entries.map((entry) => ({ ...entry, candidateRecordKeys: undefined }));
}

/** Identify one exact search request and its fully resolved authority plan. */
export function searchAuthorityKey(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}
