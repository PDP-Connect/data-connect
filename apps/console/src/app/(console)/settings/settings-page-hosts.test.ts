// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mock, test } from "node:test"
import * as React from "react"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

// The vendored operator-ui primitives use the classic JSX runtime.
Object.assign(globalThis, { React })

type Page = typeof import("./page.tsx")
type RemoteAccessPage = typeof import("./remote-access/page.tsx")

let loaded: Promise<Page> | null = null
let currentAdmin = true
let loadedRemoteAccess: Promise<RemoteAccessPage> | null = null
// Whether the request carries the desktop window's reveal proof cookie.
let desktopWindowProof = false
let severalPeople = false

// The real settings page and real Section chrome, rendered per host. Replaced:
// the shell (needs the command-palette context), the data loaders (need a
// Next.js request), and each setting widget (marker stubs; the widgets call
// server actions). What this pins is which widgets the page composes per host.
function loadPage(): Promise<Page> {
  loaded ??= (async () => {
    mock.module("server-only", { namedExports: {} })
    const stub = (path: string, exportName: string, marker: string) =>
      mock.module(new URL(path, import.meta.url).href, {
        namedExports: {
          [exportName]: () => createElement("div", { "data-widget": marker }),
        },
      })
    mock.module(new URL("../history/server-day.ts", import.meta.url).href, { namedExports: { readPersonLanguage: async () => "en-US" } })
    mock.module(new URL("./settings-summary-data.ts", import.meta.url).href, { namedExports: { loadSettingsSummary: async () => ({ tokens: 2, collectors: 4, webhooks: 0, updates: 0, publicAddress: null }) } })
    mock.module(new URL("../connect/load-server-address.ts", import.meta.url).href, { namedExports: { loadServerAddress: async () => ({ kind: "this-computer", address: "http://127.0.0.1:18700", mcpUrl: "http://127.0.0.1:18700/mcp" }) } })
    stub("./remote-access-setting.tsx", "RemoteAccessSetting", "remote-access")
    stub("./owner-password-setting.tsx", "OwnerPasswordSetting", "owner-password")
    stub("./signed-in-sessions.tsx", "SignedInSessions", "owner-sessions")
    stub("./desktop-pairing-setting.tsx", "DesktopPairingSetting", "desktop-pairing")
    stub("./desktop-settings-setting.tsx", "DesktopSettingsSetting", "desktop-settings")
    const { RecoveryKeySetting } = await import("./recovery-key-setting.tsx")
    mock.module(new URL("./recovery-key-setting.tsx", import.meta.url).href, {
      namedExports: {
        RecoveryKeySetting: (props: React.ComponentProps<typeof RecoveryKeySetting>) =>
          createElement("div", { "data-widget": "recovery-key" }, createElement<NonNullable<typeof props>>(RecoveryKeySetting, props)),
      },
    })
    mock.module(
      new URL("../components/recordroom-shell-with-palette.tsx", import.meta.url).href,
      {
        namedExports: {
          RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) =>
            createElement("div", null, children),
        },
      }
    )
    mock.module(new URL("../lib/owner-credential-client.ts", import.meta.url).href, {
      namedExports: {
        hasValidDesktopWindowProofCookie: async () => desktopWindowProof,
      },
    })
    mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, {
      namedExports: {
        loadOwnerSessionInventory: async () => ({ bearers: [], enabled: true, isAdmin: currentAdmin, sessions: [] }),
      },
    })
    mock.module(new URL("./owner-password-data.ts", import.meta.url).href, {
      namedExports: {
        loadOwnerPasswordSet: async () => true,
        loadOwnerPasswordState: async () => ({ severalPeople, isAdmin: currentAdmin, source: "app" }),
        loadOwnerPasswordSource: async () => "app",
      },
    })
    return await import("./page.tsx")
  })()
  return loaded
}

// Remote access has its own page; the same stubs apply (loadPage installs them).
async function renderRemoteAccess(managedDesktopHost: boolean, isAdmin = true): Promise<string> {
  await loadPage()
  loadedRemoteAccess ??= import("./remote-access/page.tsx")
  const { default: RemoteAccessPage } = await loadedRemoteAccess
  const previous = process.env.PDPP_MANAGED_DESKTOP_HOST
  const previousAdmin = currentAdmin
  process.env.PDPP_MANAGED_DESKTOP_HOST = managedDesktopHost ? "1" : "0"
  currentAdmin = isAdmin
  try {
    return renderToStaticMarkup(await RemoteAccessPage({}))
  } finally {
    currentAdmin = previousAdmin
    if (previous === undefined) delete process.env.PDPP_MANAGED_DESKTOP_HOST
    else process.env.PDPP_MANAGED_DESKTOP_HOST = previous
  }
}

