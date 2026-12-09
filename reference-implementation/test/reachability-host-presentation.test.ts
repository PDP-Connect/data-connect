// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import test from "node:test"
import type { RouteView } from "@tnunamak/gozar"
import { fakeRouteScenarios } from "@tnunamak/gozar/testing"
import { ReachabilityService } from "../server/reachability/service.ts"

// The library's fixtures carry this identity in their proof subjects.
const SAME_BOOT = { bootId: "fixture-boot", instanceId: "fixture-instance" }
const TARGET = "127.0.0.1:7663"

function scenarios(kind: RouteView["handle"]["kind"]) {
  const all = fakeRouteScenarios({ target: TARGET }).filter((route) => route.handle.kind === kind)
  const pick = (state: RouteView["routeState"]) => {
    const route = all.find((item) => item.routeState === state)
    assert.ok(route, `${kind}/${state}`)
    return { ...route, handle: { ...route.handle, id: `${kind}-${state}` } }
  }
  return { detected: pick("detected"), unconfirmed: pick("cleanup-unconfirmed"), verified: pick("verified") }
}

// A service holding `route` after a passing check of it: the owner's label is Verified only for a
// route the service itself proved, so each case starts from that proof and varies one fact.
async function service(t: import("node:test").TestContext, input: { route: RouteView; identity?: { bootId: string; instanceId: string } }) {
  const api = {
    routeStatus: async () => input.route,
    // Never yields; aborted when the test ends.
    watchRoutes: ({ signal }: { signal: AbortSignal }) => (async function* () {
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
      yield* []
    })(),
  }
  const held = new ReachabilityService(api as never, {
    identity: input.identity ?? SAME_BOOT,
    query: { target: TARGET },
  } as never)
  t.after(() => held.closeObservers())
  await held.reconcileKnownHandle(input.route.handle, false)
  return { service: held }
}

// The fixtures' address. Discovery and the owner's label read one proof record, so each case
// asserts both: Verified with the address offered, or not Verified with nothing offered.
const ORIGIN = "https://screen.example.invalid"
const verified = { label: "Verified", discovery: [ORIGIN] }
const unpublished = { label: "Unpublished", discovery: [] }
async function verdict(t: import("node:test").TestContext, route: RouteView, identity?: { bootId: string; instanceId: string }) {
  const { service: held } = await service(t, identity ? { route, identity } : { route })
  return { label: held.presentation(route).label, discovery: held.publishedOrigins() }
}

test("presentation says Verified only for current proof of this boot and instance", async (t) => {
  const route = scenarios("attached").verified
  const now = Date.now()
  const fresh = {
    ...route,
    expiresAt: { known: true as const, value: new Date(now + 60_000).toISOString() },
    verification: {
      ...route.verification,
      checkedAt: new Date(now - 1000).toISOString(),
      observedAt: new Date(now - 1000).toISOString(),
      validUntil: { known: true as const, value: new Date(now + 60_000).toISOString() },
    },
  }
  assert.deepEqual(await verdict(t, fresh), verified)
  assert.deepEqual(await verdict(t, fresh, { bootId: "new-boot", instanceId: "fixture-instance" }), unpublished, "a proof from a previous boot")
  assert.deepEqual(await verdict(t, fresh, { bootId: "fixture-boot", instanceId: "another" }), unpublished, "a proof from another instance")
  const otherTarget = { ...fresh, verification: { ...fresh.verification, subject: { ...fresh.verification.subject!, target: "127.0.0.1:9999" } } }
  assert.deepEqual(await verdict(t, otherTarget), unpublished, "a proof of a target this process does not serve")
  const pastDeadline = { ...fresh, expiresAt: { known: true as const, value: new Date(now - 1).toISOString() } }
  assert.deepEqual(await verdict(t, pastDeadline), unpublished, "a route past its deadline")
  const expired = {
    ...fresh,
    verification: { ...fresh.verification, validUntil: { known: true as const, value: new Date(now - 1).toISOString() } },
  }
  assert.deepEqual(await verdict(t, expired), unpublished)
  const unproven = { ...fresh, published: null, verification: { ...fresh.verification, status: "unverified" as const } }
  assert.deepEqual(await verdict(t, unproven), unpublished)
})

// The shape an owner-managed durable route reports: it has no expiry to observe.
function ownerManagedRoute(now: number): RouteView {
  const base = scenarios("durable").verified
  return {
    ...base,
    expiresAt: { known: false as const, reason: "not-observed" },
    handle: { ...base.handle, kind: "external" },
    verification: {
      ...base.verification,
      checkedAt: new Date(now - 1000).toISOString(),
      observedAt: new Date(now - 1000).toISOString(),
      validUntil: { known: true as const, value: new Date(now + 14_000).toISOString() },
    },
  }
}

test("a route with no observable expiry presents as Verified while its proof is fresh", async (t) => {
  const now = Date.now()
  const route = ownerManagedRoute(now)
  // Control: the same route with an expiry that has not passed is Verified, so the missing expiry is the only difference.
  const bounded = { ...route, expiresAt: { known: true as const, value: new Date(now + 60_000).toISOString() } }
  assert.deepEqual(await verdict(t, bounded), verified)
  assert.deepEqual(await verdict(t, route), verified)
})

test("an unknown route expiry never outlives the proof, and a known past expiry still blocks", async (t) => {
  const now = Date.now()
  const route = ownerManagedRoute(now)
  const lapsed = {
    ...route,
    verification: { ...route.verification, validUntil: { known: true as const, value: new Date(now - 1).toISOString() } },
  }
  assert.deepEqual(await verdict(t, lapsed), unpublished)
  const unboundedProof = { ...route, verification: { ...route.verification, validUntil: { known: false as const, reason: "not-observed" } } }
  assert.deepEqual(await verdict(t, unboundedProof as RouteView), unpublished)
  const expired = { ...route, expiresAt: { known: true as const, value: new Date(now - 1).toISOString() } }
  assert.deepEqual(await verdict(t, expired), unpublished)
  assert.deepEqual(await verdict(t, route, { bootId: "new-boot", instanceId: "fixture-instance" }), unpublished)
})
