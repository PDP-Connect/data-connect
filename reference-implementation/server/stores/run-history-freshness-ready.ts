// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Up to where `run_history` may lack syncs that the event log still holds. Syncs from before the table existed can stay
 * without a row for good, so a server that asked for "none missing" would never use the table. What a reader needs is
 * narrower: every sync of one source that was recorded after its newest missing one has a row.
 *
 * Process-local evidence, never a durable migration flag. Null until it was read, and then the event log answers.
 */
let newestMissing: ReadonlyMap<string, number> | null = null;

/** Place in the event log of a source's newest missing sync, 0 when none is missing, null when it is not known yet. */
export function runHistoryMissingUpTo(connectorInstanceId: string): number | null {
  return newestMissing && (newestMissing.get(connectorInstanceId) ?? 0);
}

/** Reads the evidence once in each run of the server; a read that fails is tried again by the next call. */
export async function learnRunHistoryMissing(read: () => Promise<ReadonlyMap<string, number>>): Promise<void> {
  newestMissing ??= await read();
}