async function render(managedDesktopHost: boolean, inDesktopWindow = managedDesktopHost, isAdmin = true): Promise<string> {
  const { default: SettingsPage } = await loadPage()
  const previous = process.env.PDPP_MANAGED_DESKTOP_HOST
  const previousAdmin = currentAdmin
  process.env.PDPP_MANAGED_DESKTOP_HOST = managedDesktopHost ? "1" : "0"
  currentAdmin = isAdmin
  desktopWindowProof = inDesktopWindow
  try {
    return renderToStaticMarkup(await SettingsPage({}))
  } finally {
    desktopWindowProof = false
    currentAdmin = previousAdmin
    if (previous === undefined) delete process.env.PDPP_MANAGED_DESKTOP_HOST
    else process.env.PDPP_MANAGED_DESKTOP_HOST = previous
  }
}

test("an unmanaged server host renders Remote access and Connect a DataConnect app on another computer but not Desktop or Vault recovery", async () => {
  const html = await render(false)
  assert.match(html, /href="\/settings\/remote-access"[\s\S]*?Remote access/)
  assert.match(await renderRemoteAccess(false), /This address works only on this computer/)
  assert.match(html, /data-widget="desktop-pairing"/)
  assert.match(html, /data-widget="desktop-pairing"/)
  assert.doesNotMatch(html, /data-widget="desktop-settings"/, "Desktop widget must not render on a server")
  assert.doesNotMatch(html, /data-widget="recovery-key"/, "recovery widget must not render on a server")
  assert.doesNotMatch(html, /Recovery code/)
  assert.doesNotMatch(html, /Control how DataConnect starts on the computer that runs it/)
})

test("in the desktop app window a managed desktop host renders the Desktop and Vault recovery sections alongside Remote access", async () => {
  const html = await render(true)
  assert.match(await renderRemoteAccess(true), /data-widget="remote-access"/)
  assert.match(html, /Control how DataConnect starts on the computer that runs it/)
  assert.match(html, /data-widget="desktop-settings"/)
  assert.match(html, /Recovery code/)
  assert.match(html, /data-widget="recovery-key"/)
  assert.match(html, /Show recovery code/)
  assert.match(html, /your saved sign-ins/)

  severalPeople = true
  try {
    const shared = await render(true)
    assert.match(shared, /Show recovery code/)
    assert.match(shared, /everyone&#x27;s saved sign-ins/)
  } finally {
    severalPeople = false
  }
})

test("a remote browser hides controls for this computer", async () => {
  // Owner-password sign-in only, no desktop reveal proof: the case
  // e2e/live-settings.spec.ts drives from a second device.
  const html = await render(true, false)
  assert.match(await renderRemoteAccess(true), /data-widget="remote-access"/)
  assert.doesNotMatch(html, /data-widget="desktop-settings"/)
  // cc963a0ef8: "this computer" is false from a phone; keep "the computer that runs it".
  assert.doesNotMatch(html, /Control how DataConnect starts on the computer that runs it/)
  assert.doesNotMatch(html, /data-widget="recovery-key"/)
})

test("settings keeps the required section order and leaves the developer pages to For developers", async () => {
  const html = await render(true)
  const order = ["Remote access", "My sign-in", "Notifications", "Updates", "Server", "For developers", "This computer", "About"]
  // Brief settings-pages, decision 1: these sections stay in this order; Desktop remains host-gated.
  const positions = order.map((label) => html.indexOf(label))
  assert.ok(positions.every((position) => position >= 0))
  assert.deepEqual(positions, [...positions].sort((left, right) => left - right))
  assert.match(html, /href="\/settings\/for-developers"[\s\S]*?For developers/)
  // Tokens, webhooks, sign-in apps, collectors and server checks are one row away, not on this page.
  for (const gone of ["/server-checks/access-for-scripts-and-tools", "/webhooks", "/device-exporters", "Access for scripts and tools", 'id="developer-mode"']) {
    assert.ok(!html.includes(gone), gone)
  }
})

test("only an admin can open the server sign-in settings and Storage", async () => {
  const admin = await render(false, false, true)
  assert.match(admin, /href="\/settings\/how-people-sign-in"[\s\S]*?How people sign in/)

  assert.match(admin, /href="\/settings\/storage"[\s\S]*?Storage/)

  const member = await render(false, false, false)
  assert.doesNotMatch(member, /href="\/settings\/how-people-sign-in"/)
  assert.doesNotMatch(member, /href="\/settings\/storage"/)
})

test("the Experimental data sources switch lives on For developers, not on Settings", async () => {
  const settings = readFileSync(new URL("./page.tsx", import.meta.url), "utf8")
  const developers = readFileSync(new URL("./for-developers/page.tsx", import.meta.url), "utf8")
  assert.ok(!settings.includes("DeveloperModeSetting"))
  assert.ok(developers.includes("<DeveloperModeSetting />"))
})
