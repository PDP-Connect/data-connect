// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { BlobScanLimits } from "./blob-scan-limits.ts";

/**
 * Request-scoped budget for the blob reference scan in `GET /v1/blobs/:id`.
 *
 * The scan walks pages of binding rows and reads one record per candidate to prove the blob is
 * still referenced by a visible record. Page size bounds one query, not the whole walk, so the
 * request carries a monotonic deadline, finite page and candidate counts and a disconnect signal,
 * all checked before each page and candidate. The checks are cooperative: a query or record read
 * already in flight is not cancelled, because the storage functions take no signal.
 *
 * Running out of budget is not absence. It surfaces as a retryable error; only a fully exhausted
 * traversal may report the blob as not found.
 */

export interface BlobScanCursor {
  readonly record_key: string;
  readonly stream: string;
}

/** The client disconnected; nothing can be sent, so the scan stops without a response. */
export class BlobScanClosedError extends Error {
  constructor() {
    super("Blob request closed");
    this.name = "BlobScanClosedError";
  }
}

function scanIncomplete(): Error & { code: string } {
  return Object.assign(new Error("Blob validation did not finish"), { code: "blob_validation_unavailable" });
}

export function createBlobScanBudget(limits: BlobScanLimits, signal: AbortSignal) {
  const deadline = limits.now() + limits.deadlineMs;
  let pages = 0;
  let candidates = 0;
  const alive = () => {
    if (signal.aborted) {
      throw new BlobScanClosedError();
    }
    if (limits.now() >= deadline) {
      throw scanIncomplete();
    }
  };
  return {
    beforePage() {
      alive();
      pages += 1;
      if (pages > limits.maxPages) {
        throw scanIncomplete();
      }
    },
    beforeCandidate() {
      alive();
      candidates += 1;
      if (candidates > limits.maxCandidates) {
        throw scanIncomplete();
      }
    },
    /** A next cursor that repeats the one just used, or follows an empty page, would spin until the budget ends. */
    assertAdvances(previous: BlobScanCursor | null, next: BlobScanCursor | null, rowCount: number) {
      if (next && (rowCount === 0 || (previous && previous.stream === next.stream && previous.record_key === next.record_key))) {
        throw scanIncomplete();
      }
    },
  };
}
