// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only"

import { getAsInternalUrl, withOwnerSessionCookie } from "../lib/owner-token.ts"

/**
 * The signed-in person's own name, read from the same account answer the account menu reads: a string, null when
 * they have not chosen one, or undefined when it could not be read (the field is then not shown).
 */
export async function loadYourName(): Promise<string | null | undefined> {
  try {
    const response = await fetch(
      `${getAsInternalUrl()}/owner/sessions?view=account`,
      await withOwnerSessionCookie({ cache: "no-store", headers: { Accept: "application/json" } }),
    )
    if (!response.ok) return undefined
    const body = (await response.json()) as { object?: unknown; name?: unknown } | null
    if (body?.object !== "owner_account") return undefined
    return typeof body.name === "string" ? body.name : body.name === null ? null : undefined
  } catch {
    return undefined
  }
}
