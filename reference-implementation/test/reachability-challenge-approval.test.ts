// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, request } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createServiceVerifier } from "@tnunamak/gozar"
import { createTestingGozar, type TestingEffect } from "@tnunamak/gozar/testing"
import { initialLifecycle } from "../server/reachability/lifecycle.ts"
import { mountServiceChallenge, SERVICE_CHALLENGE_PATH } from "../server/reachability/service-challenge.ts"
import { ReachabilityService } from "../server/reachability/service.ts"
import { FixtureSecretBackend } from "./fixtures/reachability/secret-backend.ts"
import { untrustedStatePathReason } from "./helpers/trusted-state-path.ts"

// The ownership challenge answers only for an origin the owner approved. These
// tests cover the three places approval lives: a review being shown, the origin
// an apply is starting, and a route the service holds. They run the real
// library and its own-address adapter against a real listener that mounts the
// real challenge route, so the library's proof fetch is answered or refused by
// the same gate a browser-facing request meets. The origin is never named in
// the host query: it lives only in the provider's committed configuration, as
// it does for a live own-address route.
const untrusted = untrustedStatePathReason(tmpdir())
const realLibrary = { skip: untrusted ? `the library refuses every state path here: ${untrusted}` : false, timeout: 60_000 }
// The repository's effect fixtures live outside this package's typecheck; load
// them by a computed path so their own strictness stays theirs.
const EFFECT_FIXTURES = "../../scripts/reachability/effect-fixtures.ts"
type EffectFixtures = {
  effects: TestingEffect[]
  registerOwnedProxy: (origin: string, target: string) => void
  close: () => Promise<void>
}
const ORIGIN = "https://fixture.invalid"
const PROVIDER = "own-address"


const hostCapabilities = Object.fromEntries(
  ["installer.execute", "privilege.elevate", "secrets.backend", "runtime.attached", "runtime.durable"].map((id) => [
    id,
    { known: true as const, value: id === "secrets.backend" || id.startsWith("runtime.") },
  ])
)

