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
    mock.module(
      new URL("./owner-credential-actions.ts", import.meta.url).href,
      {
        namedExports: {
          revealOwnerCredentialAction: async () => ({
            ok: true,
            password: "unused",
          }),
        },
      }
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
    canReveal: true,
    credentialRevealPeopleAllowed: false,
    source: "desktop",
  })
  assert.match(html, /Each person signs in with their own password\. To change yours, choose Change password\./)
  assert.doesNotMatch(html, /stores this password on this computer/)
  assert.doesNotMatch(html, /Show password/)
  assert.match(html, />Change password</)
})

test("a multi-person desktop says each person has their own password even where reveal is unavailable", async () => {
  const html = await render({
    canReveal: false,
    credentialRevealPeopleAllowed: false,
    source: "desktop",
  })
  assert.match(html, /Each person signs in with their own password\. To change yours, choose Change password\./)
  assert.doesNotMatch(html, /stores this password on this computer/)
  assert.doesNotMatch(html, /Show password/)
  assert.match(html, />Change password</)
})

test("generated and chosen desktop passwords have distinct states and local actions", async () => {
  const generated = await render({ canReveal: true, passwordSet: false, source: "desktop" })
  assert.match(generated, /You haven’t set a password/)
  assert.match(generated, /Show password/)
  assert.match(generated, /Set a password/)
  assert.doesNotMatch(generated, /Change password/)
  const chosen = await render({ canReveal: true, passwordSet: true, source: "desktop" })
  assert.match(chosen, /You chose this password/)
  assert.match(chosen, /Change password/)
})
test("a browser reaching the desktop gets directions without unusable controls", async () => {
  const html = await render({ canReveal: false, source: "desktop" })
  assert.match(html, /Change or show the password in the DataConnect app/)
  assert.doesNotMatch(html, /<button/)
})
test("environment passwords say where to change them without technical names or folds", async () => {
  const html = await render({ source: "env" })
  assert.match(html, /This password is set where DataConnect was installed/)
  assert.doesNotMatch(html, /<details|PDPP_|DATACONNECT_|<button/)
})
test("setup passwords keep the current, new and confirmation form", async () => {
  const html = await render({ source: "app" })
  for (const label of ["Current password", "New password", "Confirm new password", "Change password"]) assert.ok(html.includes(label))
  const words = html.replace(/\s+/g, " ")
  assert.match(words, /This browser stays signed in\. Your other devices are signed out\./)
  assert.doesNotMatch(words, /other sessions are ended/)
})
test("a member's password form carries the same per-person sentence as the admin's closed state", async () => {
  const several = (await render({ credentialRevealPeopleAllowed: false, source: "app" })).replace(/\s+/g, " ")
  assert.match(several, /Each person signs in with their own password\./)
  const adminDesktop = (await render({ canReveal: false, credentialRevealPeopleAllowed: false, source: "desktop" })).replace(/\s+/g, " ")
  assert.match(adminDesktop, /Each person signs in with their own password\./)
  const alone = (await render({ credentialRevealPeopleAllowed: true, source: "app" })).replace(/\s+/g, " ")
  assert.doesNotMatch(alone, /Each person signs in/)
})
