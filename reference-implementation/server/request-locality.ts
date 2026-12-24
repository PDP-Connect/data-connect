// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isThisDeviceHost } from "./this-device-host.ts"

/**
 * Set by the console on a call it makes to the server on behalf of a request
 * that did not come from this device. Its presence, with any value, makes the
 * call not local. It can only take locality away: a client that sends it
 * itself only refuses its own request.
 */
export const FOR_REMOTE_REQUEST_HEADER = "x-pdpp-for-remote-request"

/**
 * Set by the console on every request it passes on: the chain of client
 * addresses it was given, as given. Read only by the sign-in limit, where it can
 * add a limit and never lift one.
 */
export const CLIENT_ADDRESSES_HEADER = "x-pdpp-client-addresses"

/** Where `evaluateReachabilityRequest` (reachability-contract.ts) hangs its answers on a request. */
export const REACHABILITY_REQUEST_CONTEXT = Symbol.for("pdpp.reachability.request-context")

/**
 * Whether the server may have been reachable from outside when this request arrived, so that no request was
 * proven to come from this device. False for a request that never passed through `evaluateReachabilityRequest`.
 */
export function requestArrivedWhileReachableFromOutside(req: unknown): boolean {
  const context = (req as { [REACHABILITY_REQUEST_CONTEXT]?: { readonly reachableFromOutside?: boolean } } | null)?.[
    REACHABILITY_REQUEST_CONTEXT
  ]
  return context?.reachableFromOutside === true
}

/** One request header by lower-case name, as one comma-joined string, or undefined when absent. */
export type RequestHeaderReader = (name: string) => string | undefined

/** Headers in which a proxy reports the client's address. */
export const CLIENT_ADDRESS_HEADERS = [
  "x-forwarded-for",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
] as const

function isThisDeviceAddress(value: string): boolean {
  const unquoted = value.trim().replace(/^"|"$/g, "")
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(unquoted)
  const withoutPort = bracketed ? `[${bracketed[1]}]` : (/^[^:]+:\d+$/.test(unquoted) ? (unquoted.split(":")[0] ?? "") : unquoted)
  return isThisDeviceHost(withoutPort)
}

/**
 * The host part of one Host-style value exactly as written: no case folding, no
 * trailing-dot removal, brackets kept. Null when the value is not one host with
 * an optional port. `isThisDeviceHost` then judges the literal.
 */
function literalHost(value: string): string | null {
  const match = /^(\[[^\]]*\]|[^:[\]]+)(?::\d+)?$/.exec(value.trim().replace(/^"|"$/g, ""))
  return match?.[1] ?? null
}

function namesThisDevice(value: string): boolean {
  const host = literalHost(value)
  return host !== null && isThisDeviceHost(host)
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

/** The Origin header names a page served by this device. `null` and every other origin do not. */
function isThisDeviceOrigin(origin: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  return (parsed.protocol === "http:" || parsed.protocol === "https:") && isThisDeviceHost(parsed.hostname)
}

/**
 * Whether a request's headers say it stays on this device. This is the header
 * half of the server's locality check (`isProvenLocalRequest`, which adds the
 * loopback peer). The console asks the same question of the request it serves
 * before it calls the server on that request's behalf.
 *
 * All of:
 * - no `x-pdpp-for-remote-request` marker;
 * - a Host header, and Host, X-Forwarded-Host and any Forwarded `host=` name
 *   this device, judged as written (see `literalHost`);
 * - no client address a proxy reports (X-Forwarded-For, Forwarded `for=`,
 *   X-Real-IP, CF-Connecting-IP, True-Client-IP) is anything but loopback;
 * - a browser did not send it for a page on another site: an Origin header, when
 *   present, names this device, and a write is not marked `Sec-Fetch-Site: cross-site`.
 */
export function requestHeadersStayOnThisDevice(header: RequestHeaderReader, method: string): boolean {
  if (header(FOR_REMOTE_REQUEST_HEADER) !== undefined) {
    return false
  }
  const host = header("host")
  if (host === undefined) {
    return false
  }
  for (const raw of [host, header("x-forwarded-host")]) {
    if (raw !== undefined && !raw.split(",").every(namesThisDevice)) {
      return false
    }
  }
  for (const name of CLIENT_ADDRESS_HEADERS) {
    const raw = header(name)
    if (raw !== undefined && !raw.split(",").every(isThisDeviceAddress)) {
      return false
    }
  }
  const forwarded = header("forwarded")
  if (forwarded !== undefined) {
    const clients = [...forwarded.matchAll(/for=([^;,]+)/gi)].map((match) => match[1] ?? "")
    if (clients.length === 0 || !clients.every(isThisDeviceAddress)) {
      return false
    }
    const hosts = [...forwarded.matchAll(/host=([^;,]+)/gi)].map((match) => match[1] ?? "")
    if (!hosts.every(namesThisDevice)) {
      return false
    }
  }
  const origin = header("origin")
  if (origin !== undefined && !isThisDeviceOrigin(origin)) {
    return false
  }
  if (!SAFE_METHODS.has(method.toUpperCase()) && header("sec-fetch-site")?.trim().toLowerCase() === "cross-site") {
    return false
  }
  return true
}
