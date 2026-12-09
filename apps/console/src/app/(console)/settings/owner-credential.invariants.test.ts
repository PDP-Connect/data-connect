// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test, { mock } from "node:test"
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { fileURLToPath } from "node:url"

const HERE = fileURLToPath(new URL(".", import.meta.url))
const SETTING_FILE = `${HERE}owner-credential-setting.tsx`
const ACTIONS_FILE = `${HERE}owner-credential-actions.ts`
const PAGE_FILE = `${HERE}password-and-sign-in/page.tsx`

test("the sign-in page places one Password row under Password and sign-in", async () => {
  const page = await readFile(PAGE_FILE, "utf8")
  const passwordSetting = await readFile(`${HERE}owner-password-setting.tsx`, "utf8")
  assert.match(page, /export default async function SignInPage/)
  // Brief settings-pages, decision 1: Owner password is a row under Sign-in.
  // GRAMMAR.md 3: the row group's label is the heading. It reads "Password" only when the group has a
  // control; the drawn page proves which (password-page-shape.test.ts).
  assert.equal(page.match(/<RowGroup[^>]*id="owner-password"/g)?.length, 1)
  assert.match(page, /title="Password and sign-in"[\s\S]*?id="owner-password"/)
  assert.doesNotMatch(page, /<OwnerCredentialSetting/)
  assert.match(passwordSetting, /canReveal \|\| !credentialRevealPeopleAllowed \? <OwnerCredentialSetting practice=\{practice\} revealPeopleAllowed=\{credentialRevealPeopleAllowed\} \/> : null/)
  assert.doesNotMatch(page, /Sign in from another device, such as your phone over remote access/)
})

test("reveal is offered only for the RI's desktop source in the desktop's own webview", async () => {
  Object.assign(globalThis, { React })
  mock.module("server-only", { namedExports: {} })
  let passwordState = { isAdmin: true, source: "desktop", credentialRevealPeopleAllowed: true }
  let localProof = true
  mock.module(new URL("./owner-password-data.ts", import.meta.url).href, {
    namedExports: {
      loadOwnerPasswordState: async () => passwordState,
      loadOwnerPasswordSet: async () => true,
    },
  })
  mock.module(new URL("../lib/owner-credential-client.ts", import.meta.url).href, {
    namedExports: {
      ...(await import("../lib/owner-credential-client.ts")),
      hasValidLocalOwnerCredentialRevealProofCookie: async () => localProof,
    },
  })
  mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, {
    namedExports: {
      loadOwnerSessionInventory: async () => ({ enabled: true, sessions: [], bearers: [], isAdmin: passwordState.isAdmin }),
    },
  })
  const { default: Page } = await import("./password-and-sign-in/page.tsx")
  for (const [isAdmin, source, proof, showsPassword] of [
    [true, "desktop", true, true],
    [false, "desktop", true, false],
    [true, "env", true, false],
    [true, "app", true, false],
    [true, "desktop", false, false],
  ] as const) {
    passwordState = { isAdmin, source, credentialRevealPeopleAllowed: true }
    localProof = proof
    const page = await Page({})
    const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, {
      value: { refresh() {} } as never,
    }, page.props.children))
    assert.equal(/<button[^>]*>Show password<\/button>/.test(html), showsPassword, `admin=${isAdmin}, source=${source}, local proof=${proof}`)
  }
  const client = await readFile(`${HERE}../lib/owner-credential-client.ts`, "utf8")
  assert.match(client, /timingSafeEqual\(expectedBytes, presentedBytes\)/)
})

test("the reveal client uses the desktop-set reveal cookie, not request Host, as local provenance", async () => {
  const client = await readFile(
    `${HERE}../lib/owner-credential-client.ts`,
    "utf8"
  )
  assert.match(client, /x-pdpp-local-owner-credential-reveal-proof/)
  assert.match(client, /pdpp_owner_credential_reveal/)
  assert.match(client, /cookies\(\)/)
  assert.match(
    client,
    /ownerCredentialRevealHeadersForCookie\(await ownerCredentialRevealProofCookie\(\)\)/
  )
  assert.match(client, /hasValidLocalOwnerCredentialRevealProofCookie/)
  assert.doesNotMatch(client, /headers\(\)/)
  assert.doesNotMatch(client, /requestHeaders\.get\("host"\)/)
  assert.doesNotMatch(client, /x-forwarded-host/)
})

