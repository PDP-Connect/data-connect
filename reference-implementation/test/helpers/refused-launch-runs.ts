// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ConnectorImplementationChangedBeforeLaunchError, ControllerError, launchFailureReason } from "../../runtime/controller.ts";
import { RUN_REFUSED_BEFORE_LAUNCH_CODE } from "../../lib/run-refusals.ts";
import type { RunHistorySpineEvent } from "../../server/stores/run-history-writer.ts";

/**
 * The events the controller emits for a run whose launch threw before the connector started: `run.started`, then
 * `run.failed` carrying the reason the controller itself derives from the error (`launchFailureReason`) and the same
 * fields it sends. The guard can refuse an unsettled update or a changed implementation; neither started a sync.
 */
export function launchFailureEvents(
  input: { readonly connectorId: string; readonly instanceId: string; readonly runId: string; readonly at: string; readonly refused: boolean | "implementation-changed" }
): RunHistorySpineEvent[] {
  const error = input.refused === "implementation-changed"
    ? new ConnectorImplementationChangedBeforeLaunchError(input.connectorId)
    : input.refused
      ? new ControllerError("Connector implementation changed before launch: an interrupted update is being finished", RUN_REFUSED_BEFORE_LAUNCH_CODE)
      : new Error("spawn failed");
  const reason = launchFailureReason(error);
  const base = { actorType: "runtime", connectorId: input.connectorId, connectorInstanceId: input.instanceId, occurredAt: input.at, runId: input.runId };
  return [
    { ...base, data: { trigger_kind: "scheduled" }, eventType: "run.started", status: "running" },
    {
      ...base,
      data: { failure_reason: reason, message: error.message, reason, records_emitted: 0 },
      eventType: "run.failed",
      status: "failed",
    },
  ];
}

/** A run that ended well. */
export function succeededRunEvents(input: { readonly connectorId: string; readonly instanceId: string; readonly runId: string; readonly at: string }): RunHistorySpineEvent[] {
  const base = { actorType: "runtime", connectorId: input.connectorId, connectorInstanceId: input.instanceId, occurredAt: input.at, runId: input.runId };
  return [
    { ...base, data: { trigger_kind: "scheduled" }, eventType: "run.started", status: "running" },
    { ...base, data: { records_emitted: 5 }, eventType: "run.completed", status: "succeeded" },
  ];
}
