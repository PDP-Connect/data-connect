// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { ProviderLinkSetting } from "./provider-link-setting.tsx"

async function withSetting(
  answer: unknown | "never" | (() => Response | Promise<Response>),
  outcome: string | undefined,
  check: (root: HTMLElement, dom: JSDOM) => void | Promise<void>,
  readDeadlineMs?: number,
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
      if (answer === "never") {
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        )
      }
      return Promise.resolve(typeof answer === "function" ? (answer as () => Response | Promise<Response>)() : Response.json(answer))
    },
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, globals)
  const container = dom.window.document.querySelector<HTMLElement>("#root")
  assert.ok(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<ProviderLinkSetting outcome={outcome} {...(readDeadlineMs === undefined ? {} : { readDeadlineMs })} />))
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

test("an older link no sign-in has proven yet is not called linked, and reads as waiting for the next sign-in", async () => {
  await withSetting({ ...available, linked: false, waiting: true, hasPassword: true }, undefined, (root) => {
    assert.match(root.textContent ?? "", /Pocket ID[\s\S]*Waiting for your next sign-in/u)
    assert.doesNotMatch(root.textContent ?? "", /Not linked|\bLinked\b/u)
    assert.ok([...root.querySelectorAll("button")].some((button) => button.textContent === "Link Pocket ID"), "they can still link it with their password")
  })
})

test("a person without the service asks for their password before adding it", async () => {
  await withSetting({ ...available, linked: false, hasPassword: true }, undefined, async (root, dom) => {
    assert.match(root.textContent ?? "", /Pocket ID[\s\S]*Not linked/u)
    assert.equal(root.querySelector("form"), null, "nothing asks for a password until the button is pressed")
    const link = [...root.querySelectorAll("button")].find((button) => button.textContent === "Link Pocket ID")
    assert.ok(link, "the button names the service")
    assert.equal([...root.querySelectorAll("button")].some((button) => button.textContent === "Add"), false)
    await act(async () => link.click())
    const form = root.querySelector("form")
    assert.ok(form)
    assert.equal(form.getAttribute("action"), "/owner/provider/link")
    assert.equal(form.method, "post")
    assert.deepEqual(Object.fromEntries(new dom.window.FormData(form)), { _csrf: "csrf-1", currentPassword: "" })
  })
})

test("a person who already linked the service is not asked again, and cannot unlink their only way in", async () => {
  await withSetting({ ...available, linked: true, hasPassword: false }, undefined, (root) => {
    assert.match(root.textContent ?? "", /Pocket ID[\s\S]*Linked/u)
    assert.equal(root.querySelector("button"), null, "no Unlink without a password to fall back on")
  })
})

test("a person who also has a password can unlink the service", async () => {
  await withSetting({ ...available, linked: true, hasPassword: true }, undefined, async (root, dom) => {
    const unlink = [...root.querySelectorAll("button")].find((button) => button.textContent === "Unlink")
    assert.ok(unlink)
    assert.equal(root.querySelector("form"), null, "one press does not unlink")
    await act(async () => unlink.click())
    const form = root.querySelector("form")
    assert.ok(form)
    assert.equal(form.getAttribute("action"), "/owner/provider/unlink")
    assert.equal(form.method, "post")
    assert.deepEqual(Object.fromEntries(new dom.window.FormData(form)), { _csrf: "csrf-1", currentPassword: "" })
    const field = form.querySelector<HTMLInputElement>('input[name="currentPassword"]')
    assert.ok(field)
    assert.equal(field.type, "password")
    assert.equal(field.required, true, "the form cannot be sent without the password")
  })
})

test("a failed read is not the same as no sign-in service, and can be tried again", async () => {
  let calls = 0
  await withSetting(
    () => {
      calls += 1
      return calls === 1 ? new Response("down", { status: 503 }) : Response.json({ ...available, linked: false, hasPassword: true })
    },
    undefined,
    async (root) => {
      assert.match(root.querySelector('[role="alert"]')?.textContent ?? "", /Couldn’t check the sign-in service/u)
      const retry = [...root.querySelectorAll("button")].find((button) => button.textContent === "Try again")
      assert.ok(retry, "a retry stays available")
      await act(async () => retry.click())
      assert.match(root.textContent ?? "", /Pocket ID[\s\S]*Not linked/u)
      assert.equal(calls, 2)
    },
  )
  await withSetting({ provider: null }, undefined, (root) => assert.equal(root.textContent, ""), )
})

