// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Each mechanical check fires on a page made to break it and stays silent on
 * a clean page. Needs the Chromium headless shell; run with:
 * node --import tsx --test e2e/scenes/checks.test.ts
 */

import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { type Browser, chromium } from "playwright"
import { outlineCheck, pageChecks, textChecks, unexpectedConsoleErrors } from "./checks.ts"
import { findChromium } from "./shoot.ts"

let browser: Browser
before(async () => {
  browser = await chromium.launch({ executablePath: findChromium() })
})
after(() => browser.close())

const CLEAN = `<header><a href="/" style="display:inline-block;padding:14px"><svg width="20" height="20"></svg>DataConnect</a></header>
<nav aria-label="Breadcrumb"><ol><li><a href="/sources" style="display:inline-block;padding:14px">Data sources</a></li><li><span aria-current="page">Steam</span></li></ol></nav>
<main><h1>Steam is connected.</h1><p>Your Steam data is copied.</p><a href="/x" style="display:inline-block;padding:14px 16px">See your Steam data</a></main>`

async function rules(body: string, phone = true, width = 390) {
  const page = await browser.newPage({ viewport: { height: 844, width } })
  await page.setContent(`<html><body style="font:16px sans-serif;color:#111;background:#fff;margin:8px">${body}</body></html>`)
  await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
  const facts = await page.evaluate(pageChecks, phone)
  await page.close()
  return new Set(facts.findings.map(f => f.rule))
}

test("a clean page has no findings", async () => {
  assert.deepEqual([...(await rules(CLEAN))], [])
})

const broken: [string, string][] = [
  ["overflow", `<div style="width:600px">wide</div>`],
  ["cut-off", `<p style="width:80px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">A long name that does not fit</p>`],
  ["cut-off", `<div style="width:120px"><code style="display:block;overflow-x:auto;white-space:nowrap">claude mcp add --transport http dataconnect</code></div>`],
  ["control-boundary", `<div style="background:#121110;padding:8px"><input style="border:1px solid #373533;background:transparent;color:#eee;min-height:44px" aria-label="Name"/></div>`],
  ["tap-target", `<button style="all:unset;font-size:10px">A</button><button style="all:unset;font-size:10px">B</button>`],
  ["button-height-phone", `<style>button.t{position:relative}button.t::after{content:"";position:absolute;top:50%;left:50%;width:max(100%,44px);height:max(100%,44px);transform:translate(-50%,-50%)}</style><button class="t" style="border:1px solid #666;background:#fff;padding:4px 12px">Try again</button>`],
  ["tap-target-phone", `<a href="/y" style="display:inline-block;padding:4px 8px">Alone</a>`],
  ["contrast", `<p style="color:#bbb">Hard to read</p>`],
  ["tiny-text", `<p style="font-size:10px">Small print</p>`],
  ["placeholder-name", `<p>Sign in to this data source again.</p>`],
  ["duplicate-neighbour", `<a href="/a" style="display:inline-block;padding:14px">Try again</a><a href="/b" style="display:inline-block;padding:14px">Try again</a>`],
  ["orphan-heading", `<h2>Didn't come</h2><h2>Next</h2><p>x</p>`],
  ["orphan-heading", `<h2>Didn't come</h2><p>Didn't come</p><h2>Next</h2><p>x</p>`],
  ["orphan-heading", `<h2>Items</h2><ul aria-label="Items"></ul>`],
  ["brand-mark", `<header><a href="/" style="display:inline-block;padding:14px"><svg width="12" height="12"></svg>DataConnect</a></header>`],
  ["brand-mark", `<header style="background:#111"><a href="/" style="display:inline-block;padding:14px"><svg width="24" height="24"><path d="M0 0h24v24H0z" fill="#222"/></svg>DataConnect</a></header>`],
  ["logo-link", `<header><svg width="20" height="20"></svg>DataConnect</header>`],
  ["trail-title", `<nav aria-label="Breadcrumb"><ol><li>Data sources</li><li>Venmo</li></ol></nav><h1>Steam is connected.</h1>`],
]
for (const [rule, body] of broken) {
  test(`${rule} fires on a page that breaks it`, async () => {
    assert.ok((await rules(body)).has(rule), rule)
  })
}

test("raw codes and stack text are found in owner text", () => {
  assert.ok(textChecks("Failed: session_expired").some(f => f.rule === "raw-code"))
  assert.ok(textChecks("TypeError: x at run (/app/a.js:1:2)").some(f => f.rule === "raw-code"))
  assert.equal(textChecks("Venmo asked for a new sign-in.").length, 0)
})

