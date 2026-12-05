// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { ProviderSignInHint } from "./provider-sign-in-hint.tsx"

async function textFor(answer: unknown): Promise<string> {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example.test/connect" })
  const globals = {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: () => Promise.resolve(Response.json(answer)),
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, globals)
  const container = dom.window.document.querySelector<HTMLElement>("#root")
  assert.ok(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<ProviderSignInHint />))
    return container.textContent ?? ""
  } finally {
    await act(async () => root.unmount())
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key])
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
}

test("tells a person who signs in with the service which button to press", async () => {
  assert.equal(
    await textFor({ provider: { label: "Pocket ID" }, csrfToken: "x", linked: true }),
    "When the app asks you to sign in, choose Continue with Pocket ID.",
  )
})

test("says nothing to a person who has not linked the service, or when none is on", async () => {
  assert.equal(await textFor({ provider: { label: "Pocket ID" }, csrfToken: "x", linked: false }), "")
  assert.equal(await textFor({ provider: null }), "")
})
