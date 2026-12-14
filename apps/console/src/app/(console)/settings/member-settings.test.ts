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
    redirect: (url: string) => { throw new Error(`NEXT_REDIRECT ${url}`) },
    unstable_rethrow: () => {},
    usePathname: () => "/settings",
    useRouter: () => ({ refresh: () => {} }),
    useSearchParams: () => new URLSearchParams(),
  },
})
mock.module(new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => createElement("div", null, children) },
})
let sessionsEnabled = true
let proofReads = 0
let proofStartedDuringSessionRead: boolean | null = null
mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, {
  namedExports: {
    loadOwnerSessionInventory: async () => {
      const before = proofReads
      await Promise.resolve()
      proofStartedDuringSessionRead = proofReads > before
      return { bearers: [], enabled: sessionsEnabled, isAdmin: admin, sessions: [] }
    },
  },
})
mock.module(new URL("./owner-password-data.ts", import.meta.url).href, {
  namedExports: {
    loadOwnerPasswordSet: async () => true,
    loadOwnerPasswordState: async () => ({ severalPeople: several, isAdmin: admin, source: "app" }),
    loadOwnerPasswordSource: async () => "app",
  },
})
mock.module(new URL("../history/server-day.ts", import.meta.url).href, { namedExports: { readPersonLanguage: async () => "en-US" } });
mock.module(new URL("./settings-summary-data.ts", import.meta.url).href, {
  namedExports: { loadSettingsSummary: async () => ({ tokens: 2, collectors: 4, webhooks: 0, updates: 0, publicAddress: null }) },
})
mock.module(new URL("../lib/owner-credential-client.ts", import.meta.url).href, {
  namedExports: {
    hasValidDesktopWindowProofCookie: async () => {
      proofReads += 1
      return false
    },
  },
})
const widget = (path: string, exportName: string, marker: string) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports: { [exportName]: () => createElement("div", { "data-widget": marker }) } })
widget("./remote-access-setting.tsx", "RemoteAccessSetting", "remote-access")
widget("./desktop-pairing-setting.tsx", "DesktopPairingSetting", "desktop-pairing")
widget("./signed-in-sessions.tsx", "SignedInSessions", "owner-sessions")
widget("./owner-password-setting.tsx", "OwnerPasswordSetting", "owner-password")
widget("./desktop-settings-setting.tsx", "DesktopSettingsSetting", "desktop-settings")
mock.module(new URL("../lib/app-config-client.ts", import.meta.url).href, {
  namedExports: { readEarlyFeatures: async () => ({ chat: false, developmentSources: false, deviceSources: true }) },
});
mock.module(new URL("../deployment/tokens/token-data.ts", import.meta.url).href, {
  namedExports: { loadTokenGroups: async () => [] },
})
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

test("a member’s Settings has no Updates group; the admin’s keeps it", async () => {
  const member = await settings(false)
  assert.doesNotMatch(member, /Updates/)
  assert.doesNotMatch(member, /See the latest version/)
  const adminHtml = await settings(true)
  assert.match(adminHtml, /Updates/)
  assert.doesNotMatch(adminHtml, /See the latest version/)
  assert.match(adminHtml, /all up to date/)
  assert.doesNotMatch(member, /Early features/)
})

test("desktop pairing is not a Settings row for anyone", async () => {
  assert.doesNotMatch(await settings(false), /data-widget="desktop-pairing"/)
  assert.doesNotMatch(await settings(true), /data-widget="desktop-pairing"/)
})

test("Remote access and the server’s own check pages are not there for a member", async () => {
  const { default: RemoteAccess } = await import("./remote-access/page.tsx")
  await assert.rejects(as(false, () => RemoteAccess({})), /NEXT_NOT_FOUND/)
  await as(true, () => RemoteAccess({}))
  for (const path of [
    "./troubleshooting/page.tsx",
    "../server-checks/technical/page.tsx",
    "../server-checks/sign-in-apps-for-data-sources/page.tsx",
    "../server-checks/access-for-scripts-and-tools/technical/page.tsx",
  ]) {
    const { default: Page } = await import(path)
    await assert.rejects(as(false, () => Page({ searchParams: Promise.resolve({}) })), /NEXT_NOT_FOUND/, path)
  }
})

