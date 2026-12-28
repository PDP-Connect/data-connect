"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import type { HeldSignInOutcome } from "../finish-held-sign-in.ts";
import { finishFromAppLink } from "./claim-link.ts";

/** Finishes a provider sign-in whose return the desktop app handed to this window (see `finishFromAppLink`). */
export function ClaimFromApp({ connectorId }: { connectorId: string }) {
  const router = useRouter();
  useEffect(() => {
    // The app opens this page with the secret in the address, or, when the page is already open, changes the address.
    const finish = () =>
      void finishFromAppLink(connectorId, window.location.hash, {
        clearAddress: () => window.history.replaceState(null, "", window.location.pathname + window.location.search),
        goTo: (path) => router.replace(path),
        returning: new URLSearchParams(window.location.search).has("returning"),
        post: async (id, secret) => {
          const response = await fetch(`/connect/provider-auth/${encodeURIComponent(id)}/claim`, {
            body: JSON.stringify({ secret }),
            headers: { "content-type": "application/json" },
            method: "POST",
          });
          return (await response.json()) as HeldSignInOutcome;
        },
      });
    finish();
    window.addEventListener("hashchange", finish);
    return () => window.removeEventListener("hashchange", finish);
  }, [connectorId, router]);
  return null;
}
