// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { BrowserContext } from "playwright"

/** The headers a public reverse proxy supplies; no public network service is started. */
export function publicOriginHeaders(origin?: string): Record<string, string> {
  if (!origin) return {}
  const url = new URL(origin)
  return { "x-forwarded-host": url.host, "x-forwarded-proto": url.protocol.slice(0, -1) }
}

/** Whether a context's forwarded requests failed, and whether it is being closed on purpose. */
export type PublicOriginForwarding = { closing: boolean; failed: boolean }

/**
 * Match the browser's server-action Origin to the public host simulated by the scene.
 * Route callbacks run outside any caller's promise, so a failure is caught here: it
 * aborts only that page request and is recorded, unless the context is closing.
 */
export async function simulatePublicPostOrigin(
  context: BrowserContext,
  baseUrl: string,
  publicOrigin?: string,
  forwarding: PublicOriginForwarding = { closing: false, failed: false },
): Promise<PublicOriginForwarding> {
  if (!publicOrigin) return forwarding
  const localOrigin = new URL(baseUrl).origin
  const origin = new URL(publicOrigin).origin
  await context.route(url => url.origin === localOrigin, async route => {
    try {
      const request = route.request()
      if (request.method() !== "POST" || !request.headers()["next-action"]) {
        await route.continue()
        return
      }
      const headers = await request.allHeaders()
      if (headers.origin !== localOrigin) {
        await route.continue()
        return
      }
      const response = await route.fetch({ headers: { ...headers, origin }, maxRedirects: 0 })
      await route.fulfill({ response })
    } catch {
      if (forwarding.closing) return
      forwarding.failed = true
      // Reject the page's request, not the runner's independent route callback.
      // The context may already be gone by the time the abort reaches it.
      try { await route.abort() } catch { /* the route is already closed */ }
    }
  })
  return forwarding
}

/**
 * Scope public-origin routing to one capture, then close the context. A capture error
 * wins over a close error; a close error alone is reported.
 */
export async function withSceneBrowserContext(
  context: BrowserContext,
  baseUrl: string,
  publicOrigin: string | undefined,
  capture: () => Promise<void>,
): Promise<string | null> {
  const forwarding: PublicOriginForwarding = { closing: false, failed: false }
  let closeError: unknown = null
  try {
    await simulatePublicPostOrigin(context, baseUrl, publicOrigin, forwarding)
    await capture()
  } finally {
    forwarding.closing = true
    try {
      await context.close()
    } catch (error) {
      closeError = error
    }
  }
  // Reached only when the capture succeeded: a capture error has already propagated.
  if (closeError) throw closeError
  // Browser errors can include request headers. Report the stage, not their contents.
  return forwarding.failed ? "A public-origin scene request could not be forwarded to its practice server." : null
}
