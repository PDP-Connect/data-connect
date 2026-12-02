// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { normalizeDashboardReturnTo } from "../lib/return-to.ts";
import { buttonClass } from "./button.tsx";

/** What every page says when the owner's session has ended; one wording, one action. */
export const SIGNED_OUT_VERDICT = "You were signed out.";

export function signInHref(): string {
  const here = typeof window === "undefined" ? "/" : window.location.pathname;
  return `/owner/login?return_to=${encodeURIComponent(normalizeDashboardReturnTo(here))}`;
}

export function SignInAgainButton() {
  return (
    <a className={buttonClass({ tone: "filled" })} href={signInHref()}>
      Sign in again
    </a>
  );
}
