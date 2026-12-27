// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The terminal event's actual observed count, not a connector's reported count. */
export function projectManagedTerminalCount(data: { readonly records_emitted?: unknown }): { records_emitted?: number } {
  const count = data.records_emitted;
  return isCount(count) ? { records_emitted: count } : {};
}

/** Keep the existing numeric history record shape, but retain absence separately. */
export function managedHistoryCount(count: number | undefined): { recordsEmitted: number; recordsEmittedUnknown?: true } {
  return isCount(count) ? { recordsEmitted: count } : { recordsEmitted: 0, recordsEmittedUnknown: true };
}

/** Only a known number may overwrite a count already in historical storage. */
export function historyCountParameter(record: { recordsEmitted: number; recordsEmittedUnknown?: true }): number | null {
  return record.recordsEmittedUnknown === true ? null : record.recordsEmitted;
}
