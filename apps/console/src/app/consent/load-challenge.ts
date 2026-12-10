// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getAsInternalUrl, referenceFetch, withOwnerSessionCookie } from "@/app/(console)/lib/owner-token.ts";
import type { ConsentScreenModel } from "@/components/consent-screen/consent-screen-model.ts";

/**
 * The challenge's render model, read with the owner's session. The page draws it and the form action reads it
 * again, so a form is always checked against the kinds the AS offers now, not against what the browser sent.
 * Unknown, expired and already-consumed are one answer from the AS, and one answer here: `null`.
 */
export async function loadChallenge(challenge: string): Promise<ConsentScreenModel | null> {
  const response = await referenceFetch(
    `${getAsInternalUrl()}/oauth/authorize/consent-challenges/${encodeURIComponent(challenge)}`,
    {
      ...(await withOwnerSessionCookie({ headers: { accept: "application/json" } })),
      cache: "no-store",
    }
  );
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Consent challenge fetch failed (${response.status})`);
  }
  return (await response.json()) as ConsentScreenModel;
}
