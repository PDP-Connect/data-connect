// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { BrowserContext } from "playwright"

/** The headers a public reverse proxy supplies; no public network service is started. */
export function publicOriginHeaders(origin?: string): Record<string, string> {
  if (!origin) return {}
  const url = new URL(origin)
  return { "x-forwarded-host": url.host, "x-forwarded-proto": url.protocol.slice(0, -1) }
}

/**
 * Scope public-origin routing to one capture. Route callbacks run outside the
 * capture promise, so catch their failures here, including during teardown.
 */
export async function withSceneBrowserContext(
  context: BrowserContext,
  baseUrl: string,
  publicOrigin: string | undefined,
  capture: () => Promise<void>,
): Promise<string | null> {
  let closing = false
  let captureFailed = false
  let forwardingFailed = false
  try {
    if (publicOrigin) {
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
          if (closing) return
          forwardingFailed = true
          // Reject the page's request, not the runner's independent route callback.
          // The context may already be gone by the time the abort reaches it.
          try { await route.abort() } catch { /* the route is already closed */ }
        }
      })
    }
    await capture()
  } catch (error) {
    captureFailed = true
    throw error
  } finally {
    closing = true
    try {
      await context.close()
    } catch (error) {
      if (!captureFailed) throw error
    }
  }
  // Browser errors can include request headers. Report the stage, not their contents.
  return forwardingFailed ? "A public-origin scene request could not be forwarded to its practice server." : null
}
