// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { initialLifecycle } from "../../server/reachability/lifecycle.ts"
import { ReachabilityService } from "../../server/reachability/service.ts"

export type FakeRoute = ReturnType<typeof import("@tnunamak/gozar/testing").fakeRouteScenarios>[number]

// One Turn on of an attached route through a stub provider whose answer the test releases, with the
// desktop host's shape: the listener it serves is read live with currentTarget. `targetRead` is what
// that read does once the provider has answered (until then it reports `listener`). The start runs
// through the real operation journal, so each test can read how the start was recorded.
export async function stubbedStart(t: TestContext, input: {
  queryTarget?: string
  targetRead?: () => Promise<string>
  /** Fields of the started route to replace, such as a provider's own address shape. */
  route?: (base: FakeRoute) => FakeRoute
} = {}) {
  const { fakeRouteScenarios } = await import("@tnunamak/gozar/testing")
  const { ReachabilityOperations } = await import("../../server/reachability/operations.ts")
  const listener = "127.0.0.1:18765"
  const scenario = fakeRouteScenarios({ target: listener }).find(route =>
    route.handle.kind === "attached" && route.verification.status === "verified" && route.cleanup.state === "none")!
  const until = new Date(Date.now() + 60 * 60_000).toISOString()
  const base: FakeRoute = {
    ...scenario,
    expiresAt: { known: true, value: until },
    verification: { ...scenario.verification, validUntil: { known: true, value: until } },
  }
  const started = input.route ? input.route(base) : base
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
    // `reviewConsent` and `approveConsent`, when set, answer the runtime consent review and approval.
    reviewConsent: null as ((call: { handle: { id: string } }) => Promise<unknown>) | null,
    approveConsent: null as ((call: { handle: { id: string } }) => Promise<FakeRoute>) | null,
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
    reviewRouteConsent: async (call: { handle: { id: string } }) => {
      if (controls.reviewConsent) return controls.reviewConsent(call)
      throw Object.assign(new Error("no re-proof"), { code: "proof_refresh_unsupported" })
    },
    approveRouteConsent: async (call: { handle: { id: string } }) => {
      if (controls.approveConsent) return controls.approveConsent(call)
      throw new Error("no approval answer set")
    },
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
      consent: { consentFactsDigest: "consent-v1:abc", disclosures: {}, facts: [], scope: { kind: "route", operationalScope: "fixture-library-operational-route" } },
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
