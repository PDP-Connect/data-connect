// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium, type Browser } from "playwright"
import { captureExpectation, findChromium } from "./shoot.ts"

const SENTENCE = "Sign in to Venmo in the browser"
const scenePage = { path: "/", expect: "Venmo", heardOnce: [SENTENCE] }
const documentWith = (body: string) => `data:text/html,${encodeURIComponent(`<!doctype html><body>${body}</body>`)}`
let browser: Browser
before(async () => { browser = await chromium.launch({ executablePath: findChromium() }) })
after(async () => { await browser?.close() })

async function read(body: string) {
  const page = await browser.newPage()
  try {
    await page.goto(documentWith(body))
    return await captureExpectation(page, await page.innerText("body"), scenePage, true)
  } finally {
    await page.close()
  }
}

test("a sentence kept in the page under a dialog is not read out twice, because the page behind it is hidden", async () => {
  const result = await read(`<main aria-hidden="true"><p>${SENTENCE}</p></main><div role="dialog" aria-label="Venmo live browser"><p>${SENTENCE}</p></div>`)
  assert.equal(result.found, true)
  assert.equal(result.problems, undefined)
})

test("the same two copies are reported when the page behind the dialog is left readable", async () => {
  const result = await read(`<main><p>${SENTENCE}</p></main><div role="dialog" aria-label="Venmo live browser"><p>${SENTENCE}</p></div>`)
  assert.equal(result.found, false)
  assert.deepEqual(result.problems, [`"${SENTENCE}" is read out 2 times; a screen reader must hear it once`])
})

test("a sentence nobody can hear is reported too", async () => {
  const result = await read(`<main aria-hidden="true"><p>${SENTENCE}</p></main>`)
  assert.equal(result.found, false)
  assert.deepEqual(result.problems, [`"${SENTENCE}" is read out 0 times; a screen reader must hear it once`])
})