test("a loading screen with a bar where the title goes is not 'no title'; an empty one is", () => {
  const loaded = [{ box: [0, 120, 300, 40] as [number, number, number, number], selector: "main > h1" }]
  assert.equal(outlineCheck([{ box: [0, 40, 300, 12], selector: "main > div" }, { box: [0, 120, 300, 40], selector: "main > div:nth-of-type(1)" }], loaded, "").length, 0)
  assert.ok(outlineCheck([], loaded, "").some(f => f.detail.includes("no title")))
})

test("a loading screen whose title moves is found", () => {
  const loaded = [{ box: [0, 120, 300, 40] as [number, number, number, number], selector: "main > h1" }]
  assert.equal(outlineCheck(loaded, loaded, "Steam").length, 0)
  assert.ok(outlineCheck([{ box: [0, 40, 300, 40], selector: "main > h1" }], loaded, "").some(f => f.rule === "loading-outline"))
})

const PASSING = [
  ["an input whose border reaches 3:1 on a dark page", `<div style="background:#121110;padding:8px"><input style="border:1px solid #8a8885;background:transparent;color:#eee;min-height:44px" aria-label="Name"/></div>`],
  ["a link-style button with a transparent border", `<div style="background:#121110;padding:8px"><button style="border:1px solid transparent;background:transparent;color:#8cf;min-height:44px">Remove</button></div>`],
  ["a floating helper control over the remote picture", `<div style="background:#121110;padding:8px"><div class="pdpp-stream-corner-controls"><button style="border:1px solid #373533;background:transparent;color:#eee;min-height:44px;min-width:44px;padding:0 16px">Stop</button></div></div>`],
  ["a filled button with no border", `<div style="background:#fff;padding:8px"><button style="border:0;background:#111;color:#fff;min-height:44px;padding:0 16px">Save</button></div>`],
  ["a separator with low contrast", `<nav aria-label="Breadcrumb"><span style="color:#bbb">/</span><a href="/x" style="display:inline-block;padding:14px">Home</a></nav><h1>Home</h1><p>Welcome.</p>`],
  ["a checkbox inside a large label", `<label style="display:flex;padding:16px;min-height:48px"><input type="checkbox" style="width:13px;height:13px"/> Failed only</label>`],
  ["a one-item trail above the title", `<nav aria-label="Breadcrumb"><ol><li><a href="/s" style="display:inline-block;padding:14px">Data sources</a></li></ol></nav><h1>Steam</h1><p>Connected.</p>`],
  ["a small link with an invisible 44px hit area", `<style>a.t{position:relative;display:inline-block}a.t::after{content:"";position:absolute;top:50%;left:50%;width:max(100%,44px);height:max(100%,44px);transform:translate(-50%,-50%)}</style><a class="t" href="/z" style="font-size:12px">Small</a>`],
  ["a drawn button 44px high", `<button style="border:1px solid #666;background:#fff;padding:4px 12px;min-height:44px">Try again</button>`],
  ["a heading with its own content", `<h2>Didn't come</h2><ul aria-label="Didn't come"><li>Transactions</li></ul>`],
  ["a mark of 24px with strong contrast on a dark bar", `<header style="background:#111;color:#fff"><a href="/" style="display:inline-block;padding:14px;color:#fff"><svg width="24" height="24"><path d="M0 0h24v24H0z" fill="#fff"/></svg>DataConnect</a></header>`],
]
for (const [name, body] of PASSING)
  test(`${name} raises no finding of the kinds it could be mistaken for`, async () => {
    const found = await rules(body)
    assert.ok(![...found].some(rule => ["orphan-heading", "brand-mark", "contrast", "trail-title", "tap-target", "tap-target-phone", "button-height-phone", "control-boundary"].includes(rule)), [...found].join(","))
  })

test("an expected console message is dropped only when its page text is there", () => {
  const errors = ["Failed to load resource: the server responded with a status of 409 (Conflict)", "pageerror: boom"]
  const rule = { match: "status of 409", requireText: "service isn't running" }
  assert.deepEqual(unexpectedConsoleErrors(errors, [rule], "The background service isn't running"), ["pageerror: boom"])
  assert.deepEqual(unexpectedConsoleErrors(errors, [rule], "A different page"), errors)
  assert.deepEqual(unexpectedConsoleErrors(errors, undefined, ""), errors)
})

test("a plain-text last crumb counts, so a trail that ends in the page's title is clean", async () => {
  const body = `<nav aria-label="Breadcrumb"><a href="/">Home</a><span>/</span><a href="/sources">Data sources</a><span>/ Add a data source</span></nav><h1>Add a data source</h1>`
  assert.equal((await rules(body)).has("trail-title"), false)
  const wrong = `<nav aria-label="Breadcrumb"><a href="/">Home</a><span>/</span><a href="/sources">Data sources</a><span>/ Venmo</span></nav><h1>Add a data source</h1>`
  assert.equal((await rules(wrong)).has("trail-title"), true)
})
