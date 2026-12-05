// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { JSDOM } from "jsdom"
import * as React from "react"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import type { requestReachability } from "./reachability-client.ts"

const windowCalls: string[] = []
let passwordWindowAvailable = true
mock.module(new URL("./reachability-client.ts", import.meta.url).href, {
  namedExports: { requestReachability: async () => { throw new Error("Use the test transport") } },
})
mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: {
    canOpenOwnerPasswordWindowAction: async () => passwordWindowAvailable,
    requestOwnerPasswordWindowAction: async () => {
      windowCalls.push(dom?.window.location.hash ?? "")
      return { ok: true }
    },
  },
})

let dom: JSDOM | null = null

async function mount(passwordSet: boolean | undefined, hash = "") {
  dom = new JSDOM('<div id="root"></div>', { url: `http://localhost/settings${hash}` })
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement })
  const request = (async (url: string) => ({
    ok: true,
    data:
      url.startsWith("/catalog") ? {
        catalogRevision: "c1",
        observedAt: "2026-11-18T13:00:00.000Z",
        schemaVersion: 1,
        providers: [{
          providerId: "localhost-run",
          label: "Temporary address",
          reach: "internet",
          transport: "https_tunnel",
          availability: { session: { reason: "admitted", state: "available" } },
          configuration: { revision: "r1", actions: [], inputRequirements: [], values: {}, credentials: {} },
          facts: [],
          prerequisites: [],
        }],
      }
      : url === "/state" ? { routes: [], reasons: {}, starting: false, ...(passwordSet === undefined ? {} : { passwordSet }) }
      : url === "/host-settings" ? { known: false, reason: "unavailable" }
      : url === "/host-capabilities" ? { "host.platform": { known: true, value: "linux" } }
      : {},
  })) as unknown as typeof requestReachability
  const root = createRoot(dom.window.document.querySelector("#root")!)
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx")
  await act(async () => root.render(createElement(RemoteAccessSetting, { request })))
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
  return {
    window: dom.window,
    container: dom.window.document.querySelector("#root")!,
    async stop() {
      await act(async () => root.unmount())
      dom?.window.close()
    },
  }
}

test("the desktop app can set the missing password before remote access is available", async () => {
  passwordWindowAvailable = true
  const screen = await mount(false)
  try {
    const text = screen.container.textContent ?? ""
    assert.ok(text.includes("An app may ask for this password when you sign in. Once remote access is on, anyone with your address can reach the public sign-in page, so choose a password that is hard to guess."))
    assert.ok(text.includes("Everything signed in with the old password is signed out, including other browsers and command-line tokens. Apps you've allowed keep their access."), "it says what choosing a password does, before the button")
    assert.ok([...screen.container.querySelectorAll("button")].some((item) => item.textContent === "Choose a password"))
    assert.doesNotMatch(text, /DataConnect made a password|Choose your own password/)
    assert.doesNotMatch(text, /Turn on remote access/)
    assert.doesNotMatch(text, /Password saved/)
  } finally {
    await screen.stop()
  }
})

test("a browser gets directions to the desktop app instead of a dead-end password button", async () => {
  passwordWindowAvailable = false
  const screen = await mount(false)
  try {
    assert.match(screen.container.textContent ?? "", /Choose a password in the DataConnect app on the computer that runs it\./)
    assert.equal([...screen.container.querySelectorAll("button")].some((item) => item.textContent === "Choose a password"), false)
    assert.doesNotMatch(screen.container.textContent ?? "", /An app may ask for this password/)
  } finally {
    await screen.stop()
  }
})

test("with a password set there is no step 1 and step 2 is open", async () => {
  for (const passwordSet of [true, undefined]) {
    const screen = await mount(passwordSet)
    try {
      assert.doesNotMatch(screen.container.textContent ?? "", /An app may ask for this password|Password saved/)
      assert.match(screen.container.textContent ?? "", /Choose a way/)
      assert.match(screen.container.textContent ?? "", /Temporary address/)
    } finally {
      await screen.stop()
    }
  }
})

test("coming back from the password restart clears the fragment and says nothing about a step 2", async () => {
  const screen = await mount(true, "#remote-access-password-set")
  try {
    assert.doesNotMatch(screen.container.textContent ?? "", /Password saved|Step 2/)
    assert.equal(screen.window.location.hash, "")
    assert.equal(screen.window.location.pathname, "/settings")
  } finally {
    await screen.stop()
  }
})

test("a plain #remote-access link scrolls to the card but claims no password was saved", async () => {
  // /connect links to /settings#remote-access; nothing was saved on that path.
  const screen = await mount(true, "#remote-access")
  try {
    assert.doesNotMatch(screen.container.textContent ?? "", /Password saved/)
    assert.equal(screen.window.location.hash, "#remote-access")
  } finally {
    await screen.stop()
  }
})

test("the first render does not read the fragment, so the server and browser markup match", async () => {
  // The note appears only after mount; reading the address during render caused a hydration mismatch.
  dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings#remote-access-password-set" })
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document })
  try {
    const { RemoteAccessSetting } = await import("./remote-access-setting.tsx")
    const request = (async () => ({ ok: true, data: { routes: [], reasons: {}, starting: false, passwordSet: true } })) as unknown as typeof requestReachability
    const html = renderToString(createElement(RemoteAccessSetting, { request }))
    assert.doesNotMatch(html, /Password saved/)
  } finally {
    dom.window.close()
  }
})

test("Choose a password records the return fragment before the native window opens", async () => {
  passwordWindowAvailable = true
  windowCalls.length = 0
  const screen = await mount(false)
  try {
    const button = [...screen.container.querySelectorAll("button")].find(item => item.textContent === "Choose a password")!
    await act(async () => button.dispatchEvent(new screen.window.MouseEvent("click", { bubbles: true })))
    assert.deepEqual(windowCalls, ["#remote-access-password-set"])
  } finally {
    await screen.stop()
  }
})
