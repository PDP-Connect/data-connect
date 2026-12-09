// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Server-only client for the owner recovery-kit export route. */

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

/** The server refused the export; `code` is its stable error code (never carries the password). */
export class RecoveryKitExportRefusedError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status: number, message: string) {
    super(message)
    this.name = "RecoveryKitExportRefusedError"
    this.code = code
    this.status = status
  }
}

function errorCodeOf(body: string): string | null {
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } }).error?.code
    return typeof code === "string" ? code : null
  } catch {
    return null
  }
}

/** The owner types the password again for every export; it is sent once and not kept. */
export async function exportRecoveryKitCode(password: string): Promise<string> {
  await verifyDashboardSession()
  const session = await getOwnerSessionCookieHeader()
  // Refuse before any request: the typed password must not leave without an owner session.
  if (!session) throw new Error("Could not obtain a CSRF token for recovery kit export.")
  let csrf = (await cookies()).get("pdpp_owner_csrf")?.value
  if (!csrf) {
    const page = await referenceFetch(`${getAsInternalUrl()}/owner/login`, {
      cache: "no-store", headers: { Cookie: session },
    })
    const cookie = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))
    csrf = cookie?.split(";", 1)[0]?.slice("pdpp_owner_csrf=".length)
    if (!csrf) throw new Error("Could not obtain a CSRF token for recovery kit export.")
  }
  let response: Response
  try {
    response = await referenceFetch(`${getRsInternalUrl()}/v1/owner/recovery-kit/export`, {
      cache: "no-store",
      body: JSON.stringify({ password, _csrf: csrf }),
      headers: { "Content-Type": "application/json", Cookie: `${session}; pdpp_owner_csrf=${csrf}` },
      method: "POST",
    })
  } catch (err) {
    // biome-ignore lint/style/useErrorCause: matches the shared owner client.
    throw new ReferenceServerUnreachableError(`Cannot reach resource server at ${getRsInternalUrl()}`, err)
  }
  if (!response.ok) {
    const body = await response.text()
    const code = errorCodeOf(body)
    if (code?.startsWith("owner_")) {
      throw new RecoveryKitExportRefusedError(
        code,
        response.status,
        describeErrorText(body, `recovery kit export refused (${response.status})`)
      )
    }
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
