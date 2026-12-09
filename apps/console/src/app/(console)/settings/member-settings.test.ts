// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mock, test } from "node:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

// The vendored operator-ui primitives use the classic JSX runtime.
Object.assign(globalThis, { React })

// What a member (a person who is not the admin) sees in Settings, next to what
// the admin sees. The real pages render with the data loaders and the heavy
// widgets replaced; the pins are which rows and sentences each person gets.
let admin = true
const several = true
mock.module("server-only", { namedExports: {} })
mock.module("next/navigation", {
  namedExports: {
    notFound: () => { throw new Error("NEXT_NOT_FOUND") },
    redirect: () => { throw new Error("NEXT_REDIRECT") },
    unstable_rethrow: () => {},
    usePathname: () => "/settings",
    useRouter: () => ({ refresh: () => {} }),
    useSearchParams: () => new URLSearchParams(),
  },
})
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => createElement("div", null, children) },
})
mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, {
  namedExports: { loadOwnerSessionInventory: async () => ({ bearers: [], enabled: true, isAdmin: admin, sessions: [] }), personMayChangeInstall: async () => admin },
})
mock.module(new URL("./owner-password-data.ts", import.meta.url).href, {
  namedExports: {
    loadOwnerPasswordSet: async () => true,
    loadOwnerPasswordState: async () => ({ credentialRevealPeopleAllowed: !several, isAdmin: admin, source: "app" }),
    loadOwnerPasswordSource: async () => "app",
  },
})
mock.module(new URL("./settings-summary-data.ts", import.meta.url).href, {
  namedExports: { loadSettingsSummary: async () => ({ tokens: 2, collectors: 4, webhooks: 0, updates: 0, publicAddress: null }) },
})
mock.module(new URL("../lib/owner-credential-client.ts", import.meta.url).href, {
  namedExports: { hasValidLocalOwnerCredentialRevealProofCookie: async () => false },
})
const widget = (path: string, exportName: string, marker: string) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports: { [exportName]: () => createElement("div", { "data-widget": marker }) } })
widget("./remote-access-setting.tsx", "RemoteAccessSetting", "remote-access")
widget("./desktop-pairing-setting.tsx", "DesktopPairingSetting", "desktop-pairing")
widget("./signed-in-sessions.tsx", "SignedInSessions", "owner-sessions")
widget("./owner-password-setting.tsx", "OwnerPasswordSetting", "owner-password")
widget("./desktop-settings-setting.tsx", "DesktopSettingsSetting", "desktop-settings")
widget("./developer-mode-setting.tsx", "DeveloperModeSetting", "developer-mode")
mock.module(new URL("../connect/load-server-address.ts", import.meta.url).href, {
  namedExports: { loadServerAddress: async () => ({ kind: "this-computer", address: "http://127.0.0.1:18700", mcpUrl: "http://127.0.0.1:18700/mcp" }) },
})

async function as<T>(isAdmin: boolean, run: () => Promise<T>): Promise<T> {
  const before = admin
  admin = isAdmin
  try {
    return await run()
  } finally {
    admin = before
  }
}

async function settings(isAdmin: boolean): Promise<string> {
  const { default: Page } = await import("./page.tsx")
  return as(isAdmin, async () => renderToStaticMarkup(await Page({})))
}

test("a member's Settings has no Data source updates row and a For developers line that promises no server checks", async () => {
  const member = await settings(false)
  assert.doesNotMatch(member, /Data source updates/)
  assert.match(member, /For developers/)
  assert.match(member, /Tokens, webhooks and early features/)
  assert.doesNotMatch(member, /server checks/)
  const adminHtml = await settings(true)
  assert.match(adminHtml, /Data source updates/)
  assert.match(adminHtml, /Tokens, webhooks, server checks and early features/)
})

test("the For developers page gives a member their own tokens, webhooks and devices, and no server-wide rows", async () => {
  const { default: Page } = await import("./for-developers/page.tsx")
  const member = await as(false, async () => renderToStaticMarkup(await Page()))
  assert.doesNotMatch(member, /Server checks/)
  assert.doesNotMatch(member, /Sign-in apps for data sources/)
  assert.match(member, /Webhooks/)
  assert.match(member, /Collectors on your devices/)
  const adminHtml = await as(true, async () => renderToStaticMarkup(await Page()))
  assert.match(adminHtml, /Server checks/)
  assert.match(adminHtml, /Sign-in apps for data sources/)
})

test("Technical details for Settings shows a member no remote-access settings", async () => {
  const { default: Page } = await import("./technical/page.tsx")
  const member = await as(false, async () => renderToStaticMarkup(await Page()))
  assert.doesNotMatch(member, /data-widget="remote-access"/)
  assert.match(member, /Versions/)
  const adminHtml = await as(true, async () => renderToStaticMarkup(await Page()))
  assert.match(adminHtml, /data-widget="remote-access"/)
})

test("the data source updates page is not there for a member", async () => {
  const { default: Page } = await import("./data-source-updates/page.tsx")
  await assert.rejects(as(false, () => Page()), /NEXT_NOT_FOUND/)
})

test("the recovery code speaks of everyone's sign-ins and data with two or more people, and is unchanged for one", async () => {
  const { recoveryKeyWords } = await import("./recovery-key-setting.tsx")
  const group = recoveryKeyWords(true)
  assert.match(group, /^DataConnect locks everyone's saved sign-ins with a key that this computer keeps\. If the computer ever loses that key, this code unlocks them again\./)
  assert.match(group, /restores the key that unlocks everyone's data\./)
  assert.match(group, /It does not hold everyone's data:/)
  assert.doesNotMatch(group, /\byour (saved sign-ins|data)\b/)
  const alone = recoveryKeyWords(false)
  assert.match(alone, /^DataConnect locks your saved sign-ins with a key that this computer keeps\./)
  assert.match(alone, /unlocks your data\. Keep it somewhere safe/)
  assert.match(alone, /It does not hold your data:/)
})
