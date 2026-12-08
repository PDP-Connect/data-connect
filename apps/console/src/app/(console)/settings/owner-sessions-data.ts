// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";

import { notFound } from "next/navigation";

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
  isAdmin: boolean;
  sessions: OwnerSessionView[];
  bearers: OwnerBearerView[];
}

export async function loadOwnerSessionInventory(returnTo = "/settings"): Promise<OwnerSessionInventory> {
  await requireDashboardAccess(returnTo);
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
    return { enabled: false, isAdmin: false, sessions: [], bearers: [] };
  }
  if (response.status === 401) {
    await redirectToOwnerLogin(returnTo);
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

/** Management pages are not shown to people who do not run this server, just like People. */
export async function requireAdminConsolePage(returnTo: string): Promise<void> {
  if (!(await loadOwnerSessionInventory(returnTo)).isAdmin) notFound();
}