test("the reveal client omits proof headers when the local reveal cookie is absent", async () => {
  const client = await readFile(
    `${HERE}../lib/owner-credential-client.ts`,
    "utf8"
  )
  assert.match(client, /const proof = cookieValue\?\.trim\(\)/)
  assert.match(
    client,
    /return proof \? \{ \[LOCAL_REVEAL_PROOF_HEADER\]: proof \} : \{\}/
  )
})

test("the reveal client forwards the cookie value as the proof for RI verification", async () => {
  const client = await readFile(
    `${HERE}../lib/owner-credential-client.ts`,
    "utf8"
  )
  assert.match(client, /ownerCredentialRevealHeadersForCookie\(cookieValue/)
  assert.match(client, /\[LOCAL_REVEAL_PROOF_HEADER\]: proof/)
})

test("the reveal warning is about screen visibility", async () => {
  const setting = await readFile(SETTING_FILE, "utf8")
  const warningMatch = setting.match(
    /<p className="rr-g-second">\s*(Make sure[\s\S]*?)\s*<\/p>/
  )
  assert.ok(warningMatch, "expected a rendered warning paragraph")
  const warningText = warningMatch?.[1] ?? ""
  assert.match(warningText, /no one else can see your screen/)
  assert.doesNotMatch(warningText, /sign in from another device/)
})

test("the setting goes through the server action, not a direct fetch or invoke() call", async () => {
  const setting = await readFile(SETTING_FILE, "utf8")
  assert.match(
    setting,
    /import \{ revealOwnerCredentialAction \} from "\.\/owner-credential-actions\.ts"/
  )
  assert.doesNotMatch(
    setting,
    /invoke\(/,
    "owner credential reveal has no Tauri-native reason to use invoke()"
  )
  assert.doesNotMatch(
    setting,
    /fetch\(/,
    "owner credential reveal must go through the server action, not a direct fetch"
  )
})

test("the revealed password is rendered in a selectable, copyable block", async () => {
  const setting = await readFile(SETTING_FILE, "utf8")
  assert.match(setting, /<pre[^>]*select-all/)
  assert.match(setting, /navigator\.clipboard\?\.writeText/)
})

test("the action calls the owner-credential client and requires dashboard access, matching the recovery-key precedent", async () => {
  const actions = await readFile(ACTIONS_FILE, "utf8")
  assert.match(actions, /"use server"/)
  assert.match(actions, /await requireDashboardAccess\("\/settings"\)/)
  assert.match(actions, /requireOwnerOsReauthAction\(\)/)
  assert.match(actions, /revealOwnerCredential\(\)/)
})

test("the desktop password setting has one shared action target", async () => {
  const page = await readFile(PAGE_FILE, "utf8")
  const setting = await readFile(`${HERE}owner-password-setting.tsx`, "utf8")
  // Brief settings-pages, decision 1: keep the owner-password anchor within Sign-in.
  assert.match(page, /id="owner-password"/)
  assert.match(page, /title="Password and sign-in"[\s\S]*?id="owner-password"/)
  assert.match(setting, /Change password/)
  assert.doesNotMatch(setting, /No OS prompt on Linux yet\./)
})

test("the verified local proof gates reveal and change before any request is written", async () => {
  const actions = await readFile(`${HERE}owner-password-actions.ts`, "utf8")
  assert.match(actions, /ownerOsReauthAllowsReveal/)
  assert.match(actions, /const reauth = await requireOwnerOsReauthGrant\(\)/)
  assert.ok(
    actions.indexOf("hasValidLocalOwnerCredentialRevealProofCookie())") <
      actions.indexOf("requestOwnerOsReauth(dataDir())"),
    "the local proof check must run before an OS reauth request is queued"
  )
})
