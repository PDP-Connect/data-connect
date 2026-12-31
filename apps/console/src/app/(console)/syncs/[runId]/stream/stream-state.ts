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
 * A connector that stops mid-step can leave it open on the timeline. Once
 * the run is over, the page shows its outcome and withdraws the step.
 */
export function assistanceWhileRunning<Step>(
  step: Step | null,
  run: Parameters<typeof selectNoAssistanceStreamState>[0]
): Step | null {
  return selectNoAssistanceStreamState(run) === "running" ? step : null;
}
