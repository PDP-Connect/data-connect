// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person's size as an admin sees it on People and Storage, from `listPeopleRetainedBytes`: each owner's
 * last full measurement, or null until every one of their data sources was measured once. No database
 * access here, so the console's tests build a page's input with this same rule. The server's total is not
 * the people's sizes added: see `readServerStoredBytes`.
 */
export type PeopleRetainedBytes = ReadonlyMap<string, number | null>;

/** A person's size. Someone with no data source has nothing stored, which is a known 0, not "never measured". */
export function personStoredBytes(totals: PeopleRetainedBytes, subjectId: string): number | null {
  return totals.has(subjectId) ? (totals.get(subjectId) ?? null) : 0;
}
