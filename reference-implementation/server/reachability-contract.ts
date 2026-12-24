// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Provider-neutral reachability contract for the reference server.
 *
 * The parser is pure. Startup reads the environment and passes the snapshot
 * here; request policy then uses the parsed values without reading process.env.
 * This keeps the security boundary small enough to test without listeners.
 */

import { BlockList, isIP } from "node:net"
import { REACHABILITY_REQUEST_CONTEXT, requestHeadersStayOnThisDevice } from "./request-locality.ts"
import { isThisDeviceHost } from "./this-device-host.ts"

export const DEFAULT_BIND_HOST = "127.0.0.1"

const FORWARDED_HEADER_RE = /^x-forwarded-/i
const HOST_SEPARATOR_RE = /[\s,]/
const HOST_PATTERN_RE = /^(\*\.)?([^:]+)(?::(\d+))?$/
const TRAILING_DOT_RE = /\.+$/

export interface ReachabilityEnv {
  readonly PDPP_BIND_HOST?: string | undefined
  readonly PDPP_REFERENCE_ORIGIN?: string | undefined
  readonly PDPP_TRUSTED_HOSTS?: string | undefined
  readonly PDPP_TRUSTED_PROXIES?: string | undefined
  readonly [name: string]: string | undefined
}

export interface ReachabilityContractOverrides {
  readonly bindHost?: string | null | undefined
  readonly referenceOrigin?: string | null | undefined
  readonly trustedHosts?: string | null | undefined
  readonly trustedProxies?: string | null | undefined
}

export interface ReachabilityContract {
  readonly bindHost: string
  readonly referenceOrigin: string | null
  readonly trustedHosts: readonly TrustedHostPattern[]
  readonly trustedProxies: readonly TrustedProxy[]
  readonly implicitLoopbackProxy?: boolean
}

export interface ReachabilityRequest {
  headers?: Readonly<Record<string, string | string[] | undefined>>
  get?: (name: string) => string | undefined
  method?: string
  path?: string
  protocol?: string
  raw?: {
    readonly socket?: { readonly remoteAddress?: string }
    readonly url?: string
  }
  socket?: { readonly remoteAddress?: string }
  connection?: { readonly remoteAddress?: string }
}

export interface ReachabilityResponseDecision {
  readonly code: "invalid_host" | "invalid_origin"
  readonly message: string
  readonly status: 400 | 403
}

export interface ReachabilityRequestContext {
  readonly hosted: boolean
  readonly referenceOrigin: string | null
  /**
   * The published origin of a route this server holds, when this request
   * arrived for it and no reference origin is configured. Null otherwise.
   */
  readonly publishedOrigin: string | null
  /**
   * Whether the request is proven to come from this device (see
   * `isProvenLocalRequest`), judged on the headers as they arrived, before
   * untrusted forwarding headers are dropped. Absent on a request that never
   * passed through `evaluateReachabilityRequest`.
   */
  readonly provenLocal?: boolean
  /**
   * Whether the server may have been reachable from outside when this request
   * arrived, so that no request was proven local (see `isProvenLocalRequest`).
   * Absent on a request that never passed through `evaluateReachabilityRequest`.
   */
  readonly reachableFromOutside?: boolean
  /** Whether the browser is on https (see `browserIsOnHttps`), so its cookies can be `Secure`. */
  readonly browserOnHttps?: boolean
}

export { REACHABILITY_REQUEST_CONTEXT }

export type ReachabilityRequestWithContext = ReachabilityRequest & {
  [REACHABILITY_REQUEST_CONTEXT]?: ReachabilityRequestContext
}

interface TrustedHostPattern {
  readonly hostname: string
  readonly port: string | null
  readonly wildcard: boolean
}

export interface TrustedProxy {
  readonly address: string
  readonly prefixLength: number
  readonly type: "ipv4" | "ipv6"
}

interface ParsedHost {
  readonly hostname: string
  readonly port: string | null
}

export class ReachabilityContractError extends Error {
  readonly field: string

  constructor(field: string, message: string) {
    super(`${field}: ${message}`)
    this.name = "ReachabilityContractError"
    this.field = field
  }
}