type Fixture = {
  ask: (host: string) => Promise<number>
  // Resolves when the library's proof fetch has reached the gate; `release` lets it go on.
  gate: { reached: Promise<void>; release: () => void }
  home: string
  newService: (bootId: string, options?: { desktop?: boolean }) => Promise<ReachabilityService>
  proofFetches: () => number
  acknowledgment: () => import("@tnunamak/gozar").OriginAcknowledgmentRequest | undefined
  use: (service: ReachabilityService) => void
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "reachability-challenge-approval-"))
  const { createEffectFixtures } = (await import(EFFECT_FIXTURES)) as { createEffectFixtures: () => EffectFixtures }
  const effects = createEffectFixtures()
  const secretBackend = new FixtureSecretBackend()
  const harnesses: { close(): Promise<unknown> }[] = []
  const services: ReachabilityService[] = []
  let current: ReachabilityService | undefined
  let acknowledged: import("@tnunamak/gozar").OriginAcknowledgmentRequest | undefined

  type Handler = Parameters<Parameters<typeof mountServiceChallenge>[0]["get"]>[1]
  let handler: Handler | undefined
  mountServiceChallenge({ get: (_path, h) => void (handler = h) }, createServiceVerifier(), (authority) =>
    current?.approvesChallengeAuthority(authority) ?? false
  )
  const server = createServer((req, res) => {
    const reply = {
      header: (name: string, value: string) => (res.setHeader(name, value), reply),
      send: (body?: string) => (res.end(body), reply),
      status: (code: number) => ((res.statusCode = code), reply),
    }
    handler?.({ raw: req }, reply)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  const target = `127.0.0.1:${port}`
  effects.registerOwnedProxy(ORIGIN, target)

  // Hold the first proof fetch of the first start, so a test can ask while apply is in progress.
  let release = () => {}
  let reached = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const gate = { reached: new Promise<void>((resolve) => (reached = resolve)), release }
  let gated = false
  let fetches = 0
  const fetchEffect = effects.effects.find((effect) => effect.kind === "network" && effect.operation === "fetch")
  assert.ok(fetchEffect)
  const fetchHandler = fetchEffect.handle
  fetchEffect.handle = async (input: never, context: never) => {
    if (new URL((input as { url: string }).url).pathname === SERVICE_CHALLENGE_PATH) {
      fetches++
      if (!gated) {
        gated = true
        reached()
        await held
      }
    }
    return fetchHandler(input, context)
  }

  const ask = (host: string) =>
    new Promise<number>((resolve, reject) => {
      const path = `${SERVICE_CHALLENGE_PATH}?nonce=${"ab".repeat(32)}`
      const req = request({ headers: { host }, host: "127.0.0.1", path, port }, (res) => {
        res.resume()
        res.on("end", () => resolve(res.statusCode ?? 0))
      })
      req.on("error", reject)
      req.end()
    })

  // A new service over the same library home is what a restart leaves behind.
  // `desktop`: the desktop host's shape, whose query names no target and whose real listener is
  // read with currentTarget.
  const newService = async (bootId: string, options: { desktop?: boolean } = {}) => {
    const identity = { bootId, instanceId: "fixture-instance" }
    let service: ReachabilityService
    const harness = await createTestingGozar({ acknowledgeOrigin: async (request) => {
      assert.equal(service.approvesChallengeAuthority(new URL(request.origin).host), false, "allocation alone grants no Host permission")
      const reply = await service.acknowledgeOrigin(request)
      acknowledged = request
      return reply
    }, effects: effects.effects, hostCapabilities, identity, secretBackend })
    harnesses.push(harness)
    service = new ReachabilityService(harness.gozar, {
      acknowledgeDisconnect: async () => undefined,
      hostCapabilities,
      identity,
      prepare: async () => undefined,
      query: {
        home,
        owner: "fixture-owner",
        requirements: {
          address: "any",
          payloadAccess: "allow-provider",
          protocols: [],
          reach: "internet",
          setup: "allow",
          transport: "https",
        },
        schemaVersion: 1,
        target: options.desktop ? "" : target,
      },
      ...(options.desktop ? { currentTarget: async () => target } : {}),
    })
    services.push(service)
    return service
  }
  try {
    await run({ acknowledgment: () => acknowledged, ask, gate, home, newService, proofFetches: () => fetches, use: (service) => void (current = service) })
  } finally {
    release()
    for (const service of services) service.closeObservers()
    for (const harness of harnesses) await harness.close().catch(() => undefined)
    await effects.close()
    await new Promise((resolve) => (server.closeIdleConnections(), server.close(resolve)))
    rmSync(home, { force: true, recursive: true })
  }
}

// Draft, run every setup action the provider asks for, commit, then review: the
// state an owner is in right before consenting.
async function review(service: ReachabilityService, providerId = PROVIDER, usage: { kind: "attached" } | { kind: "durable"; routeId: string } = { kind: "durable", routeId: "owner-route" }) {
  const provider = (await service.inventory()).providers.find((item) => item.providerId === providerId)
  assert.ok(provider)
  assert.ok(provider.configuration.known !== false)
  const draft = await service.begin(providerId, provider.configuration.revision)
  let revision = draft.configuration.revision
  for (const action of draft.configuration.actions.filter((item) => item.kind === "provide-value")) {
    assert.ok(action.consent)
    const configuration = await service.setup(draft.draftId, {
      actionId: action.id,
      approval: {
        consentFactsDigest: action.consent.consentFactsDigest,
        digest: action.digest,
        disclosureRevision: action.disclosure.revision,
        kind: "setup",
      },
      expectedRevision: revision,
      value: ORIGIN,
    })
    revision = configuration.revision
  }
  await service.commit(draft.draftId, revision)
  return service.review(draft.draftId, usage)
}

const consent = (shown: Awaited<ReturnType<typeof review>>) => ({
  acknowledgeDisconnect: false,
  consentFactsDigest: shown.candidate.consentFactsDigest,
  kind: "route" as const,
})

test("while apply starts the route, the challenge answers for the approved origin only, and apply publishes", realLibrary, async () => {
  await withFixture(async (fixture) => {
    const service = await fixture.newService("boot-1")
    fixture.use(service)
    const shown = await review(service)
    // Review reads the owner-kept address from the committed configuration, not from the host query.
    assert.equal(shown.query.origin, ORIGIN)
    const applying = service.apply("operation-1", shown.id, consent(shown))
    await fixture.gate.reached
    // The review is spent; only the origin being started approves now.
    assert.equal(await fixture.ask("fixture.invalid"), 200)
    assert.equal(await fixture.ask("other.invalid"), 404)
    fixture.gate.release()
    const route = await applying
    assert.equal(route.verification.status, "verified")
    assert.equal(route.published, ORIGIN)
    assert.equal(service.state().lifecycle.phase, "verified")
  })
})

// An owner-kept address is not the library's to create or delete, but once this service has started
// and proven the route, a request that arrives through it must be told that address, not loopback:
// otherwise an app reached through "Your own address" is sent to this computer's loopback address.
test("an own-address route this service started is named in discovery while it is proven, and not once stopped", realLibrary, async () => {
  await withFixture(async (fixture) => {
    const service = await fixture.newService("boot-1")
    fixture.use(service)
    const shown = await review(service)
    const applying = service.apply("operation-1", shown.id, consent(shown))
    await fixture.gate.reached
    assert.deepEqual(service.publishedOrigins(), [], "an origin still being proven is not named")
    fixture.gate.release()
    const route = await applying
    assert.equal(route.ownership, "external-owned")
    assert.equal(route.verification.status, "verified")
    assert.deepEqual(service.publishedOrigins(), [ORIGIN])
    await service.stop(route.handle.id, route.handle.generation, true)
    assert.deepEqual(service.publishedOrigins(), [])
  })
})

// A provider that picks its own public address (a tunnel) has no origin to name
// at review time: the library allocates it while the route starts. For the
// start the challenge answers only the exact acknowledged origin.
test("a provider-chosen address: the challenge refuses unacknowledged Hosts while the route starts", realLibrary, async () => {
  await withFixture(async (fixture) => {
    const service = await fixture.newService("boot-1")
    fixture.use(service)
    const shown = await review(service, "tailscale-funnel")
    assert.equal(shown.query.origin, undefined)
    // Nothing is approved while the review is only shown: there is no origin to name.
    assert.equal(await fixture.ask("fixture.invalid"), 404)
    const applying = service.apply("operation-1", shown.id, consent(shown))
    await fixture.gate.reached
    assert.equal(await fixture.ask("anything.invalid"), 404)
    assert.equal(await fixture.ask("fixture.invalid"), 200)
    // An origin still being proven is not one discovery may name.
    assert.deepEqual(service.publishedOrigins(), [])
    const acknowledged = fixture.acknowledgment()
    assert.ok(acknowledged)
    for (const request of [
      { ...acknowledged, attemptId: "another-attempt" },
      { ...acknowledged, handle: { ...acknowledged.handle, generation: acknowledged.handle.generation + 1 } },
      { ...acknowledged, handle: { ...acknowledged.handle, id: "another-handle" } },
    ]) await assert.rejects(service.acknowledgeOrigin(request), { code: "origin_acknowledgment_scope_mismatch" })
    fixture.gate.release()
    const started = await applying
    assert.equal(started.verification.status, "verified")
    assert.equal(started.published, ORIGIN)
    assert.deepEqual(service.publishedOrigins(), [ORIGIN])
    assert.equal(await fixture.ask("other.invalid"), 404)
    assert.equal(await fixture.ask("fixture.invalid"), 404)
    await assert.rejects(service.acknowledgeOrigin(acknowledged), { code: "origin_acknowledgment_scope_mismatch" })
    await service.stop(started.handle.id, started.handle.generation, true)
    assert.equal(await fixture.ask("fixture.invalid"), 404)
    assert.deepEqual(service.publishedOrigins(), [])
  })
})

test("a desktop's first Turn on, with no check yet, is offered by discovery and shown Verified at once", realLibrary, async () => {
  await withFixture(async (fixture) => {
    const service = await fixture.newService("boot-1", { desktop: true })
    fixture.use(service)
    // Tailscale Funnel offers session and durable routes, not attached ones: asking for attached is
    // refused as setup_required before any provider runs. The durable recipe is the one this
    // fixture runs elsewhere; the test needs only a usage the provider advertises.
    // Read with the refresh review itself uses: an unrefreshed list has not probed availability yet.
    const provider = (await service.inventory(true)).providers.find((item) => item.providerId === "tailscale-funnel")
    assert.equal(provider?.availability.durable?.state, "available", "the provider advertises the usage the test asks for")
    const shown = await review(service, "tailscale-funnel", { kind: "durable", routeId: "owner-route" })
    const applying = service.apply("operation-1", shown.id, consent(shown))
    await fixture.gate.reached
    fixture.gate.release()
    const started = await applying
    assert.equal(started.verification.status, "verified")
    assert.deepEqual(service.publishedOrigins(), [ORIGIN], "discovery names the address the start just proved")
    assert.equal(service.presentation(started).label, "Verified", "Settings agrees without waiting for a re-check")
  })
})

test("a review being shown approves its origin and no other", realLibrary, async () => {
  await withFixture(async (fixture) => {
    const service = await fixture.newService("boot-1")
    fixture.use(service)
    assert.equal(await fixture.ask("fixture.invalid"), 404)
    await review(service)
    assert.equal(await fixture.ask("fixture.invalid"), 200)
    assert.equal(await fixture.ask("other.invalid"), 404)
  })
})

test("a route whose cleanup is confirmed no longer approves its origin", realLibrary, async () => {
  await withFixture(async (fixture) => {
    const service = await fixture.newService("boot-1")
    fixture.use(service)
    const shown = await review(service)
    const applying = service.apply("operation-1", shown.id, consent(shown))
    await fixture.gate.reached
    fixture.gate.release()
    const route = await applying
    assert.equal(await fixture.ask("fixture.invalid"), 200)
    const stopped = await service.stop(route.handle.id, route.handle.generation, true)
    assert.equal(stopped.cleanup.state, "confirmed")
    assert.equal(await fixture.ask("fixture.invalid"), 404)
  })
})

test("a recovered unverified view grants no challenge authority", async () => {
  const { fakeRouteScenarios } = await import("@tnunamak/gozar/testing")
  const route = fakeRouteScenarios().find(route => route.handle.kind === "durable" && route.verification.status === "unverified")!
  const service = new ReachabilityService({ routeStatus: async () => route } as never, {
    identity: { instanceId: "fixture-instance", bootId: "fixture-boot" },
    hostCapabilities: {},
    query: { home: "/fixture", owner: "fixture-owner", schemaVersion: 1, target: "127.0.0.1:18765", requirements: {
      reach: "internet", transport: "https", address: "any", payloadAccess: "allow-provider", setup: "allow", protocols: [],
    } },
    prepare: async () => {}, acknowledgeDisconnect: async () => {},
  })
  await service.reconcileKnownHandle(route.handle, false)
  assert.equal(service.approvesChallengeAuthority(new URL(route.origin!).host), false)
  assert.deepEqual(service.publishedOrigins(), [])
})

// Discovery names a held route's address only while the cached row still proves
// it: usable, verified, its proof inside its validity, and no failed observation
// or check since. These drive the service's own transitions through a library
// stand-in whose status read and change watch the test can fail.
type FakeRoute = ReturnType<typeof import("@tnunamak/gozar/testing").fakeRouteScenarios>[number]

async function heldRouteService(t: import("node:test").TestContext, validForMs = 60 * 60_000) {
  const { fakeRouteScenarios } = await import("@tnunamak/gozar/testing")
  const scenario = fakeRouteScenarios().find(route =>
    route.handle.kind === "session" && route.verification.status === "verified" && route.cleanup.state === "none")!
  const validUntil = new Date(Date.now() + validForMs).toISOString()
  const fresh: FakeRoute = {
    ...scenario,
    expiresAt: { known: true, value: validUntil },
    verification: { ...scenario.verification, validUntil: { known: true, value: validUntil } },
  }
  const library = {
    current: fresh,
    statusError: null as Error | null,
    // When set, a check that has already read the route's status waits on it while it observes
    // the served target: a result read before anything the test does next stays in flight.
    targetGate: null as Promise<void> | null,
    statusReads: 0,
    // Answers for the next status reads, in order; then `current`.
    statusQueue: [] as FakeRoute[],
    failWatch: (() => {}) as (error: Error) => void,
    endWatch: () => {},
    // Delivers a regular state notification on the live watch, as the library does on a change.
    notify: (() => {}) as (route: FakeRoute) => void,
  }
  const api = {
    routeStatus: async () => {
      library.statusReads++
      const queued = library.statusQueue.shift()
      if (queued) return queued
      if (library.statusError) throw library.statusError
      return library.current
    },
    // Yields only what the test notifies; otherwise the watch fails (failWatch), ends cleanly
    // (endWatch) or is aborted.
    watchRoutes: ({ signal }: { signal: AbortSignal }) => (async function* () {
      let sequence = 0
      while (true) {
        const next = await new Promise<FakeRoute | null>((resolve, reject) => {
          library.notify = resolve
          library.failWatch = reject
          library.endWatch = () => resolve(null)
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        })
        if (!next) return
        yield { schemaVersion: 1, sequence: sequence++, type: "changed" as const, route: next }
      }
    })(),
    // The owner's re-review learns that this route's proof can no longer be refreshed.
    reviewRouteConsent: async () => {
      throw Object.assign(new Error("proof refresh unsupported"), { code: "proof_refresh_unsupported" })
    },
  }
  const service = new ReachabilityService(api as never, {
    identity: { instanceId: "fixture-instance", bootId: "fixture-boot" },
    hostCapabilities: {},
    query: { home: "/fixture", owner: "fixture-owner", schemaVersion: 1, target: "127.0.0.1:18765", requirements: {
      reach: "internet", transport: "https", address: "any", payloadAccess: "allow-provider", setup: "allow", protocols: [],
    } },
    prepare: async () => {}, acknowledgeDisconnect: async () => {},
    currentTarget: async () => {
      if (library.targetGate) await library.targetGate
      return "127.0.0.1:18765"
    },
  })
  t.after(() => service.closeObservers())
  await service.reconcileKnownHandle(fresh.handle, false)
  // What the owner's reachability view shows for the cached row, as the owner route projects it.
  const ownerLabel = () => service.presentation(service.state().routes.find(route => route.handle.id === fresh.handle.id)!).label
  return { fresh, library, origin: new URL(fresh.published!).origin, ownerLabel, service, validUntil }
}

test("a held route's origin is published while its proof is current and withdrawn once it is lost", async (t) => {
  const { fresh, library, origin, service } = await heldRouteService(t)
  assert.deepEqual(service.publishedOrigins(), [origin])
  library.current = { ...fresh, state: "lost", published: null, verification: { ...fresh.verification, status: "unverified" } }
  await service.check(fresh.handle.id, fresh.handle.generation)
  assert.deepEqual(service.publishedOrigins(), [])
})

test("a cached verified row whose proof has passed its validity is not published", async (t) => {
  const { origin, service, validUntil } = await heldRouteService(t)
  assert.deepEqual(service.publishedOrigins(Date.parse(validUntil) - 1), [origin])
  assert.deepEqual(service.publishedOrigins(Date.parse(validUntil)), [])
  const stale = await heldRouteService(t, -1)
  assert.deepEqual(stale.service.publishedOrigins(), [])
})

test("when the change watch fails, the route's address is withdrawn until a fresh check proves it", async (t) => {
  const { fresh, library, origin, service } = await heldRouteService(t)
  assert.deepEqual(service.publishedOrigins(), [origin])
  library.failWatch(new Error("watch lost"))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(service.publishedOrigins(), [], "an unobservable route no longer vouches for its address")
  await service.check(fresh.handle.id, fresh.handle.generation)
  assert.deepEqual(service.publishedOrigins(), [origin], "a fresh verified observation restores it")
})

test("when the change watch ends without a stop, the route's address is withdrawn", async (t) => {
  const { fresh, origin, library, service } = await heldRouteService(t)
  assert.deepEqual(service.publishedOrigins(), [origin])
  library.endWatch()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(service.publishedOrigins(), [], "a route no one is watching no longer vouches for its address")
  await service.check(fresh.handle.id, fresh.handle.generation)
  assert.deepEqual(service.publishedOrigins(), [origin], "a fresh verified observation restores it")
})

test("a check in flight when the watch is lost cannot republish the address it observed before the loss", async (t) => {
  const { fresh, library, origin, ownerLabel, service } = await heldRouteService(t)
  assert.deepEqual(service.publishedOrigins(), [origin])
  assert.equal(ownerLabel(), "Verified")
  let release = () => {}
  library.targetGate = new Promise<void>(resolve => { release = resolve })
  const reads = library.statusReads
  const inFlight = service.check(fresh.handle.id, fresh.handle.generation)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(library.statusReads, reads + 1, "the check has its verified result in hand before the loss")
  library.endWatch()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(service.publishedOrigins(), [])
  release()
  const answer = await inFlight
  assert.equal(answer.verification.status, "verified", "the answer still carries the verified row")
  assert.deepEqual(service.publishedOrigins(), [], "a verified answer read before the loss does not restore the address")
  assert.notEqual(ownerLabel(), "Verified", "the owner is not told the address works while discovery hides it")
  assert.equal(service.presentation(answer).label, "Unpublished", "the check's own answer is not a success")
  assert.equal(service.state().reasons[fresh.handle.id], "route_observation_unavailable")
  library.targetGate = null
  await service.check(fresh.handle.id, fresh.handle.generation)
  assert.deepEqual(service.publishedOrigins(), [origin], "a check started after the loss restores it")
  assert.equal(ownerLabel(), "Verified")
  assert.equal(service.state().reasons[fresh.handle.id], undefined, "the outage reason clears with that recovery")
})

test("the owner's view stops showing Verified once the route's address is withdrawn", async (t) => {
  const { fresh, library, ownerLabel, service } = await heldRouteService(t)
  assert.equal(ownerLabel(), "Verified")
  library.failWatch(new Error("watch lost"))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(service.publishedOrigins(), [])
  assert.equal(ownerLabel(), "Unpublished")
  assert.equal(service.state().reasons[fresh.handle.id], "route_observation_unavailable")
  library.statusError = Object.assign(new Error("provider unavailable"), { code: "provider_unavailable" })
  await assert.rejects(service.check(fresh.handle.id, fresh.handle.generation))
  assert.equal(service.state().reasons[fresh.handle.id], "route_observation_unavailable", "a failed check is no recovery")
  assert.equal(ownerLabel(), "Unpublished")
})

test("after a failed check, a watch notification of the cached verified row does not restore the address", async (t) => {
  const { fresh, library, origin, ownerLabel, service } = await heldRouteService(t)
  library.statusError = Object.assign(new Error("provider unavailable"), { code: "provider_unavailable" })
  await assert.rejects(service.check(fresh.handle.id, fresh.handle.generation))
  assert.deepEqual(service.publishedOrigins(), [])
  library.notify(fresh)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(service.state().routes.find(route => route.handle.id === fresh.handle.id), fresh, "the watcher delivered the row")
  assert.deepEqual(service.publishedOrigins(), [], "a notification is not a new proof")
  assert.equal(ownerLabel(), "Unpublished")
  library.statusError = null
  await service.check(fresh.handle.id, fresh.handle.generation)
  assert.deepEqual(service.publishedOrigins(), [origin], "a passing check after the failure restores it")
  assert.equal(ownerLabel(), "Verified")
})

test("after a check returns a failed proof, a watch notification of the older verified row does not restore the address", async (t) => {
  const { fresh, library, origin, ownerLabel, service } = await heldRouteService(t)
  library.current = { ...fresh, published: null, verification: { ...fresh.verification, status: "unverified" } }
  const answer = await service.check(fresh.handle.id, fresh.handle.generation)
  assert.equal(service.presentation(answer).label, "Unpublished")
  assert.deepEqual(service.publishedOrigins(), [])
  library.notify(fresh)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(service.state().routes.find(route => route.handle.id === fresh.handle.id), fresh, "the watcher delivered the row")
  assert.deepEqual(service.publishedOrigins(), [], "a notification is not a new proof")
  assert.equal(ownerLabel(), "Unpublished")
  library.current = fresh
  await service.check(fresh.handle.id, fresh.handle.generation)
  assert.deepEqual(service.publishedOrigins(), [origin], "a passing check after the failure restores it")
  assert.equal(ownerLabel(), "Verified")
})

test("a re-review that finds proof refresh unsupported withdraws the address from discovery too", async (t) => {
  const { fresh, origin, ownerLabel, service } = await heldRouteService(t)
  assert.deepEqual(service.publishedOrigins(), [origin])
  await assert.rejects(service.reviewRuntime(fresh.handle.id, fresh.handle.generation), { code: "proof_refresh_unsupported" })
  assert.deepEqual(service.publishedOrigins(), [], "discovery stops naming an address the owner is told is stop-only")
  assert.notEqual(ownerLabel(), "Verified")
})

test("a background refresh and an owner recheck that overlap end with the later observation: a pass then a failure is not proven", async (t) => {
  const { fresh, library, ownerLabel, service } = await heldRouteService(t)
  const failed: FakeRoute = { ...fresh, published: null, verification: { ...fresh.verification, status: "unverified" } }
  library.statusQueue = [fresh, failed]
  let release = () => {}
  library.targetGate = new Promise<void>(resolve => { release = resolve })
  // Both start together, as the refresh loop and the owner's Check now button can.
  const refresh = service.check(fresh.handle.id, fresh.handle.generation)
  const recheck = service.check(fresh.handle.id, fresh.handle.generation)
  await new Promise(resolve => setImmediate(resolve))
  release()
  await refresh
  const answer = await recheck
  assert.deepEqual(service.publishedOrigins(), [], "the failure observed last stands")
  assert.notEqual(ownerLabel(), "Verified")
  assert.equal(service.presentation(answer).label, "Unpublished", "the recheck's own answer is the failure")
})

// One Turn on of an attached route through a stub provider whose answer the test releases, with the
// desktop host's shape: the listener it serves is read live with currentTarget. `targetRead` is what
// that read does once the provider has answered (until then it reports `listener`). The start runs
// through the real operation journal, so each test can read how the start was recorded.
async function stubbedStart(t: import("node:test").TestContext, input: {
  queryTarget?: string
  targetRead?: () => Promise<string>
} = {}) {
  const { fakeRouteScenarios } = await import("@tnunamak/gozar/testing")
  const { ReachabilityOperations } = await import("../server/reachability/operations.ts")
  const listener = "127.0.0.1:18765"
  const scenario = fakeRouteScenarios({ target: listener }).find(route =>
    route.handle.kind === "attached" && route.verification.status === "verified" && route.cleanup.state === "none")!
  const until = new Date(Date.now() + 60 * 60_000).toISOString()
  const started: FakeRoute = {
    ...scenario,
    expiresAt: { known: true, value: until },
    verification: { ...scenario.verification, validUntil: { known: true, value: until } },
  }
  let answered = false
  let answer: (route: FakeRoute) => void = () => {}
  let exposed = () => {}
  const exposeCalled = new Promise<void>(resolve => { exposed = resolve })
  const closes: unknown[] = []
  let statusReads = 0
  const settingsApplied: string[] = []
  // `closeGate`, when set, holds every provider close until it settles; `closeStarted` resolves
  // at the first close. `onAcknowledge` sees every disconnect acknowledgment, in order.
  // `routeStatus` and `targetRead`, when set, answer every check's provider call and live listener read.
  const controls = {
    closeGate: null as Promise<void> | null,
    onAcknowledge: async () => {},
    routeStatus: null as ((handle: { id: string }) => Promise<FakeRoute>) | null,
    targetRead: null as (() => Promise<string>) | null,
    // `watch`, when set, is the change feed for each watched handle; by default a feed never yields.
    watch: null as ((handle: { id: string }) => AsyncIterable<unknown> | null) | null,
  }
  let closeBegan = () => {}
  const closeStarted = new Promise<void>(resolve => { closeBegan = resolve })
  let allocated = started
  const service = new ReachabilityService({
    expose: (call: { operationId: string }) => new Promise<FakeRoute>(resolve => {
      // The allocation names its operation, as the library's does.
      allocated = { ...started, operationId: call.operationId }
      answer = (route) => { answered = true; resolve({ ...route, operationId: call.operationId }) }
      exposed()
    }),
    closeRoute: async (call: { handle: FakeRoute["handle"] }) => {
      closes.push(call.handle)
      closeBegan()
      if (controls.closeGate) await controls.closeGate
      return { ...allocated, handle: call.handle, state: "released", published: null, cleanup: { nextAction: null, state: "confirmed" } }
    },
    reviewRouteConsent: async () => { throw Object.assign(new Error("no re-proof"), { code: "proof_refresh_unsupported" }) },
    listProviders: async () => ({ providers: [] }),
    routeStatus: async (call: { handle: { id: string } }) => (statusReads++, controls.routeStatus ? controls.routeStatus(call.handle) : started),
    watchRoutes: ({ handle, signal }: { handle: { id: string }; signal: AbortSignal }) => controls.watch?.(handle) ?? (async function* () {
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
      yield* []
    })(),
  } as never, {
    acknowledgeDisconnect: () => controls.onAcknowledge(),
    currentTarget: async () => (controls.targetRead ? controls.targetRead() : answered && input.targetRead ? input.targetRead() : listener),
    hostSettings: {
      read: async () => ({ revision: "settings-1" }),
      apply: async (settings: { mode: string }) => {
        settingsApplied.push(settings.mode)
        return { confinement: { known: true, value: true }, target: { known: true, value: "127.0.0.1:18766" } }
      },
    },
    identity: { bootId: "fixture-boot", instanceId: "fixture-instance" },
    query: { home: "/fixture", target: input.queryTarget ?? "" },
  } as never)
  t.after(() => service.closeObservers())
  // A review shown for the live listener, as review() builds it from currentTarget.
  const inner = service as unknown as { reviews: Map<string, unknown>; lifecycle: unknown }
  inner.reviews.set("rev-1", {
    candidate: {
      candidateToken: "tok",
      configuration: { revision: "r1", values: {} },
      consent: { consentFactsDigest: "consent-v1:abc", disclosures: {}, facts: [], scope: { kind: "route" } },
      consentFactsDigest: "consent-v1:abc",
      disclosure: { revision: "1" },
      expiresAt: "2999-01-01T00:00:00.000Z",
      ownership: "gozar-owned",
      providerId: "tailscale-funnel",
    },
    draftId: "d1",
    id: "rev-1",
    query: { target: listener, usage: { kind: "attached" } },
  })
  inner.lifecycle = { ...initialLifecycle(), approvalIdentity: "rev-1", phase: "review" }
  const root = mkdtempSync(join(tmpdir(), "reachability-stubbed-start-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const journal = new ReachabilityOperations(root, true)
  const { operationId } = await journal.start("start", null, (id) =>
    service.apply(id, "rev-1", { acknowledgeDisconnect: true, consentFactsDigest: "consent-v1:abc", kind: "route" }))
  // The start's journal record once the start has settled either way.
  const recorded = async () => (await journal.idle(), journal.read(operationId))
  const notVerified = () => service.state().routes.every(route => service.presentation(route).label !== "Verified")
  return { answer: () => answer(started), closeStarted, closes, controls, exposeCalled, journal, notVerified, origin: new URL(started.published!).origin, recorded, service, settingsApplied, statusReads: () => statusReads }
}

// The desktop host's query names no target. A first Turn on whose start returns a passing proof of
// the live listener is live at once, before any check, because the start is the proof.
test("a desktop's first Turn on is offered by discovery and shown Verified at once, with no check yet", async (t) => {
  const start = await stubbedStart(t)
  await start.exposeCalled
  start.answer()
  const record = await start.recorded()
  assert.equal(record.stage, "settled")
  assert.equal(record.failureCode, null)
  assert.equal(start.statusReads(), 0, "no check has run")
  assert.deepEqual(start.service.publishedOrigins(), [start.origin], "discovery names the address the start proved")
  assert.equal(start.notVerified(), false, "Settings agrees without waiting for a re-check")
})

// Saving a new port in one tab while Turn on waits on its provider in another: the provider then
// answers with a passing proof of the old listener.
test("a port saved while a Turn on waits on its provider supersedes that start, which closes its route and reads as not turned on", async (t) => {
  const start = await stubbedStart(t)
  await start.exposeCalled
  await start.service.applyHostSettings({ expectedRevision: "settings-1", mode: "route", port: 18766 }, true)
  start.answer()
  const record = await start.recorded()
  assert.equal(start.closes.length, 1, "the start closes its own route, once")
  assert.equal(record.stage, "settled", "a supersession whose close confirmed is settled, not possibly live")
  assert.equal(record.cleanupConfirmed, true)
  assert.equal(record.failureCode, "operation_superseded")
  assert.deepEqual(start.service.publishedOrigins(), [], "discovery never names the old listener's address")
  assert.ok(start.notVerified(), "Settings never shows it working")
})

// Remote access turned Off while the start, its provider already answered, reads the live listener.
test("an Off saved while a finished start reads its listener: the start alone closes its route, once", async (t) => {
  let readDone = () => {}
  const reading = new Promise<void>(resolve => { readDone = resolve })
  let readStarted = () => {}
  const readCalled = new Promise<void>(resolve => { readStarted = resolve })
  const start = await stubbedStart(t, { targetRead: async () => { readStarted(); await reading; return "127.0.0.1:18765" } })
  await start.exposeCalled
  start.answer()
  await readCalled
  await start.service.applyHostSettings({ expectedRevision: "settings-1", mode: "off", port: null }, true)
  assert.deepEqual(start.settingsApplied, ["off"])
  assert.equal(start.closes.length, 0, "Off has nothing installed to close while the start still owns its allocation")
  readDone()
  const record = await start.recorded()
  assert.equal(start.closes.length, 1, "one close, by the start")
  assert.equal(record.stage, "settled")
  assert.equal(record.cleanupConfirmed, true)
  assert.deepEqual(start.service.publishedOrigins(), [])
  assert.ok(start.notVerified())
})

// A start that a port save replaced is closing its own route, and remote access is turned Off
// meanwhile. Off's stop of the same route waits on the disconnect acknowledgment while the start's
// close confirms: it must keep that confirmation and not close the route again.
test("an Off that arrives while a replaced start's close is running keeps that close's confirmation and closes nothing more", async (t) => {
  const start = await stubbedStart(t)
  await start.exposeCalled
  await start.service.applyHostSettings({ expectedRevision: "settings-1", mode: "route", port: 18766 }, true)
  let releaseClose = () => {}
  start.controls.closeGate = new Promise<void>(resolve => { releaseClose = resolve })
  start.answer()
  await start.closeStarted
  // Off: its own acknowledgment passes; the one its stop of the route awaits is held.
  let acknowledgments = 0
  let releaseAck = () => {}
  let stopWaiting = () => {}
  const stopAcknowledging = new Promise<void>(resolve => { stopWaiting = resolve })
  start.controls.onAcknowledge = async () => {
    acknowledgments += 1
    if (acknowledgments === 2) {
      stopWaiting()
      await new Promise<void>(resolve => { releaseAck = resolve })
    }
  }
  const off = start.service.applyHostSettings({ expectedRevision: "settings-1", mode: "off", port: null }, true)
  await stopAcknowledging
  releaseClose()
  const record = await start.recorded()
  releaseAck()
  await off
  assert.equal(start.closes.length, 1, "the route is closed once, by the start")
  assert.equal(record.stage, "settled")
  assert.equal(record.cleanupConfirmed, true)
  assert.equal(record.failureCode, "operation_superseded")
  const route = start.service.state().routes[0]
  assert.equal(route?.cleanup.state, "confirmed", "Off kept the confirmed cleanup")
  assert.deepEqual(start.service.publishedOrigins(), [])
})

// Shutdown begins while a replaced start is closing its own route. Shutdown shares that close and
// records the confirmation before the start's failure is recorded.
test("a shutdown that records a replaced start's confirmed close first still leaves the start reading as not turned on", async (t) => {
  const start = await stubbedStart(t)
  await start.exposeCalled
  await start.service.applyHostSettings({ expectedRevision: "settings-1", mode: "route", port: 18766 }, true)
  let releaseClose = () => {}
  start.controls.closeGate = new Promise<void>(resolve => { releaseClose = resolve })
  start.answer()
  await start.closeStarted
  const shutdown = start.service.shutdown(5_000, start.journal)
  releaseClose()
  await shutdown
  const record = await start.recorded()
  assert.equal(start.closes.length, 1, "shutdown shared the start's close")
  assert.equal(record.stage, "settled")
  assert.equal(record.cleanupConfirmed, true)
  assert.equal(record.failureCode, "operation_superseded", "the start's failure survives the earlier confirmation")
})

// The deadline passed while the start's close was still running, so shutdown wrote the route as
// owed; the close then confirmed. The start's own failure reaches the journal last and must still
// say the start was replaced, whether its own close confirmed or not.
test("a replaced start that shutdown first wrote as owed keeps its own failure code", async (t) => {
  const { ReachabilityOperations } = await import("../server/reachability/operations.ts")
  const root = mkdtempSync(join(tmpdir(), "reachability-owed-then-replaced-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const journal = new ReachabilityOperations(root, true)
  for (const [n, laterConfirmed, ownClose] of [[1, true, "confirmed"], [2, false, "unknown"]] as const) {
    let fail: (error: unknown) => void = () => {}
    const { operationId } = await journal.start("start", null, () => new Promise((_resolve, reject) => { fail = reject }))
    const handle = { id: `route-${n}`, generation: 1, kind: "attached" } as const
    await journal.recordCleanupUnconfirmed(operationId, handle)
    if (laterConfirmed) await journal.recordRecovered(operationId, { cleanup: { nextAction: null, state: "confirmed" }, handle } as never)
    fail(Object.assign(new Error("replaced"), { code: "operation_superseded", route: { cleanup: { state: ownClose }, handle } }))
    await journal.idle()
    const record = await journal.read(operationId)
    assert.equal(record.failureCode, "operation_superseded", `case ${n}: the owed-route default gives way to the start's own code`)
    assert.equal(record.cleanupConfirmed, laterConfirmed, `case ${n}: the cleanup evidence stays as recorded`)
  }
})

// A stale Settings page still names an earlier route (A) the app has closed, while the current
// route (B) is verified. A's check failing at its provider is about A alone: B stays offered and
// Verified, and the lifecycle that follows B does not move. A failed or empty listener read is
// different: it is evidence about every route, so it withdraws B too.
test("a check of an earlier, closed route that fails at its provider leaves the current route offered and Verified", async (t) => {
  const start = await stubbedStart(t)
  await start.exposeCalled
  start.answer()
  assert.equal((await start.recorded()).failureCode, null)
  const { service } = start
  const current = service.state().routes[0]!
  const offered = () => assert.deepEqual(service.publishedOrigins(), [start.origin], "discovery still offers the current route")
  const verified = () => assert.equal(service.presentation(service.state().routes.find(route => route.handle.id === current.handle.id)!).label, "Verified")
  offered()
  const inner = service as unknown as { routes: Map<string, FakeRoute> }
  const held = inner.routes.get(current.handle.id)!
  const earlier = { ...held, cleanup: { nextAction: null, state: "confirmed" }, handle: { ...held.handle, id: "earlier-route" }, published: null } as FakeRoute
  inner.routes.set("earlier-route", earlier)
  const phase = service.state().lifecycle.phase
  // Alone: A's provider call is refused.
  const gone = () => Object.assign(new Error("gone"), { code: "route_not_found" })
  start.controls.routeStatus = async (handle) => { if (handle.id === "earlier-route") throw gone(); return held }
  await assert.rejects(service.check("earlier-route", earlier.handle.generation), { code: "route_not_found" })
  offered()
  verified()
  assert.equal(service.state().lifecycle.phase, phase, "the lifecycle of the current route does not move")
  // Synchronized: A's provider call is held while B's check runs and passes, then refused.
  let asked = () => {}
  const askedA = new Promise<void>(resolve => { asked = resolve })
  let refuse = () => {}
  const refused = new Promise<void>(resolve => { refuse = resolve })
  start.controls.routeStatus = async (handle) => {
    if (handle.id !== "earlier-route") return held
    asked()
    await refused
    throw gone()
  }
  const stale = service.check("earlier-route", earlier.handle.generation)
  await askedA
  await service.check(current.handle.id, current.handle.generation)
  refuse()
  await assert.rejects(stale, { code: "route_not_found" })
  offered()
  verified()
  assert.equal(service.state().lifecycle.phase, "verified")
  // A's provider answers, but the live listener read returns nothing: no proof can count.
  start.controls.routeStatus = async (handle) => (handle.id === "earlier-route" ? earlier : held)
  start.controls.targetRead = async () => null as unknown as string
  await service.check("earlier-route", earlier.handle.generation)
  assert.deepEqual(service.publishedOrigins(), [], "an empty listener read withdraws every route")
})

// A Turn on whose route (B) is verified and followed, plus an earlier route (A) the service still
// holds and a stale Settings page still names. `intact` asserts B is untouched: offered, Verified,
// and its lifecycle (the Settings card, and what keeps its checks renewing) still verified on B.
async function currentAndEarlier(t: import("node:test").TestContext, earlierClosed: boolean) {
  const start = await stubbedStart(t)
  await start.exposeCalled
  start.answer()
  assert.equal((await start.recorded()).failureCode, null)
  const { service } = start
  const inner = service as unknown as { routes: Map<string, FakeRoute>; watch(handle: FakeRoute["handle"]): void }
  const held = inner.routes.get(service.state().routes[0]!.handle.id)!
  const earlier = {
    ...held,
    handle: { ...held.handle, id: "earlier-route" },
    ...(earlierClosed ? { cleanup: { nextAction: null, state: "confirmed" }, published: null } : {}),
  } as FakeRoute
  inner.routes.set("earlier-route", earlier)
  const intact = (when: string) => {
    assert.deepEqual(service.publishedOrigins(), [start.origin], `${when}: discovery still offers the current route`)
    const shown = service.state().routes.find(route => route.handle.id === held.handle.id)!
    assert.equal(service.presentation(shown).label, "Verified", `${when}: Settings still shows it Verified`)
    assert.equal(service.state().lifecycle.phase, "verified", `${when}: its lifecycle does not move`)
    assert.equal(service.state().lifecycle.handle?.id, held.handle.id, `${when}: the lifecycle still follows it`)
  }
  intact("before")
  return { earlier, held, inner, intact, service, start }
}

// A's check starts while A is the route the lifecycle follows. A is then replaced by B, whose own
// check starts before A's provider call fails. A's failure is about A: B's check still passes,
// so B is offered, Verified, and its lifecycle verified (which keeps its checks renewing).
test("a check that began on a route since replaced cannot interrupt the new route's check when it fails", async (t) => {
  const start = await stubbedStart(t)
  await start.exposeCalled
  start.answer()
  assert.equal((await start.recorded()).failureCode, null)
  const { service } = start
  const inner = service as unknown as { routes: Map<string, FakeRoute>; lifecycle: { epoch: number; handle: unknown; phase: string } }
  const replaced = inner.routes.get(service.state().routes[0]!.handle.id)!
  const next = { ...replaced, handle: { ...replaced.handle, id: "next-route" } } as FakeRoute
  const held = (id: string) => {
    let asked = () => {}
    const reached = new Promise<void>(resolve => { asked = resolve })
    let settle: (ok: boolean) => void = () => {}
    const outcome = new Promise<boolean>(resolve => { settle = resolve })
    return { asked, outcome, reached, settle, id }
  }
  const calls = [held(replaced.handle.id), held(next.handle.id)]
  start.controls.routeStatus = async (handle) => {
    const call = calls.find(item => item.id === handle.id)!
    call.asked()
    if (!(await call.outcome)) throw Object.assign(new Error("gone"), { code: "route_not_found" })
    return handle.id === next.handle.id ? next : replaced
  }
  const [stale, fresh] = calls as [typeof calls[0], typeof calls[0]]
  const staleCheck = service.check(replaced.handle.id, replaced.handle.generation)
  await stale.reached
  // The replacement, as a stop and a new start leave it: B held and followed, two epochs on.
  inner.routes.set(next.handle.id, next)
  inner.lifecycle = { ...inner.lifecycle, epoch: inner.lifecycle.epoch + 2, handle: next.handle, phase: "verified" }
  const freshCheck = service.check(next.handle.id, next.handle.generation)
  await fresh.reached
  stale.settle(false)
  await assert.rejects(staleCheck, { code: "route_not_found" })
  fresh.settle(true)
  await freshCheck
  assert.deepEqual(service.publishedOrigins(), [start.origin], "discovery offers the new route")
  assert.equal(service.presentation(next).label, "Verified")
  assert.equal(service.state().lifecycle.phase, "verified", "the new route's lifecycle reads verified, so its checks keep renewing")
  assert.equal(service.state().lifecycle.handle?.id, next.handle.id)
})

// A's change feed reports A no longer published, then ends. Both are about A only.
test("an earlier route's watch reporting it unpublished, then ending, leaves the current route untouched", async (t) => {
  const { earlier, inner, intact, start } = await currentAndEarlier(t, false)
  let ended = () => {}
  const feedEnded = new Promise<void>(resolve => { ended = resolve })
  start.controls.watch = (handle) => handle.id !== earlier.handle.id ? null : (async function* () {
    yield { route: { ...earlier, published: null, verification: { ...earlier.verification, status: "unverified" } }, type: "changed" }
    ended()
  })()
  inner.watch(earlier.handle)
  await feedEnded
  await new Promise(resolve => setImmediate(resolve))
  intact("after the earlier route's watch")
})

// A stale page stops A, which is still owed. Only A is closed.
test("a stale page's Stop of an earlier route closes that route only", async (t) => {
  const { earlier, intact, service, start } = await currentAndEarlier(t, false)
  const closed = await service.stop(earlier.handle.id, earlier.handle.generation, true)
  assert.equal(closed.cleanup.state, "confirmed")
  assert.deepEqual(start.closes, [earlier.handle], "one close, of the earlier route")
  intact("after the earlier route's Stop")
})

// A stale page opens the runtime review of A and the provider says A cannot be re-proven.
test("a stale page's runtime review of an earlier route that cannot be re-proven leaves the current route untouched", async (t) => {
  const { earlier, intact, service } = await currentAndEarlier(t, true)
  await assert.rejects(service.reviewRuntime(earlier.handle.id, earlier.handle.generation), { code: "proof_refresh_unsupported" })
  intact("after the earlier route's runtime review")
})

// After an earlier settings save the host's query names the old listener. If the live read then
// fails or returns nothing, the start's proof is judged against no target, not that cached one.
for (const [what, targetRead] of [
  ["fails", async () => { throw new Error("listener gone") }],
  ["returns nothing", async () => null as unknown as string],
] as const) {
  test(`when the live listener read ${what} after the provider answers, the start's proof is not counted`, async (t) => {
    const start = await stubbedStart(t, { queryTarget: "127.0.0.1:18765", targetRead })
    await start.exposeCalled
    start.answer()
    const record = await start.recorded()
    assert.equal(record.stage, "settled", "the route started; only its proof is not counted")
    assert.deepEqual(start.service.publishedOrigins(), [])
    assert.ok(start.notVerified())
  })
}

test("a check that returns an expired proof after the watch was lost keeps the address withdrawn and the reason", async (t) => {
  const { fresh, library, ownerLabel, service } = await heldRouteService(t)
  library.endWatch()
  await new Promise(resolve => setImmediate(resolve))
  const expired = new Date(Date.now() - 1_000).toISOString()
  library.current = { ...fresh, verification: { ...fresh.verification, validUntil: { known: true, value: expired } } }
  await service.check(fresh.handle.id, fresh.handle.generation)
  assert.deepEqual(service.publishedOrigins(), [])
  assert.equal(ownerLabel(), "Unpublished")
  assert.equal(service.state().reasons[fresh.handle.id], "route_observation_unavailable", "an expired proof is no recovery")
})

test("a failed check withdraws the route's address", async (t) => {
  const { fresh, library, origin, service } = await heldRouteService(t)
  assert.deepEqual(service.publishedOrigins(), [origin])
  library.statusError = Object.assign(new Error("provider unavailable"), { code: "provider_unavailable" })
  await assert.rejects(service.check(fresh.handle.id, fresh.handle.generation))
  assert.deepEqual(service.publishedOrigins(), [])
})

test("a background proof refresh that throws withdraws the route's address with no caller involved", { timeout: 20_000 }, async (t) => {
  const { library, origin, service } = await heldRouteService(t)
  assert.deepEqual(service.publishedOrigins(), [origin])
  library.statusError = Object.assign(new Error("provider unavailable"), { code: "provider_unavailable" })
  const deadline = Date.now() + 15_000
  while (service.publishedOrigins().length > 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.deepEqual(service.publishedOrigins(), [])
})

test("an own-address route: after a restart its origin is still approved and recovery leaves the route alone", realLibrary, async () => {
  await withFixture(async (fixture) => {
    const before = await fixture.newService("boot-1")
    fixture.use(before)
    const shown = await review(before)
    const applying = before.apply("operation-1", shown.id, consent(shown))
    await fixture.gate.reached
    fixture.gate.release()
    const started = await applying
    assert.equal(started.published, ORIGIN)

    const after = await fixture.newService("boot-2")
    fixture.use(after)
    assert.equal(await fixture.ask("fixture.invalid"), 404)
    assert.deepEqual(await after.recoverFromLibrary(), { closed: 0, failed: 0, reproved: 0 })
    assert.equal(await fixture.ask("fixture.invalid"), 200)
    assert.equal(await fixture.ask("other.invalid"), 404)
    // The service approves the origin but does not own the route: it holds nothing
    // to list, stop or clean up, and shutting it down leaves the route published.
    assert.equal(after.state().routes.length, 0)
    assert.deepEqual(after.publishedOrigins(), [], "a route this service does not hold is never published by it")
    await after.shutdown(100, { requestStop: async () => {}, recordRecovered: async () => {}, recordCleanupUnconfirmed: async () => {} } as never)
    assert.equal(await fixture.ask("fixture.invalid"), 200)
  })
})
