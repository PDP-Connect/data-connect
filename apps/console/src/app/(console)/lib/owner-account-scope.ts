// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";
<<<<<<< HEAD
import { cache } from "react";
=======
import { cookies } from "next/headers";
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
import { getAsInternalUrl, withOwnerSessionCookie } from "./owner-token.ts";

export interface DashboardOwnerAccountScope {
  kind: "open" | "signed";
  preferencesScope: string;
  /** Who runs this server, when this person joined it by invitation; null for the person who runs it. */
  serverOwner: string | null;
}
const PREFERENCES_SCOPE_PATTERN = /^[A-Za-z0-9_-]+$/u;

<<<<<<< HEAD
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
=======
/**
 * The owner-account answer for this request, exactly as the server sent it. The browser reads the same
 * endpoint and parses it with its own reader, so "who is signed in" has one definition.
 *
 * The answer carries the page's CSRF token, which is a cookie the server mints when none is sent. This read
 * forwards the browser's own CSRF cookie so the token it gets back is the one the browser holds; the
 * browser's later check compares tokens, and a freshly minted one here would read as a different session.
 * Without the cookie, a signed-in answer still names the scope but is not handed to the browser as its
 * starting state (`browserHoldsToken: false`): it holds a token the browser does not have.
 */
async function readOwnerAccountPayload(): Promise<{ answer: unknown; browserHoldsToken: boolean }> {
  try {
    const csrf = (await cookies()).get("pdpp_owner_csrf")?.value;
    const init = await withOwnerSessionCookie({
      cache: "no-store",
      headers: { Accept: "application/json" },
      method: "GET",
    });
    const headers = new Headers(init.headers);
    if (csrf) headers.set("cookie", `${headers.get("cookie") ?? ""}; pdpp_owner_csrf=${csrf}`.replace(/^; /u, ""));
    const response = await fetch(`${getAsInternalUrl()}/owner/sessions?view=account`, { ...init, headers });
    if (!response.ok) return { answer: null, browserHoldsToken: false };
    const answer = (await response.json()) as unknown;
    const token = (answer as { csrfToken?: unknown } | null)?.csrfToken;
    return { answer, browserHoldsToken: typeof token !== "string" || token === csrf };
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
  } catch {
    return { answer: null, browserHoldsToken: false };
  }
<<<<<<< HEAD
});
=======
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
  return scopeFromPayload((await readOwnerAccountPayload()).answer);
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
  const { answer, browserHoldsToken } = await readOwnerAccountPayload();
  const scope = scopeFromPayload(answer);
  return { payload: scope && browserHoldsToken ? answer : null, scope };
}
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
