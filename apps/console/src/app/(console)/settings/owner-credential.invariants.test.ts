// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { CHOOSE_PASSWORD, PASSWORD_EFFECT, PASSWORD_PROMPT } from "./password-prompt.ts"

const HERE = fileURLToPath(new URL(".", import.meta.url))
const PAGE_FILE = `${HERE}password-and-sign-in/page.tsx`
const ROOT = `${HERE}../../../../../../`

test("the sign-in page places one Password row under Password and sign-in", async () => {
  const page = await readFile(PAGE_FILE, "utf8")
  assert.match(page, /export default async function SignInPage/)
  // Brief settings-pages, decision 1: Owner password is a row under Sign-in.
  // GRAMMAR.md 3: the row group's label is the heading.
  assert.equal(page.match(/<RowGroup[^>]*label="Password"/g)?.length, 1)
  assert.match(page, /title="Password and sign-in"[\s\S]*?id="owner-password"/)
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

test("the desktop's own window is told apart by the proof cookie, not by request Host", async () => {
  const page = await readFile(PAGE_FILE, "utf8")
  const client = await readFile(`${HERE}../lib/owner-credential-client.ts`, "utf8")
  assert.match(page, /inDesktopApp=\{ownerPasswordSource === "desktop" && inDesktopApp\}/)
  assert.match(page, /hasValidDesktopWindowProofCookie\(\)/)
  assert.doesNotMatch(page, /PDPP_OWNER_PASSWORD_SOURCE/)
  assert.match(client, /timingSafeEqual\(expectedBytes, presentedBytes\)/)
  assert.match(client, /"pdpp_desktop_window"/)
  assert.doesNotMatch(client, /pdpp_owner_credential_reveal/, "the proof is new for every app process, so an older window's cookie can never match")
  assert.doesNotMatch(client, /headers\(\)/)
  assert.doesNotMatch(client, /x-forwarded-host/)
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

test("the verified local proof gates a change before any request is written", async () => {
  const actions = await readFile(`${HERE}owner-password-actions.ts`, "utf8")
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
  assert.equal(PASSWORD_EFFECT, "Everything signed in with the old password is signed out, including other browsers and command-line tokens. Apps you've allowed keep their access.")
  assert.ok(html.includes(`<p id="password-effect">${PASSWORD_EFFECT}</p>`), "the native password window says what choosing a password does, in the same words")
  const dialog = await readFile(`${ROOT}public/passphrase/dialog.js`, "utf8")
  assert.doesNotMatch(dialog, /password-origin|origin/)
  for (const file of [`${HERE}remote-access-setting.tsx`, `${HERE}../connect/connect-page.tsx`]) {
    const source = await readFile(file, "utf8")
    assert.match(source, /PASSWORD_PROMPT/)
    assert.match(source, /PASSWORD_EFFECT/, "every place that asks for a password says what choosing one does")
    assert.match(source, /CHOOSE_PASSWORD/)
    assert.doesNotMatch(source, /DataConnect made a password|Choose your own password|Set password/)
  }
  assert.equal(CHOOSE_PASSWORD, "Choose a password")
})
