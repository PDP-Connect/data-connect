// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { ConnectView } from "./connect-page.tsx"

/**
 * The whole Connect page, as an app is being added and nothing has asked yet, with the answer the server gives
 * to `GET /owner/provider` for the person looking. The bodies below have the shape that route sends
 * (`reference-implementation/server/owner-provider-routes.ts`; its values for these three people are pinned in
 * `reference-implementation/test/people-provider-contract.test.ts`).
 */
async function pageText(answer: unknown, { member }: { member: boolean }): Promise<string> {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example.test/connect-an-app?app=claude-code" })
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
    await act(async () =>
      root.render(
        <ConnectView
          apps={[]}
          appId="claude-code"
          serverAddress={{ kind: "public", address: "https://home.example", mcpUrl: "https://home.example/mcp", ...(member ? { member: true } : {}) }}
        />,
      ),
    )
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

const HINT = (label: string) => `When the app asks you to sign in, choose Continue with ${label}.`
const served = (label: string, who: { linked?: boolean; hasPassword?: boolean }) => ({ provider: { label }, csrfToken: "x", ...who })

test("a member who has no password is told which button to press, in the service's own name", async () => {
  for (const label of ["Pocket ID", "Authelia"]) {
    const text = await pageText(served(label, { linked: true, hasPassword: false }), { member: true })
    assert.ok(text.includes("Waiting for"), "the page is the waiting page")
    assert.ok(text.includes(HINT(label)), text)
  }
})

test("a member with a password, and the owner, see the page they saw before", async () => {
  const before = await pageText({ provider: null }, { member: true })
  const beforeOwner = await pageText({ provider: null }, { member: false })
  assert.equal(await pageText(served("Pocket ID", { linked: true, hasPassword: true }), { member: true }), before, "member with a password, service added")
  assert.equal(await pageText(served("Pocket ID", { linked: false, hasPassword: true }), { member: true }), before, "member with a password, service not added")
  assert.equal(await pageText(served("Pocket ID", { linked: false, hasPassword: true }), { member: false }), beforeOwner, "owner")
  assert.equal(await pageText(served("Pocket ID", { linked: true, hasPassword: true }), { member: false }), beforeOwner, "owner who also added the service")
  assert.ok(!before.includes("Continue with"))
})

test("an answer that does not say how the person signs in draws nothing", async () => {
  const before = await pageText({ provider: null }, { member: true })
  assert.equal(await pageText({ provider: { label: "Pocket ID" }, csrfToken: "x" }, { member: true }), before, "nobody signed in")
  assert.equal(await pageText(served("Pocket ID", { linked: true }), { member: true }), before, "password not stated")
  assert.equal(await pageText(served("Pocket ID", { hasPassword: false }), { member: true }), before, "link not stated")
  assert.equal(await pageText({ provider: null }, { member: true }), before)
})
