// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Each mechanical check fires on a page made to break it and stays silent on
 * a clean page. Needs the Chromium headless shell; run with:
 * node --import tsx --test e2e/scenes/checks.test.ts
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { after, before, test } from "node:test"
import { type Browser, chromium } from "playwright"
import { approvalBarPinned, approvalDurationWords } from "../../reference-implementation/vendor/display/src/identity/approval-words.ts"
import { decisionVisibleProblems } from "./approval-decision-visible.ts"
import { approvalOrderProblems } from "./approval-order.ts"
import { outlineCheck, pageChecks, textChecks, unexpectedConsoleErrors } from "./checks.ts"
import { missingBackgroundReachability } from "./scene-types.ts"
import type { Seeded } from "./seed.ts"
import { capturePageFailure, fillPath, findChromium, maskCapabilities, maskCapabilitiesInPage, ownerChecks, showApprovalStart } from "./shoot.ts"

let browser: Browser
before(async () => {
  browser = await chromium.launch({ executablePath: findChromium() })
})
after(() => browser.close())

const CLEAN = `<header><a href="/" style="display:inline-block;padding:14px"><svg width="20" height="20"></svg>DataConnect</a></header>
<nav aria-label="Breadcrumb"><ol><li><a href="/data-sources" style="display:inline-block;padding:14px">Data sources</a></li><li><span aria-current="page">Steam</span></li></ol></nav>
<main class="rr-content" style="padding:0 16px"><div class="rr-g-page" data-page-kind="thing"><h1>Steam is connected.</h1><p>Your Steam data is copied.</p><a href="/x" style="display:inline-block;padding:14px 16px">See your Steam data</a></div></main>`

async function rules(body: string, phone = true, width = 390, path = "/") {
  const page = await browser.newPage({ viewport: { height: 844, width } })
  await page.route("https://scene.example/**", route => route.fulfill({ contentType: "text/html", body: `<html><body style="font:16px sans-serif;color:#111;background:#fff;margin:8px">${body}</body></html>` }))
  await page.goto(`https://scene.example${path}`)
  await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
  const facts = await page.evaluate(pageChecks, phone)
  await page.close()
  return new Set(facts.findings.map(f => f.rule))
}

test("a clean page has no findings", async () => {
  assert.deepEqual([...(await rules(CLEAN))], [])
})

