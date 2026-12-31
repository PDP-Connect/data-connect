// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a running sync waits for the person, read from the run's own events.
 * The open request is chosen by the same rules as the sync page (the console's
 * `getCurrentRunAssistance`). It says that the run waits, for what kind of step
 * and since when. It never carries the question's text, which may hold a code
 * or an address.
 */

export interface RunPersonWait {
  /** The kind of step, for example `otp`, `credentials`, `manual_action` or `act_elsewhere`. */
  readonly kind: string;
  readonly since: string | null;
}

export interface RunWaitEvent {
  readonly data: unknown;
  readonly event_type: string;
  readonly interaction_id?: string | null;
  readonly occurred_at: string | null;
}

const REQUEST_OPENED = new Set(["run.assistance_requested", "run.interaction_required"]);
const REQUEST_CLOSED = new Set([
  "run.assistance_cancelled",
  "run.assistance_escalated",
  "run.assistance_resolved",
  "run.assistance_timed_out",
  "run.interaction_completed",
]);
export const RUN_WAIT_EVENT_TYPES: readonly string[] = [...REQUEST_OPENED, ...REQUEST_CLOSED];

/** The only form of a connector's own word that goes out. */
const SAFE_KIND = /^[a-z0-9_]{1,40}$/;

function dataOf(event: RunWaitEvent): Readonly<Record<string, unknown>> {
  return event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : {};
}

function requestId(event: RunWaitEvent): string | null {
  const data = dataOf(event);
  for (const id of [data.assistance_request_id, data.assistance_id, data.interaction_id, event.interaction_id]) {
    if (typeof id === "string" && id) return id;
  }
  return null;
}

/** `events` are one run's request lifecycle events, oldest first. */
export function openPersonWait(events: readonly RunWaitEvent[]): RunPersonWait | null {
  const closed = new Set<string>();
  let closedWithoutId = 0;
  for (const event of [...events].reverse()) {
    const id = requestId(event);
    if (REQUEST_CLOSED.has(event.event_type)) {
      if (id) closed.add(id);
      else if (event.event_type !== "run.interaction_completed") closedWithoutId += 1;
      continue;
    }
    if (!REQUEST_OPENED.has(event.event_type)) continue;
    if (!id || closed.has(id)) continue;
    if (event.event_type === "run.assistance_requested") {
      if (closedWithoutId > 0) {
        closedWithoutId -= 1;
        // The same question is stored a second time as an interaction: it is closed as well.
        closed.add(id);
        continue;
      }
      if (dataOf(event).owner_action === "none") {
        closed.add(id);
        continue;
      }
    }
    const { kind, owner_action: step } = dataOf(event);
    const word = [kind, step].find((value): value is string => typeof value === "string" && SAFE_KIND.test(value));
    return { kind: word ?? "other", since: event.occurred_at };
  }
  return null;
}
