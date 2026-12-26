// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";

import { unstable_rethrow } from "next/navigation";

import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import { redirectToOwnerLogin } from "../lib/login-redirect.ts";
import { getAsInternalUrl, referenceFetch, withOwnerSessionCookie } from "../lib/owner-token.ts";
import { isInvitedPerson } from "./invited-person.ts";

export interface OwnerSessionView {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt: number;
  ipAddress: string | null;
  current: boolean;
}

export interface OwnerBearerView {
  clientId?: string;
  internal?: true;
  ownPages?: true;
  id: string;
  label: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface OwnerSessionInventory {
  enabled: boolean;
  /** The server said, in so many words, that owner sign-in is off. A bare 404 (a proxy, a wrong URL) does not say it. */
  isAdmin: boolean;
  sessions: OwnerSessionView[];
  bearers: OwnerBearerView[];
}

export async function loadOwnerSessionInventory(returnTo = "/settings"): Promise<OwnerSessionInventory> {
  await requireDashboardAccess(returnTo);
  const asUrl = getAsInternalUrl();
  const response = await referenceFetch(
    `${asUrl}/owner/sessions`,
    await withOwnerSessionCookie({
      cache: "no-store",
      headers: { Accept: "application/json" },
      method: "GET",
    })
  );
  if (response.status === 404) {
    const body = await response.json().catch(() => null) as { error?: { code?: unknown }; isAdmin?: unknown } | null;
    if (body?.error?.code === "owner_sessions_disabled" && typeof body.isAdmin === "boolean") {
      return { enabled: false, isAdmin: body.isAdmin, sessions: [], bearers: [] };
    }
  }
  if (response.status === 401) {
    await redirectToOwnerLogin(returnTo);
  }
  if (!response.ok) {
    throw new Error(`Could not load owner sessions (${response.status}).`);
  }
  const body = (await response.json()) as {
    isAdmin?: unknown;
    sessions?: OwnerSessionView[];
    bearers?: OwnerBearerView[];
  };
  // The role is the server's one answer; an answer without it is a failed read, not "not an administrator".
  if (typeof body.isAdmin !== "boolean") {
    throw new Error("Could not load owner sessions (no role in the answer).");
  }
  return {
    enabled: true,
    isAdmin: body.isAdmin,
    sessions: Array.isArray(body.sessions) ? body.sessions : [],
    bearers: Array.isArray(body.bearers) ? body.bearers : [],
  };
}

/**
 * Whether this person may change the install for everyone, as updating a data source does: the same rule as the
 * admin pages (`isInvitedPerson`), for a control that hides rather than a page that is not there. A read that fails
 * answers no, so a member never sees a control they cannot use.
 */
export async function personMayChangeInstall(): Promise<boolean> {
  try {
    const inventory = await loadOwnerSessionInventory();
    return !isInvitedPerson(inventory);
  } catch (cause) {
    unstable_rethrow(cause);
    return false;
  }
}
