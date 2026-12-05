// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";
import { cache } from "react";
import { getAsInternalUrl, withOwnerSessionCookie } from "./owner-token.ts";

export interface DashboardOwnerAccountScope {
  kind: "open" | "signed";
  preferencesScope: string;
  /** Who runs this server, when this person joined it by invitation; null for the person who runs it. */
  serverOwner: string | null;
}
const PREFERENCES_SCOPE_PATTERN = /^[A-Za-z0-9_-]+$/u;

/** Read the account scope for this request without making it an auth gate. */
export const readDashboardOwnerAccountScope = cache(async (): Promise<DashboardOwnerAccountScope | null> => {
  try {
    const response = await fetch(
      `${getAsInternalUrl()}/owner/sessions?view=account`,
      await withOwnerSessionCookie({
        cache: "no-store",
        headers: { Accept: "application/json" },
        method: "GET",
      })
    );
    if (!response.ok) {
      return null;
    }
    const account: unknown = await response.json();
    if (typeof account !== "object" || account === null) {
      return null;
    }
    const value = account as Record<string, unknown>;
    if (
      value.object !== "owner_account" ||
      typeof value.preferencesScope !== "string" ||
      !PREFERENCES_SCOPE_PATTERN.test(value.preferencesScope)
    ) {
      return null;
    }
    if (value.csrfToken === null && value.name === null) {
      return { preferencesScope: value.preferencesScope, kind: "open", serverOwner: null };
    }
    if (
      typeof value.csrfToken === "string" &&
      value.csrfToken.length > 0 &&
      typeof value.name === "string" &&
      value.name.trim().length > 0
    ) {
      const owner = typeof value.serverOwner === "string" && value.serverOwner.trim() ? value.serverOwner : null;
      return { preferencesScope: value.preferencesScope, kind: "signed", serverOwner: owner };
    }
    return null;
  } catch {
    return null;
  }
});