function readOverride(
  override: string | null | undefined,
  envValue: string | undefined,
  defaultValue: string | null
): string | null {
  if (override !== undefined) {
    const value = override?.trim() ?? ""
    return value || null
  }
  const value = envValue?.trim() ?? ""
  return value || defaultValue
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(TRAILING_DOT_RE, "")
}

function stripBrackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]")
    ? value.slice(1, -1)
    : value
}

export { isThisDeviceHost }

export function isLoopbackBindHost(host: string | null | undefined): boolean {
  if (typeof host !== "string") {
    return true
  }
  return isThisDeviceHost(host)
}

export function selfCallUrlHostForBindHost(bindHost: string): string {
  const host = stripBrackets(bindHost.trim())
  if (host === "0.0.0.0") {
    return "127.0.0.1"
  }
  if (host === "::") {
    return "[::1]"
  }
  return isIP(host) === 6 ? `[${host}]` : host
}

export function defaultAsPublicUrl(bindHost: string, port: number): string {
  const host = isLoopbackBindHost(bindHost) ? selfCallUrlHostForBindHost(bindHost) : "localhost"
  return `http://${host}:${port}`
}

function isLoopbackRemoteAddress(address: string | undefined): boolean {
  return address !== undefined && isThisDeviceHost(address)
}

/** The origin host names this device. A `.local` or `0.0.0.0` host is reachable from the network, so it is not this device. */
export function isLoopbackOriginHost(hostname: string): boolean {
  return isThisDeviceHost(hostname)
}

export function isNonLoopbackBindHost(host: string): boolean {
  return !isLoopbackBindHost(host)
}

function parseOrigin(rawValue: string | null): string | null {
  if (!rawValue) {
    return null
  }
  let origin: URL
  try {
    origin = new URL(rawValue)
  } catch {
    throw new ReachabilityContractError(
      "PDPP_REFERENCE_ORIGIN",
      "must be an absolute http(s) origin such as https://vault.example.com"
    )
  }
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    !origin.hostname ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new ReachabilityContractError(
      "PDPP_REFERENCE_ORIGIN",
      "must contain only an absolute http(s) scheme, host, and optional port; paths, queries, and fragments are not allowed"
    )
  }
  return origin.origin
}

function parseHostPattern(rawValue: string): TrustedHostPattern {
  const value = rawValue.trim().toLowerCase()
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(value)
  if (bracketed && isIP(bracketed[1] ?? "") === 6) {
    return {
      hostname: normalizeHostname(bracketed[1] ?? ""),
      port: bracketed[2] ?? null,
      wildcard: false,
    }
  }
  if (isIP(value) === 6) {
    return { hostname: normalizeHostname(value), port: null, wildcard: false }
  }
  const match = HOST_PATTERN_RE.exec(value)
  if (!match || HOST_SEPARATOR_RE.test(value) || value.includes("/")) {
    throw new ReachabilityContractError(
      "PDPP_TRUSTED_HOSTS",
      `contains malformed host '${rawValue}'. Use comma-separated hostnames or *.example.com wildcards`
    )
  }
  const hostname = normalizeHostname(match[2] ?? "")
  if (!hostname || hostname.startsWith(".") || hostname.endsWith(".")) {
    throw new ReachabilityContractError(
      "PDPP_TRUSTED_HOSTS",
      `contains malformed host '${rawValue}'`
    )
  }
  return { hostname, port: match[3] ?? null, wildcard: Boolean(match[1]) }
}

function parseTrustedHosts(
  rawValue: string | null
): readonly TrustedHostPattern[] {
  if (!rawValue) {
    return []
  }
  return rawValue
    .split(",")
    .filter(entry => entry.trim())
    .map(parseHostPattern)
}

