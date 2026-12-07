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

type RunEvidence = {
  readonly requestedRunId?: string;
  readonly setupRunId?: string | null;
  readonly snapshotStatus?: string | null;
  readonly snapshotFinished: boolean;
  readonly timelineTerminalStatus?: string | null;
  readonly hasTerminalEvent: boolean;
  readonly truncated: boolean;
  readonly runReadsUnavailable: boolean;
};

export type ConnectionPollDecision = {
  readonly ended: boolean;
  readonly enabled: boolean;
  readonly unavailable: boolean;
};

const isRetryableAttempt = (status?: string | null): boolean => status === "deferred" || status === "released";

/** The requested run wins over the server's most recent run; an ended attempt need not end setup. */
export function resolveConnectionSetupPolling(
  run: RunEvidence, outcome: string, status: SetupFlags,
): ConnectionPollDecision {
  const matches = Boolean(run.setupRunId && (!run.requestedRunId || run.requestedRunId === run.setupRunId));
  const unfinishedAttempt = isRetryableAttempt(run.snapshotStatus) || isRetryableAttempt(run.timelineTerminalStatus);
  const ended = matches && !unfinishedAttempt && (
    run.snapshotFinished || run.hasTerminalEvent || (!run.truncated && Boolean(run.timelineTerminalStatus))
  );
  const outstanding = status.pending || status.running;
  return {
    ended,
    enabled: !ended && ((!matches || unfinishedAttempt) && outstanding ||
      shouldPollConnectionSetup(ended, outcome, status)),
    unavailable: run.runReadsUnavailable,
  };
}

const UNAVAILABLE_REFRESH_LIMIT = 3;

export function nextConnectionPoll(
  decision: ConnectionPollDecision, failed: number,
): { readonly refresh: boolean; readonly failed: number } {
  if (!decision.enabled) {
    return { refresh: false, failed: 0 };
  }
  if (!decision.unavailable) {
    return { refresh: true, failed: 0 };
  }
  return failed >= UNAVAILABLE_REFRESH_LIMIT
    ? { refresh: false, failed }
    : { refresh: true, failed: failed + 1 };
}
