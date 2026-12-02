// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Server-only client for the owner recovery-kit export route. */

import { cookies } from "next/headers"
import { describeErrorText } from "./describe-error.ts"
import {
  getAsInternalUrl,
  getOwnerSessionCookieHeader,
  getRsInternalUrl,
  ReferenceServerUnreachableError,
  ResourceServerHttpError,
} from "./owner-token.ts"
import { verifyDashboardSession } from "./verify-session.ts"

export async function exportRecoveryKitCode(currentPassword: string): Promise<string> {
  await verifyDashboardSession()
  const session = await getOwnerSessionCookieHeader()
  // Refuse before any request: the typed password must not leave without an owner session.
  if (!session) throw new Error("Could not obtain a CSRF token for recovery kit export.")
  let csrf = (await cookies()).get("pdpp_owner_csrf")?.value
  if (!csrf) {
    const page = await fetch(`${getAsInternalUrl()}/owner/login`, {
      cache: "no-store", headers: { Cookie: session },
    })
    const cookie = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))
    csrf = cookie?.split(";", 1)[0]?.slice("pdpp_owner_csrf=".length)
    if (!csrf) throw new Error("Could not obtain a CSRF token for recovery kit export.")
  }
  let response: Response
  try {
    response = await fetch(`${getRsInternalUrl()}/v1/owner/recovery-kit/export`, {
      cache: "no-store",
      body: JSON.stringify({ currentPassword, _csrf: csrf }),
      headers: { "Content-Type": "application/json", Cookie: `${session}; pdpp_owner_csrf=${csrf}` },
      method: "POST",
    })
  } catch (err) {
    // biome-ignore lint/style/useErrorCause: matches the shared owner client.
    throw new ReferenceServerUnreachableError(`Cannot reach resource server at ${getRsInternalUrl()}`, err)
  }
  if (!response.ok) {
    const body = await response.text()
    throw new ResourceServerHttpError(
      "/v1/owner/recovery-kit/export",
      response.status,
      describeErrorText(body, `recovery kit export failed (${response.status})`)
    )
  }
  const payload = (await response.json()) as { data?: { code?: unknown } }
  const code = payload.data?.code
  if (typeof code !== "string" || !code) {
    throw new Error("Recovery kit export response did not include a code.")
  }
  return code
}
