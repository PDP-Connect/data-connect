// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test from "node:test"

import { isLocalOrPrivateRequestOrigin, resolvePublicUrl } from "../server/metadata.ts"
import {
  ReachabilityContractError,
  browserIsOnHttps,
  defaultAsPublicUrl,
  evaluateReachabilityRequest,
  getReachabilityRequestContext,
  isRemoteOriginRequest,
  parseReachabilityContract,
  selfCallUrlHostForBindHost,
  validateReachabilityContract,
  type ReachabilityContract,
} from "../server/reachability-contract.ts"

/** Nothing published: these cases are about the host and proxy checks, not a relay. */
const NOT_PUBLISHED = () => false

test("default AS public URL uses only specific loopback bind addresses", () => {
  assert.equal(defaultAsPublicUrl("127.0.0.1", 7662), "http://127.0.0.1:7662")
  assert.equal(defaultAsPublicUrl("::1", 7662), "http://[::1]:7662")
  assert.equal(defaultAsPublicUrl("0.0.0.0", 7662), "http://localhost:7662")
  assert.equal(defaultAsPublicUrl("::", 7662), "http://localhost:7662")
  assert.equal(defaultAsPublicUrl("192.0.2.1", 7662), "http://localhost:7662")
})

test("self-call URL host maps wildcard binds and brackets IPv6 literals", () => {
  assert.equal(selfCallUrlHostForBindHost("0.0.0.0"), "127.0.0.1")
  assert.equal(selfCallUrlHostForBindHost("::"), "[::1]")
  assert.equal(selfCallUrlHostForBindHost("127.0.0.1"), "127.0.0.1")
  assert.equal(selfCallUrlHostForBindHost("::1"), "[::1]")
  assert.equal(selfCallUrlHostForBindHost("reference.internal"), "reference.internal")
})

function request(
  headers: Record<string, string>,
  remoteAddress?: string
): {
  headers: Record<string, string>
  get: (name: string) => string | undefined
  path: string
  protocol: string
  socket?: { remoteAddress?: string }
} {
  return {
    headers,
    get: name => headers[name.toLowerCase()],
    path: "/mcp",
    protocol: "http",
    ...(remoteAddress === undefined ? {} : { socket: { remoteAddress } }),
  }
}

function hostedContract(
  overrides: Record<string, string> = {}
): ReachabilityContract {
  return parseReachabilityContract({
    env: {
      PDPP_BIND_HOST: "127.0.0.1",
      PDPP_REFERENCE_ORIGIN: "https://vault.example",
      ...overrides,
    },
  })
}

test("R1 refuses hosted posture without a declared origin", () => {
  const contract = parseReachabilityContract({
    env: { PDPP_BIND_HOST: "0.0.0.0" },
  })
  assert.throws(
    () => validateReachabilityContract(contract, true),
    (error: unknown) => {
      assert(error instanceof ReachabilityContractError)
      assert.equal(error.field, "PDPP_REFERENCE_ORIGIN")
      assert.match(error.message, /PDPP_REFERENCE_ORIGIN/)
      return true
    }
  )
})

test("R2 refuses a path, non-absolute origin, or hosted loopback origin", () => {
  for (const origin of [
    "/vault",
    "vault.example",
    "https://vault.example/path",
    "http://localhost:3000",
  ]) {
    assert.throws(() => {
      const contract = parseReachabilityContract({
        env: { PDPP_REFERENCE_ORIGIN: origin },
      })
      validateReachabilityContract(contract, true)
    }, /PDPP_REFERENCE_ORIGIN/)
  }
})

test("R3 refuses a hosted request whose effective host is not allowlisted", () => {
  const contract = hostedContract()
  const req = request({
    host: "attacker.example",
    origin: "https://vault.example",
  })
  const decision = evaluateReachabilityRequest(req, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED })
  assert.equal(decision?.status, 400)
  assert.equal(decision?.code, "invalid_host")
  assert.doesNotMatch(decision?.message ?? "", /attacker\.example/)
  assert.match(decision?.message ?? "", /PDPP_REFERENCE_ORIGIN/)
})

