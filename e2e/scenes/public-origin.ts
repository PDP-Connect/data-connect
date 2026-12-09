// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { BrowserContext } from "playwright"

/** The headers a public reverse proxy supplies; no public network service is started. */
export function publicOriginHeaders(origin?: string): Record<string, string> {
  if (!origin) return {}
  const url = new URL(origin)
  return { "x-forwarded-host": url.host, "x-forwarded-proto": url.protocol.slice(0, -1) }
}

/** Match the browser’s server-action Origin to the public host simulated by the scene. */
export async function simulatePublicPostOrigin(context: BrowserContext, baseUrl: string, publicOrigin?: string) {
  if (!publicOrigin) return
  const localOrigin = new URL(baseUrl).origin
  const origin = new URL(publicOrigin).origin
  await context.route(url => url.origin === localOrigin, async route => {
    const request = route.request()
    if (request.method() !== "POST" || !request.headers()["next-action"]) return route.continue()
    const headers = await request.allHeaders()
    if (headers.origin !== localOrigin) return route.continue()
    // A scene's server can stop while a post is still on its way (the scene failed or ended). Playwright reports a
    // handler's error as an uncaught one, which would end the whole run: drop that request instead.
    const response = await route.fetch({ headers: { ...headers, origin }, maxRedirects: 0 }).catch(() => null)
    if (!response) return route.abort().catch(() => {})
    await route.fulfill({ response }).catch(() => {})
  })
}
