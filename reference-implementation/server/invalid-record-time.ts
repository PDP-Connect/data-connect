// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseRecordInstantKeyBigInt } from "./record-filters.ts";

/** Lines per stream for the life of the process: a source whose every record is wrong must not fill the log. */
const NAMED_RECORDS_PER_STREAM = 20;
const reported = new Map<string, Set<string>>();

/**
 * Tell the operator that a record being saved has a value in its stream's consent-time field that is no date. A read
 * limited by time leaves such a record out (Core 1512) inside the database query, so the save is where it can be seen.
 * The line names the record and the field, never the value.
 */
export function reportInvalidRecordTime(record: {
  readonly connectorId: string;
  readonly data: unknown;
  readonly field: string | null | undefined;
  readonly recordKey: string;
  readonly stream: string;
}): void {
  const { connectorId, data, field, recordKey, stream } = record;
  if (!field || typeof data !== "object" || data === null) return;
  const value = (data as Record<string, unknown>)[field];
  if (value === undefined || value === null || parseRecordInstantKeyBigInt(value) !== null) return;
  const scope = `${connectorId}\u0000${stream}`;
  const named = reported.get(scope) ?? new Set<string>();
  if (named.has(recordKey) || named.size >= NAMED_RECORDS_PER_STREAM) return;
  reported.set(scope, named.add(recordKey));
  const more = named.size === NAMED_RECORDS_PER_STREAM ? { further_records_not_named: true } : {};
  console.warn(
    `[records] a stored value is not a date, so reads limited by time leave the record out: ${JSON.stringify({ connector: connectorId, stream, record: recordKey, field, ...more })}`
  );
}
