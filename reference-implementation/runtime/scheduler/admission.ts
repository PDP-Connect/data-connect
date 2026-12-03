// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { DispatchEscalationHandler, HumanRequiredStateEscalationHandler } from "../scheduler-domain-types.ts";

/**
 * What an automatic dispatch carries from the moment it is admitted: the
 * schedule it runs for and the generation that schedule had then.
 */
export interface DispatchTicket {
  readonly connectorInstanceId: string;
  readonly generation: string;
}

/** The slice of the scheduler store that admission reads. */
export type ReadSchedule = (
  connectorInstanceId: string
) => Promise<{ readonly enabled: boolean; readonly generation: string } | null> | { readonly enabled: boolean; readonly generation: string } | null;

/**
 * The one admission rule for an AUTOMATIC run: it may start only while its
 * schedule exists, is enabled, and still has the generation the dispatch was
 * admitted under. Every point that starts a connector child asks it
 * immediately before the start (direct launch, managed launch, and a managed
 * launch promoted from the browser-surface queue, including after a restart),
 * and so does every side effect of a dispatch that has not started (skip
 * record, cadence stamp, escalation). Manual runs never ask.
 *
 * The check is fail-closed: a store error refuses the run, and the next tick
 * decides again.
 */
export async function admitAutomaticStart(
  readSchedule: ReadSchedule,
  ticket: DispatchTicket
): Promise<boolean> {
  try {
    const schedule = await readSchedule(ticket.connectorInstanceId);
    return schedule?.enabled === true && schedule.generation === ticket.generation;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[scheduler] failed to read schedule ${ticket.connectorInstanceId}; refusing automatic start: ${message}`
    );
    return false;
  }
}

/**
 * Binds the scheduler's escalation callback to the dispatch that raises it.
 * An escalation with no ticket has nothing to bind to and is dropped. The
 * handler gets a `shouldDeliver` that revalidates the dispatch, for it to call
 * right before its own side effect.
 */
export function bindDispatchEscalation(
  handler: HumanRequiredStateEscalationHandler,
  stillValid: (ticket: DispatchTicket) => Promise<boolean>
): DispatchEscalationHandler {
  return (info, ticket) => {
    if (!ticket) {
      return "dropped";
    }
    return handler({ ...info, shouldDeliver: () => stillValid(ticket) });
  };
}
