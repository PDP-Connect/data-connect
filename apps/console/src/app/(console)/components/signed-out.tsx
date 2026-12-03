// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { normalizeDashboardReturnTo } from "../lib/return-to.ts";

/** What every page says when the owner's session has ended; one wording, one action. */
export const SIGNED_OUT_VERDICT = "You were signed out.";

export function signInHref(): string {
  const here = typeof window === "undefined" ? "/" : window.location.pathname;
  return `/owner/login?return_to=${encodeURIComponent(normalizeDashboardReturnTo(here))}`;
}

/** The one sign-in action. The page that shows it chooses the button look (its own filled class), so the budget of filled buttons stays the page's to count. */
export function SignInAgainLink({ className }: { className: string }) {
  return (
    <a className={className} href={signInHref()}>
      Sign in again
    </a>
  );
}
