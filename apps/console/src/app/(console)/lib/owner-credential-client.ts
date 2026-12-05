// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a request comes from the desktop app's own window. The desktop sets a cookie there and gives this
 * console the same value in `PDPP_OWNER_CREDENTIAL_REVEAL_PROOF`; the name dates from when the same proof
 * gated showing the made-up local secret, which the app no longer shows anywhere.
 */

import { timingSafeEqual } from "node:crypto"
import { cookies } from "next/headers"

const LOCAL_PROOF_COOKIE = "pdpp_desktop_window"
// The name an earlier desktop build set. A window opened before the update still carries it, so it is accepted until the app restarts.
const EARLIER_LOCAL_PROOF_COOKIE = "pdpp_owner_credential_reveal"

async function localProofCookie(): Promise<string | null> {
  const cookieStore = await cookies()
  return cookieStore.get(LOCAL_PROOF_COOKIE)?.value ?? cookieStore.get(EARLIER_LOCAL_PROOF_COOKIE)?.value ?? null
}

/**
 * True only when this request carries the proof the desktop set as a cookie
 * in its own webview: the cookie value must equal
 * `PDPP_OWNER_CREDENTIAL_REVEAL_PROOF`, which the desktop gives this console
 * process. A browser that reaches the console over remote access never
 * receives the cookie, and a value it makes up does not match. Without the
 * variable (any non-desktop host) nothing matches.
 */
export async function hasValidLocalOwnerCredentialRevealProofCookie(): Promise<boolean> {
  const expected = process.env.PDPP_OWNER_CREDENTIAL_REVEAL_PROOF ?? ""
  const presented = (await localProofCookie()) ?? ""
  if (!expected) return false
  const expectedBytes = Buffer.from(expected, "utf8")
  const presentedBytes = Buffer.from(presented, "utf8")
  return expectedBytes.length === presentedBytes.length && timingSafeEqual(expectedBytes, presentedBytes)
}
