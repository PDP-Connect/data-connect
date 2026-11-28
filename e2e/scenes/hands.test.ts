// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `see` reports what a person sees and nothing else: hidden, screen-reader-only,
 * off-screen and clipped content stay out; a control without a visible name is
 * marked; fields show label and value; a page drawn dialog is read alone.
 */

import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { type Browser, chromium, type Page } from "playwright"
import { describeChange, formatSee, see } from "./hands/see.ts"
import { findChromium } from "./shoot.ts"

let browser: Browser
let page: Page

before(async () => {
  browser = await chromium.launch({ executablePath: findChromium() })
  page = await browser.newPage({ viewport: { height: 600, width: 390 } })
})
after(() => browser.close())

const PAGE = `<!doctype html><html><body style="margin:0">
<main style="height:600px;overflow:auto">
  <h1>Settings</h1>
  <p>Shown text</p>
  <p style="display:none">Display none</p>
  <p style="visibility:hidden">Visibility hidden</p>
  <p style="opacity:0">Opacity zero</p>
  <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">Screen reader only</span>
  <div style="height:20px;overflow:hidden"><p style="margin-top:40px">Clipped away</p></div>
  <a href="/x">Visible link</a>
  <button aria-label="Open menu"><svg width="10" height="10"></svg></button>
  <label for="e">Email</label><input id="e" value="sam@example.com">
  <input type="password" aria-label="Secret" value="abc">
  <input type="checkbox" id="c" checked><label for="c">Remember me</label>
  <button disabled>Save</button>
  <div style="height:2000px"></div>
  <p>Far below</p>
</main></body></html>`

test("see shows only what is visible, in order, with controls numbered", async () => {
  await page.setContent(PAGE)
  const result = await see(page)
  const text = formatSee(result)
  assert.match(text, /^# Settings$/m)
  assert.match(text, /^Shown text$/m)
  for (const hidden of ["Display none", "Visibility hidden", "Opacity zero", "Screen reader only", "Clipped away", "Far below"]) assert.doesNotMatch(text, new RegExp(hidden))
  const byName = Object.fromEntries(result.controls.map(control => [control.name, control]))
  assert.equal(byName["Visible link"]?.role, "link")
  assert.ok(byName["Open menu (no visible label)"], "a control named only by aria-label is marked")
  assert.equal(byName.Email?.value, "sam@example.com")
  assert.equal(byName["Secret (no visible label)"]?.value, "•••")
  assert.deepEqual(byName["Remember me"]?.state, ["checked"])
  assert.deepEqual(byName.Save?.state, ["disabled"])
  assert.match(text, /more below/)
  assert.ok(text.length < 1500)
})

test("a dialog drawn over the page is read alone, and act reports it", async () => {
  await page.setContent(PAGE)
  const beforeOpen = await see(page)
  await page.evaluate(() => {
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    dialog.style.cssText = "position:fixed;inset:0;background:#fff"
    dialog.innerHTML = "<h2>Remove Steam?</h2><button>Remove</button><button>Keep</button>"
    document.body.append(dialog)
  })
  const opened = await see(page)
  assert.equal(opened.modal, "Remove Steam?")
  assert.deepEqual(opened.controls.map(control => control.name), ["Remove", "Keep"])
  assert.equal(describeChange(beforeOpen, opened, "u", "u", ""), 'a dialog opened: "Remove Steam?"')
  assert.equal(describeChange(opened, opened, "u", "u", ""), "nothing changed")
  assert.equal(describeChange(opened, beforeOpen, "u", "u", ""), 'the dialog closed; now in view: "# Settings"')
  assert.equal(describeChange(beforeOpen, beforeOpen, "http://h/a", "http://h/b", "http://h"), "navigated to /b")
})
