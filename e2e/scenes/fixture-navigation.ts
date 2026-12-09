// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

type SetupDestination = { kind: "connection" | "run"; id: string }

/** Only the practice Console's first-sync or sign-in routes can finish a setup form step. */
export function setupFormDestination(url: string, baseUrl: string): SetupDestination | null {
  const destination = URL.parse(url)
  if (!destination || destination.origin !== new URL(baseUrl).origin) return null
  const connection = /^\/connect\/status\/([^/]+)\/?$/.exec(destination.pathname)
  const currentRun = /^\/sync-history\/([^/]+)\/stream\/?$/.exec(destination.pathname)
  const olderRun = /^\/syncs\/([^/]+)(?:\/stream)?\/?$/.exec(destination.pathname)
  const encodedId = connection?.[1] ?? currentRun?.[1] ?? olderRun?.[1]
  if (!encodedId) return null
  try {
    const id = decodeURIComponent(encodedId)
    return id && !/[/?#]/.test(id) ? { kind: connection ? "connection" : "run", id } : null
  } catch {
    return null
  }
}

/** Registration metadata only: the scripted grant requests a JSON result rather than visiting this address. */
export function sceneGrantReturnUri(target?: "web"): string {
  return target === "web" ? "https://scene-app.invalid/callback" : "http://127.0.0.1:9/callback"
}