function parseTrustedProxy(rawValue: string): TrustedProxy {
  const value = rawValue.trim()
  try {
    const parts = value.split("/")
    if (parts.length > 2) {
      throw new Error("invalid proxy")
    }
    const [address, prefix] = parts
    const normalizedAddress = address ?? ""
    const version = isIP(normalizedAddress)
    if (
      version === 0 ||
      (value.includes("/") && (!prefix || !/^\d+$/.test(prefix)))
    ) {
      throw new Error("invalid proxy")
    }
    const prefixLength =
      prefix === undefined ? (version === 4 ? 32 : 128) : Number(prefix)
    if (prefixLength < 0 || prefixLength > (version === 4 ? 32 : 128)) {
      throw new Error("invalid prefix")
    }
    return {
      address: normalizedAddress,
      prefixLength,
      type: version === 4 ? "ipv4" : "ipv6",
    }
  } catch {
    throw new ReachabilityContractError(
      "PDPP_TRUSTED_PROXIES",
      `contains malformed IP or CIDR '${rawValue}'. Use comma-separated IP addresses or CIDRs`
    )
  }
}

export function parseTrustedProxies(rawValue: string | null): readonly TrustedProxy[] {
  if (!rawValue) {
    return []
  }
  return rawValue
    .split(",")
    .filter(entry => entry.trim())
    .map(parseTrustedProxy)
}

function parseBindHost(rawValue: string | null): string {
  if (!rawValue) {
    return DEFAULT_BIND_HOST
  }
  const normalized = stripBrackets(rawValue.trim())
  if (isIP(normalized) === 0) {
    throw new ReachabilityContractError(
      "PDPP_BIND_HOST",
      "must be an IP literal such as 127.0.0.1 or ::1"
    )
  }
  return normalized
}

export function parseReachabilityContract({
  env = process.env,
  bindHost,
  referenceOrigin,
  trustedHosts,
  trustedProxies,
}: ReachabilityContractOverrides & {
  readonly env?: ReachabilityEnv
} = {}): ReachabilityContract {
  const originValue = readOverride(
    referenceOrigin,
    env.PDPP_REFERENCE_ORIGIN,
    null
  )
  const trustedHostsValue = readOverride(
    trustedHosts,
    env.PDPP_TRUSTED_HOSTS,
    null
  )
  const trustedProxiesValue = readOverride(
    trustedProxies,
    env.PDPP_TRUSTED_PROXIES,
    null
  )
  const bindHostValue = readOverride(bindHost, env.PDPP_BIND_HOST, null)
  const resolvedBindHost = parseBindHost(bindHostValue)
  const implicitLoopbackProxy =
    trustedProxies === undefined &&
    env.PDPP_TRUSTED_PROXIES === undefined &&
    isLoopbackBindHost(resolvedBindHost)
  return {
    bindHost: resolvedBindHost,
    referenceOrigin: parseOrigin(originValue),
    trustedHosts: parseTrustedHosts(trustedHostsValue),
    trustedProxies: parseTrustedProxies(implicitLoopbackProxy ? "127.0.0.1,::1" : trustedProxiesValue),
    ...(implicitLoopbackProxy ? { implicitLoopbackProxy: true } : {}),
  }
}

export function validateReachabilityContract(
  contract: ReachabilityContract,
  hosted: boolean
): void {
  if (hosted && !contract.referenceOrigin) {
    throw new ReachabilityContractError(
      "PDPP_REFERENCE_ORIGIN",
      "is required for hosted posture. Set it, or use the loopback default PDPP_BIND_HOST=127.0.0.1; also set PDPP_TRUSTED_HOSTS when a proxy host differs"
    )
  }
  if (hosted && contract.referenceOrigin) {
    const hostname = new URL(contract.referenceOrigin).hostname
    if (isLoopbackOriginHost(hostname)) {
      throw new ReachabilityContractError(
        "PDPP_REFERENCE_ORIGIN",
        "must use a non-loopback host in hosted posture; set it to the published origin"
      )
    }
  }
}

function headerValue(
  req: ReachabilityRequest,
  name: string
): string | undefined {
  const fromGetter = req.get?.(name)
  if (typeof fromGetter === "string") {
    return fromGetter
  }
  const value = req.headers?.[name.toLowerCase()]
  return typeof value === "string" ? value : undefined
}

function isMcpRequest(req: ReachabilityRequest): boolean {
  const path = req.path || req.raw?.url?.split("?", 1)[0]
  return path === "/mcp"
}

