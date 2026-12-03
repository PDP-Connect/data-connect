// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
import { forbiddenSeenScript, watchForbiddenText } from "./first-paint.ts"

/** A page that has the watcher installed before its own content, as `addInitScript` does. */
function pageWatching(forbidden: string[]) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { runScripts: "outside-only" })
  // The test runner's transpiler wraps functions in __name; the scene runner installs the same stand-in in each page.
  dom.window.eval("window.__name = (fn) => fn")
  dom.window.eval(`(${watchForbiddenText.toString()})(${JSON.stringify(forbidden)})`)
  const seen = () => [...(dom.window.eval(`(${forbiddenSeenScript.toString()})()`) as string[])]
  const show = (html: string) => { dom.window.document.body.innerHTML = html }
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
  return { seen, show, tick }
}

test("a page that paints setup and then settles on Today fails the first-paint check", async () => {
  const page = pageWatching(["Set up DataConnect"])
  page.show("<h1>Set up DataConnect</h1>")
  await page.tick()
  page.show("<h1>Today</h1>")
  await page.tick()
  assert.deepEqual(page.seen(), ["Set up DataConnect"], "the old flash is seen even though the settled page is Today")
})

test("a page that never paints the forbidden text passes", async () => {
  const page = pageWatching(["Set up DataConnect"])
  page.show("<h1>Today</h1>")
  await page.tick()
  page.show("<h1>Today</h1><p>Apps</p>")
  await page.tick()
  assert.deepEqual(page.seen(), [])
})
