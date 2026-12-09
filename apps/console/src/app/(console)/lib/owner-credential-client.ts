// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Server-only client for the owner credential-reveal route
 * (`/v1/owner/credential/reveal`, reference-implementation/server/routes/
 * owner-credential-reveal.ts). Forwards the signed-in session and CSRF proof.
 */

import { timingSafeEqual } from "node:crypto"
import { cookies } from "next/headers"
import { describeErrorText } from "./describe-error.ts"
import {
  getAsInternalUrl,
  getOwnerSessionCookieHeader,
  getRsInternalUrl,
  referenceFetch,
  ReferenceServerUnreachableError,
  ResourceServerHttpError,
} from "./owner-token.ts"
import { verifyDashboardSession } from "./verify-session.ts"

const LOCAL_REVEAL_PROOF_HEADER = "x-pdpp-local-owner-credential-reveal-proof"
const LOCAL_REVEAL_COOKIE = "pdpp_owner_credential_reveal"

export function ownerCredentialRevealHeadersForCookie(cookieValue: string | null | undefined): HeadersInit {
  const proof = cookieValue?.trim()
  return proof ? { [LOCAL_REVEAL_PROOF_HEADER]: proof } : {}
}

export async function ownerCredentialRevealProofCookie(): Promise<string | null> {
  const cookieStore = await cookies()
  return cookieStore.get(LOCAL_REVEAL_COOKIE)?.value ?? null
}

async function localRevealHeaders(): Promise<HeadersInit> {
  return ownerCredentialRevealHeadersForCookie(await ownerCredentialRevealProofCookie())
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
  const presented = (await ownerCredentialRevealProofCookie()) ?? ""
  if (!expected) return false
  const expectedBytes = Buffer.from(expected, "utf8")
  const presentedBytes = Buffer.from(presented, "utf8")
  return expectedBytes.length === presentedBytes.length && timingSafeEqual(expectedBytes, presentedBytes)
}

export async function revealOwnerCredential(): Promise<string> {
  await verifyDashboardSession()
  const session = await getOwnerSessionCookieHeader()
  let csrf = (await cookies()).get("pdpp_owner_csrf")?.value
  if (session && !csrf) {
    const page = await referenceFetch(`${getAsInternalUrl()}/owner/login`, { cache: "no-store", headers: { Cookie: session } })
    csrf = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";", 1)[0]?.slice("pdpp_owner_csrf=".length)
  }
  let response: Response
  try {
    response = await referenceFetch(`${getRsInternalUrl()}/v1/owner/credential/reveal`, {
      cache: "no-store",
      headers: { ...(session && csrf ? { Cookie: `${session}; pdpp_owner_csrf=${csrf}`, "x-pdpp-csrf": csrf } : {}), ...(await localRevealHeaders()) },
    })
  } catch (err) {
    // biome-ignore lint/style/useErrorCause: matches recovery-key-client.ts precedent.
    throw new ReferenceServerUnreachableError(`Cannot reach resource server at ${getRsInternalUrl()}`, err)
  }
  if (!response.ok) {
    const body = await response.text()
    throw new ResourceServerHttpError(
      "/v1/owner/credential/reveal",
      response.status,
      describeErrorText(body, `owner credential reveal failed (${response.status})`)
    )
  }
  const payload = (await response.json()) as { data?: { password?: unknown } }
  const password = payload.data?.password
  if (typeof password !== "string" || !password) {
    throw new Error("Owner credential reveal response did not include a password.")
  }
  return password
}
