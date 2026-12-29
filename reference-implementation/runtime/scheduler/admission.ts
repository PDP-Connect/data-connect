// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { scheduleIneligibilityReason, type AutomationRefreshPolicy } from "../run-automation-policy.ts";
import type { DispatchEscalationHandler, HumanRequiredStateEscalationHandler } from "../scheduler-domain-types.ts";

/**
 * What an automatic dispatch carries from the moment it is admitted: the
 * schedule it runs for and the generation that schedule had then.
 */
export interface DispatchTicket {
  readonly connectorInstanceId: string;
  readonly generation: string;
}

/** What admission reads of a schedule. */
interface AdmissionSchedule {
  readonly enabled: boolean;
  readonly generation: string;
  /** A generation change meant for this schedule has not reached the database (see `ScheduleRecord`). */
  readonly invalidationPending?: true;
}

/** The slice of the scheduler store that admission reads. */
export type ReadSchedule = (
  connectorInstanceId: string
) => Promise<AdmissionSchedule | null> | AdmissionSchedule | null;

/**
 * The one admission rule for an AUTOMATIC run: it may start only while its
 * schedule exists, is enabled, and still has the generation the dispatch was
 * admitted under. Every point that starts a connector child asks it
 * immediately before the start (direct launch, managed launch, and a managed
 * launch promoted from the browser-surface queue, including after a restart),
 * and so does every side effect of a dispatch that has not started (skip
 * record, cadence stamp, escalation). Manual runs never ask.
 *
 * The check is fail-closed: a store error refuses the run, and so does a
 * schedule whose invalidation has not landed yet (its stored generation still
 * belongs to work that was stopped). The next tick decides again.
 */
export async function admitAutomaticStart(
  readSchedule: ReadSchedule,
  ticket: DispatchTicket
): Promise<boolean> {
  try {
    const schedule = await readSchedule(ticket.connectorInstanceId);
    return (
      schedule?.enabled === true &&
      schedule.invalidationPending !== true &&
      schedule.generation === ticket.generation
    );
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

/** Check the current declaration even when a launch was prepared under an older one. */
export async function readEligibleScheduledManifest(
  read: (id: string) => Promise<Record<string, unknown> | null>,
  connectorId: string,
  ownerAssisted: boolean
): Promise<Record<string, unknown> | null> {
  try {
    const manifest = await read(connectorId);
    if (!manifest) return null;
    const caps = manifest.capabilities as { refresh_policy?: AutomationRefreshPolicy } | undefined;
    return scheduleIneligibilityReason(caps?.refresh_policy ?? null, ownerAssisted) === null ? manifest : null;
  } catch (err) {
    console.error(`[scheduler] cannot read the current policy for ${connectorId}; deferring this start`, err);
    return null;
  }
}
