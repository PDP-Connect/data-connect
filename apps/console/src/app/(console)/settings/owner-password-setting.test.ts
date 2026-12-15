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
      namedExports: { usePathname: () => "/settings", useRouter: () => ({ refresh: () => {} }) },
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

test("a multi-person desktop shows only the per-person password sentence", async () => {
  const html = await render({
    inDesktopApp: true,
    severalPeople: true,
    source: "desktop",
  })
  assert.match(html, /Each person signs in with their own password\. To change yours, choose Change password\./)
  assert.doesNotMatch(html, /stores this password on this computer/)
  assert.doesNotMatch(html, /Show password|Reveal/)
  assert.match(html, />Change password</)
})

test("a multi-person desktop says each person has their own password outside the desktop's window too", async () => {
  const html = await render({
    inDesktopApp: false,
    severalPeople: true,
    source: "desktop",
  })
  assert.match(html, /Each person signs in with their own password\. To change yours, choose Change password\./)
  assert.doesNotMatch(html, /stores this password on this computer/)
  assert.doesNotMatch(html, /Show password|Reveal/)
  assert.match(html, />Change password</)
})

test("a desktop with no chosen password offers Choose a password and shows no password", async () => {
  const none = await render({ inDesktopApp: true, passwordSet: false, source: "desktop" })
  assert.match(none, /You haven’t chosen a password yet/)
  assert.match(none, />Choose a password</)
  assert.doesNotMatch(none, /Show password|Reveal|Change password|made/)
  const chosen = await render({ inDesktopApp: true, passwordSet: true, source: "desktop" })
  assert.match(chosen, /Password set/)
  assert.match(chosen, /Change password/)
  assert.doesNotMatch(chosen, /Show password|Reveal/)
})
test("a browser reaching the desktop gets directions without unusable controls", async () => {
  const chosen = await render({ inDesktopApp: false, passwordSet: true, source: "desktop" })
  assert.match(chosen, /You chose a password\. Change it in the DataConnect app on the computer that runs it\./)
  assert.doesNotMatch(chosen, /<button/)
  const none = await render({ inDesktopApp: false, passwordSet: false, source: "desktop" })
  assert.match(none, /You haven’t chosen a password yet\. Choose one in the DataConnect app on the computer that runs it\./)
  assert.doesNotMatch(none, /<button/)
})
test("environment passwords say where to change them without technical names or folds", async () => {
  const html = await render({ source: "env" })
  assert.match(html, /This password was set where DataConnect was installed/)
  assert.doesNotMatch(html, /<details|PDPP_|DATACONNECT_|<button/)
})
test("setup passwords keep the current, new and confirmation form", async () => {
  const html = await render({ source: "app" })
  for (const label of ["Current password", "New password", "Confirm new password", "Change password"]) assert.ok(html.includes(label))
  const words = html.replace(/\s+/g, " ")
  assert.match(words, /Changing your password signs out your other devices\. This browser stays signed in\./)
  assert.doesNotMatch(words, /other sessions are ended/)
})
test("a person's own password form does not repeat the per-person sentence; the admin's desktop state keeps it", async () => {
  const several = (await render({ severalPeople: true, source: "app" })).replace(/\s+/g, " ")
  assert.doesNotMatch(several, /Each person signs in/)
  const adminDesktop = (await render({ inDesktopApp: false, severalPeople: true, source: "desktop" })).replace(/\s+/g, " ")
  assert.match(adminDesktop, /Each person signs in with their own password\./)
  const alone = (await render({ severalPeople: false, source: "app" })).replace(/\s+/g, " ")
  assert.doesNotMatch(alone, /Each person signs in/)
})
