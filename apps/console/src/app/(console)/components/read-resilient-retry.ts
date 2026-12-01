// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Backoff for quiet retries after an interrupted page response.
 * Each route keeps its own counter outside the mounted component so a failed
 * reset does not start the backoff over.
 */

/** First retry is near-immediate — long enough to dodge a tight synchronous loop. */
export const RETRY_BASE_DELAY_MS = 300;
/** Backoff ceiling: avoid waiting longer than 15 seconds for a retry. */
export const RETRY_MAX_DELAY_MS = 15_000;

/**
 * A single segment boundary's consecutive-failure counter. Create one per route
 * and reuse it across catches, including when the boundary remounts.
 */
export interface RetryCounter {
  attempts: number;
  lastFailureAt: number | null;
}

/** Create a fresh, independent module-scoped retry counter for one segment boundary. */
export function createRetryCounter(): RetryCounter {
  return { attempts: 0, lastFailureAt: null };
}

/** Capped exponential backoff. */
export function nextRetryDelayMs(attempt: number): number {
  const scaled = RETRY_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(scaled, RETRY_MAX_DELAY_MS);
}
