// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import test, { mock } from "node:test"
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { fileURLToPath } from "node:url"
import { CHOOSE_PASSWORD, PASSWORD_EFFECT, PASSWORD_PROMPT } from "./password-prompt.ts"

const HERE = fileURLToPath(new URL(".", import.meta.url))
const ROOT = `${HERE}../../../../../../`
const PAGE_FILE = `${HERE}password-and-sign-in/page.tsx`

test("the sign-in page places one Password row under My sign-in", async () => {
  const page = await readFile(PAGE_FILE, "utf8")
  const passwordSetting = await readFile(`${HERE}owner-password-setting.tsx`, "utf8")
  assert.match(page, /export default async function SignInPage/)
  // Brief settings-pages, decision 1: Owner password is a row under Sign-in.
  // GRAMMAR.md 3: the row group's label is the heading. It reads "Password" only when the group has a
  // control; the drawn page proves which (password-page-shape.test.ts).
  assert.equal(page.match(/<RowGroup[^>]*id="owner-password"/g)?.length, 1)
  assert.match(page, /title="My sign-in"[\s\S]*?id="owner-password"/)
  assert.doesNotMatch(page, /<OwnerCredentialSetting/)
  assert.doesNotMatch(passwordSetting, /OwnerCredentialSetting/)
  assert.doesNotMatch(page, /Sign in from another device, such as your phone over remote access/)
})

test("the password the app made is shown nowhere: no component, action, client call or route can show it", async () => {
  for (const gone of [
    `${HERE}owner-credential-setting.tsx`,
    `${HERE}owner-credential-actions.ts`,
    `${ROOT}reference-implementation/server/routes/owner-credential-reveal.ts`,
  ]) {
    assert.equal(existsSync(gone), false, `${gone} must stay deleted`)
  }
  const client = await readFile(`${HERE}../lib/owner-credential-client.ts`, "utf8")
  assert.doesNotMatch(client, /credential\/reveal|fetch\(|getOwnerToken/)
  const server = await readFile(`${ROOT}reference-implementation/server/index.ts`, "utf8")
  assert.doesNotMatch(server, /credential\/reveal|mountOwnerCredentialReveal/)
  const setting = await readFile(`${HERE}owner-password-setting.tsx`, "utf8")
  assert.doesNotMatch(setting, /Show password|Reveal|canReveal|OwnerCredentialSetting|DataConnect made/)
})

test("the password control is offered only for the RI’s desktop source in the desktop’s own webview", async () => {
  Object.assign(globalThis, { React })
  mock.module("server-only", { namedExports: {} })
  let passwordState = { isAdmin: true, source: "desktop", severalPeople: false }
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
      hasValidDesktopWindowProofCookie: async () => localProof,
    },
  })
  mock.module(new URL("./owner-sessions-data.ts", import.meta.url).href, {
    namedExports: {
      loadOwnerSessionInventory: async () => ({ enabled: true, sessions: [], bearers: [], isAdmin: passwordState.isAdmin }),
    },
  })
  const { default: Page } = await import("./password-and-sign-in/page.tsx")
  for (const [isAdmin, source, proof, offersDesktopControl] of [
    [true, "desktop", true, true],
    [false, "desktop", true, false],
    [true, "env", true, false],
    [true, "app", true, false],
    [true, "desktop", false, false],
  ] as const) {
    passwordState = { isAdmin, source, severalPeople: false }
    localProof = proof
    const page = await Page({})
    const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, {
      value: { refresh() {} } as never,
    }, page.props.children))
    assert.equal(/<button[^>]*>Change password<\/button>/.test(html) && !/<form/.test(html), offersDesktopControl, `admin=${isAdmin}, source=${source}, local proof=${proof}`)
    assert.doesNotMatch(html, /Show password|Reveal/, `admin=${isAdmin}, source=${source}, local proof=${proof}`)
  }
  const client = await readFile(`${HERE}../lib/owner-credential-client.ts`, "utf8")
  assert.match(client, /timingSafeEqual\(expectedBytes, presentedBytes\)/)
})