test("a member keeps Access for scripts and tools, without the link to the server’s technical page", async () => {
  const { default: Page } = await import("../server-checks/access-for-scripts-and-tools/page.tsx")
  const render = (isAdmin: boolean) => as(isAdmin, async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) })))
  const technical = /href="\/server-checks\/access-for-scripts-and-tools\/technical"/
  const member = await render(false)
  assert.match(member, /A token lets a script or tool of yours read all your data/)
  assert.doesNotMatch(member, technical)
  assert.match(await render(true), technical)
})

test("a member’s Settings has no Data source updates row and a For developers line that promises no server checks", async () => {
  const member = await settings(false)
  assert.doesNotMatch(member, /href="\/settings\/data-source-updates"/u)
  assert.match(member, /For developers/)
  assert.match(member, /More developer settings/)
  assert.doesNotMatch(member, /Troubleshooting/)
  const adminHtml = await settings(true)
  assert.match(adminHtml, /href="\/settings\/data-source-updates"/u)
  assert.match(adminHtml, /Troubleshooting/)
})

test("the For developers page gives a member their own tokens, webhooks and devices, and no server-wide rows", async () => {
  const { default: Page } = await import("./for-developers/page.tsx")
  const member = await as(false, async () => renderToStaticMarkup(await Page()))
  assert.doesNotMatch(member, /Troubleshooting/)
  assert.doesNotMatch(member, /Sign-in apps for data sources/)
  assert.match(member, /Webhooks/)
  assert.match(member, /Copy from your own devices/)
  const adminHtml = await as(true, async () => renderToStaticMarkup(await Page()))
  assert.doesNotMatch(adminHtml, /Troubleshooting/)
  assert.match(adminHtml, /Sign-in apps for data sources/)
})

test("Troubleshooting is not there for a member, and the old Technical details address keeps its query values", async () => {
  const { default: Page } = await import("./troubleshooting/page.tsx")
  await assert.rejects(as(false, () => Page({ searchParams: Promise.resolve({}) })), /NEXT_NOT_FOUND/)
  const { default: Legacy } = await import("./technical/page.tsx")
  await assert.rejects(Legacy({ searchParams: Promise.resolve({ demo: "a", notice: "b", other: "c" }) }), /NEXT_REDIRECT \/settings\/troubleshooting\?demo=a&notice=b$/)
  await assert.rejects(Legacy({}), /NEXT_REDIRECT \/settings\/troubleshooting$/)
})

test("the data source updates page is not there for a member", async () => {
  const { default: Page } = await import("./data-source-updates/page.tsx")
  await assert.rejects(as(false, () => Page()), /NEXT_NOT_FOUND/)
})

test("the recovery code speaks of everyone’s sign-ins and data with two or more people, and is unchanged for one", async () => {
  const { recoveryKeyWords } = await import("./recovery-key-setting.tsx")
  const group = recoveryKeyWords(true)
  assert.match(group, /^DataConnect locks everyone’s saved sign-ins with a key that this computer keeps\. If the computer ever loses that key, this code unlocks them again\./)
  assert.match(group, /restores the key that unlocks everyone’s data\./)
  assert.match(group, /It does not hold everyone’s data:/)
  assert.doesNotMatch(group, /\byour (saved sign-ins|data)\b/)
  const alone = recoveryKeyWords(false)
  assert.match(alone, /^DataConnect locks your saved sign-ins with a key that this computer keeps\./)
  assert.match(alone, /unlocks your data\. Keep it somewhere safe/)
  assert.match(alone, /It does not hold your data:/)
})

test("Settings starts the desktop-window proof cookie check while the session read is still on its way", async () => {
  proofStartedDuringSessionRead = null
  await settings(true)
  assert.equal(proofStartedDuringSessionRead, true)
})

test("with sign-in off, Settings and How people sign in link to the unfolded instruction for turning sign-in on", async () => {
  sessionsEnabled = false
  try {
    const turnOn = 'href="/owner/login#turn-on-sign-in"'
    const member = await settings(false)
    assert.match(member, /Turn on sign-in to manage this server\./)
    assert.ok(member.includes(turnOn), "Settings links to the instruction, not to the folded sign-in page")
    const { default: HowPeopleSignIn } = await import("./how-people-sign-in/page.tsx")
    const how = await as(true, async () => renderToStaticMarkup(await HowPeopleSignIn({ searchParams: Promise.resolve({}) })))
    assert.match(how, /how to turn on sign-in on this server/)
    assert.ok(how.includes(turnOn))
    assert.ok(!member.includes('href="/owner/login"') && !how.includes('href="/owner/login"'))
  } finally {
    sessionsEnabled = true
  }
})
