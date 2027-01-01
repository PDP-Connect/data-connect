// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mock, test } from "node:test"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { JSDOM } from "jsdom"
import * as React from "react"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"

const harness = (async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" })
  Object.assign(globalThis, {
    React,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    window: dom.window,
  })
  const unused = async () => {
    throw new Error("the default server action must not be used in this test")
  }
  mock.module(new URL("./desktop-settings-actions.ts", import.meta.url).href, {
    namedExports: { loadAppConfigAction: unused, loadAutostartAction: unused, saveAppConfigFieldAction: unused, setAutostartAction: unused },
  })
  mock.module(new URL("../lib/live-channel-actions.ts", import.meta.url).href, { namedExports: { mintLiveChannelAction: unused } })
  return { dom, ...(await import("./launch-at-login-offer.tsx")) }
})()

interface Desktop { enabled: boolean; known?: boolean; pending?: boolean; refuses?: boolean }

/** One visit to a page with the question. `desktop` is the computer's real setting and outlives the visit. */
async function visit(desktop: Desktop, run: (page: { text: () => string; click: (selector: string) => Promise<void>; calls: boolean[] }) => Promise<void> | void) {
  const { dom, LaunchAtLoginOffer } = await harness
  const calls: boolean[] = []
  const container = dom.window.document.createElement("div")
  dom.window.document.body.append(container)
  const root = createRoot(container)
  const settle = () => act(async () => { await new Promise(done => setTimeout(done, 10)) })
  const offer = createElement(LaunchAtLoginOffer, {
    loadAutostart: async () => ({ enabled: desktop.enabled, error: null, known: desktop.known ?? true, pending: desktop.pending ?? false }),
    setAutostart: async (enabled: boolean) => {
      calls.push(enabled)
      if (desktop.refuses) return { message: "The change could not be saved. Try again.", ok: false as const }
      desktop.enabled = enabled
      return { enabled, ok: true as const }
    },
  })
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } }) }, offer)))
    await settle()
    await run({
      calls,
      click: async selector => {
        const target = container.querySelector<HTMLElement>(selector)
        assert.ok(target, `expected ${selector}`)
        await act(async () => target.click())
        await settle()
      },
      text: () => container.textContent ?? "",
    })
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
}

async function fresh() {
  (await harness).dom.window.localStorage.clear()
}

test("it asks while launch at login is off, and changes nothing by itself", async () => {
  await fresh()
  const desktop: Desktop = { enabled: false }
  await visit(desktop, page => {
    assert.match(page.text(), /Do you want to turn it on now\?/)
    assert.match(page.text(), /Launch at login/)
    assert.deepEqual(page.calls, [])
  })
  await visit(desktop, page => assert.match(page.text(), /turn it on now/, "only looking at it is not an answer"))
})

test("it stays away when the setting is on, on its way, or not reported", async () => {
  await fresh()
  for (const desktop of [{ enabled: true }, { enabled: false, pending: true }, { enabled: false, known: false }]) {
    await visit(desktop, page => assert.equal(page.text(), ""))
  }
})

test("closed once, it does not come back", async () => {
  await fresh()
  const desktop: Desktop = { enabled: false }
  await visit(desktop, async page => {
    await page.click("button")
    assert.equal(page.text(), "")
    assert.deepEqual(page.calls, [])
  })
  await visit(desktop, page => assert.equal(page.text(), ""))
})

test("turned on, it shows the result for this visit and never asks again", async () => {
  await fresh()
  const desktop: Desktop = { enabled: false }
  await visit(desktop, async page => {
    await page.click("#autostart-enabled")
    assert.deepEqual(page.calls, [true])
    assert.match(page.text(), /Launch at login/)
    assert.doesNotMatch(page.text(), /No thanks/)
  })
  desktop.enabled = false
  await visit(desktop, page => assert.equal(page.text(), "", "turned off again in Settings is the person's own choice"))
})

test("a change that did not work says so and is asked again", async () => {
  await fresh()
  const desktop: Desktop = { enabled: false, refuses: true }
  await visit(desktop, async page => {
    await page.click("#autostart-enabled")
    assert.match(page.text(), /The change could not be saved\. Try again\./)
  })
  await visit(desktop, page => assert.match(page.text(), /turn it on now/))
})
