// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only"

import { ownerPasswordOwnerSet } from "pdpp-reference-implementation/owner-password-owner-set"
import { requireDashboardAccess } from "../lib/dashboard-access.ts"
import { redirectToOwnerLogin } from "../lib/login-redirect.ts"
import { getAsInternalUrl, referenceFetch, withOwnerSessionCookie } from "../lib/owner-token.ts"

/** "provider": a person with no password of their own, who signs in only through the install's sign-in service. */
export type OwnerPasswordSource = "app" | "env" | "desktop" | "provider"

/**
 * The RI decides who manages the owner password (`credentialSource` in
 * reference-implementation/server/owner-auth.ts). The console asks it
 * rather than reading its own environment: in v0.7.59 the two disagreed and
 * the desktop showed the env-var message.
 */
export interface OwnerPasswordState {
  source: OwnerPasswordSource | null
  isAdmin: boolean
  /**
   * The RI's own decision (`credential_reveal_people_allowed` on GET /owner/password)
   * on whether the installer credential can be revealed. False once the
   * install has several people: each person then signs in with their own password.
   */
  credentialRevealPeopleAllowed: boolean
  /** Their own sign-in name; null for someone who joined through the sign-in service and has not chosen one. */
  signInName: string | null
}

/** One read of GET /owner/password: who manages the password, and whether reveal is offered. */
export async function loadOwnerPasswordState(): Promise<OwnerPasswordState> {
  await requireDashboardAccess("/settings")
  const response = await referenceFetch(
    `${getAsInternalUrl()}/owner/password`,
    await withOwnerSessionCookie({
      cache: "no-store",
      headers: { Accept: "application/json" },
    })
  )
  if (response.status === 401) await redirectToOwnerLogin("/settings")
  if (!response.ok) throw new Error(`Could not load owner password settings (${response.status}).`)
  const body = (await response.json()) as { source?: unknown; is_admin?: unknown; credential_reveal_people_allowed?: unknown; sign_in_name?: unknown }
  return {
    source:
      body.source === "app" || body.source === "env" || body.source === "desktop" || body.source === "provider" ? body.source : null,
    isAdmin: body.is_admin === true,
    credentialRevealPeopleAllowed: body.credential_reveal_people_allowed === true,
    signInName: typeof body.sign_in_name === "string" ? body.sign_in_name : null,
  }
}

export async function loadOwnerPasswordSource(): Promise<OwnerPasswordSource | null> {
  return (await loadOwnerPasswordState()).source
}

/**
 * Whether the owner has chosen a password. Only the managed desktop can be
 * in the "not yet" state: it starts with a generated credential until the
 * owner sets one through the native window. Everywhere else a password
 * already exists (environment, or a stored verifier).
 */
export async function loadOwnerPasswordSet(): Promise<boolean> {
  if (process.env.PDPP_MANAGED_DESKTOP_HOST !== "1") return true
  return await ownerPasswordOwnerSet(process.env.PDPP_DATA_DIR || "data")
}
