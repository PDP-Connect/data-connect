// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The headers a public reverse proxy supplies; no public network service is started. */
export function publicOriginHeaders(origin?: string): Record<string, string> {
  if (!origin) return {}
  const url = new URL(origin)
  return { "x-forwarded-host": url.host, "x-forwarded-proto": url.protocol.slice(0, -1) }
}
