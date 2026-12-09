// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The space figures an admin sees on People and Storage, from `listPeopleRetainedBytes`: each owner's
 * last full measurement, or null until every one of their data sources was measured once. No database
 * access here, so the console's tests build a page's input with these same rules.
 */
export type PeopleRetainedBytes = ReadonlyMap<string, number | null>;

/** A person's size. Someone with no data source has nothing stored, which is a known 0, not "never measured". */
export function personStoredBytes(totals: PeopleRetainedBytes, subjectId: string): number | null {
  return totals.has(subjectId) ? (totals.get(subjectId) ?? null) : 0;
}

/**
 * The server's total: every owner's size added, so it is unknown while anyone's was never measured.
 * It also counts data whose owner People no longer lists: that data is still stored.
 */
export function serverStoredBytes(totals: PeopleRetainedBytes): number | null {
  let sum = 0;
  for (const bytes of totals.values()) {
    if (bytes === null) {
      return null;
    }
    sum += bytes;
  }
  return sum;
}