test("R3b a loopback-originated request presenting the trusted Host is allowed, and a bare loopback Host matching bindHost is also allowed", () => {
  // This is the exact shape of the RI's own internal readiness self-probe
  // (src-tauri/src/commands/process_supervisor.rs's HttpGet readiness check,
  // always dialed over 127.0.0.1) once a public origin like an ngrok tunnel
  // is configured. Presenting vault.example -- the reachability contract's
  // own trusted host -- must pass even though the TCP connection itself is
  // loopback.
  //
  // The bare 127.0.0.1 authority Rust's HTTP client (and, critically, every
  // caller that cannot override its own Host header -- Node's built-in
  // fetch silently ignores an explicit Host override) sends with no
  // override must ALSO pass now: isAllowedRequestHost accepts a
  // non-proxied request whose Host exactly matches contract.bindHost when
  // that bindHost is itself loopback-only (127.0.0.1/::1/localhost, NOT
  // 0.0.0.0 -- see the bind-all case in R3c below). This is not a loopback
  // exemption independent of the server's own bind posture: a listener
  // bound to 127.0.0.1 can only ever receive this request if it already
  // arrived over loopback, so nothing external can forge it. Without this,
  // the RI's own internal callers (the readiness probe, the Tauri owner-
  // login bootstrap, and the console's own server-side token-minting calls,
  // none of which can present a Host other than their own loopback
  // authority) are indistinguishable from a DNS-rebinding attacker and are
  // rejected identically, which made the whole managed stack unable to
  // finish booting once ngrok assigned a public origin.
  const contract = hostedContract({ PDPP_TRUSTED_HOSTS: "vault.example" })
  const trusted = request({ host: "vault.example", origin: "https://vault.example" })
  assert.equal(evaluateReachabilityRequest(trusted, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED }), null)

  const bareLoopback = request({ host: "127.0.0.1:38365", origin: "https://vault.example" })
  assert.equal(evaluateReachabilityRequest(bareLoopback, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED }), null)
})

test("R3c an external request is still refused even when it claims a loopback Host", () => {
  // Pins the actual boundary the R3b exemption relies on: a Host claiming
  // to be loopback is only trusted because a loopback-bound listener could
  // not have received the connection otherwise. An UNTRUSTED host that is
  // simply not loopback and not in the allowlist must still be refused --
  // the exemption is specific to loopback claims, not a general relaxation.
  const contract = hostedContract({ PDPP_TRUSTED_HOSTS: "vault.example" })
  const external = request({
    host: "attacker.example",
    origin: "https://vault.example",
  })
  const decision = evaluateReachabilityRequest(external, contract, {
    hosted: true, reachableFromOutside: NOT_PUBLISHED,
  })
  assert.equal(decision?.status, 400)
  assert.equal(decision?.code, "invalid_host")
})

test("R3d a bind-all posture (0.0.0.0) does not get the loopback Host exemption", () => {
  // isLoopbackOriginHost("0.0.0.0") is true (it appears in that helper's
  // own allowlist for other purposes), but isLoopbackBindHost("0.0.0.0") is
  // deliberately false -- 0.0.0.0 means the listener accepts connections
  // from ANY interface, so "the connection could only have come from
  // loopback" does not hold and a remote attacker really could reach this
  // listener while claiming Host: 127.0.0.1. This proves isAllowedRequestHost
  // uses isLoopbackBindHost (bind-safety), not isLoopbackOriginHost
  // (loopback-shaped-string), to decide whether the exemption applies.
  const contract = hostedContract({
    PDPP_BIND_HOST: "0.0.0.0",
    PDPP_TRUSTED_HOSTS: "vault.example",
  })
  const claimedLoopback = request({
    host: "127.0.0.1:38365",
    origin: "https://vault.example",
  })
  const decision = evaluateReachabilityRequest(claimedLoopback, contract, {
    hosted: true, reachableFromOutside: NOT_PUBLISHED,
  })
  assert.equal(decision?.status, 400)
  assert.equal(decision?.code, "invalid_host")
})

