// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mock, test } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

type Setting = typeof import("./owner-credential-setting.tsx")

let loaded: Promise<Setting> | null = null

// The real component with its server action replaced: a render never calls
// it, but importing the action module needs a Next.js request.
function loadSetting(): Promise<Setting> {
  loaded ??= (async () => {
    mock.module(new URL("./owner-credential-actions.ts", import.meta.url).href, {
      namedExports: {
        revealOwnerCredentialAction: async () => ({ ok: true, password: "unused" }),
      },
    })
    return await import("./owner-credential-setting.tsx")
  })()
  return loaded
}

const SENTENCE = "Each person signs in with their own password."

async function render(props: NonNullable<Parameters<Setting["OwnerCredentialSetting"]>[0]>): Promise<string> {
  const { OwnerCredentialSetting } = await loadSetting()
  return renderToStaticMarkup(createElement(OwnerCredentialSetting, props))
}

test("one person: the reveal button is rendered and the per-person sentence is not", async () => {
  const html = await render({ revealPeopleAllowed: true })
  assert.match(html, /<button[^>]*>Reveal password<\/button>/)
  assert.doesNotMatch(html, /Each person signs in with their own password\./)
})

test("two or more people: the sentence is rendered and no reveal button is offered", async () => {
  const html = await render({ revealPeopleAllowed: false })
  assert.ok(html.includes(SENTENCE), "expected the per-person sentence")
  assert.doesNotMatch(html, /<button/)
  assert.doesNotMatch(html, /Reveal password/)
  assert.doesNotMatch(html, /screen before revealing/)
})
