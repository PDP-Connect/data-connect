// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Server-only client for the owner app-config route family
 * (`/v1/owner/app-config`, reference-implementation/server/routes/
 * owner-app-config.ts). Changes use the caller’s session and CSRF proof.
 */

import { cache } from "react"
import { returnedEarlyFeatures, type EarlyFeature, type EarlyFeatureFlags } from "./early-feature-flags.ts"
import { cookies } from "next/headers"
import { describeErrorText } from "./describe-error.ts"
import {
  getAsInternalUrl,
  getOwnerSessionCookieHeader,
  getOwnerToken,
  getRsInternalUrl,
  referenceFetch,
  ReferenceServerUnreachableError,
  ResourceServerHttpError,
} from "./owner-token.ts"
import { verifyDashboardSession } from "./verify-session.ts"

/** Mirrors AppConfig in src-tauri/src/commands/file_ops.rs and app-config-store.ts. */
export interface AppConfig {
  storageProvider: string | null
  serverMode: string | null
  selfHostedUrl: string | null
  startMinimized: boolean
  closeToTray: boolean
}

export interface AppConfigEnvelope {
  config: AppConfig
  revision: string
}

export type AppConfigPatch = {
  [K in keyof AppConfig]: { field: K; value: AppConfig[K] }
}[keyof AppConfig]

async function appConfigFetch(path: string, init: RequestInit = {}): Promise<unknown> {
  await verifyDashboardSession()
  const mutation = init.method === "POST"
  const token = mutation ? null : await getOwnerToken()
  const session = mutation ? await getOwnerSessionCookieHeader() : null
  let csrf = mutation ? (await cookies()).get("pdpp_owner_csrf")?.value : undefined
  if (session && !csrf) {
    const page = await referenceFetch(`${getAsInternalUrl()}/owner/login`, { cache: "no-store", headers: { Cookie: session } })
    csrf = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";", 1)[0]?.slice("pdpp_owner_csrf=".length)
  }
  let response: Response
  try {
    response = await referenceFetch(`${getRsInternalUrl()}${path}`, {
      cache: "no-store",
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(session && csrf ? { Cookie: `${session}; pdpp_owner_csrf=${csrf}`, "x-pdpp-csrf": csrf } : {}),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...init.headers,
      },
    })
  } catch (err) {
    // biome-ignore lint/style/useErrorCause: matches connector-install-client.ts precedent.
    throw new ReferenceServerUnreachableError(`Cannot reach resource server at ${getRsInternalUrl()}`, err)
  }
  if (!response.ok) {
    const body = await response.text()
    throw new ResourceServerHttpError(
      path,
      response.status,
      describeErrorText(body, `app config request failed (${response.status})`)
    )
  }
  return response.json()
}

function unwrapData(payload: unknown): unknown {
  return payload && typeof payload === "object" && "data" in payload
    ? (payload as { data: unknown }).data
    : payload
}

export async function getAppConfig(): Promise<AppConfig> {
  return (await getAppConfigEnvelope()).config
}

export async function getAppConfigEnvelope(): Promise<AppConfigEnvelope> {
  const payload = await appConfigFetch("/v1/owner/app-config") as { data: AppConfig; revision: string }
  return { config: unwrapData(payload) as AppConfig, revision: payload.revision }
}

export async function patchAppConfig(patch: AppConfigPatch, revision: string): Promise<AppConfigEnvelope> {
  const payload = await appConfigFetch("/v1/owner/app-config", {
    body: JSON.stringify(patch),
    headers: { "If-Match": revision },
    method: "POST",
  }) as { data: AppConfig; revision: string }
  return { config: unwrapData(payload) as AppConfig, revision: payload.revision }
}

const EARLY_FEATURES_PATH = "/v1/owner/early-features"

/** Reuse the authenticated no-store transport and share its answer per server render. */
export const readEarlyFeatures = cache(async (): Promise<EarlyFeatureFlags | null> => {
  try {
    return returnedEarlyFeatures(unwrapData(await appConfigFetch(EARLY_FEATURES_PATH)))
  } catch {
    return null
  }
})

export async function saveEarlyFeature(feature: EarlyFeature, enabled: boolean): Promise<EarlyFeatureFlags> {
  return returnedEarlyFeatures(unwrapData(await appConfigFetch(EARLY_FEATURES_PATH, {
    body: JSON.stringify({ feature, enabled }), method: "POST",
  })))
}
