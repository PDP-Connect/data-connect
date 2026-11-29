// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { DispatchEscalationHandler, HumanRequiredStateEscalationHandler } from "../scheduler-domain-types.ts";

/**
 * The single validity guard for an AUTOMATIC scheduler dispatch.
 *
 * A dispatch is valid while (a) the scheduler epoch it captured at its tick has
 * not been aborted by `stop()` and (b) the schedule's CURRENT durable `enabled`
 * flag is still true. Callers run it immediately before every automatic attempt
 * starts (first attempt and each retry, direct and managed, after any await
 * including lease acquisition) and before any side effect of the dispatch
 * (last-run stamp, needs-human, run record, escalation push). An invalid
 * dispatch is dropped: no run, no record, no retry.
 *
 * The enabled read is fail-closed: a store error drops the dispatch until the next tick.
 */
export async function automaticDispatchStillValid(
  signal: AbortSignal | undefined,
  readScheduleEnabled: ((connectorInstanceId: string) => Promise<boolean>) | undefined,
  connectorInstanceId: string
): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }
  if (readScheduleEnabled) {
    try {
      if (!(await readScheduleEnabled(connectorInstanceId))) {
        return false;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] failed to re-read schedule for ${connectorInstanceId}; dropping dispatch: ${message}`);
      return false;
    }
  }
  return !signal?.aborted;
}

/**
 * Binds the scheduler's escalation callback to the automatic dispatch that raises
 * each escalation. The caller passes that dispatch's own epoch signal; nothing
 * is read from the scheduler's current state. An escalation with no signal has
 * nothing to bind to, and one whose epoch was aborted is stale: both are dropped.
 * The handler gets a `shouldDeliver` that revalidates the dispatch (epoch signal
 * and schedule still enabled) for it to call right before its own side effect.
 */
export function bindDispatchEscalation(
  handler: HumanRequiredStateEscalationHandler,
  stillValid: (signal: AbortSignal | undefined, connectorInstanceId: string) => Promise<boolean>
): DispatchEscalationHandler {
  return (info, signal) => {
    if (!signal || signal.aborted) {
      return "dropped";
    }
    return handler({ ...info, shouldDeliver: () => stillValid(signal, info.connectorInstanceId) });
  };
}
