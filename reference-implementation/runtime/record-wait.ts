// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const SHORTEST_WAIT_MS = 3000;
const LONGEST_WAIT_MS = 300_000;

/**
 * How long a record may wait in the runtime for others to be saved with it, by how long the source has sent records.
 * Seconds at the start, when somebody is there to ask a first question. Later a tenth of the time so far, at most five
 * minutes: each save is a request and an event of the run, and a first sync can take hours.
 */
export function longestRecordWaitMs(sendingForMs: number): number {
  return Math.min(LONGEST_WAIT_MS, Math.max(SHORTEST_WAIT_MS, sendingForMs / 10));
}
