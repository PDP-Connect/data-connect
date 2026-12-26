// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ProviderAuthClaimResponse } from "../../../lib/ref-client.ts";

export type HeldSignInOutcome =
  | { kind: "connected" }
  | { kind: "failed"; message: string }
  | { kind: "nothing_waiting" }
  /** The provider's answer still waits and can finish, so the page says so and stays as it is. */
  | { kind: "waiting"; message: string };

/**
 * A provider sign-in finishes in the browser the provider sends the person back to. On the desktop app that is the
 * system browser, which holds no session, so the server keeps the provider's answer for the session that started
 * the sign-in. This claims it for the signed-in person. With nothing waiting it changes nothing, so the page can
 * ask on every load.
 */
export async function finishHeldSignIn(
  connectorId: string,
  deps: {
    claim: (connectorId: string, secret?: string) => Promise<ProviderAuthClaimResponse>;
    /** Lets a sign-in redirect and the like out as what they are, not as a failed claim. */
    rethrowControlFlow: (err: unknown) => void;
  },
  /** The one-time secret the desktop app was handed by its deep link; a return held for the app needs it. */
  secret?: string
): Promise<HeldSignInOutcome> {
  try {
    const answer = await deps.claim(connectorId, secret);
    if (answer.claimed === false) {
      if (answer.waiting && answer.message) {
        return { kind: "waiting", message: answer.message };
      }
      return answer.blocked && answer.message
        ? { kind: "failed", message: answer.message }
        : { kind: "nothing_waiting" };
    }
    return { kind: "connected" };
  } catch (err) {
    deps.rethrowControlFlow(err);
    return { kind: "failed", message: err instanceof Error ? err.message : "The sign-in could not be finished." };
  }
}