test("a read that never answers ends in the same error and retry, not a hidden section", async () => {
  await withSetting(
    "never",
    undefined,
    async (root) => {
      assert.equal(root.textContent, "", "nothing yet while the read is still waiting")
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120))
      })
      assert.match(root.querySelector('[role="alert"]')?.textContent ?? "", /Couldn’t check the sign-in service/u)
      assert.ok([...root.querySelectorAll("button")].some((button) => button.textContent === "Try again"), "a retry is offered")
    },
    40,
  )
})

test("says why a link did not finish in plain words", async () => {
  await withSetting({ ...available, linked: false, hasPassword: true }, "provider_identity_already_linked", (root) => {
    assert.match(root.querySelector('[role="alert"]')?.textContent ?? "", /already belongs to someone here/u)
  })
  await withSetting({ ...available, linked: true, hasPassword: true }, "success", (root) => {
    assert.match(root.querySelector('[role="status"]')?.textContent ?? "", /one of the ways you sign in/u)
  })
})

test("an answer that leaves out whether you are linked is unreadable, not \"Not linked\" with a password form", async () => {
  // What the server sends when nobody is signed in: the provider and a token, and no linked or hasPassword.
  await withSetting(available, undefined, (root) => {
    assert.match(root.querySelector('[role="alert"]')?.textContent ?? "", /Couldn’t check the sign-in service/u)
    assert.equal(root.querySelector("form"), null)
    assert.doesNotMatch(root.textContent ?? "", /Not linked|Link Pocket ID/u)
    assert.ok([...root.querySelectorAll("button")].some((button) => button.textContent === "Try again"))
  })
})

test("Link and Unlink are outlined buttons of their own width, not the page's one filled button", async () => {
  await withSetting({ ...available, linked: false, hasPassword: true }, undefined, (root) => {
    const link = [...root.querySelectorAll("button")].find((button) => button.textContent === "Link Pocket ID")
    assert.ok(link)
    assert.equal(link.dataset.tone, "outlined")
    assert.ok(link.parentElement?.classList.contains("rr-g-form__submit"), "in the row that keeps a button to its label's width")
  })
  await withSetting({ ...available, linked: true, hasPassword: true }, undefined, (root) => {
    const unlink = [...root.querySelectorAll("button")].find((button) => button.textContent === "Unlink")
    assert.ok(unlink)
    assert.equal(unlink.dataset.tone, "outlined")
    assert.ok(unlink.parentElement?.classList.contains("rr-g-form__submit"))
  })
})

test("a wrong password keeps the password field open, with the refusal under it", async () => {
  await withSetting({ ...available, linked: false, hasPassword: true }, "provider_link_password_required", (root) => {
    const form = root.querySelector("form")
    assert.ok(form, "the field is still open")
    assert.equal(form.getAttribute("action"), "/owner/provider/link")
    assert.equal([...root.querySelectorAll("button")].some((button) => button.textContent === "Link Pocket ID"), false)
    const refusal = form.querySelector('[role="alert"]')
    assert.equal(refusal?.textContent, "That password didn’t match.")
    const field = form.querySelector("input[name=currentPassword]")
    assert.ok(field && refusal && field.compareDocumentPosition(refusal) & 4, "the message is under the field")
    assert.equal(root.querySelectorAll('[role="alert"]').length, 1, "said once")
  })
})

test("a wrong password while unlinking keeps that form open too", async () => {
  await withSetting({ ...available, linked: true, hasPassword: true }, "provider_link_password_required", (root) => {
    const form = root.querySelector("form")
    assert.ok(form)
    assert.equal(form.getAttribute("action"), "/owner/provider/unlink")
    assert.equal(form.querySelector('[role="alert"]')?.textContent, "That password didn’t match.")
  })
})

test("too many attempts is said under the open field as well", async () => {
  await withSetting({ ...available, linked: false, hasPassword: true }, "provider_password_rate_limited", (root) => {
    assert.match(root.querySelector("form [role=alert]")?.textContent ?? "", /Too many attempts/)
  })
})
