// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { HeldSignInOutcome } from "../finish-held-sign-in.ts";

/** The shape of the secret the server mints for a held return (`pcs_` and URL-safe characters). */
const SECRET_RE = /^pcs_[A-Za-z0-9_-]{16,128}$/;

/**
 * The secret the desktop app put in the address after `#claim=`, or null. A fragment never reaches a server, a
 * log or a referrer, which is why the app hands the secret over there.
 */
export function readClaimFragment(hash: string): string | null {
  const value = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash).get("claim");
  return value && SECRET_RE.test(value) ? value : null;
}

export function isClaimSecret(value: unknown): value is string {
  return typeof value === "string" && SECRET_RE.test(value);
}

/** The provider's page; `returning` keeps saying that a removed source comes back with its own settings. */
export function providerAuthPath(connectorId: string, query: { error?: string; returning?: boolean } = {}): string {
  const params = new URLSearchParams({ ...(query.error ? { error: query.error } : {}), ...(query.returning ? { returning: "1" } : {}) }).toString();
  return `/connect/provider-auth/${encodeURIComponent(connectorId)}${params ? `?${params}` : ""}`;
}

export interface ClaimLinkDeps {
  /** Removes the secret from the address and the window's history, before anything else happens. */
  clearAddress: () => void;
  goTo: (path: string) => void;
  post: (connectorId: string, secret: string) => Promise<HeldSignInOutcome>;
  returning?: boolean;
}

/**
 * The app opened this page with the secret from a provider return that waits for this window. The secret leaves the
 * address first, then goes to the server with this window's session, and the page shows how it went.
 */
export async function finishFromAppLink(connectorId: string, hash: string, deps: ClaimLinkDeps): Promise<void> {
  const secret = readClaimFragment(hash);
  if (!secret) {
    return;
  }
  deps.clearAddress();
  const { returning = false } = deps;
  let outcome: HeldSignInOutcome;
  try {
    outcome = await deps.post(connectorId, secret);
  } catch {
    outcome = { kind: "failed", message: "The sign-in could not be finished. Start connecting again." };
  }
  if (outcome.kind === "connected") {
    deps.goTo("/sources");
  } else if (outcome.kind === "failed") {
    deps.goTo(providerAuthPath(connectorId, { error: outcome.message, returning }));
  } else {
    deps.goTo(providerAuthPath(connectorId, { error: "That sign-in has expired. Start connecting again.", returning }));
  }
}