test("a wildcard bind accepts its mapped Host only from an actual loopback peer", () => {
  const contract = hostedContract({
    PDPP_BIND_HOST: "0.0.0.0",
    PDPP_TRUSTED_HOSTS: "vault.example",
  })
  const selfCall = request({ host: "127.0.0.1:38365" }, "::ffff:127.0.0.1")
  assert.equal(evaluateReachabilityRequest(selfCall, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED }), null)

  const remote = request({ host: "127.0.0.1:38365" }, "203.0.113.9")
  const decision = evaluateReachabilityRequest(remote, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED })
  assert.equal(decision?.code, "invalid_host")
})

test("R3e an x-forwarded-host claiming loopback from an untrusted peer is still refused", () => {
  // The loopback exemption only applies to the request's OWN Host header,
  // never to x-forwarded-host, and only when the peer is a trusted proxy in
  // the first place (isAllowedRequestHost already gates x-forwarded-host
  // behind isTrustedProxyPeer). A non-trusted-proxy remote peer forging
  // x-forwarded-host: 127.0.0.1 must not pass -- it never holds a genuine
  // loopback connection, and PDPP_TRUSTED_PROXIES is empty here, so this
  // header is not even consulted; the request falls back to its own Host,
  // which is the non-loopback attacker-controlled value.
  const contract = hostedContract({ PDPP_TRUSTED_HOSTS: "vault.example" })
  const spoofed = request(
    {
      host: "attacker.example",
      "x-forwarded-host": "127.0.0.1",
      origin: "https://vault.example",
    },
    "203.0.113.9"
  )
  const decision = evaluateReachabilityRequest(spoofed, contract, {
    hosted: true, reachableFromOutside: NOT_PUBLISHED,
  })
  assert.equal(decision?.status, 400)
  assert.equal(decision?.code, "invalid_host")
})

test("R4 refuses a bad Origin on MCP with HTTP 403", () => {
  const contract = hostedContract()
  const decision = evaluateReachabilityRequest(
    request({ host: "vault.example", origin: "https://attacker.example" }),
    contract,
    { hosted: true, reachableFromOutside: NOT_PUBLISHED, mcpSurface: true }
  )
  assert.equal(decision?.status, 403)
  assert.equal(decision?.code, "invalid_origin")
  assert.match(decision?.message ?? "", /PDPP_REFERENCE_ORIGIN/)
})

test("loopback listeners trust only the bundled console's forwarded origin by default", () => {
  for (const peer of ["127.0.0.1", "::1"]) {
    const contract = hostedContract({ PDPP_BIND_HOST: peer })
    const local = request({
      host: "vault.example",
      "x-forwarded-host": "vault.example",
      "x-forwarded-proto": "https",
      "x-forwarded-for": "192.0.2.20",
      forwarded: "proto=https",
    }, peer)
    assert.equal(evaluateReachabilityRequest(local, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED }), null)
    assert.equal(local.headers["x-forwarded-host"], "vault.example")
    assert.equal(local.headers["x-forwarded-proto"], "https")
    assert.equal(local.headers["x-forwarded-for"], undefined)
    assert.equal(local.headers.forwarded, undefined)
  }
})

test("loopback default does not apply to non-loopback peers, non-loopback binds, or explicit proxies", () => {
  const cases = [
    { overrides: {}, peer: "192.0.2.20" },
    { overrides: { PDPP_BIND_HOST: "0.0.0.0" }, peer: "127.0.0.1" },
    { overrides: { PDPP_TRUSTED_PROXIES: "10.0.0.0/8" }, peer: "127.0.0.1" },
    { overrides: { PDPP_TRUSTED_PROXIES: "" }, peer: "::1" },
  ]
  for (const { overrides, peer } of cases) {
    const req = request({
      host: "vault.example",
      "x-forwarded-host": "vault.example",
      "x-forwarded-proto": "https",
    }, peer)
    assert.equal(evaluateReachabilityRequest(req, hostedContract(overrides), { hosted: true, reachableFromOutside: NOT_PUBLISHED }), null)
    assert.equal(req.headers["x-forwarded-host"], undefined)
    assert.equal(req.headers["x-forwarded-proto"], undefined)
  }
})

