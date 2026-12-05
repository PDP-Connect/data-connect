// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which automatic try a run was, when the scheduler started it to resume a sync that DataConnect could not save.
 *
 * The runtime writes `saving_resume_try` (1, 2, 3) on the run's first event, so the mark is durable from the moment
 * the run exists: a run that is cut short before it ends still carries it, and the chain continues from it. A run a
 * person or the ordinary schedule started carries none. Both spine backends read it through this one function.
 */
export function findSavingResumeTry(events: readonly { readonly data?: unknown }[]): number | undefined {
  for (const event of events) {
    const data = event.data;
    const value = data && typeof data === "object" ? (data as Record<string, unknown>).saving_resume_try : undefined;
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      return value;
    }
  }
  return undefined;
}
