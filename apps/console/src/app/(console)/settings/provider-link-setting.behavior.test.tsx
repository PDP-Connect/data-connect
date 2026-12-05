// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { ProviderLinkSetting } from "./provider-link-setting.tsx"

async function withSetting(
  answer: unknown,
  outcome: string | undefined,
  check: (root: HTMLElement, dom: JSDOM) => void | Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example.test/settings/sign-in" })
  const globals = {
    React,
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (path: string, init: RequestInit) => {
      assert.equal(path, "/owner/provider")
      assert.equal(init.credentials, "same-origin")
      return Promise.resolve(Response.json(answer))
    },
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, globals)
  const container = dom.window.document.querySelector<HTMLElement>("#root")
  assert.ok(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<ProviderLinkSetting outcome={outcome} />))
    await check(container, dom)
  } finally {
    await act(async () => root.unmount())
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key])
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
}

const available = { provider: { label: "Pocket ID" }, csrfToken: "csrf-1" }

test("draws nothing when the household has no sign-in service", async () => {
  await withSetting({ provider: null }, undefined, (root) => assert.equal(root.textContent, ""))
})

test("a person without the service asks for their password before adding it", async () => {
  await withSetting({ ...available, linked: false }, undefined, async (root, dom) => {
    assert.match(root.textContent ?? "", /Pocket ID[\s\S]*Not linked/u)
    assert.equal(root.querySelector("form"), null, "nothing asks for a password until Add is pressed")
    const row = root.querySelector<HTMLButtonElement>('[data-row="provider"]')
    assert.ok(row)
    await act(async () => row.click())
    const form = root.querySelector("form")
    assert.ok(form)
    assert.equal(form.getAttribute("action"), "/owner/provider/link")
    assert.equal(form.method, "post")
    assert.deepEqual(Object.fromEntries(new dom.window.FormData(form)), { _csrf: "csrf-1", currentPassword: "" })
  })
})

test("a person who already linked the service is not asked again", async () => {
  await withSetting({ ...available, linked: true }, undefined, (root) => {
    assert.match(root.textContent ?? "", /Pocket ID[\s\S]*Linked/u)
    assert.equal(root.querySelector("button"), null)
  })
})

test("says why a link did not finish in plain words", async () => {
  await withSetting({ ...available, linked: false }, "provider_identity_already_linked", (root) => {
    assert.match(root.querySelector('[role="alert"]')?.textContent ?? "", /already belongs to someone here/u)
  })
  await withSetting({ ...available, linked: true }, "success", (root) => {
    assert.match(root.querySelector('[role="status"]')?.textContent ?? "", /one of the ways you sign in/u)
  })
})
