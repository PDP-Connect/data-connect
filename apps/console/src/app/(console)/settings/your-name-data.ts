// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only"

import { getAsInternalUrl, withOwnerSessionCookie } from "../lib/owner-token.ts"

export interface YourName {
  /** The name people see, or null while the person has not chosen one. */
  name: string | null
  /** Where it came from: "typed" is their own, "provider" follows the sign-in service. */
  nameSource: string | null
  /** The sign-in service's latest name for them, and its configured label; null with no linked service name. */
  serviceName: string | null
  serviceLabel: string | null
}

/**
 * The signed-in person's own name and the service's name for them, from the server's own-name answer:
 * undefined when it could not be read (the field is then not shown).
 */
export async function loadYourName(): Promise<YourName | undefined> {
  try {
    const response = await fetch(
      `${getAsInternalUrl()}/owner/me/name`,
      await withOwnerSessionCookie({ cache: "no-store", headers: { Accept: "application/json" } }),
    )
    if (!response.ok) return undefined
    const body = (await response.json()) as {
      object?: unknown
      name?: unknown
      nameSource?: unknown
      serviceName?: unknown
      serviceLabel?: unknown
    } | null
    if (body?.object !== "own_name") return undefined
    const text = (value: unknown) => (typeof value === "string" ? value : value === null ? null : undefined)
    const name = text(body.name)
    const nameSource = text(body.nameSource)
    const serviceName = text(body.serviceName)
    const serviceLabel = text(body.serviceLabel)
    if (name === undefined || nameSource === undefined || serviceName === undefined || serviceLabel === undefined) {
      return undefined
    }
    return { name, nameSource, serviceName, serviceLabel }
  } catch {
    return undefined
  }
}
