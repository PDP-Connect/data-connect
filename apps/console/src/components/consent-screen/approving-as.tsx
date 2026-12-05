// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { useEffect, useState } from "react";
import { Button } from "../../app/(console)/components/button.tsx";

const formId = "approval-not-you";

/**
 * "Approving as Maya · Not you?" under an approval's title, where several people share the install.
 * "Not you?" is a borderless button that submits the hidden form below: the server signs this browser
 * out, asks the sign-in service for its own account choice, and comes back to the app's own request as
 * whoever signs in. The hidden form sits outside the paragraph the line lives in, so it stays valid HTML.
 */
export function useNotYou(enabled: boolean) {
  const [csrfToken, setCsrfToken] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const request = new AbortController();
    fetch("/owner/provider", { cache: "no-store", credentials: "same-origin", signal: request.signal })
      .then(async (response) => (response.ok ? ((await response.json().catch(() => null)) as { csrfToken?: unknown } | null) : null))
      .then((body) => {
        if (typeof body?.csrfToken === "string" && body.csrfToken) setCsrfToken(body.csrfToken);
      })
      .catch(() => undefined);
    return () => request.abort();
  }, [enabled]);
  return csrfToken;
}

export function ApprovingAsLine({ name, ready }: { name: string; ready: boolean }) {
  return (
    <>
      Approving as <bdi>{name}</bdi> ·{" "}
      <Button disabled={!ready} form={formId} tone="link" type="submit">
        Not you?
      </Button>
    </>
  );
}

export function NotYouForm({ challenge, csrfToken }: { challenge: string; csrfToken: string | null }) {
  if (!csrfToken) return null;
  return (
    <form action="/owner/provider/switch" hidden id={formId} method="post">
      <input name="_csrf" type="hidden" value={csrfToken} />
      <input name="challenge" type="hidden" value={challenge} />
    </form>
  );
}
