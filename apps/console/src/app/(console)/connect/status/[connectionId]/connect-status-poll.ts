// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

type SetupFlags = { readonly pending: boolean; readonly running: boolean };

/** A confirmed final result for the selected run outweighs lagging setup flags. */
export function shouldPollConnectionSetup(terminal: boolean, outcome: string, status: SetupFlags): boolean {
  return !terminal && (
    outcome === "running" ||
    outcome === "needs-you" ||
    (outcome === "unavailable" && (status.running || status.pending))
  );
}
