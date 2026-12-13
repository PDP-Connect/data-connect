// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { mock, test } from "node:test"
import { fileURLToPath } from "node:url"
import { JSDOM } from "jsdom"
import * as React from "react"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
Object.assign(globalThis, { React })
import { renderToStaticMarkup } from "react-dom/server"

type Setting = typeof import("./desktop-pairing-setting.tsx")

const HERE = fileURLToPath(new URL(".", import.meta.url))
const CODE = "ABCD-EFGH-JKLM"
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
const FINGERPRINT = "MMG4-2KLG-YQZW-NEIS"
const ORIGIN = "https://x.example"
const LINK = `${ORIGIN}/settings#code=${CODE}&key=${KEY}`
const LIVE = {
  code: CODE,
  link: LINK,
  serverFingerprint: FINGERPRINT,
  serverOrigin: ORIGIN,
}

let loaded: Promise<Setting> | null = null

// The real component with the server action replaced: a render never calls
// it, but importing the real one needs a Next.js request.
function loadSetting(): Promise<Setting> {
  loaded ??= (async () => {
    mock.module(new URL("./desktop-pairing-actions.ts", import.meta.url).href, {
      namedExports: {
        createDesktopPairingAction: async () => ({
          message: "unused",
          ok: false,
        }),
      },
    })
    return await import("./desktop-pairing-setting.tsx")
  })()
  return loaded
}

test("before a code exists the section offers only the button and the one-line rule", async () => {
  const { DesktopPairingSetting } = await loadSetting()
  const html = renderToStaticMarkup(createElement(DesktopPairingSetting))
  assert.match(html, /Connect another device/)
  // Round 8 (F40): the row looks like its neighbours. GRAMMAR.md 3: it is the same Row, with the same chevron.
  assert.match(html, /<button class="rr-g-row"[^>]*aria-expanded="false"[^>]*>[\s\S]*?<span class="rr-g-row__name">Connect another device<\/span>[\s\S]*?rr-g-row__chevron/)
  // Brief settings-pages, decision 1: paired computers appear under Signed-in devices.
  assert.doesNotMatch(html, /Create pairing code/)
  assert.doesNotMatch(html, /Expires in/)
  assert.doesNotMatch(html, /vana:\/\//)
})

test("the expanded pairing row uses the same name as its introduction", async () => {
  const { DesktopPairingSetting } = await loadSetting()
  const dom = new JSDOM('<div id="root"></div>')
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, globals)
  const container = dom.window.document.getElementById("root")
  assert.ok(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(DesktopPairingSetting)))
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')
    assert.ok(toggle)
    await act(async () => toggle.click())
    assert.equal(toggle.getAttribute("aria-expanded"), "true")

    const html = container.innerHTML
    assert.equal(html.match(/Connect another device/gu)?.length, 1)
    assert.match(html, /Use DataConnect’s app on another device with this data[.]/u)
    assert.doesNotMatch(html, /another computer/u)
  } finally {
    await act(async () => root.unmount())
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key])
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})

test("a live code shows the address, code, Server ID and link, three copy buttons, the countdown and the instruction", async () => {
  const { DesktopPairingDisplay } = await loadSetting()
  const html = renderToStaticMarkup(
    createElement(DesktopPairingDisplay, { ...LIVE, remainingSeconds: 582 })
  )
  assert.match(html, new RegExp(CODE))
  // CopyField shows each value as selectable text in a <code>, not an input value.
  assert.ok(html.includes(`>${ORIGIN}</code>`))
  assert.ok(html.includes(FINGERPRINT))
  assert.match(html, /Server ID/)
  // RAISE-RULES.md 4: the raw server ID stays inside the folded Details section.
  assert.doesNotMatch(html, /<details>/)
  assert.match(html, /Expires in 9:42/)
  assert.ok(html.includes(`>${LINK.replaceAll("&", "&amp;")}</code>`))
  assert.equal(html.match(/>Copy</g)?.length, 3)
  for (const label of ["server address", "pairing code", "pairing link"]) {
    assert.match(html, new RegExp(`aria-label="Copy ${label}"`))
  }
  assert.match(
    html,
    /In the DataConnect desktop app choose Connect to a server, then\s+paste the link \(or the address and the code\)\./
  )
  assert.doesNotMatch(html, /vana:\/\//)
})

test("at zero the code and link are gone and the panel says to make a new one", async () => {
  const { DesktopPairingDisplay } = await loadSetting()
  const html = renderToStaticMarkup(
    createElement(DesktopPairingDisplay, { ...LIVE, remainingSeconds: 0 })
  )
  assert.match(html, /Expired\. Create a new code\./)
  assert.doesNotMatch(html, new RegExp(CODE))
  assert.doesNotMatch(html, new RegExp(FINGERPRINT))
  assert.doesNotMatch(html, /vana:\/\//)
  assert.doesNotMatch(html, />Copy</)
})

test("pairing appears only in Signed-in devices for administrators", async () => {
  const settings = await readFile(`${HERE}page.tsx`, "utf8")
  assert.doesNotMatch(settings, /<DesktopPairingSetting/)
  const page = await readFile(`${HERE}password-and-sign-in/page.tsx`, "utf8")
  assert.match(page, /const canPairAnotherDevice = ownerSessions\.enabled && !isInvitedPerson\(ownerSessions\)/u)
  const devices = page.split(/<RowGroup id="signed-in-devices"[^>]*>/u)[1]?.split("</RowGroup>")[0]
  assert.ok(devices, "pairing belongs on the Signed-in devices page")
  assert.match(devices, /canPairAnotherDevice \? <DesktopPairingSetting practice=\{!!practice\} \/> : null/u)
})

test("the pairing action stays a server-only module and the setting a client module", async () => {
  const action = await readFile(`${HERE}desktop-pairing-actions.ts`, "utf8")
  const setting = await readFile(`${HERE}desktop-pairing-setting.tsx`, "utf8")
  assert.match(action, /^"use server"/)
  assert.match(setting, /^"use client"/)
  // The code is a pairing secret: neither file may log it.
  assert.doesNotMatch(action, /console\./)
  assert.doesNotMatch(setting, /console\./)
})
