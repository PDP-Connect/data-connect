// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mock, test } from "node:test"
import * as React from "react"
import { createElement } from "react"
Object.assign(globalThis, { React })
import { renderToStaticMarkup } from "react-dom/server"

type Setting = typeof import("./owner-password-setting.tsx")

let loaded: Promise<Setting> | null = null

// The real component with the router and the server actions replaced: a
// render calls neither, but importing them needs a Next.js request.
function loadSetting(): Promise<Setting> {
  loaded ??= (async () => {
    mock.module("next/navigation", {
      namedExports: { useRouter: () => ({ refresh: () => {} }) },
    })
    mock.module(new URL("./owner-password-actions.ts", import.meta.url).href, {
      namedExports: {
        changeOwnerPasswordAction: async () => ({ ok: true }),
        requestDesktopOwnerPasswordChangeAction: async () => ({ ok: true }),
      },
    })
    mock.module(
      new URL("./owner-password-first-setup-actions.ts", import.meta.url).href,
      { namedExports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) } }
    )
    return await import("./owner-password-setting.tsx")
  })()
  return loaded
}

async function render(
  props: Parameters<Setting["OwnerPasswordSetting"]>[0]
): Promise<string> {
  const { OwnerPasswordSetting } = await loadSetting()
  return renderToStaticMarkup(createElement(OwnerPasswordSetting, props))
}

test("the desktop password has one state and one action each way, and nothing shows it", async () => {
  const unset = await render({ inDesktopApp: true, passwordSet: false, source: "desktop" })
  assert.match(unset, /You haven’t chosen a password yet\. DataConnect asks for one when you turn on remote access\./)
  assert.match(unset, /Choose a password/)
  assert.doesNotMatch(unset, /Change password/)
  const chosen = await render({ inDesktopApp: true, passwordSet: true, source: "desktop" })
  assert.match(chosen, /You chose this password/)
  assert.match(chosen, /Change password/)
  for (const html of [unset, chosen]) {
    assert.doesNotMatch(html, /Show password|Reveal|Copy to clipboard|DataConnect made|one DataConnect made/)
    assert.equal(html.match(/<button/g)?.length, 1)
  }
})
test("a browser reaching the desktop gets directions without unusable controls", async () => {
  const chosen = await render({ inDesktopApp: false, passwordSet: true, source: "desktop" })
  assert.match(chosen, /You chose a password\. Change it in the DataConnect app on the computer that runs it\./)
  const unset = await render({ inDesktopApp: false, passwordSet: false, source: "desktop" })
  assert.match(unset, /You haven’t chosen a password yet\. Choose one in the DataConnect app on the computer that runs it\./)
  for (const html of [chosen, unset]) assert.doesNotMatch(html, /<button|show/i)
})
test("environment passwords say where to change them without technical names or folds", async () => {
  for (const managedDesktop of [true, false]) {
    const html = await render({ managedDesktop, source: "env" })
    assert.match(html, /This password is set where DataConnect was installed/)
    assert.doesNotMatch(html, /<details|PDPP_|DATACONNECT_|<button/)
  }
})
test("setup passwords keep the current, new and confirmation form", async () => {
  const html = await render({ source: "app" })
  for (const label of ["Current password", "New password", "Confirm new password", "Change password"]) assert.ok(html.includes(label))
  const words = html.replace(/\s+/g, " ")
  assert.match(words, /This browser stays signed in\. Your other devices are signed out\./)
  assert.doesNotMatch(words, /other sessions are ended/)
})