test("implicit loopback trust needs a complete supported origin pair", () => {
  const req = request({
    host: "vault.example",
    "x-forwarded-host": "vault.example",
  }, "127.0.0.1")
  assert.equal(evaluateReachabilityRequest(req, hostedContract(), { hosted: true, reachableFromOutside: NOT_PUBLISHED }), null)
  assert.equal(req.headers["x-forwarded-host"], undefined)
})

test("an explicitly trusted proxy still retains its forwarded metadata", () => {
  const req = request({
    host: "vault.example",
    "x-forwarded-host": "vault.example",
    "x-forwarded-proto": "https",
    "x-forwarded-for": "192.0.2.20",
  }, "10.0.0.1")
  const contract = hostedContract({ PDPP_TRUSTED_PROXIES: "10.0.0.0/8" })
  assert.equal(evaluateReachabilityRequest(req, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED }), null)
  assert.equal(req.headers["x-forwarded-for"], "192.0.2.20")
})

test("R5 discards forwarded headers from a peer outside PDPP_TRUSTED_PROXIES", () => {
  const contract = hostedContract({ PDPP_TRUSTED_PROXIES: "10.0.0.0/8" })
  const req = request(
    {
      host: "vault.example",
      "x-forwarded-host": "attacker.example",
      "x-forwarded-proto": "http",
    },
    "192.0.2.20"
  )
  assert.equal(
    evaluateReachabilityRequest(req, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED }),
    null
  )
  assert.equal(req.headers["x-forwarded-host"], undefined)
  assert.equal(resolvePublicUrl(req, null), "https://vault.example")
})

test("R5 reads the effective forwarded host only from a trusted proxy peer", () => {
  const contract = hostedContract({ PDPP_TRUSTED_PROXIES: "10.0.0.0/8" })
  const req = request(
    {
      host: "127.0.0.1",
      "x-forwarded-host": "vault.example",
      "x-forwarded-proto": "https",
    },
    "10.0.0.1"
  )
  assert.equal(evaluateReachabilityRequest(req, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED }), null)
})

test("R5 fails closed when the proxy peer is absent or the host is ambiguous", () => {
  const contract = hostedContract({ PDPP_TRUSTED_PROXIES: "10.0.0.0/8" })
  const noPeer = request({ "x-forwarded-host": "vault.example" })
  assert.equal(
    evaluateReachabilityRequest(noPeer, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED })?.status,
    400
  )

  const ambiguousHost = request(
    { host: "vault.example, attacker.example" },
    "10.0.0.1"
  )
  assert.equal(
    evaluateReachabilityRequest(ambiguousHost, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED })
      ?.status,
    400
  )
})

test("R6 keeps a declared origin authoritative over trusted forwarded headers", () => {
  const contract = hostedContract({ PDPP_TRUSTED_PROXIES: "10.0.0.0/8" })
  const req = request(
    {
      host: "vault.example",
      "x-forwarded-proto": "http",
    },
    "10.0.0.1"
  )
  assert.equal(
    evaluateReachabilityRequest(req, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED }),
    null
  )
  assert.equal(
    resolvePublicUrl(req, "http://localhost:7662"),
    "https://vault.example"
  )
})

test("isRemoteOriginRequest is true when the request's Host is the configured public origin", () => {
  // The exact case owner-remote-access.ts's POST /config handler needs: an
  // owner reconfiguring remote access from the settings page they reached
  // THROUGH the tunnel, not from the desktop app's own loopback console
  // window.
  const contract = hostedContract()
  const req = request({ host: "vault.example" })
  assert.equal(isRemoteOriginRequest(req, contract), true)
})

test("isRemoteOriginRequest is false for a loopback-originated request presenting the loopback bindHost", () => {
  const contract = hostedContract()
  const req = request({ host: "127.0.0.1" })
  assert.equal(isRemoteOriginRequest(req, contract), false)
})

test("isRemoteOriginRequest is false when no referenceOrigin is configured at all", () => {
  // An owner who never set up remote access cannot be mid-reconfiguration
  // of a tunnel connection that does not exist -- the honest default.
  const contract = parseReachabilityContract({ env: {} })
  const req = request({ host: "anything.example" })
  assert.equal(isRemoteOriginRequest(req, contract), false)
})

