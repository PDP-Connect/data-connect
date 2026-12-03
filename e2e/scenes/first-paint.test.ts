// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { after, before, test, type TestContext } from "node:test"
import { chromium, type Browser } from "playwright"
import { forbiddenSeenScript, watchForbiddenText } from "./first-paint.ts"
import { captureExpectation, findChromium } from "./shoot.ts"

const FORBIDDEN = "Set up DataConnect"
const documentWith = (body: string) => `data:text/html,${encodeURIComponent(`<!doctype html><body>${body}</body>`)}`
let browser: Browser
before(async () => { browser = await chromium.launch({ executablePath: findChromium() }) })
after(async () => { await browser?.close() })

async function pageWatching(t: TestContext) {
  const page = await browser.newPage()
  t.after(() => page.close())
  await page.addInitScript("globalThis.__name = (fn) => fn")
  await page.clock.setFixedTime(new Date("2026-12-03T12:00:00Z"))
  await page.addInitScript(watchForbiddenText, [FORBIDDEN])
  await page.goto(documentWith(`<h1>Today</h1><p id="prompt" hidden>${FORBIDDEN}</p>`))
  return page
}

test("a prompt shown across a frame by an attribute change is remembered after it is hidden", async (t) => {
  const page = await pageWatching(t)
  await page.evaluate(async () => {
    const prompt = document.querySelector<HTMLElement>("#prompt")!
    prompt.hidden = false
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    prompt.hidden = true
  })
  assert.equal(await page.innerText("body"), "Today")
  assert.deepEqual(await page.evaluate(forbiddenSeenScript), [FORBIDDEN])
  const scenePage = { path: "/", expect: "Today", absent: [FORBIDDEN] }
  for (const checkPositive of [false, true]) {
    const result = await captureExpectation(page, "Today", scenePage, checkPositive)
    assert.equal(result.found, false)
    assert.deepEqual(result.problems, [`"${FORBIDDEN}" must not be shown, and was shown while the page loaded`])
  }

  await page.goto(documentWith("<h1>Today</h1>"))
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  assert.deepEqual(await page.evaluate(forbiddenSeenScript), [], "a new document starts with a new witness")
})

test("a delayed capture can omit settled text but cannot show a forbidden prompt", async (t) => {
  const page = await pageWatching(t)
  await page.goto(documentWith("<p>Loading</p>"))
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const scenePage = { path: "/", expect: "Records", heading: "Today", also: ["Apps"], absent: [FORBIDDEN] }
  assert.equal((await captureExpectation(page, "Loading", scenePage, false)).found, true)
  assert.equal((await captureExpectation(page, "Loading", scenePage, true)).found, false)

  await page.goto(documentWith(`<p>${FORBIDDEN}</p>`))
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const result = await captureExpectation(page, FORBIDDEN, scenePage, false)
  assert.equal(result.found, false)
  assert.deepEqual(result.problems, [`"${FORBIDDEN}" must not be shown`])
})

test("a hidden prompt stays unseen, and a missing watcher cannot pass as clean", async (t) => {
  const watched = await pageWatching(t)
  await watched.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  assert.deepEqual(await watched.evaluate(forbiddenSeenScript), [])

  const unwatched = await browser.newPage()
  t.after(() => unwatched.close())
  await unwatched.goto(documentWith("<h1>Today</h1>"))
  assert.equal(await unwatched.evaluate(forbiddenSeenScript), null)
})