function peerAddress(req: ReachabilityRequest): string | null {
  return (
    req.socket?.remoteAddress ||
    req.connection?.remoteAddress ||
    req.raw?.socket?.remoteAddress ||
    null
  )
}

function isTrustedProxyPeer(
  req: ReachabilityRequest,
  trustedProxies: readonly TrustedProxy[]
): boolean {
  return isTrustedProxyAddress(peerAddress(req), trustedProxies)
}

export function isTrustedProxyAddress(rawPeer: string | null, trustedProxies: readonly TrustedProxy[]): boolean {
  if (!rawPeer || trustedProxies.length === 0) {
    return false
  }
  try {
    return trustedProxies.some(({ address, prefixLength, type }) => {
      try {
        const version = isIP(rawPeer)
        if (version === 0 || type !== (version === 4 ? "ipv4" : "ipv6")) {
          return false
        }
        const blockList = new BlockList()
        blockList.addSubnet(address, prefixLength, type)
        return blockList.check(rawPeer, type)
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

export function discardUntrustedForwardedHeaders(
  req: ReachabilityRequest,
  contract: ReachabilityContract
): boolean {
  const trusted = isTrustedProxyPeer(req, contract.trustedProxies)
  if (trusted && !contract.implicitLoopbackProxy) {
    return false
  }
  const keepLoopbackOrigin = implicitForwardedHost(req, contract, trusted) !== undefined
  let discarded = false
  for (const name of Object.keys(req.headers ?? {})) {
    const lower = name.toLowerCase()
    if (keepLoopbackOrigin && (lower === "x-forwarded-host" || lower === "x-forwarded-proto")) {
      continue
    }
    if (FORWARDED_HEADER_RE.test(name) || lower === "forwarded") {
      delete (req.headers as Record<string, string | string[] | undefined>)[
        name
      ]
      discarded = true
    }
  }
  return discarded
}

function parseRequestHost(rawValue: string | undefined): ParsedHost | null {
  if (!rawValue || HOST_SEPARATOR_RE.test(rawValue.trim())) {
    return null
  }
  const value = rawValue.trim()
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(value)
  if (bracketed) {
    return {
      hostname: normalizeHostname(bracketed[1] ?? ""),
      port: bracketed[2] ?? null,
    }
  }
  const match = /^([^:]+)(?::(\d+))?$/.exec(value)
  if (!match) {
    return null
  }
  const hostname = normalizeHostname(match[1] ?? "")
  if (!hostname) {
    return null
  }
  return { hostname, port: match[2] ?? null }
}

function implicitForwardedHost(
  req: ReachabilityRequest,
  contract: ReachabilityContract,
  trusted: boolean
): string | undefined {
  if (!trusted || !contract.implicitLoopbackProxy) return undefined
  const host = headerValue(req, "x-forwarded-host")
  const proto = headerValue(req, "x-forwarded-proto")
  // The bundled console's proxy of browser requests sets this pair. Its server
  // actions send the host without the proto (`forwardingHeadersFor`), so a call
  // they make is not read as arriving on that host; an answer that names an
  // address must not depend on it (as-authorize.ts, `withIssuerOfChallenge`).
  // Do not implicitly trust a peer for other forwarded fields (such as a
  // caller-supplied client IP).
  return (proto === "http" || proto === "https") && parseRequestHost(host) ? host : undefined
}

function trustedForwardedHost(req: ReachabilityRequest, contract: ReachabilityContract, trusted: boolean): string | undefined {
  if (!trusted) return undefined
  return contract.implicitLoopbackProxy
    ? implicitForwardedHost(req, contract, trusted)
    : headerValue(req, "x-forwarded-host")
}

function hostMatches(
  pattern: TrustedHostPattern,
  request: ParsedHost
): boolean {
  if (pattern.port && pattern.port !== request.port) {
    return false
  }
  if (pattern.wildcard) {
    return (
      request.hostname.endsWith(`.${pattern.hostname}`) &&
      request.hostname !== pattern.hostname
    )
  }
  return request.hostname === pattern.hostname
}

function originHostPattern(origin: string): TrustedHostPattern {
  const parsed = new URL(origin)
  return {
    hostname: normalizeHostname(stripBrackets(parsed.hostname)),
    port: parsed.port || null,
    wildcard: false,
  }
}

export function isAllowedRequestHost(
  req: ReachabilityRequest,
  contract: ReachabilityContract
): boolean {
  const fromTrustedProxy = isTrustedProxyPeer(req, contract.trustedProxies)
  const forwardedHost = trustedForwardedHost(req, contract, fromTrustedProxy)
  const rawHost = forwardedHost ?? headerValue(req, "host")
  const request = parseRequestHost(rawHost)
  if (!request) {
    return false
  }
  // A request whose Host names this process's OWN bind address is the
  // process talking to itself: `isLoopbackBindHost` is only true for a
  // listener that accepts loopback connections exclusively (127.0.0.1,
  // ::1, localhost -- NOT 0.0.0.0, which is a real bind-all posture this
  // exemption must not weaken), so nothing external can cause such a
  // listener to receive a connection it did not originate locally. This is
  // the trust the internal readiness probe, owner-login bootstrap, and the
  // console's own server-side calls to the reference server all need once
  // PDPP_TRUSTED_HOSTS is a public hostname none of them present -- without
  // it, every loopback-originated caller inside this same machine is
  // rejected identically to an external DNS-rebinding attempt.
  //
  // Exclude forwarded Hosts from this self-call exemption. In the implicit
  // loopback mode a plain, non-forwarded call is still a server self-call.
  // Explicit proxy configuration keeps its previous behavior.
  // The direct Host must exactly name bindHost, not merely be loopback.
  if (
    (!fromTrustedProxy || (contract.implicitLoopbackProxy === true && forwardedHost === undefined)) &&
    isLoopbackBindHost(contract.bindHost) &&
    request.hostname === normalizeHostname(stripBrackets(contract.bindHost))
  ) {
    return true
  }
  const loopbackSelfCallHost = selfCallUrlHostForBindHost(contract.bindHost)
  const wildcardBind = ["0.0.0.0", "::"].includes(stripBrackets(contract.bindHost))
  // Bind-all self-calls use a mapped loopback URL host. Trust that host only
  // on a real loopback TCP connection and never through a forwarded header.
  if (
    !fromTrustedProxy &&
    wildcardBind &&
    request.hostname === normalizeHostname(stripBrackets(loopbackSelfCallHost)) &&
    isLoopbackRemoteAddress(
      req.socket?.remoteAddress ?? req.raw?.socket?.remoteAddress ?? req.connection?.remoteAddress
    )
  ) {
    return true
  }
  if (
    contract.referenceOrigin &&
    hostMatches(originHostPattern(contract.referenceOrigin), request)
  ) {
    return true
  }
  return contract.trustedHosts.some(pattern => hostMatches(pattern, request))
}

/**
 * Whether this specific request's `Host` header names the PUBLIC
 * (`referenceOrigin`) address rather than this process's own loopback bind
 * address -- the same distinction `isAllowedRequestHost` already makes
 * internally to decide whether to accept the request at all, surfaced here
 * as its own answer for a narrower question: not "is this request allowed"
 * (already enforced upstream, before a route handler ever runs) but "did
 * the owner reach this SPECIFIC route through the tunnel, on the far side
 * of the very connection a remote-access config change could tear down."
 *
 * Exists for `owner-remote-access.ts`'s POST /config handler: an owner
 * connected through a live Cloudflare or ngrok tunnel can reconfigure
 * remote access entirely remotely (the settings page is itself served over
 * that same tunnel), but switching providers, rotating a token, or turning
 * remote access off can tear down the very tunnel carrying the request that
 * asked for the change -- with no warning today. This is the primitive that
 * change needs: a request arriving on `referenceOrigin` is exactly a
 * request that could lose its own connection if the change it is asking for
 * succeeds; a request arriving on loopback (the desktop app's own console
 * window, or `curl` on the same machine) never can.
 *
 * `false` whenever there is no configured `referenceOrigin` at all (an
 * owner who has never set up remote access cannot be reconfiguring their
 * way out of a connection that does not exist) or when the request's Host
 * cannot be parsed -- the honest default is "not remote," never a guess.
 */
export function isRemoteOriginRequest(
  req: ReachabilityRequest,
  contract: ReachabilityContract
): boolean {
  if (!contract.referenceOrigin) {
    return false
  }
  const fromTrustedProxy = isTrustedProxyPeer(req, contract.trustedProxies)
  const rawHost = trustedForwardedHost(req, contract, fromTrustedProxy) ?? headerValue(req, "host")
  const request = parseRequestHost(rawHost)
  if (!request) {
    return false
  }
  return hostMatches(originHostPattern(contract.referenceOrigin), request)
}

function isPrivateOrLoopbackOriginHost(hostname: string): boolean {
  const normalized = normalizeHostname(stripBrackets(hostname))
  if (isLoopbackOriginHost(normalized) || normalized.endsWith(".local")) {
    return true
  }
  try {
    const version = isIP(normalized)
    if (version === 4) {
      const [first = -1, second = -1] = normalized.split(".").map(Number)
      return (
        first === 10 ||
        (first === 172 && second >= 16 && second <= 31) ||
        (first === 192 && second === 168) ||
        (first === 169 && second === 254)
      )
    }
    if (version === 6) {
      const blockList = new BlockList()
      blockList.addSubnet("fc00::", 7, "ipv6")
      blockList.addSubnet("fe80::", 10, "ipv6")
      return blockList.check(normalized, "ipv6")
    }
    return false
  } catch {
    return false
  }
}

const HTTPS_DEFAULT_PORT = 443

function namesHttpsOrigin(request: ParsedHost, value: string): boolean {
  const origin = URL.parse(value)
  return (
    origin?.protocol === "https:" &&
    normalizeHostname(stripBrackets(origin.hostname)) === request.hostname &&
    Number(origin.port || HTTPS_DEFAULT_PORT) === Number(request.port ?? HTTPS_DEFAULT_PORT)
  )
}

/**
 * Whether the browser that sent this request is on https: the request came for
 * the server's https address, or a proxy says the browser used https. Only for
 * choosing `Secure` on cookies in the answer to this request, where the word of
 * any sender is enough, because the answer goes to that sender alone.
 *
 * Reads the headers as they arrived, so call it before
 * `discardUntrustedForwardedHeaders`.
 */
export function browserIsOnHttps(
  req: ReachabilityRequest,
  contract: ReachabilityContract,
  publishedOrigins: readonly string[]
): boolean {
  if (headerValue(req, "x-forwarded-proto")?.split(",")[0]?.trim() === "https") {
    return true
  }
  const request = parseRequestHost(headerValue(req, "x-forwarded-host") ?? headerValue(req, "host"))
  return (
    request !== null &&
    [contract.referenceOrigin, ...publishedOrigins].some((origin) => origin !== null && namesHttpsOrigin(request, origin))
  )
}

/**
 * Which of the published origins of the routes this server holds the request
 * arrived for: the request host (or the forwarded host from a trusted proxy)
 * must equal that origin's host, and its effective port must equal the
 * origin's. Only https origins count, so a Host without a port and one with
 * `:443` both mean port 443, while any other port (Funnel's `:8443`) must be
 * named exactly.
 * A configured reference origin outranks every held route, so this answers
 * null whenever one is set.
 */
export function publishedOriginForRequest(
  req: ReachabilityRequest,
  contract: ReachabilityContract,
  publishedOrigins: readonly string[]
): string | null {
  if (contract.referenceOrigin || publishedOrigins.length === 0) {
    return null
  }
  const fromTrustedProxy = isTrustedProxyPeer(req, contract.trustedProxies)
  const request = parseRequestHost(trustedForwardedHost(req, contract, fromTrustedProxy) ?? headerValue(req, "host"))
  if (!request) {
    return null
  }
  const held = publishedOrigins.find((value) => namesHttpsOrigin(request, value))
  return held === undefined ? null : new URL(held).origin
}

export function isAllowedMcpOrigin(
  req: ReachabilityRequest,
  contract: ReachabilityContract
): boolean {
  const rawOrigin = headerValue(req, "origin")
  if (!rawOrigin) {
    return true
  }
  let origin: URL
  try {
    origin = new URL(rawOrigin)
  } catch {
    return false
  }
  if (
    !origin.protocol ||
    !origin.hostname ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    return false
  }
  if (contract.referenceOrigin) {
    return origin.origin === contract.referenceOrigin
  }
  const publishedOrigin = getReachabilityRequestContext(req)?.publishedOrigin
  if (publishedOrigin && origin.origin === publishedOrigin) {
    return true
  }
  return isPrivateOrLoopbackOriginHost(origin.hostname)
}

export function attachReachabilityRequestContext(
  req: ReachabilityRequestWithContext,
  context: ReachabilityRequestContext
): void {
  req[REACHABILITY_REQUEST_CONTEXT] = context
}

export function getReachabilityRequestContext(
  req: ReachabilityRequest
): ReachabilityRequestContext | null {
  return (
    (req as ReachabilityRequestWithContext)[REACHABILITY_REQUEST_CONTEXT] ??
    null
  )
}

/**
 * Whether this request is proven to come from the device the server runs on.
 * The server uses it where it has no password to ask for: with owner auth off,
 * only such a request may act as the owner.
 *
 * Proven means the connection comes from a loopback address and the headers
 * say the request stays on this device (`requestHeadersStayOnThisDevice`):
 * Host, forwarded hosts and client addresses all name this device, a browser
 * did not send it for another site's page, and the console did not mark it as
 * made on behalf of a request from elsewhere (`x-pdpp-for-remote-request`).
 *
 * A relay on this device delivers its callers from a loopback peer with whatever
 * Host they chose, so none of this proves anything while the server may be
 * reachable through one. `reachableFromOutside` says so (a published route, one
 * being applied or not yet confirmed closed, or the saved remote-access posture
 * on), and then no request is proven local. A relay that the server does not
 * know about is not covered: only an owner password covers that.
 *
 * Reads the headers as they arrived, so call it before
 * `discardUntrustedForwardedHeaders`.
 */
export function isProvenLocalRequest(req: ReachabilityRequest, reachableFromOutside: boolean): boolean {
  return (
    !reachableFromOutside &&
    isLoopbackRemoteAddress(peerAddress(req) ?? undefined) &&
    requestHeadersStayOnThisDevice((name) => headerValue(req, name), req.method ?? "GET")
  )
}

export function evaluateReachabilityRequest(
  req: ReachabilityRequestWithContext,
  contract: ReachabilityContract,
  {
    hosted,
    mcpSurface = false,
    publishedOrigins,
    reachableFromOutside,
  }: {
    readonly hosted: boolean
    readonly mcpSurface?: boolean
    /** The published origins of the routes this server holds right now. */
    readonly publishedOrigins?: () => readonly string[]
    /** Whether the server may be reachable through a relay right now (see `isProvenLocalRequest`). */
    readonly reachableFromOutside: () => boolean
  }
): ReachabilityResponseDecision | null {
  const outside = reachableFromOutside()
  const provenLocal = isProvenLocalRequest(req, outside)
  const origins = publishedOrigins?.() ?? []
  const browserOnHttps = browserIsOnHttps(req, contract, origins)
  discardUntrustedForwardedHeaders(req, contract)
  const publishedOrigin = publishedOriginForRequest(req, contract, origins)
  attachReachabilityRequestContext(req, {
    hosted,
    referenceOrigin: contract.referenceOrigin,
    provenLocal,
    publishedOrigin,
    reachableFromOutside: outside,
    browserOnHttps,
  })
  if (hosted && !publishedOrigin && !isAllowedRequestHost(req, contract)) {
    return {
      code: "invalid_host",
      message:
        "Request host is not allowed. Set PDPP_REFERENCE_ORIGIN to the published origin or add the proxy host to PDPP_TRUSTED_HOSTS.",
      status: 400,
    }
  }
  if (mcpSurface && isMcpRequest(req) && !isAllowedMcpOrigin(req, contract)) {
    return {
      code: "invalid_origin",
      message:
        "Origin is not allowed for MCP. Set PDPP_REFERENCE_ORIGIN to the published origin.",
      status: 403,
    }
  }
  return null
}