test("isRemoteOriginRequest is false for an unrecognized Host that matches neither loopback nor the public origin", () => {
  const contract = hostedContract()
  const req = request({ host: "attacker.example" })
  assert.equal(isRemoteOriginRequest(req, contract), false)
})

test("isRemoteOriginRequest reads x-forwarded-host only from a trusted proxy peer, matching isAllowedRequestHost's own trust boundary", () => {
  const contract = hostedContract({ PDPP_TRUSTED_PROXIES: "10.0.0.0/8" })
  const fromTrustedProxy = request(
    { host: "127.0.0.1", "x-forwarded-host": "vault.example" },
    "10.1.2.3"
  )
  assert.equal(isRemoteOriginRequest(fromTrustedProxy, contract), true)

  const fromUntrustedPeer = request(
    { host: "127.0.0.1", "x-forwarded-host": "vault.example" },
    "203.0.113.9"
  )
  assert.equal(isRemoteOriginRequest(fromUntrustedPeer, contract), false)
})

test("the four fields reject malformed proxy and bind declarations", () => {
  assert.throws(
    () =>
      parseReachabilityContract({
        env: { PDPP_TRUSTED_PROXIES: "10.0.0.0/8,not-an-ip" },
      }),
    /PDPP_TRUSTED_PROXIES/
  )
  assert.throws(
    () =>
      parseReachabilityContract({
        env: { PDPP_TRUSTED_PROXIES: "10.0.0.0/8/9" },
      }),
    /PDPP_TRUSTED_PROXIES/
  )
  assert.throws(
    () => parseReachabilityContract({ env: { PDPP_BIND_HOST: "not-an-ip" } }),
    /PDPP_BIND_HOST/
  )
})

// A route this server holds (a Gozar tunnel) counts as a configured public
// origin for exactly its own host and port, and only while no reference origin
// is configured. On a hosted listener the existing Host allowlist (R3) still
// answers every other host with 400 invalid_host before any route runs: that is
// the hosted posture's published refusal for all paths, not a discovery answer,
// and its message never names the host. Discovery's 421 applies on loopback
// (desktop) listeners, where no Host allowlist runs.
test("a held route's exact origin passes the hosted Host check; any other host keeps R3's refusal", () => {
  const held = ["https://fixture.app.lhr.life", "https://fixture.tail0000.ts.net:8443", "http://plain.example"]
  const contract = parseReachabilityContract({ env: { PDPP_BIND_HOST: "0.0.0.0" } })
  const evaluate = (headers: Record<string, string>, remoteAddress = "203.0.113.9") => {
    const req = request(headers, remoteAddress)
    return evaluateReachabilityRequest(req, contract, { hosted: true, reachableFromOutside: NOT_PUBLISHED, publishedOrigins: () => held })
  }
  assert.equal(evaluate({ host: "fixture.app.lhr.life" }), null)
  // https's default port named explicitly is the same address.
  assert.equal(evaluate({ host: "fixture.app.lhr.life:443" }), null)
  assert.equal(evaluate({ host: "fixture.tail0000.ts.net:8443" }), null)
  for (const host of [
    "attacker.example",
    "fixture.app.lhr.life:8080",
    // A non-default published port must be named exactly: no port, or :443, is another address.
    "fixture.tail0000.ts.net",
    "fixture.tail0000.ts.net:443",
    // A held origin that is not https is never trusted.
    "plain.example",
  ]) {
    const decision = evaluate({ host })
    assert.equal(decision?.status, 400, host)
    assert.equal(decision?.code, "invalid_host", host)
    assert.ok(!(decision?.message ?? "").includes(host.split(":")[0] ?? host), `${host} is echoed`)
  }
  // An untrusted peer cannot borrow the held host through a forwarded header.
  assert.equal(evaluate({ host: "attacker.example", "x-forwarded-host": "fixture.app.lhr.life" })?.status, 400)
})