// The account menu's own stylesheet and the app's touch-size rule, read from the files the app ships, in a touch window.
// Markup is the account menu's: a summary holding the person's name, with the arrow the stylesheet draws after it.
const accountMenuCss = ["../../apps/console/src/app/globals.css", "../../apps/console/src/app/(console)/components/shell-account.module.css"]
  .map(file => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n")

async function accountMenuBoxes(name: string, width: number) {
  const context = await browser.newContext({ hasTouch: true, viewport: { height: 844, width } })
  const page = await context.newPage()
  await page.route("https://scene.example/**", route => route.fulfill({ contentType: "text/html", body: `<html><body style="font:600 15px sans-serif;margin:0">
    <style>${accountMenuCss}</style>
    <div style="display:flex;justify-content:space-between;align-items:center;height:56px;padding:0 16px"><span>DataConnect</span>
    <div style="display:flex;flex-shrink:0;gap:8px;align-items:center;margin-left:auto"><div style="min-width:0;flex:0 1 auto">
    <details class="account headerAccount"><summary class="summary headerSummary"><span class="name">${name}</span></summary></details></div></div></div></body></html>` }))
  await page.goto("https://scene.example/")
  await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
  try {
    const facts = await page.evaluate(pageChecks, true)
    const names = await page.evaluate(`(() => { const n = document.querySelector(".name"); return { clipped: n.scrollWidth > n.clientWidth, nameRight: n.getBoundingClientRect().right, summaryRight: document.querySelector("summary").getBoundingClientRect().right, ellipsis: getComputedStyle(n).textOverflow } })()`) as { clipped: boolean; ellipsis: string; nameRight: number; summaryRight: number }
    return { findings: facts.findings.filter(f => f.rule === "mark-over-text"), ...names }
  } finally {
    await context.close()
  }
}

test("the account menu's arrow sits after a short name and after a long one that is cut without dots", async () => {
  const short = await accountMenuBoxes("Admin", 390)
  assert.deepEqual(short.findings, [], "the arrow is not on the name")
  assert.equal(short.clipped, false)
  const long = await accountMenuBoxes("Alexandria Konstantinopoulos Featherston", 390)
  assert.deepEqual(long.findings, [], "the arrow is not on a long name")
  assert.equal(long.clipped, true, "a long name is cut")
  assert.equal(long.ellipsis, "clip", "a name is never cut with dots")
  assert.ok(long.summaryRight - long.nameRight >= 8, `the arrow and the gap are after the cut name (${long.summaryRight - long.nameRight}px)`)
})

test("a drawn mark on top of a control's words is found", async () => {
  assert.ok((await rules(`<main><button style="position:relative;font:600 16px sans-serif;border:0;background:none"><span>Admin</span><style>button::after{content:"";position:absolute;top:50%;left:50%;width:6px;height:6px;border-right:2px solid #000;border-bottom:2px solid #000}</style></button></main>`)).has("mark-over-text"))
  assert.ok(!(await rules(`<main><button style="position:relative;font:600 16px sans-serif;border:0;background:none;min-height:44px"><span>Admin</span><style>button::after{content:"";position:absolute;top:50%;left:50%;width:44px;height:44px;transform:translate(-50%,-50%)}</style></button></main>`)).has("mark-over-text"), "an invisible hit area is not a drawn mark")
})

test("approval order finds the keep sentence with the real app name in the middle", async () => {
  const page = await browser.newPage()
  try {
    await page.setContent(`
      <main>
        <h2>Who is asking</h2>
        <h2>For how long</h2>
        <h2>After you allow</h2>
        <p>Removing access stops new reads. Notebook Assistant may keep what it has already read.</p>
        <h2>What it can read</h2>
        <div data-account-head>Steam</div>
        <div><button>Allow</button><button>Don’t allow</button></div>
      </main>`)
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    const expected = { mode: "review", sources: 1 } as const
    assert.deepEqual(await approvalOrderProblems(page, expected), [])
    await page.locator("p").evaluate(element => { element.textContent = "Notebook Assistant may keep what it has already read." })
    assert.notDeepEqual(await approvalOrderProblems(page, expected), [])
  } finally {
    await page.close()
  }
})

test("approval order finds a foot whose reason sits beside Allow, and a pair of buttons split over two rows", async () => {
  const page = await browser.newPage({ viewport: { height: 900, width: 390 } })
  const foot = (reasonStyle: string) => `
    <style>.bar{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}</style>
    <main>
      <h2>Who is asking</h2>
      <h2>For how long</h2>
      <h2>After you allow</h2>
      <p>Removing access stops new reads. Notebook Assistant may keep what it has already read.</p>
      <h2>What it can read</h2>
      <div data-account-head>Steam</div>
      <div class="bar">
        <p data-approval-foot="summary" style="grid-column:1/-1">1 data source · until you remove it</p>
        <label data-approval-foot="confirmation" style="grid-column:1/-1"><input type="checkbox" name="confirm_reviewed_decision"> This is what I want to share.</label>
        <p data-approval-foot="reason" style="${reasonStyle}">Tick “This is what I want to share.” first.</p>
        <button>Allow</button><button>Don’t allow</button>
      </div>
    </main>`
  const expected = { mode: "review", sources: 1 } as const
  try {
    await page.setContent(foot("grid-column:1/-1"))
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    assert.deepEqual(await approvalOrderProblems(page, expected), [], "the reason spans the row, so the buttons are one pair beneath it")
    await page.setContent(foot(""))
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    const problems = await approvalOrderProblems(page, expected)
    assert.ok(problems.some(problem => /The foot's actions starts above the end of its reason/.test(problem)), problems.join("\n"))
    assert.ok(problems.some(problem => /Put Allow and Don't allow on one row/.test(problem)), problems.join("\n"))
  } finally {
    await page.close()
  }
})

test("approval order needs the same five lengths, in order, on a picker", async () => {
  const page = await browser.newPage({ viewport: { height: 900, width: 390 } })
  const radio = (label: string, checked = false) => `<label><input type="radio" name="grant_duration"${checked ? " checked" : ""}> ${label}</label>`
  const html = (choices: string) => `
    <h2>For how long</h2>
    <fieldset>${choices}</fieldset>
    <p>Removing access stops new reads. Notebook Assistant may keep what it has already read.</p>
    <div data-account-head>Steam</div>
    <div style="position:fixed;bottom:0"><p>1 data source</p><button>Allow</button><button>Don’t allow</button></div>`
  const lengthProblems = async (choices: string) => {
    await page.setContent(html(choices))
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    return (await approvalOrderProblems(page, { mode: "picker", sources: 1 })).filter(problem => problem.startsWith("Offer the lengths"))
  }
  try {
    const four = ["24 hours", "90 days", "1 year", "Until I remove it"]
    assert.deepEqual(await lengthProblems([...four, "Pick a date"].map(label => radio(label)).join("")), [])
    assert.deepEqual(await lengthProblems(`${four.map(label => radio(label)).join("")}<button aria-pressed="true">4 Mar 2027</button>`), [], "a chosen day may stand for its name")
    assert.equal((await lengthProblems(four.map(label => radio(label)).join(""))).length, 1, "four lengths are one short")
    assert.equal((await lengthProblems([four[1], four[0], four[2], four[3], "Pick a date"].map(label => radio(label!)).join(""))).length, 1, "the order is checked")
  } finally {
    await page.close()
  }
})

test("approval order measures the whole pinned region against 140px", async () => {
  const page = await browser.newPage({ viewport: { height: 600, width: 390 } })
  const html = (below: number) => `
    <style>body{margin:0}.rr-g-page{display:grid;grid-template-rows:minmax(0,1fr) auto;height:600px}.rr-g-page__scroll{overflow-y:auto}</style>
    <div class="rr-g-page">
      <div class="rr-g-page__scroll">
        <div data-account-head>Steam</div>
        <h2>For how long</h2>
        <p>Removing access stops new reads. Notebook Assistant may keep what it has already read.</p>
      </div>
      <div class="rr-g-page__submit" data-sticky="" style="padding:12px 0"><p style="margin:0;height:20px">1 data source</p><button>Allow</button><button>Don’t allow</button><a href="#" style="display:block;height:${below}px">Technical details</a></div>
    </div>`
  try {
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    const expected = { mode: "pinned-review", sources: 1 } as const
    await page.setContent(html(20))
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    assert.ok(!(await approvalOrderProblems(page, expected)).some(problem => problem.includes("pinned region")))
    await page.setContent(html(100))
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    assert.ok((await approvalOrderProblems(page, expected)).some(problem => /pinned region to 140px; it is \d+px/.test(problem)))
  } finally {
    await page.close()
  }
})

test("approval order measures a pin that does not use the grammar's class", async () => {
  const page = await browser.newPage({ viewport: { height: 600, width: 390 } })
  const html = (height: number) => `
    <style>body{margin:0}</style>
    <div data-account-head>Steam</div>
    <h2>For how long</h2>
    <p>Removing access stops new reads. Notebook Assistant may keep what it has already read.</p>
    <div id="pin" style="position:fixed;left:0;right:0;bottom:0;height:${height}px;background:#fff"><p style="margin:0">1 data source</p><button>Allow</button><button>Don’t allow</button></div>`
  try {
    const expected = { mode: "pinned-review", sources: 1 } as const
    await page.setContent(html(100))
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    assert.deepEqual((await approvalOrderProblems(page, expected)).filter(problem => /pinned/i.test(problem)), [])
    await page.setContent(html(300))
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    assert.ok((await approvalOrderProblems(page, expected)).some(problem => /pinned region to 140px; it is 300px/.test(problem)))
    // Allow outside the pin it shares with nothing: not pinned at all.
    await page.setContent(html(100).replace("<button>Allow</button>", "").replace("</div>", "</div><button>Allow</button>"))
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    assert.ok((await approvalOrderProblems(page, expected)).some(problem => /Keep both picker decision buttons pinned/.test(problem)))
  } finally {
    await page.close()
  }
})

test("approval order does not subtract ordinary container padding from the pinned region", async () => {
  const page = await browser.newPage({ viewport: { height: 600, width: 390 } })
  try {
    await page.setContent(`
      <style>body{margin:0}.wrapper{padding-bottom:60px}#pin{position:fixed;left:0;right:0;bottom:0;height:150px;background:#fff}</style>
      <div class="wrapper">
        <div data-account-head>Steam</div>
        <h2>For how long</h2>
        <p>Removing access stops new reads. Notebook Assistant may keep what it has already read.</p>
      </div>
      <div id="pin"><p>1 data source</p><button>Allow</button><button>Don’t allow</button></div>`)
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    const expected = { mode: "pinned-review", sources: 1 } as const
    assert.ok((await approvalOrderProblems(page, expected)).some(problem => /pinned region to 140px; it is 150px/.test(problem)))
  } finally {
    await page.close()
  }
})

type BarOptions = {
  /** `third` pins the bar while it is at most a third of the window and lets it flow after that; `always` and `never` do one or the other. */
  rule?: "third" | "always" | "never" | "oversize-narrow"
  summary?: string
  bodyDuration?: string | null
  summaryStyle?: string
  barStyle?: string
  cover?: boolean
  allowDisabled?: boolean
  /** The person's tick, between the summary and the buttons, as the foot's order puts it. */
  tick?: boolean
  noSummary?: boolean
  /** Where an error sits: in the page's state line, or inside the bar. */
  alert?: "page" | "body" | "bar"
  /** Style on the box that holds the scroller and bar, to cut a flow bar off. */
  wrapStyle?: string
}

/** The console's review: a scroller over a decision bar holding a summary line and both buttons, with the pin rule. */
const decisionPage = (options: BarOptions = {}) => {
  const duration = options.bodyDuration === undefined ? "Until you remove it." : options.bodyDuration
  const alertText = "This request could not be completed. Go back to Scene Assistant and try again, then check your connection."
  return `
  <style>
    body{margin:0;font:16px/1.4 sans-serif}
    .wrap{padding-bottom:env(safe-area-inset-bottom)}
    .rr-g-page{padding:0 16px}
    .rr-g-page:has([data-sticky]){display:grid;grid-template-rows:minmax(0,1fr) auto;height:100dvh}
    .rr-g-page:has([data-sticky]) .rr-g-page__scroll{overflow-y:auto}
    .rr-g-page__submit{position:relative;padding:12px 0;border-top:1px solid transparent;background:#fff}
    .rr-g-page__submit[data-sticky]{border-top-color:#ccc}
    .rr-g-page__submit p{margin:0 0 8px}
    .buttons{display:flex;gap:8px;flex-wrap:wrap}
    button{min-height:44px}
    ${options.rule === "oversize-narrow" ? "@media(width:320px){.rr-g-page__submit{min-height:210px}}" : ""}
  </style>
  <div class="wrap" style="${options.wrapStyle ?? ""}"><div class="rr-g-page">
    <div class="rr-g-page__scroll">
      <header><h1>Scene Assistant wants to read Steam</h1>${options.alert === "page" ? `<div class="rr-g-page__state"><p role="alert">${alertText}</p></div>` : ""}</header>
      ${options.alert === "body" ? `<p role="alert" style="height:8px;overflow:hidden">${alertText}</p>` : ""}
      <section><h2>For how long</h2>${duration === null ? "" : `<p>${duration}</p>`}</section>
      ${Array.from({ length: 60 }, (_, i) => `<div style="height:60px">Source row ${i}</div>`).join("")}
    </div>
    <div class="rr-g-page__submit" data-bar="pinned" data-sticky="">
      ${options.alert === "bar" ? `<p role="alert">${alertText}</p>` : ""}
      ${options.noSummary ? "" : `<p style="${options.summaryStyle ?? ""}">${options.summary ?? "34 data sources \u00b7 until you remove it"}</p>`}
      ${options.cover ? '<div style="position:absolute;top:12px;left:0;right:0;height:24px;background:#fff"></div>' : ""}
      ${options.tick ? '<label data-approval-foot="confirmation" style="display:block;min-height:44px"><input type="checkbox"> This is what I want to share.</label>' : ""}
      <div class="buttons"><button${options.allowDisabled ? " disabled" : ""}>Allow</button><button>Don’t allow</button></div>
    </div>
  </div></div>
  <script>
    const rule = ${JSON.stringify(options.rule ?? "third")}
    const approvalBarPinned = ${approvalBarPinned.toString()}
    const bar = document.querySelector(".rr-g-page__submit")
    const apply = () => {
      const region = bar.getBoundingClientRect().height
      const forced = rule === "always" || (rule === "oversize-narrow" && innerWidth === 320)
      const pinned = forced || (rule !== "never" && approvalBarPinned(region, innerHeight))
      bar.dataset.bar = pinned ? "pinned" : "flow"
      bar.toggleAttribute("data-sticky", pinned)
    }
    apply()
    new ResizeObserver(apply).observe(bar)
    addEventListener("resize", apply)
  </script>`
}

async function decisionProblemsFor(options?: BarOptions, requireAllowEnabled = false) {
  const page = await browser.newPage({ viewport: { height: 844, width: 390 } })
  try {
    await page.setContent(decisionPage(options))
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    const problems = await decisionVisibleProblems(page, { checkPinRule: options?.rule !== "never", requireAllowEnabled })
    assert.deepEqual(page.viewportSize(), { height: 844, width: 390 }, "the window is put back")
    return problems
  } finally {
    await page.close()
  }
}

test("decision bar is silent when its terms are whole in every window, pinned or in the page flow", async () => {
  assert.deepEqual(await decisionProblemsFor(), [])
})

test("decision bar applies the one-third rule on the narrow phone too", async () => {
  const problems = await decisionProblemsFor({ rule: "oversize-narrow", allowDisabled: true })
  assert.ok(problems.some(problem => /^a narrow phone.*the shared one-third rule says flow/.test(problem)), problems.join("\n"))
})

test("an actionable picker scene fails if Allow remains disabled", async () => {
  const problems = await decisionProblemsFor({ allowDisabled: true }, true)
  assert.ok(problems.some(problem => /Allow is disabled after selecting a data source/.test(problem)), problems.join("\n"))
})

test("an actionable picker scene fails if Allow is enabled before the duration is known", async () => {
  const options = { bodyDuration: approvalDurationWords.unknown, summary: "34 data sources" }
  assert.deepEqual(await decisionProblemsFor(options), [])
  const problems = await decisionProblemsFor(options, true)
  assert.ok(problems.some(problem => /Allow is enabled before the duration is known/.test(problem)), problems.join("\n"))
})

test("approval facts return to the first screen without unchecking the selected source", async () => {
  const page = await browser.newPage()
  try {
    await page.setContent(`
      <div class="hosted-ui-picker-scroll" style="height:160px;overflow:auto">
        <p>For how long</p><div style="height:800px"></div>
        <label><input type="checkbox" />Library 34</label>
      </div>`)
    const source = page.getByRole("checkbox", { name: "Library 34" })
    const scroller = page.locator(".hosted-ui-picker-scroll")
    await source.check()
    assert.ok(await scroller.evaluate(element => element.scrollTop > 0))
    await showApprovalStart(page)
    assert.equal(await scroller.evaluate(element => element.scrollTop), 0)
    assert.equal(await source.isChecked(), true)
  } finally {
    await page.close()
  }
})

test("decision bar recognizes the hosted grid above a separately scrolling picker", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  try {
    await page.setContent(`
      <style>
        body{margin:0;font:16px/1.4 sans-serif}
        form{height:100dvh;display:grid;grid-template-rows:minmax(0,1fr) auto}
        .hosted-ui-picker-scroll{overflow-y:auto}
        .hosted-ui-decision-actions{padding:8px;background:white}
        p{margin:0 0 8px}
        button{min-height:44px}
        form:has([data-approval-bar=flow]){height:auto}
        form:has([data-approval-bar=flow]) .hosted-ui-picker-scroll{overflow:visible}
      </style>
      <form data-hosted-mcp-picker-form>
        <div class="hosted-ui-picker-scroll"><section><h2>For how long</h2><p>Until you remove it.</p></section><div style="height:1800px">Sources</div></div>
        <div class="hosted-ui-decision-actions" data-approval-bar="flow">
          <p>34 data sources · until you remove it</p><button type="button">Allow</button><button type="button">Don’t allow</button>
        </div>
      </form>
      <script>
        const approvalBarPinned = ${approvalBarPinned.toString()}
        const bar = document.querySelector("[data-approval-bar]")
        const apply = () => { bar.dataset.approvalBar = approvalBarPinned(bar.getBoundingClientRect().height, innerHeight) ? "pinned" : "flow" }
        apply()
        new ResizeObserver(apply).observe(bar)
        addEventListener("resize", apply)
      </script>`)
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    assert.deepEqual(await decisionVisibleProblems(page, { requireAllowEnabled: true }), [])
  } finally {
    await page.close()
  }
})

test("decision bar accepts a bar in the page flow when its parts can be scrolled to", async () => {
  // `third` flows in small windows; `never` flows everywhere. Both leave summary, Allow and Don't allow reachable.
  assert.deepEqual(await decisionProblemsFor({ rule: "never" }), [])
})

test("decision bar finds a bar in the page flow with a button that cannot be scrolled to", async () => {
  const problems = await decisionProblemsFor({ rule: "never", wrapStyle: "overflow:clip;height:300px" })
  assert.ok(problems.some(problem => /bottom: (Allow|Don't allow) (is cut off|reaches outside)/.test(problem)), problems.join("\n"))
})

test("decision bar finds a bar in the page flow whose summary is far from Allow", async () => {
  const problems = await decisionProblemsFor({ rule: "never", summaryStyle: "margin-bottom:80px" })
  assert.ok(problems.some(problem => /The summary is \d+px above Allow; keep the term beside the button/.test(problem)), problems.join("\n"))
})

test("decision bar does not count the tick between the summary and Allow as distance, and still finds real distance", async () => {
  assert.deepEqual(await decisionProblemsFor({ rule: "never", tick: true }), [], "the tick is the bar's own part")
  const problems = await decisionProblemsFor({ rule: "never", tick: true, summaryStyle: "margin-bottom:80px" })
  assert.ok(problems.some(problem => /The summary is \d+px above Allow; keep the term beside the button/.test(problem)), problems.join("\n"))
})

test("decision bar finds a clipped summary next to an Allow that can be pressed", async () => {
  const problems = await decisionProblemsFor({ summaryStyle: "height:8px;overflow:hidden" })
  assert.ok(problems.some(problem => /^as shot .*top: The summary .* is cut short/.test(problem)), problems.join("\n"))
  assert.ok(problems.some(problem => /^as shot .*bottom: /.test(problem)))
  assert.ok(problems.some(problem => /^as shot .*focus: /.test(problem)))
})

test("decision bar finds a summary covered by another element", async () => {
  const problems = await decisionProblemsFor({ cover: true })
  assert.ok(problems.some(problem => /The summary .* is occluded at one of five sampled points by div/.test(problem)), problems.join("\n"))
})

test("decision bar sweep restores its original scroll position and focus", async () => {
  const page = await browser.newPage({ viewport: { height: 844, width: 390 } })
  try {
    await page.setContent(decisionPage())
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    const scroller = page.locator(".rr-g-page__scroll")
    await scroller.evaluate(element => { element.scrollTop = 120 })
    await page.getByRole("button", { name: "Don’t allow" }).focus()
    const before = await scroller.evaluate(element => element.scrollTop)
    await decisionVisibleProblems(page)
    assert.equal(await scroller.evaluate(element => element.scrollTop), before)
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Don’t allow")
  } finally {
    await page.close()
  }
})

test("decision bar finds a swapped duration, an absent duration, and a body with no duration", async () => {
  const swapped = await decisionProblemsFor({ summary: "34 data sources \u00b7 until 3 Mar 2027" })
  assert.ok(swapped.some(problem => /^as shot .*top: The bar says "34 data sources . until 3 Mar 2027" but "For how long" says "Until you remove it\."/.test(problem)), swapped.join("\n"))
  const absent = await decisionProblemsFor({ summary: "34 data sources" })
  assert.ok(absent.some(problem => /^as shot .*bottom: The bar shows no duration; "For how long" says "Until you remove it\."/.test(problem)), absent.join("\n"))
  const missing = await decisionProblemsFor({ bodyDuration: null })
  assert.ok(missing.some(problem => /"For how long" has no duration sentence/.test(problem)), missing.join("\n"))
  assert.deepEqual(await decisionProblemsFor({ bodyDuration: "Until 3 Mar 2027.", summary: "34 data sources \u00b7 until 3 Mar 2027" }), [])
})

test("decision bar keeps an error out of the bar and on screen in the page", async () => {
  const inBar = await decisionProblemsFor({ alert: "bar" })
  assert.ok(inBar.some(problem => /^as shot .*The error ".*" is inside the decision bar/.test(problem)), inBar.join("\n"))
  assert.deepEqual(await decisionProblemsFor({ alert: "page" }), [])
  const clippedBodyError = await decisionProblemsFor({ alert: "body" })
  assert.ok(clippedBodyError.some(problem => /The error ".*" is cut short/.test(problem)), clippedBodyError.join("\n"))
})

test("decision bar finds an Allow that can be pressed with no summary, and leaves a disabled Allow alone", async () => {
  const noSummary = await decisionProblemsFor({ noSummary: true })
  assert.ok(noSummary.some(problem => problem.includes("no summary line")), noSummary.join("\n"))
  assert.deepEqual(await decisionProblemsFor({ allowDisabled: true, summaryStyle: "height:8px;overflow:hidden" }), [])
})

test("capture rejects an error screen even when the scene expects its shell text", async () => {
  const page = await browser.newPage()
  try {
    await page.setContent('<header>DataConnect</header><main><h1>This page could not be loaded.</h1><button>Try again</button></main>')
    assert.equal(await capturePageFailure(page, false), "error_page")
    assert.equal(await capturePageFailure(page, true), "error_page")
  } finally {
    await page.close()
  }
})

test("capture rejects a loading-only screen but allows explicit loading shots and slow sections", async () => {
  const page = await browser.newPage()
  try {
    const skeleton = '<span role="status">Loading Sources…</span><div aria-busy="true"><h1>Data sources</h1><div style="height:50px"></div></div>'
    await page.setContent(`<header>DataConnect</header><main>${skeleton}</main>`)
    assert.equal(await capturePageFailure(page, false), "loading_only")
    assert.equal(await capturePageFailure(page, true), null)
    await page.setContent(`<main><h1>Steam</h1>${skeleton}</main>`)
    assert.equal(await capturePageFailure(page, false), null)
  } finally {
    await page.close()
  }
})

test("capture rejects a route still showing Reload after the loading deadline", async () => {
  const page = await browser.newPage()
  try {
    const recovery = '<div data-loading-expired><div class="rr-g-bounded-loading__expired"><p>This page didn’t finish loading.</p><a href="">Reload</a></div></div>'
    await page.setContent(`<nav>Apps</nav><main>${recovery}</main>`)
    assert.equal(await capturePageFailure(page, false), "loading_only")
    assert.equal(await capturePageFailure(page, true), null)
    await page.setContent(`<main><section id="home-pending"><h1>Today</h1>${recovery}</section></main>`)
    assert.equal(await capturePageFailure(page, false), "loading_only")
    assert.equal(await capturePageFailure(page, true), null)
    await page.setContent(`<main><h1>Today</h1><p>9 records</p>${recovery}</main>`)
    assert.equal(await capturePageFailure(page, false), null)
  } finally {
    await page.close()
  }
})

test("history scenes use the viewer's date when UTC is already tomorrow", () => {
  const tz = process.env.TZ
  process.env.TZ = "America/Chicago"
  const seeded: Seeded = {
    approvals: {}, connections: {}, grants: {}, invites: {}, pickerQueries: {}, requests: {}, runs: {}, runStatus: {}, traces: {},
    closePeople: async () => {}, personState: async () => ({ cookies: [], origins: [] }),
    sceneNow: () => Date.parse("2026-12-01T02:00:00Z"),
  }
  try {
    assert.equal(fillPath("/sync-history/day?day={date}", seeded), "/sync-history/day?day=2026-11-30")
  } finally {
    if (tz === undefined) delete process.env.TZ
    else process.env.TZ = tz
  }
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
  ["trail-title", `<nav aria-label="Breadcrumb"><ol><li>Data sources</li><li aria-current="page">Venmo</li></ol></nav><h1>Steam is connected.</h1>`],
  ["two-button-heights", `<button style="border:1px solid #666;background:#fff;padding:0 12px;height:30px">One</button><p>x</p><button style="border:1px solid #666;background:#fff;padding:0 12px;height:44px">Two</button><p>x</p><button style="border:1px solid #666;background:#fff;padding:0 12px;height:56px">Three</button>`],
  ["one-filled-button", `<button style="border:0;background:#111;color:#fff;padding:0 12px;height:44px">Save</button><p>x</p><button style="border:0;background:#111;color:#fff;padding:0 12px;height:44px">Send</button>`],
  ["filled-not-smaller", `<button style="border:0;background:#111;color:#fff;padding:0 12px;height:32px">Sign in again</button><p>x</p><button style="border:1px solid #666;background:#fff;padding:0 12px;height:44px">Rename</button>`],
  ["line-heights-differ", `<div style="display:flex;gap:8px;align-items:center"><input aria-label="Search" style="height:44px"/><button style="border:1px solid #666;background:#fff;padding:0 12px;height:30px">Go</button></div>`],
  ["control-text-wraps", `<button style="border:1px solid #666;background:#fff;padding:0 12px;width:70px;min-height:44px">Copy details for support</button>`],
  ["row-height-family", `<ul style="list-style:none;padding:0"><li style="height:56px">A</li><li style="height:56px">B</li><li style="height:56px">C</li><li style="height:30px">D</li></ul>`],
  ["row-height-family", `<div><div class="rr-g-row" style="height:56px">A</div><div class="rr-g-row" style="height:56px">B</div><div class="rr-g-row" style="height:56px">C</div><div class="rr-g-row" style="height:30px">D</div></div>`],
  ["button-alone-on-line", `<ul style="list-style:none;padding:0"><li><p>Steam: every day at 9:00</p><button style="border:1px solid #666;background:#fff;padding:0 12px;height:44px">Pause</button></li></ul>`],
  ["page-margin", `<main class="rr-content"><div class="rr-g-page" style="margin-left:24px"><h1>Settings</h1><p>x</p></div></main>`],
  ["fold-outside-technical", `<details><summary>What will be shared</summary><p>Your Venmo transactions</p></details>`],
  ["no-page-kind", `<main><h1>Settings</h1><p>x</p></main>`],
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

test("a line that starts with ! and an emoji are found in owner text", () => {
  assert.ok(textChecks("! Storage\nThe search index needs attention.").some(f => f.rule === "bang-mark"))
  assert.ok(textChecks("Search 🔍").some(f => f.rule === "emoji"))
  assert.equal(textChecks("Done! Your data is copied.").filter(f => f.rule === "bang-mark" || f.rule === "emoji").length, 0)
})

const GRAMMAR_PASSING = [
  ["one filled button and outlined ones of its height", `<button style="border:0;background:#111;color:#fff;padding:0 12px;height:44px">Allow</button><p>x</p><button style="border:1px solid #666;background:#fff;padding:0 12px;height:44px">Don’t allow</button>`],
  ["a fold behind Technical details", `<details><summary>Technical details</summary><p>ids</p></details>`],
  ["rows made taller by a wrapped second line", `<ul style="list-style:none;padding:0"><li style="min-height:56px">A</li><li style="min-height:56px">B</li><li style="min-height:56px">C<br/>second line<br/>third</li></ul>`],
  ["a row whose button is at the end of its line", `<ul style="list-style:none;padding:0"><li style="display:flex;justify-content:space-between;align-items:center"><span>Steam</span><button style="border:1px solid #666;background:#fff;padding:0 12px;height:44px">Pause</button></li></ul>`],
  ["a control whose key hint sits beside its words", `<button style="border:1px solid #666;background:#fff;padding:0 12px;height:44px;display:inline-flex;align-items:center;gap:8px;width:220px">Search or jump to… <kbd style="font-size:11px;padding:2px 4px;border:1px solid #999">Ctrl K</kbd></button>`],
  ["a block holding one row among paragraphs", `<div><div class="rr-g-row" style="height:77px">Scene Assistant</div><p style="height:27px;margin:0">Registered just now</p><p style="height:75px;margin:0">Could not confirm</p><p style="height:54px;margin:0">Purpose</p></div>`],
  ["a search field and its button of one height", `<div style="display:flex;gap:8px"><input aria-label="Search" style="height:44px;box-sizing:border-box"/><button style="border:1px solid #666;background:#fff;padding:0 12px;height:44px">Go</button></div>`],
]
for (const [name, body] of GRAMMAR_PASSING)
  test(`${name} raises no grammar finding`, async () => {
    const found = await rules(body)
    assert.ok(![...found].some(rule => ["two-button-heights", "one-filled-button", "filled-not-smaller", "line-heights-differ", "control-text-wraps", "control-text-clipped", "row-height-family", "button-alone-on-line", "fold-outside-technical"].includes(rule)), [...found].join(","))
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


test("a parent-only trail is allowed and an explicit wrong current crumb is caught", async () => {
  const trail = (current: string) => `<nav aria-label="Breadcrumb"><a href="/data-sources">Data sources</a><a href="/data-sources/example">Inbox</a>${current}</nav><h1>One record</h1>`
  assert.equal((await rules(trail(""))).has("trail-title"), false)
  assert.equal((await rules(trail('<span aria-current="page">Different record</span>'))).has("trail-title"), true)
})

test("a wrong unmarked final crumb is caught and a parent link remains exempt", async () => {
  const trail = (last: string) => `<nav aria-label="Breadcrumb"><ol><li><a href="/data-sources">Data sources</a></li><li><a href="/data-sources/example">Inbox</a></li>${last}</ol></nav><h1>One record</h1>`
  assert.equal((await rules(trail("<li>Different record</li>"))).has("trail-title"), true)
  assert.equal((await rules(trail("<li><span>One record</span></li>"))).has("trail-title"), false)
  assert.equal((await rules(trail('<li hidden>Hidden record</li>'))).has("trail-title"), false)
})

test("a visible text-and-chevron row separator is exempt, but a faint button border is caught", async () => {
  const row = (height: number, chevron = true) => `<button class="rr-g-row" style="display:block;width:100%;height:${height}px;border:0;border-top:1px solid #eee;background:transparent"><span class="rr-g-row__name">Inbox</span><span class="rr-g-row__trail">${chevron ? '<svg class="rr-g-row__chevron" width="16" height="16" aria-hidden="true"></svg>' : ""}</span></button>`
  const buttons = '<button style="height:40px;border:0;background:#ddd">One</button><button style="height:44px;border:0;background:#ddd">Two</button>'
  const rows = await rules(buttons + row(56), false)
  assert.equal(rows.has("control-boundary"), false)
  assert.equal(rows.has("two-button-heights"), false)
  const bad = await rules(buttons + row(56, false), false)
  assert.equal(bad.has("control-boundary"), true)
  assert.equal(bad.has("two-button-heights"), true)
  assert.equal((await rules(row(40), false)).has("control-boundary"), true)
})

test("only a desktop disclosure with its summary hidden and content visible is exempt", async () => {
  const rail = (open: boolean, hidden: boolean) => `<details style="min-height:30px" ${open ? "open" : ""}><summary ${hidden ? 'style="display:none"' : ""}>Filters</summary><p>Sources</p></details>`
  assert.equal((await rules(rail(true, true), false)).has("fold-outside-technical"), false)
  assert.equal((await rules(rail(false, true), false)).has("fold-outside-technical"), true)
  assert.equal((await rules(rail(true, false), false)).has("fold-outside-technical"), true)
  assert.equal((await rules(rail(true, true), true)).has("fold-outside-technical"), true)
})

test("a clipped record preview needs a record link or a visible same-page full body", async () => {
  const path = "/data-sources/inbox/messages/one"
  const clip = "display:block;width:60px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"
  const name = "A long record title"
  const preview = (href: string) => `<a class="rr-g-row" href="${href}"><span class="rr-g-record-name" style="${clip}">${name}</span></a>`
  assert.equal((await rules(preview(path))).has("cut-off"), false)
  assert.equal((await rules(preview("/data-sources/inbox"))).has("cut-off"), true)
  assert.equal((await rules(preview("/sources/inbox/messages/one"))).has("cut-off"), false)
  assert.equal((await rules(preview("/sources/inbox"))).has("cut-off"), true)
  const record = (body: string) => `<main><h1 class="rr-g-page__title" style="${clip}">${name}</h1><p class="rr-g-record-text">${body}</p></main>`
  assert.equal((await rules(record(`${name} and the rest of the body`), true, 390, path)).has("cut-off"), false)
  assert.equal((await rules(record("Unrelated body text"), true, 390, path)).has("cut-off"), true)
})

test("an ellipsised Explore account keeps its full name in the filter's title", async () => {
  const name = "household@example.com"
  const clipped = "display:block;width:60px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"
  const facet = (title: string) => `<div id="explore-data-sources"><button class="rr-x-facet"><span class="rr-x-facet__name" ${title}><span class="rr-x-facet__identity"><span style="${clipped}">${name}</span></span></span></button></div>`
  assert.equal((await rules(facet(`title="Amazon · ${name}"`))).has("cut-off"), false)
  assert.equal((await rules(facet('title="Amazon"'))).has("cut-off"), true)

  const kind = "Your Amazon orders"
  const kindRow = `<div id="explore-data-sources"><button class="rr-x-facet"><span class="rr-x-facet__name" title="${kind}"><span class="rr-x-facet__label" style="${clipped}">${kind}</span></span></button></div>`
  assert.equal((await rules(kindRow)).has("cut-off"), true)
})

test("missing background service excuses only the fixture’s reachability conflicts", () => {
  const reachability = "Failed to load resource: the server responded with a status of 409 (Conflict) [/api/reachability/catalog?refresh=true]"
  const errors = [reachability, reachability.replace("409", "500"), reachability.replace("/api/reachability/catalog", "/api/remove")]
  const host = reachability.replace("catalog?refresh=true", "host-capabilities")
  assert.deepEqual(unexpectedConsoleErrors([host, ...errors], [missingBackgroundReachability], ""), errors.slice(1))
  assert.deepEqual(unexpectedConsoleErrors(errors, undefined, ""), errors)
})

test("adjacent Review actions can retain their visible text when their names distinguish them", async () => {
  const review = (name: string) => `<a style="display:inline-block;padding:14px" href="/review" aria-label="${name}">Review</a>`
  assert.equal((await rules(review("Review inbox") + review("Review calendar"))).has("duplicate-neighbour"), false)
  assert.equal((await rules(review("Review inbox") + review("Review inbox"))).has("duplicate-neighbour"), true)
})

test("raw evidence is allowed in the technical view and flagged in the decision frame", async () => {
  const page = await browser.newPage()
  try {
    for (const kind of ["technical", "task"]) {
      await page.setContent(`<main><section class="rr-g-page" data-page-kind="${kind}"><h1>Request</h1><p>owner_local</p></section></main>`)
      await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
      const facts = await page.evaluate(pageChecks, true)
      const findings = ownerChecks(facts, "owner_local", "/apps/approvals/request?technical=1")
      assert.equal(findings.some(finding => finding.rule === "raw-code"), kind === "task")
    }
  } finally {
    await page.close()
  }
})

/** The summaries of the folds the checks report outside Technical details. */
async function foldsFound(body: string): Promise<string[]> {
  const page = await browser.newPage({ viewport: { height: 844, width: 390 } })
  try {
    await page.setContent(`<html><body style="font:16px sans-serif;color:#111;background:#fff;margin:8px">${body}</body></html>`)
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    const facts = await page.evaluate(pageChecks, true)
    return facts.findings.filter(f => f.rule === "fold-outside-technical").map(f => /: "(.*)"$/.exec(f.detail)?.[1] ?? f.detail)
  } finally {
    await page.close()
  }
}

test("the shell's account menu marks itself as the one allowed fold", () => {
  const shell = readFileSync(new URL("../../apps/console/src/app/(console)/components/shell-account.tsx", import.meta.url), "utf8")
  assert.match(shell, /<details [^>]*data-account-menu=""/)
})

test("only the account menu is an allowed fold; a fold around it, or one with a Sign out form, is not", async () => {
  const signOut = `<form action="/owner/logout" method="post"><button>Sign out</button></form>`
  const menu = `<details data-account-menu=""><summary>Maya Rivera</summary><div>${signOut}</div></details>`
  assert.deepEqual(await foldsFound(menu), [])
  // Not the menu: unrelated content, with or without a Sign out form in it.
  assert.deepEqual(await foldsFound(`<details open><summary>More about storage</summary><p>Photos use 4 GB.</p>${signOut}</details>`), ["More about storage"])
  assert.deepEqual(await foldsFound(`<details open><summary>More about storage</summary><p>Photos use 4 GB.</p></details>`), ["More about storage"])
  // A fold around the menu does not inherit its exemption; the menu inside it keeps its own.
  assert.deepEqual(await foldsFound(`<details open><summary>Your account</summary><p>Photos use 4 GB.</p>${menu}</details>`), ["Your account"])
})

test("an invitation's unlinked product mark is not a finding; the same mark elsewhere still is", async () => {
  const page = await browser.newPage()
  try {
    await page.setContent(`<header><svg width="20" height="20"></svg>DataConnect</header><main><h1>Sam invited you</h1></main>`)
    await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
    const facts = await page.evaluate(pageChecks, true)
    assert.ok(facts.findings.some(finding => finding.rule === "logo-link"))
    assert.equal(ownerChecks(facts, "", "/invite#token=x").some(finding => finding.rule === "logo-link"), false)
    assert.equal(ownerChecks(facts, "", "/settings/people").some(finding => finding.rule === "logo-link"), true)
  } finally {
    await page.close()
  }
})

// Made up here, in the shapes the server makes (owner-recovery-code.ts, people-store.ts).
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE"
const CODE = "K7QW-3MZP-9HRT-XV2C-6NBD"

test("an invitation's token and a recovery code never reach an artifact's words", () => {
  const masked = maskCapabilities(`/invite#token=${TOKEN} and /invite#token%3D${TOKEN}; code ${CODE}.`)
  assert.equal(masked.includes(TOKEN), false)
  assert.equal(masked.includes(CODE), false)
  assert.match(masked, /^\/invite#token=•{43} and \/invite#token%3D•{43}; code ••••-••••-••••-••••-••••\.$/)
  // Words that only look alike stay.
  assert.equal(maskCapabilities("token=short ABCD-EFGH v0.7.63"), "token=short ABCD-EFGH v0.7.63")
})

test("an invitation's token and a recovery code are masked in the page before its picture and its readings", async () => {
  const page = await browser.newPage()
  try {
    await page.setContent(`<main>
      <code aria-label="Invite link">https://home.example.net/invite#token=${TOKEN}</code>
      <code aria-label="Recovery code">${CODE}</code>
      <a download="code.txt" href="data:text/plain;charset=utf-8,${CODE}%0A">Download</a>
      <input aria-label="Copy" value="${CODE}" />
    </main>`)
    await maskCapabilitiesInPage(page)
    const readings = [await page.innerText("body"), await page.locator("body").ariaSnapshot(), await page.content(), await page.locator("input").inputValue()]
    for (const reading of readings) {
      assert.equal(reading.includes(TOKEN), false, reading)
      assert.equal(reading.includes(CODE), false, reading)
    }
    assert.ok(readings[0].includes("token=•••"))
    assert.ok(readings[0].includes("••••-••••-••••-••••-••••"))
  } finally {
    await page.close()
  }
})
