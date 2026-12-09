// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { ProviderPasswordSetting } from "./provider-password-setting.tsx"

async function withSetting(
  answer: unknown | (() => Response | Promise<Response>),
  props: { mode?: "first" | "replace"; outcome?: string; signInName?: string | null },
  check: (root: HTMLElement, dom: JSDOM) => void | Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example.test/settings/sign-in" })
  const globals = {
    React,
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (path: string) => {
      assert.equal(path, "/owner/provider")
      return Promise.resolve(typeof answer === "function" ? (answer as () => Response | Promise<Response>)() : Response.json(answer))
    },
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, globals)
  const container = dom.window.document.querySelector<HTMLElement>("#root")
  assert.ok(container)
  const root = createRoot(container)
  try {
    await act(async () =>
      root.render(
        <ProviderPasswordSetting
          {...(props.mode === undefined ? {} : { mode: props.mode })}
          {...(props.outcome === undefined ? {} : { outcome: props.outcome })}
          signInName={props.signInName ?? null}
        />,
      ),
    )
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

const linked = { provider: { label: "Pocket ID" }, csrfToken: "csrf-1", linked: true, hasPassword: false }
const button = (root: HTMLElement, text: string) => [...root.querySelectorAll("button")].find((candidate) => candidate.textContent === text)

test("says plainly that there is no password yet, and offers to add one without asking for a current password", async () => {
  await withSetting(linked, {}, async (root) => {
    assert.match(root.textContent ?? "", /You sign in through Pocket ID\. You haven’t set a password of your own/u)
    assert.doesNotMatch(root.textContent ?? "", /disabled/iu)
    assert.equal(root.querySelector("form"), null, "nothing is asked until the button is pressed")
    const add = button(root, "Add a password")
    assert.ok(add)
    await act(async () => add.click())
    const form = root.querySelector("form")
    assert.ok(form)
    assert.equal(form.getAttribute("action"), "/owner/provider/password")
    assert.equal(form.method, "post")
    assert.equal(form.querySelector('input[name="currentPassword"]'), null, "there is no current password to ask for")
    assert.match(form.textContent ?? "", /confirm it’s you with Pocket ID first/u)
    assert.ok(button(root, "Continue with Pocket ID"), "the one filled action names the provider")
  })
})

test("a person with no sign-in name is asked to choose one, with the password, in the same form", async () => {
  await withSetting(linked, { signInName: null }, async (root, dom) => {
    await act(async () => button(root, "Add a password")?.click())
    const form = root.querySelector("form")
    assert.ok(form)
    assert.deepEqual(Object.fromEntries(new dom.window.FormData(form)), {
      _csrf: "csrf-1", signInName: "", newPassword: "", confirmPassword: "",
    })
    const name = form.querySelector<HTMLInputElement>('input[name="signInName"]')
    assert.ok(name)
    assert.equal(name.required, true)
    assert.equal(name.autocomplete, "username")
    for (const field of ["newPassword", "confirmPassword"]) {
      const input: HTMLInputElement | null = form.querySelector(`input[name="${field}"]`)
      assert.ok(input)
      assert.equal(input.type, "password")
      assert.equal(input.minLength, 15)
      assert.equal(input.required, true)
    }
  })
})

test("a person who already has a sign-in name is not asked for another", async () => {
  await withSetting(linked, { signInName: "maya" }, async (root, dom) => {
    await act(async () => button(root, "Add a password")?.click())
    const form = root.querySelector("form")
    assert.ok(form)
    assert.equal(form.querySelector('input[name="signInName"]'), null)
    assert.deepEqual(Object.fromEntries(new dom.window.FormData(form)), { _csrf: "csrf-1", newPassword: "", confirmPassword: "" })
  })
})

test("each refusal keeps the form open and says what to do", async () => {
  const cases: ReadonlyArray<readonly [string, RegExp]> = [
    ["sign_in_name_taken", /That name is taken\. Try another\./u],
    ["sign_in_name_invalid", /lowercase letters, numbers/u],
    ["owner_password_too_short", /at least 15 characters/u],
    ["owner_password_too_common", /too common/u],
    ["owner_password_mismatch", /don’t match/u],
    ["provider_wrong_account", /wasn’t the Pocket ID account you use here/u],
    ["provider_verification_failed", /Pocket ID couldn’t confirm it’s you/u],
    ["invalid_provider_attempt", /Nothing was changed\. Start again/u],
    ["provider_cancelled", /cancelled\. Nothing was changed/u],
  ]
  for (const [outcome, words] of cases) {
    await withSetting(linked, { outcome }, (root) => {
      assert.ok(root.querySelector("form"), `${outcome}: the form they filled in stays open`)
      assert.match(root.querySelector('[role="alert"]')?.textContent ?? "", words, outcome)
    })
  }
})

test("when the service is off, or not linked to them, there is nothing to confirm with, so no form is offered", async () => {
  await withSetting({ provider: null }, {}, (root) => {
    assert.match(root.textContent ?? "", /You sign in through a sign-in service\. You haven’t set a password of your own/u)
    assert.equal(button(root, "Add a password"), undefined)
  })
  await withSetting({ ...linked, linked: false }, {}, (root) => assert.equal(button(root, "Add a password"), undefined))
})

test("a failed read keeps the sentence, says so, and can be tried again", async () => {
  let calls = 0
  await withSetting(
    () => {
      calls += 1
      return calls === 1 ? new Response("down", { status: 503 }) : Response.json(linked)
    },
    {},
    async (root) => {
      assert.match(root.querySelector('[role="alert"]')?.textContent ?? "", /Couldn’t check the sign-in service/u)
      await act(async () => button(root, "Try again")?.click())
      assert.ok(button(root, "Add a password"))
    },
  )
})

const linkedWithPassword = { ...linked, hasPassword: true }

test("a failed read in the new-password way says so and can be tried again, as the first-password way does", async () => {
  let calls = 0
  await withSetting(
    () => {
      calls += 1
      return calls === 1 ? new Response("down", { status: 503 }) : Response.json(linkedWithPassword)
    },
    { mode: "replace", signInName: "maya" },
    async (root) => {
      assert.match(root.querySelector('[role="alert"]')?.textContent ?? "", /Couldn’t check the sign-in service/u)
      await act(async () => button(root, "Try again")?.click())
      assert.ok(button(root, "Set a new password"), "after the retry, the way is offered")
    },
  )
})

test("someone who forgot their password can set a new one through the linked service, without the old one", async () => {
  await withSetting(linkedWithPassword, { mode: "replace", signInName: "maya" }, async (root, dom) => {
    assert.match(root.textContent ?? "", /Forgot your password\? Set a new one with Pocket ID\./u)
    assert.doesNotMatch(root.textContent ?? "", /haven’t set a password/u, "they have one")
    await act(async () => button(root, "Set a new password")?.click())
    const form = root.querySelector("form")
    assert.ok(form)
    assert.equal(form.getAttribute("action"), "/owner/provider/password")
    assert.equal(form.getAttribute("aria-label"), "Set a new password")
    assert.deepEqual(Object.fromEntries(new dom.window.FormData(form)), { _csrf: "csrf-1", newPassword: "", confirmPassword: "" }, "no old password, no new name")
    assert.match(
      form.textContent ?? "",
      /This signs you out on every device and ends access for your scripts and tools\. Apps you approved keep their access; you can end that under Apps\./u,
    )
    assert.ok(button(root, "Continue with Pocket ID"))
  })
})

test("the new-password way is offered only when the service is linked to them, and its outcomes say what happened", async () => {
  await withSetting({ ...linkedWithPassword, linked: false }, { mode: "replace" }, (root) => assert.equal(root.textContent, ""))
  await withSetting({ provider: null }, { mode: "replace" }, (root) => assert.equal(root.textContent, ""))
  await withSetting(linkedWithPassword, { mode: "replace", outcome: "replaced" }, (root) => {
    assert.match(root.querySelector('[role="status"]')?.textContent ?? "", /Password changed\. Every device was signed out/u)
    assert.equal(root.querySelector("form"), null)
  })
  await withSetting(linkedWithPassword, { mode: "replace", outcome: "owner_password_changed" }, (root) => {
    assert.ok(root.querySelector("form"), "the form stays open")
    assert.match(root.querySelector('[role="alert"]')?.textContent ?? "", /changed while you were confirming/u)
  })
})