test("a configured reference origin outranks every held route", () => {
  const contract = hostedContract()
  const req = request({ host: "fixture.app.lhr.life" })
  const decision = evaluateReachabilityRequest(req, contract, {
    hosted: true, reachableFromOutside: NOT_PUBLISHED,
    publishedOrigins: () => ["https://fixture.app.lhr.life"],
  })
  assert.equal(decision?.status, 400)
  assert.equal(decision?.code, "invalid_host")
})

// The desktop app leaves PDPP_TRUSTED_PROXIES unset while remote access is Off, so the server keeps
// the bundled console's forwarded host and protocol. That may decide only which address the server
// names. It must not make a request count as this computer that did not count before. With an address
// published, each request is judged under the environment the app passes now and the one it passed
// before (PDPP_TRUSTED_PROXIES set and empty). "This computer" here is the server's one host-based
// locality answer on this branch, `isLocalOrPrivateRequestOrigin`.
test("the console's forwarded host names an address only; it makes no request count as this computer", () => {
  const desktop = (extra: Record<string, string>) => parseReachabilityContract({
    env: { PDPP_BIND_HOST: "127.0.0.1", PDPP_REFERENCE_ORIGIN: "", PDPP_TRUSTED_HOSTS: "", ...extra },
  })
  const now = desktop({})
  const before = desktop({ PDPP_TRUSTED_PROXIES: "" })
  const published = ["https://fixture.app.lhr.life"]
  const judge = (contract: ReachabilityContract, headers: Record<string, string>) => {
    // Every request reaches this listener from loopback: it binds 127.0.0.1 only.
    const req = request({ host: "127.0.0.1:7663", ...headers }, "127.0.0.1")
    // An address is published, so the server is reachable from outside (`mayCarryOutsideRequests`).
    evaluateReachabilityRequest(req, contract, { hosted: false, publishedOrigins: () => published, reachableFromOutside: () => true })
    return { local: isLocalOrPrivateRequestOrigin(req), route: getReachabilityRequestContext(req)?.publishedOrigin ?? null }
  }
  for (const forwarded of ["127.0.0.1", "127.0.0.1:7664", "localhost", "localhost:7664", "[::1]:7664"]) {
    for (const proto of ["http", "https"]) {
      const headers = { "x-forwarded-host": forwarded, "x-forwarded-proto": proto }
      const shown = judge(now, headers)
      assert.equal(shown.route, null, `${forwarded} is not the published address`)
      assert.ok(!shown.local || judge(before, headers).local, `${forwarded} counts as this computer only if it did before`)
    }
  }
  // A direct call with no forwarded headers is judged as before.
  assert.deepEqual(judge(now, {}), judge(before, {}))
  // A request through the route is named as the route and is not this computer. Before, the
  // forwarded host was dropped, so the same request counted as this computer.
  const viaRoute = { "x-forwarded-host": "fixture.app.lhr.life", "x-forwarded-proto": "http" }
  assert.deepEqual(judge(now, viaRoute), { local: false, route: published[0] })
  assert.deepEqual(judge(before, viaRoute), { local: true, route: null })
})

test("a browser is on https when it came for an https address of this server or the proxy says so", () => {
  const contract = hostedContract({ PDPP_REFERENCE_ORIGIN: "https://vault.example.com:8443" })
  const cases: [Record<string, string>, boolean][] = [
    [{ host: "vault.example.com:8443" }, true],
    [{ host: "127.0.0.1:7662", "x-forwarded-host": "VAULT.example.com:8443", "x-forwarded-proto": "http" }, true],
    [{ host: "vault.example.com", "x-forwarded-proto": "https" }, true],
    [{ host: "vault.example.com" }, false],
    [{ host: "vault.example.com:7662" }, false],
    [{ host: "localhost:7662", "x-forwarded-proto": "http" }, false],
    [{ host: "held.example.net" }, true],
    [{ host: "held.example.net:80" }, false],
    [{}, false],
  ]
  for (const [headers, expected] of cases) {
    assert.equal(browserIsOnHttps(request(headers), contract, ["https://held.example.net"]), expected, JSON.stringify(headers))
  }
})
