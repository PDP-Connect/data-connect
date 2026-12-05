// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Starting a service's setup from a preparation that may end at any moment (the person picks another way,
// leaves the page, the deadline passes). The host keeps one setup per service, and another tab or window may
// have started it. So a setup is the attempt's own only when the host says so: the attempt sends its own id
// with the request, and the host keeps that id with the setup it creates.
//
// The rules, each held by the model test in setup-attempt.test.ts over every order of events:
//  1. A setup is cancelled only when the host says this attempt created it (its attempt id is on the setup).
//  2. Whether the attempt is still wanted is read again after every wait: the request, the follow-up read of
//     the host's state, and the read that finds a setup whose reply was never read.
//  3. A setup the host confirmed is carried through the follow-up read, so every way of ending settles it.
//  4. While someone still looks at the way, the setup stays: "Try again" resumes it.

/** What the host sends back when asked to start a setup: `created` is false when it returned the service's existing one. */
export type SetupStarted = { created: boolean; entry?: { setup?: { operationId: string; attemptId?: string } | null } };

/** What `/state` says about each service's setup, as far as ownership goes. */
export type ServicesRead = { services?: { providerId: string; setup?: { operationId: string; attemptId?: string } | null }[] };

export type SetupAttemptDeps<Fresh> = {
  attemptId: string;
  providerId: string;
  /** Asks the host to start the setup, sending `attemptId`. Throws when no answer was read. */
  start: () => Promise<SetupStarted>;
  /** The follow-up read the page applies; null when it failed. Stops waiting when the attempt ends. */
  readFresh: () => Promise<Fresh | null>;
  /** Reads the host's setups on its own, not tied to the attempt: used to find a setup whose reply was never read. */
  readServices: () => Promise<ServicesRead | null>;
  /** The attempt is still wanted: nothing has replaced it, the card is on screen and nothing blocks it. */
  isCurrent: () => boolean;
  /** Someone is looking at this service's way right now, so its setup stays for "Try again". */
  looking: () => boolean;
  cancel: (operationId: string) => Promise<void>;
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
  let fresh: Fresh | null = null;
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
  let operationId: string | null;
  if (sent) {
    // The host answered: it created the setup only if its answer says so, and the setup is ours only if it carries our id.
    operationId = sent.created ? ownOperation(deps.attemptId, sent.entry?.setup) : null;
  } else {
    // The reply was never read: the host's own record says whether this attempt created a setup.
    const read = await deps.readServices().catch(() => null);
    operationId = ownOperation(deps.attemptId, read?.services?.find((entry) => entry.providerId === deps.providerId)?.setup);
    // The wait above may have ended with the person back on the way.
    if (deps.looking()) return;
  }
  if (operationId === null) return;
  await deps.cancel(operationId).catch(() => undefined);
}
