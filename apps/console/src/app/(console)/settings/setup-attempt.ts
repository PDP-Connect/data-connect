// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Starting a service's setup from a preparation that may end at any moment (the person picks another way,
// leaves the page, the deadline passes). The host keeps one setup per service, and another tab or window may
// have started it. So a setup is the attempt's own only when the host says so: the attempt sends its own id
// with the request, and the host keeps that id with the setup it creates.
//
// The rules, each held by the model test in setup-attempt.test.ts over every order of events:
//  1. A setup is cancelled only when the host says this attempt created it (its attempt id is on the setup).
//  2. Whether the attempt is still wanted is read again after every wait: the request and the follow-up read of
//     the host's state.
//  3. A setup the host confirmed is carried through the follow-up read, so every way of ending settles it.
//  4. While someone still looks at the way, the setup stays: "Try again" resumes it.
//  5. When the reply was never read, the attempt tells the host to abandon its id. The host records the id, so a
//     request still on its way reserves nothing, and cancels the setup this attempt already reserved. The attempt
//     does not look at the host's state first: an empty answer would not mean the request will never arrive.
//     The same abandon settles a setup the reply showed this attempt created: one way, one acknowledgement.
//  6. The abandon stays pending until the host acknowledges it: it is kept in the tab's storage, retried with
//     bounded backoff, retried again after a reload, and shown as unresolved with a retry when it cannot be confirmed.

/** What the host sends back when asked to start a setup: `created` is false when it returned the service's existing one. */
export type SetupStarted = { created: boolean; entry?: { setup?: { operationId: string; attemptId?: string } | null } };

/** An attempt this tab gave up on, whose abandon the host has not yet acknowledged. */
export type PendingAbandon = { providerId: string; attemptId: string };
/** Kept by the tab so that a reload retries what it could not confirm. */
export type PendingAbandons = { list: () => PendingAbandon[]; add: (entry: PendingAbandon) => void; remove: (attemptId: string) => void };
export type AbandonDeps = {
  /** Tells the host to abandon the attempt; throws unless the host acknowledged. */
  send: (entry: PendingAbandon) => Promise<void>;
  pending: PendingAbandons;
  wait: (ms: number) => Promise<void>;
};

/** Waits between tries of an abandon the host did not acknowledge: four tries over about five seconds. */
export const ABANDON_BACKOFF_MS = [300, 1200, 4000];

/** Sends the abandon until the host acknowledges it, then forgets it. False when every try failed: it stays pending. */
export async function confirmAbandon(deps: AbandonDeps, entry: PendingAbandon): Promise<boolean> {
  for (let tried = 0; ; tried += 1) {
    try {
      await deps.send(entry);
      deps.pending.remove(entry.attemptId);
      return true;
    } catch {
      if (tried >= ABANDON_BACKOFF_MS.length) return false;
      await deps.wait(ABANDON_BACKOFF_MS[tried]!);
    }
  }
}

export type SetupAttemptDeps<Fresh> = {
  attemptId: string;
  providerId: string;
  /** Asks the host to start the setup, sending `attemptId`. Throws when no answer was read. */
  start: () => Promise<SetupStarted>;
  /** The follow-up read the page applies; null when it failed. Stops waiting when the attempt ends. */
  readFresh: () => Promise<Fresh | null>;
  /**
   * Tells the host this attempt is over: a request with its id that has not been reserved never will be, and a
   * setup it reserved is cancelled. Used when the reply was never read, and when it showed a setup this attempt made.
   */
  abandon: AbandonDeps & {
    /** The host could not be reached to confirm it: the page says so and offers a retry. */
    unresolved: () => void;
  };
  /** The attempt is still wanted: nothing has replaced it, the card is on screen and nothing blocks it. */
  isCurrent: () => boolean;
  /** Someone is looking at this service's way right now, so its setup stays for "Try again". */
  looking: () => boolean;
};

export type SetupAttemptResult<Fresh> =
  | { stopped: true }
  | {
      stopped: false;
      /** True when the request got no usable answer; `failure` is what went wrong. The host may still have created the setup. */
      failed: boolean;
      failure: unknown;
      fresh: Fresh | null;
      /**
       * For an attempt that ends after this returned but before its result reached the person (the way changed, the
       * card went away): settles the setup like any other ending. Does nothing while someone looks at the way.
       */
      abandon: () => Promise<void>;
    };

/** The id of a setup the host says this attempt created, or null. */
export function ownOperation(attemptId: string, setup: { operationId: string; attemptId?: string } | null | undefined): string | null {
  return setup && setup.attemptId === attemptId ? setup.operationId : null;
}

/**
 * Starts the setup and reads the follow-up. Returns `stopped` when the attempt ended on the way, after
 * cancelling the setup it created if nobody is looking at the way. A request that failed while the attempt is
 * still wanted comes back as `failed`, so the page shows it and can still settle what the host may have created.
 */
export async function startSetup<Fresh>(deps: SetupAttemptDeps<Fresh>): Promise<SetupAttemptResult<Fresh>> {
  // Wanted at all? An attempt that ended before it asked the host starts nothing.
  if (!deps.isCurrent()) return { stopped: true };
  let sent: SetupStarted | null = null;
  let failure: unknown = null;
  let failed = false;
  try {
    sent = await deps.start();
  } catch (thrown) {
    failed = true;
    failure = thrown;
  }
  if (!deps.isCurrent()) {
    await settle(deps, sent);
    return { stopped: true };
  }
  const abandon = () => settle(deps, sent);
  if (failed) return { stopped: false, failed, failure, fresh: null, abandon };
  let fresh: Fresh | null;
  try {
    fresh = await deps.readFresh();
  } catch {
    fresh = null;
  }
  if (!deps.isCurrent()) {
    await settle(deps, sent);
    return { stopped: true };
  }
  return { stopped: false, failed, failure, fresh, abandon };
}

/** The attempt ended with its request possibly received by the host. */
async function settle(deps: SetupAttemptDeps<unknown>, sent: SetupStarted | null): Promise<void> {
  if (deps.looking()) return;
  // Reply never read: the host may hold the request, not yet reserved, or may have reserved it. Reply read: the host
  // created a setup only if its answer says so, and it is ours only if it carries our id. Either way the one way to
  // settle is the acknowledged abandon, which the host answers by cancelling the setup this attempt owns, if any.
  const ownSetup = sent?.created ? ownOperation(deps.attemptId, sent.entry?.setup) : null;
  if (sent && ownSetup === null) return;
  const entry = { providerId: deps.providerId, attemptId: deps.attemptId };
  deps.abandon.pending.add(entry);
  if (!(await confirmAbandon(deps.abandon, entry))) deps.abandon.unresolved();
}