test("the desktop’s own window is told apart by the proof cookie, not by request Host", async () => {
  const client = await readFile(`${HERE}../lib/owner-credential-client.ts`, "utf8")
  assert.match(client, /pdpp_owner_credential_reveal/)
  assert.match(client, /cookies\(\)/)
  assert.match(client, /hasValidDesktopWindowProofCookie/)
  assert.doesNotMatch(client, /headers\(\)/)
  assert.doesNotMatch(client, /requestHeaders\.get\("host"\)/)
  assert.doesNotMatch(client, /x-forwarded-host/)
})

test("the desktop password setting has one shared action target", async () => {
  const page = await readFile(PAGE_FILE, "utf8")
  const setting = await readFile(`${HERE}owner-password-setting.tsx`, "utf8")
  // Brief settings-pages, decision 1: keep the owner-password anchor within Sign-in.
  assert.match(page, /id="owner-password"/)
  assert.match(page, /title="My sign-in"[\s\S]*?id="owner-password"/)
  assert.match(setting, /Change password/)
  assert.doesNotMatch(setting, /No OS prompt on Linux yet\./)
})

test("the verified local proof gates a change before any request is written", async () => {
  const actions = await readFile(`${HERE}owner-password-actions.ts`, "utf8")
  assert.match(actions, /ownerOsReauthAllowsChange/)
  assert.match(actions, /const reauth = await requireOwnerOsReauthGrant\(\)/)
  assert.ok(
    actions.indexOf("hasValidDesktopWindowProofCookie())") <
      actions.indexOf("requestOwnerOsReauth(dataDir())"),
    "the local proof check must run before an OS reauth request is queued"
  )
})

test("one prompt and one button ask for the password everywhere, and the native window says the same words", async () => {
  const html = (await readFile(`${ROOT}public/owner-password.html`, "utf8")).replace(/\s+/g, " ")
  assert.ok(html.includes(PASSWORD_PROMPT), "the native password window uses the same prompt")
  assert.equal(PASSWORD_EFFECT, "Your other browsers and command-line tokens signed in to DataConnect will need to sign in again. Apps you’ve allowed keep their access.")
  assert.ok(html.includes(`<p id="password-effect">${PASSWORD_EFFECT}</p>`), "the native password window says what choosing a password does, in the same words")
  assert.ok(html.includes(`<h1>${CHOOSE_PASSWORD}</h1>`))
  const dialog = await readFile(`${ROOT}public/passphrase/dialog.js`, "utf8")
  assert.doesNotMatch(dialog, /password-origin|origin/)
  for (const file of [`${HERE}remote-access-setting.tsx`, `${HERE}../connect/connect-page.tsx`]) {
    const source = await readFile(file, "utf8")
    assert.match(source, /PASSWORD_PROMPT/)
    assert.match(source, /CHOOSE_PASSWORD/)
    assert.doesNotMatch(source, /DataConnect made a password|Choose your own password|Set password/)
  }
  // The first password in Remote access never says what choosing one does to other sign-ins (the behavior is
  // pinned in remote-access-password.test.ts); the Connect step says it only when another sign-in exists.
  assert.doesNotMatch(await readFile(`${HERE}remote-access-setting.tsx`, "utf8"), /PASSWORD_EFFECT/)
  assert.match(await readFile(`${HERE}../connect/connect-page.tsx`, "utf8"), /PASSWORD_EFFECT/, "the Connect step says what choosing one does")
  for (const file of [`${HERE}owner-password-setting.tsx`, `${HERE}people/before-invite-check.tsx`]) {
    assert.match(await readFile(file, "utf8"), /CHOOSE_PASSWORD/, `${file} asks with the shared button`)
  }
  assert.equal(CHOOSE_PASSWORD, "Choose a password")
})
