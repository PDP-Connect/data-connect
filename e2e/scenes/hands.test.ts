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
import { deliver, describeChange, formatSee, pressElement, resolveDelivered, see } from "./hands/see.ts"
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

test("a number means the control the walker was shown: never re-pointed at whatever now has that number", async () => {
  await page.setContent(`<body style="margin:0"><button>Keep</button><button>Delete everything</button></body>`)
  const shown = await see(page)
  await deliver(page)
  assert.equal(shown.controls[0]?.name, "Keep")
  // A control appears above it, and an internal read renumbers the page: 1 is still Keep.
  await page.evaluate(() => document.body.prepend(Object.assign(document.createElement("button"), { textContent: "Delete everything now" })))
  await see(page)
  const one = await resolveDelivered(page, 1, shown)
  assert.equal(await one?.evaluate(el => (el as HTMLElement).innerText), "Keep")
  // Keep goes away: 1 is stale, not the button now in first place.
  await page.evaluate(() => [...document.querySelectorAll("button")].find(el => el.textContent === "Keep")?.remove())
  assert.equal((await resolveDelivered(page, 1, shown)) === null, true)
  // A control that changed what it says is stale too.
  await page.evaluate(() => {
    const button = [...document.querySelectorAll("button")].find(el => el.textContent === "Delete everything")
    if (button) button.textContent = "Delete nothing"
  })
  assert.equal((await resolveDelivered(page, 2, shown)) === null, true)
})

test("see reads only what shows: clipped words, names cut by their box, things under an overlay; pictures are marked", async () => {
  await page.setContent(`<!doctype html><body style="margin:0;font:16px/20px sans-serif">
    <div style="height:580px"></div>
    <p style="margin:0">Visible first line</p><p style="margin:0">Second line below the fold</p>
    <button style="position:absolute;top:10px;left:0;width:120px;height:24px;overflow:hidden;white-space:nowrap">Shown <span style="position:relative;left:300px">hidden-tail</span></button>
    <p style="position:absolute;top:60px;margin:0">Under the cover</p>
    <div style="position:absolute;top:50px;left:0;width:390px;height:40px;background:#fff"></div>
    <img alt="" style="position:absolute;top:120px;width:120px;height:120px" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
    <input type="range" min="0" max="10" value="7" aria-label="Volume" style="position:absolute;top:260px">
    <label style="position:absolute;top:300px">Pick<select multiple><option selected>One</option><option>Two</option><option selected>Three</option></select></label>
  </body>`)
  const result = await see(page)
  const text = formatSee(result)
  assert.match(text, /Visible first line/)
  assert.doesNotMatch(text, /Second line below the fold/)
  assert.doesNotMatch(text, /Under the cover/)
  assert.doesNotMatch(text, /hidden-tail/)
  assert.ok(result.controls.some(control => control.name === "Shown"))
  assert.match(text, /a picture 120x120 that this text view cannot read/)
  assert.equal(result.controls.find(control => control.role === "slider")?.value, "7")
  assert.equal(result.controls.find(control => control.role === "listbox")?.value, "One, Three")
})

test("a press that opens a native confirm returns at once with the dialog, instead of timing out", async () => {
  await page.setContent(`<button onclick="document.title = confirm('Uninstall GitHub?') ? 'yes' : 'no'">Uninstall</button>`)
  let open: import("playwright").Dialog | null = null
  const hold = (dialog: import("playwright").Dialog) => {
    open = dialog
  }
  page.on("dialog", hold)
  const started = Date.now()
  assert.equal(await pressElement(page, (await page.$("button"))!, 5000), "dialog")
  assert.ok(Date.now() - started < 4000, "did not wait for the click timeout")
  assert.equal((open as unknown as import("playwright").Dialog).message(), "Uninstall GitHub?")
  await (open as unknown as import("playwright").Dialog).accept()
  page.off("dialog", hold)
  assert.equal(await page.title(), "yes")
  await page.setContent("<button>Plain</button>")
  assert.equal(await pressElement(page, (await page.$("button"))!), "pressed")
})
