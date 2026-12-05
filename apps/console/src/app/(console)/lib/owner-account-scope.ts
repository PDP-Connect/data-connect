// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";
import { getAsInternalUrl, withOwnerSessionCookie } from "./owner-token.ts";

export interface DashboardOwnerAccountScope {
  kind: "open" | "signed";
  preferencesScope: string;
}
const PREFERENCES_SCOPE_PATTERN = /^[A-Za-z0-9_-]+$/u;

/**
 * The owner-account answer for this request, exactly as the server sent it. The browser reads the same
 * endpoint and parses it with its own reader, so "who is signed in" has one definition.
 */
async function readOwnerAccountPayload(): Promise<unknown> {
  try {
    const response = await fetch(
      `${getAsInternalUrl()}/owner/sessions?view=account`,
      await withOwnerSessionCookie({
        cache: "no-store",
        headers: { Accept: "application/json" },
        method: "GET",
      })
    );
    return response.ok ? ((await response.json()) as unknown) : null;
  } catch {
    return null;
  }
}

function scopeFromPayload(account: unknown): DashboardOwnerAccountScope | null {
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
    return { preferencesScope: value.preferencesScope, kind: "open" };
  }
  if (
    typeof value.csrfToken === "string" &&
    value.csrfToken.length > 0 &&
    typeof value.name === "string" &&
    value.name.trim().length > 0
  ) {
    return { preferencesScope: value.preferencesScope, kind: "signed" };
  }
  return null;
}

/** Read the account scope for this request without making it an auth gate. */
export async function readDashboardOwnerAccountScope(): Promise<DashboardOwnerAccountScope | null> {
  return scopeFromPayload(await readOwnerAccountPayload());
}

/**
 * The scope and the account answer behind it, from one read. The page hands the answer to the browser
 * as its starting state, so a signed-in owner's page is drawn on the server instead of waiting on the
 * browser's own check. It is not an auth gate: a missing or unusable answer gives `payload: null`.
 */
export async function readDashboardOwnerAccount(): Promise<{
  payload: unknown;
  scope: DashboardOwnerAccountScope | null;
}> {
  const payload = await readOwnerAccountPayload();
  const scope = scopeFromPayload(payload);
  return { payload: scope ? payload : null, scope };
}
