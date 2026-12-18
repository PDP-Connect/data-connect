// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
import React, { act } from "react"
import type { SaveYourNameResult } from "./your-name-actions.ts"

// react-dom decides when it loads whether the DOM supports input events, so it loads after a document exists.
const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example.test/settings/password-and-sign-in" })
Object.assign(globalThis, {
  React,
  window: dom.window,
  document: dom.window.document,
  IS_REACT_ACT_ENVIRONMENT: true,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
})
const loaded = Promise.all([import("react-dom/client"), import("./your-name-setting.tsx")])

async function withSetting(
  name: string | null,
  save: (name: string) => Promise<SaveYourNameResult>,
  check: (root: HTMLElement, dom: JSDOM, rechecks: () => number) => Promise<void>,
  service?: { nameSource: string; serviceName: string; serviceLabel: string; restoreServiceName: () => Promise<SaveYourNameResult> },
) {
  let rechecks = 0
  const counted = () => {
    rechecks += 1
  }
  dom.window.addEventListener("pdpp:owner-account-recheck", counted)
  const container = dom.window.document.querySelector<HTMLElement>("#root")
  assert.ok(container)
  const [{ createRoot }, { YourNameSetting }] = await loaded
  const root = createRoot(container)
  try {
    await act(async () => root.render(<YourNameSetting name={name} save={save} {...service} />))
    await check(container, dom, () => rechecks)
  } finally {
    await act(async () => root.unmount())
    dom.window.removeEventListener("pdpp:owner-account-recheck", counted)
  }
}

async function type(dom: JSDOM, input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }))
  })
}

async function submit(dom: JSDOM, form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }))
  })
}

test("a person with no name yet types one, saves it, and the account menu is asked to read it again", async () => {
  const sent: string[] = []
  await withSetting(null, async (name) => {
    sent.push(name)
    return { ok: true }
  }, async (root, dom, rechecks) => {
    const input = root.querySelector<HTMLInputElement>("input#your-name-field")
    assert.ok(input)
    assert.equal(input.value, "", "no placeholder name is offered as theirs")
    assert.equal(root.querySelector('label[for="your-name-field"]')?.textContent, "Your name")
    await type(dom, input, "  Sam Rivera  ")
    const form = root.querySelector("form")
    assert.ok(form)
    await submit(dom, form)
    assert.deepEqual(sent, ["  Sam Rivera  "], "the server applies the name rule")
    assert.equal(root.querySelector('[role="status"]')?.textContent, "Saved.")
    assert.equal(input.value, "Sam Rivera")
    assert.equal(rechecks(), 1)
  })
})

test("a refused name shows the server's reason, keeps what was typed, and leaves the menu alone", async () => {
  await withSetting("Sam Rivera", async () => ({ ok: false, message: "Enter a name of 1 to 100 characters." }), async (root, dom, rechecks) => {
    const input = root.querySelector<HTMLInputElement>("input#your-name-field")
    assert.ok(input)
    assert.equal(input.value, "Sam Rivera")
    await type(dom, input, "   ")
    const form = root.querySelector("form")
    assert.ok(form)
    await submit(dom, form)
    assert.equal(root.querySelector('[role="alert"]')?.textContent, "Enter a name of 1 to 100 characters.")
    assert.equal(input.value, "   ")
    assert.equal(rechecks(), 0)
  })
})

test("the name cannot be edited or sent again while a save is on its way", async () => {
  const sent: string[] = []
  let finish: (result: SaveYourNameResult) => void = () => undefined
  await withSetting("Sam", (name) => {
    sent.push(name)
    return new Promise<SaveYourNameResult>(resolve => { finish = resolve })
  }, async (root, dom) => {
    const input = root.querySelector<HTMLInputElement>("input#your-name-field")
    const form = root.querySelector("form")
    assert.ok(input && form)
    await type(dom, input, "Sam Rivera")
    await submit(dom, form)
    assert.equal(input.readOnly, true, "what was sent is what stays in the field")
    assert.equal(root.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, true)
    await submit(dom, form)
    assert.deepEqual(sent, ["Sam Rivera"], "a second submit while saving sends nothing")
    await act(async () => finish({ ok: true }))
    assert.equal(input.readOnly, false)
    assert.equal(root.querySelector('[role="status"]')?.textContent, "Saved.")
  })
})

test("a typed name offers the service's name, and using it follows the service again", async () => {
  let used = 0
  await withSetting("Mom", async () => ({ ok: true }), async (root, dom, rechecks) => {
    assert.match(root.textContent ?? "", /Vivid Fish calls you Maya Rivera\./)
    const button = [...root.querySelectorAll("button")].find((candidate) => candidate.textContent === "Use that name")
    assert.ok(button)
    await act(async () => button.click())
    assert.equal(used, 1)
    assert.equal(root.querySelector<HTMLInputElement>("input#your-name-field")?.value, "Maya Rivera")
    assert.match(root.textContent ?? "", /From Vivid Fish\. It changes when you change it there\./)
    assert.equal(rechecks(), 1)
  }, {
    nameSource: "typed",
    serviceName: "Maya Rivera",
    serviceLabel: "Vivid Fish",
    restoreServiceName: async () => { used += 1; return { ok: true } },
  })
})

test("a name that follows the service says where it comes from", async () => {
  await withSetting("Maya Rivera", async () => ({ ok: true }), async (root) => {
    assert.match(root.textContent ?? "", /From Vivid Fish\. It changes when you change it there\./)
    assert.equal([...root.querySelectorAll("button")].some((candidate) => candidate.textContent === "Use that name"), false)
  }, {
    nameSource: "provider",
    serviceName: "Maya Rivera",
    serviceLabel: "Vivid Fish",
    restoreServiceName: async () => ({ ok: true }),
  })
})
