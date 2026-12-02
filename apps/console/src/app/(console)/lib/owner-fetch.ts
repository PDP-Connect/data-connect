// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Client reads of the console's own API tell "you were signed out" apart from "could not reach the
 * server": a 401, or a response that was redirected to the sign-in page (fetch follows redirects
 * without navigating the document), is the first; every other failure stays the second.
 */
export class SignedOutError extends Error {
  readonly code = "owner_session_required";
  constructor() {
    super("signed out");
    this.name = "SignedOutError";
  }
}

export function isSignedOutResponse(response: Pick<Response, "status" | "redirected" | "url">): boolean {
  if (response.status === 401) return true;
  if (!response.redirected) return false;
  try {
    return new URL(response.url, "http://console.invalid").pathname.startsWith("/owner/login");
  } catch {
    return false;
  }
}

/** Throws `SignedOutError` for a signed-out answer, and `unavailable` (the caller's words) for any other failure. */
export function assertOwnerResponse(response: Response, unavailable: string): void {
  if (isSignedOutResponse(response)) throw new SignedOutError();
  if (!response.ok || response.redirected) throw new Error(unavailable);
}
