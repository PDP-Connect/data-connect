// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";

import { unstable_rethrow } from "next/navigation";

import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import { redirectToOwnerLogin } from "../lib/login-redirect.ts";
import { getAsInternalUrl, withOwnerSessionCookie } from "../lib/owner-token.ts";

export interface OwnerSessionView {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  ipAddress: string | null;
  current: boolean;
}

export interface OwnerBearerView {
  id: string;
  label: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface OwnerSessionInventory {
  enabled: boolean;
  /** The server said, in so many words, that owner sign-in is off. A bare 404 (a proxy, a wrong URL) does not say it. */
  signInOffConfirmed?: boolean;
  isAdmin: boolean;
  sessions: OwnerSessionView[];
  bearers: OwnerBearerView[];
}

export async function loadOwnerSessionInventory(): Promise<OwnerSessionInventory> {
  await requireDashboardAccess("/settings");
  const asUrl = getAsInternalUrl();
  const response = await fetch(
    `${asUrl}/owner/sessions`,
    await withOwnerSessionCookie({
      cache: "no-store",
      headers: { Accept: "application/json" },
      method: "GET",
    })
  );
  if (response.status === 404) {
    const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
    return {
      enabled: false,
      isAdmin: false,
      sessions: [],
      bearers: [],
      signInOffConfirmed: body?.error?.code === "owner_sessions_disabled",
    };
  }
  if (response.status === 401) {
    await redirectToOwnerLogin("/settings");
  }
  if (!response.ok) {
    throw new Error(`Could not load owner sessions (${response.status}).`);
  }
  const body = (await response.json()) as {
    isAdmin?: boolean;
    sessions?: OwnerSessionView[];
    bearers?: OwnerBearerView[];
  };
  return {
    enabled: true,
    isAdmin: body.isAdmin === true,
    sessions: Array.isArray(body.sessions) ? body.sessions : [],
    bearers: Array.isArray(body.bearers) ? body.bearers : [],
  };
}

/**
 * Whether this person may change the install for everyone, as updating a data source does: an admin, or the only
 * person of an install that said sign-in is off. A read that fails, or a 404 that does not say so, answers no, so a member never sees a control they
 * cannot use.
 */
export async function personMayChangeInstall(): Promise<boolean> {
  try {
    const inventory = await loadOwnerSessionInventory();
    return inventory.isAdmin || (!inventory.enabled && inventory.signInOffConfirmed === true);
  } catch (cause) {
    unstable_rethrow(cause);
    return false;
  }
}
