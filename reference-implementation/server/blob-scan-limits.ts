// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface BlobScanLimits {
  readonly deadlineMs: number;
  readonly maxCandidates: number;
  readonly maxPages: number;
  /** Monotonic millisecond clock; replaceable so tests can advance time without sleeping. */
  readonly now: () => number;
}

export const DEFAULT_BLOB_SCAN_LIMITS: BlobScanLimits = {
  deadlineMs: 5000,
  maxCandidates: 4096,
  maxPages: 16,
  now: () => performance.now(),
};

export function blobScanLimitsFrom(opts: Readonly<Record<string, unknown>>): BlobScanLimits {
  const override = opts.blobReadBudget as Partial<BlobScanLimits> | undefined;
  return { ...DEFAULT_BLOB_SCAN_LIMITS, ...override };
}
