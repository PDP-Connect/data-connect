// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"
import type { BrowserContext } from "playwright"
import { withSceneBrowserContext } from "./public-origin.ts"

const base = "http://practice.invalid"
const publicOrigin = "https://scene.invalid"
type RouteHandler = Parameters<BrowserContext["route"]>[1]
type Route = Parameters<RouteHandler>[0]

function fixture(onClose: () => Promise<void> = async () => {}) {
  let matcher: ((url: URL) => boolean) | undefined
  let handler: RouteHandler | undefined
  let closes = 0
  const context = {
    async route(matches: (url: URL) => boolean, handle: RouteHandler) { matcher = matches; handler = handle },
    async close() { closes++; await onClose() },
  } as unknown as BrowserContext
  const requests: { type: string; value?: unknown }[] = []
  return {
    context,
    registered: () => Boolean(handler),
    closes: () => closes,
    matches: (url: string) => matcher?.(new URL(url)),
    requests,
    dispatch({ method = "POST", action = true, origin = base, fetch }: {
      method?: string; action?: boolean; origin?: string; fetch?: () => Promise<unknown>
    } = {}) {
      assert.ok(handler)
      return handler({
        request: () => ({
          method: () => method,
          headers: () => action ? { "next-action": "fixture" } : {},
          allHeaders: async () => ({ origin, "x-fixture": "retained" }),
        }),
        continue: async () => { requests.push({ type: "continue" }) },
        fetch: async (options: unknown) => { requests.push({ type: "fetch", value: options }); return fetch ? await fetch() : "fixture-response" },
        fulfill: async (response: unknown) => { requests.push({ type: "fulfill", value: response }) },
        abort: async () => { requests.push({ type: "abort" }) },
      } as unknown as Route, {} as Parameters<RouteHandler>[1])
    },
  }
}

test("a successful capture preserves public-origin routing and closes its context", async () => {
  const scene = fixture()
  const failure = await withSceneBrowserContext(scene.context, base, publicOrigin, async () => {
    assert.equal(scene.matches(base), true)
    assert.equal(scene.matches(publicOrigin), false)
    await scene.dispatch({ method: "GET" })
    await scene.dispatch({ action: false })
    await scene.dispatch({ origin: "https://other.invalid" })
    await scene.dispatch()
  })
  assert.equal(failure, null)
  assert.equal(scene.closes(), 1)
  assert.deepEqual(scene.requests, [
    { type: "continue" }, { type: "continue" }, { type: "continue" },
    { type: "fetch", value: { headers: { origin: publicOrigin, "x-fixture": "retained" }, maxRedirects: 0 } },
    { type: "fulfill", value: { response: "fixture-response" } },
  ])
})

test("a rejected active route is contained, the scene reports red, and the next capture still runs", async () => {
  const first = fixture()
  const second = fixture()
  const reports: (string | null)[] = []
  reports.push(await withSceneBrowserContext(first.context, base, publicOrigin, async () => {
    await first.dispatch({ fetch: async () => { throw new Error("synthetic diagnostic not for the report") } })
  }))
  reports.push(await withSceneBrowserContext(second.context, base, undefined, async () => {
    assert.equal(second.registered(), false)
  }))
  assert.deepEqual(reports, ["A public-origin scene request could not be forwarded to its practice server.", null])
  assert.deepEqual(first.requests.map(request => request.type), ["fetch", "abort"])
  assert.equal(first.closes(), 1)
  assert.equal(second.closes(), 1)
})

test("a pending route rejected by context teardown cannot escape the capture's original error", async () => {
  let rejectFetch: (error: Error) => void = () => { throw new Error("fixture fetch was not installed") }
  const fetchResult = new Promise<unknown>((_, reject) => { rejectFetch = reject })
  let routeDone: Promise<unknown> | undefined
  const scene = fixture(async () => {
    rejectFetch(new Error("synthetic teardown refusal"))
    await routeDone
  })
  const original = new Error("synthetic capture failed")
  await assert.rejects(withSceneBrowserContext(scene.context, base, publicOrigin, async () => {
    routeDone = Promise.resolve(scene.dispatch({ fetch: () => fetchResult }))
    throw original
  }), (error: unknown) => error === original)
  assert.equal(scene.closes(), 1)
  await routeDone
  assert.deepEqual(scene.requests.map(request => request.type), ["fetch"])
})

test("a close error alone is reported, but does not replace a capture error", async () => {
  const cleanup = new Error("synthetic cleanup failed")
  const close = async () => { throw cleanup }
  const original = new Error("synthetic capture failed")
  const first = fixture(close)
  const second = fixture(close)
  await assert.rejects(withSceneBrowserContext(first.context, base, undefined, async () => {}), error => error === cleanup)
  await assert.rejects(withSceneBrowserContext(second.context, base, undefined, async () => { throw original }), error => error === original)
  assert.equal(first.closes(), 1)
  assert.equal(second.closes(), 1)
})
