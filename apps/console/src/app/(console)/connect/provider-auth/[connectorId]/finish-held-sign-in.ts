// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { rethrowControlFlow } from "../../../lib/control-flow.ts";
import type { ProviderAuthClaimResponse } from "../../../lib/ref-client.ts";

export type HeldSignInOutcome =
  | { kind: "connected" }
  | { kind: "failed"; message: string }
  | { kind: "nothing_waiting" };

/**
 * A provider sign-in finishes in the browser the provider sends the person back to. On the desktop app that is the
 * system browser, which holds no session, so the server keeps the provider's answer for the session that started
 * the sign-in. This claims it for the signed-in person. With nothing waiting it changes nothing, so the page can
 * ask on every load.
 */
export async function finishHeldSignIn(
  connectorId: string,
  claim: (connectorId: string) => Promise<ProviderAuthClaimResponse>
): Promise<HeldSignInOutcome> {
  try {
    const answer = await claim(connectorId);
    return answer.claimed === false ? { kind: "nothing_waiting" } : { kind: "connected" };
  } catch (err) {
    // A sign-in redirect and the like are control flow, not a failed claim.
    rethrowControlFlow(err);
    return { kind: "failed", message: err instanceof Error ? err.message : "The sign-in could not be finished." };
  }
}
