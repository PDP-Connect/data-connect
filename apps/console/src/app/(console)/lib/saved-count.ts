// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How many records a sync copied of one kind: what the connector sent, less those older than the source's start
 * date, which are not saved. For words about copied records only. Whether a sync is complete is judged on `collected`.
 */
export function savedCount(row: { collected?: number; records_before_start_date?: number } | null | undefined): number {
  const collected = row?.collected;
  if (typeof collected !== "number" || !Number.isFinite(collected)) return 0;
  return Math.max(0, collected - (row?.records_before_start_date ?? 0));
}
