// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  isNonCompletedSyncHandleEnding,
  isUnsuccessfulSyncTimelineStatus,
  noAssistanceEndingFromRunHandle,
  type NoAssistanceSyncEndedStatus,
} from "@pdpp/display/run-status";
import type { RunHandleStatus, TimelineEnvelope } from "../../../lib/ref-client.ts";

export type NoAssistanceEndedStatus = NoAssistanceSyncEndedStatus;

export type NoAssistanceStreamState = "ended" | "resolved" | "running";

export function selectNoAssistanceStreamState({
  runHandleStatus,
  terminalStatus,
}: {
  runHandleStatus?: RunHandleStatus | null;
  terminalStatus: TimelineEnvelope["terminal_status"];
}): NoAssistanceStreamState {
  if (terminalStatus === "completed") {
    return "resolved";
  }
  if (isUnsuccessfulSyncTimelineStatus(terminalStatus)) {
    return "ended";
  }
  if (runHandleStatus === "completed") {
    return "resolved";
  }
  if (isNonCompletedSyncHandleEnding(runHandleStatus)) {
    return "ended";
  }
  return "running";
}

export function resolveNoAssistanceEndedTerminalStatus({
  runHandleStatus,
  terminalStatus,
}: {
  runHandleStatus?: RunHandleStatus | null;
  terminalStatus: TimelineEnvelope["terminal_status"];
}): NoAssistanceEndedStatus {
  if (isUnsuccessfulSyncTimelineStatus(terminalStatus)) {
    return terminalStatus;
  }
  return noAssistanceEndingFromRunHandle(runHandleStatus);
}

/**
 * The browser step the page may still offer. A connector that stops in the middle of a step leaves that step open on
 * the timeline for good, so a sync that is over offers none: its outcome is shown instead of a browser that is gone.
 */
export function browserStepWhileRunning<Step>(
  step: Step | null,
  run: Parameters<typeof selectNoAssistanceStreamState>[0]
): Step | null {
  return selectNoAssistanceStreamState(run) === "running" ? step : null;
}
