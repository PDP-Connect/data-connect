// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The People roster as the console renders it, with the stylesheets the console ships, in a phone window and a
 * desktop one. A member whose link to the sign-in service waits for their next sign-in shows the service's email
 * with the mark on the same row, with nothing to open. Needs the Chromium headless shell; run with:
 * node --import tsx --test e2e/scenes/people-roster-phone.test.ts
 * With PEOPLE_ROSTER_PICTURE set to a .png path, it also saves the light phone roster there.
 */

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { after, before, test } from "node:test"
import { type Browser, chromium } from "playwright"
import { findChromium } from "./shoot.ts"

const WAITING = "(waiting for their next sign-in)"
const consoleDir = fileURLToPath(new URL("../../apps/console/", import.meta.url))
const roster = {
  now: 1_000_000,
  people: [
    {
      id: "sam", current: true, canRestore: false, name: "Sam Rivera", signInName: "sam", signInContact: "sam@household.example",
      signInMethod: "Password and Pocket ID", role: "admin", state: "active", storageBytes: 6_400_000_000,
    },
    {
      id: "jordan", current: false, canRestore: false, name: "Jordan Okafor", signInName: null, signInContact: "jordan@household.example",
      signInMethod: `Pocket ID ${WAITING}`, role: "person", state: "active", storageBytes: 1_200_000_000,
    },
  ],
  invites: [],
}

/** Tailwind's own sources: build input the browser has no use for. */
const TAILWIND = new Set(["tailwindcss", "tw-animate-css"])
/** A stylesheet with each `@import` replaced by the file it names, the way the console's build bundles it. */
function bundled(file: string): string {
  const from = createRequire(file)
  return readFileSync(file, "utf8").replace(/@import\s+"([^"]+)"\s*;/gu, (_rule, name: string) => {
    if (TAILWIND.has(name)) return ""
    return bundled(name.startsWith(".") ? resolve(dirname(file), name) : from.resolve(name))
  })
}

/**
 * What the build adds around the stylesheets: the sans face the app's layout loads with next/font under this
 * variable, and the page's base type and colours, which the brand's base layer sets with Tailwind's `@apply`.
 */
const INTER = resolve(dirname(createRequire(resolve(consoleDir, "package.json")).resolve("@pdpp/brand/styles.css")), "../fonts/InterVariable.ttf")
const BUILT = `@font-face { font-family: Inter; font-weight: 100 900; src: url(/inter.ttf) format("truetype"); }
html { --font-pdpp-sans: Inter; color: var(--foreground); background: var(--background); -webkit-font-smoothing: antialiased; }
body { margin: 0; font-family: var(--font-sans); }`

let browser: Browser
let page: { markup: string; styles: string }
before(async () => {
  browser = await chromium.launch({ executablePath: findChromium() })
  const rendered = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "../../e2e/scenes/people-roster-render.ts", JSON.stringify(roster)], {
    cwd: consoleDir, encoding: "utf8", env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.json" },
  })) as { markup: string; styles: string[] }
  page = { markup: rendered.markup, styles: [bundled(resolve(consoleDir, "src/app/globals.css")), ...rendered.styles].join("\n") }
})
after(() => browser.close())

type Box = { inViewport: boolean; shown: boolean; text: string; top: number; bottom: number }
type Row = { name: string; contact: Box; mark: Box | null; spaceLines: number; rowTop: number; rowBottom: number }

async function rosterRows(width: number, picture?: string): Promise<Row[]> {
  const context = await browser.newContext({ colorScheme: "light", hasTouch: width < 640, viewport: { height: 844, width } })
  const tab = await context.newPage()
  await tab.route("https://scene.example/inter.ttf", route => route.fulfill({ body: readFileSync(INTER), contentType: "font/ttf" }))
  await tab.route("https://scene.example/settings/**", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>${page.styles}\n${BUILT}</style></head>
<body><main class="rr-content" style="padding:16px">${page.markup}</main></body></html>`,
  }))
  await tab.goto("https://scene.example/settings/people")
  await tab.evaluate("document.fonts.ready")
  try {
    if (picture) await tab.screenshot({ path: picture })
    return await tab.evaluate(`[...document.querySelectorAll("li.person")].map((row) => {
      const box = (selector) => {
        const element = row.querySelector(selector)
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return {
          // Shown without opening anything: drawn, not hidden, and not inside a closed disclosure.
          shown: rect.width > 0 && rect.height > 0 && style.visibility === "visible" && Number(style.opacity) > 0 && !element.closest("details:not([open])"),
          inViewport: rect.left >= 0 && rect.right <= innerWidth && element.scrollWidth <= element.clientWidth + 1,
          text: element.textContent,
          top: rect.top,
          bottom: rect.bottom,
        }
      }
      const rect = row.getBoundingClientRect()
      const space = document.createRange()
      space.selectNodeContents(row.querySelector(".space"))
      const spaceLines = new Set([...space.getClientRects()].map((line) => Math.round(line.top))).size
      return { name: row.querySelector(".name").firstChild.textContent, contact: box(".signInName .contact"), mark: row.querySelector(".waiting") ? box(".waiting") : null, spaceLines, rowTop: rect.top, rowBottom: rect.bottom }
    })`) as Row[]
  } finally {
    await context.close()
  }
}

for (const [size, width] of [["phone", 390], ["desktop", 1280]] as const) {
  test(`on a ${size}, a waiting member's row shows the email and the waiting mark together; a proven one has no mark`, async () => {
    const rows = await rosterRows(width, size === "phone" ? process.env.PEOPLE_ROSTER_PICTURE : undefined)
    const waiting = rows.find(row => row.name === "Jordan Okafor")
    const proven = rows.find(row => row.name === "Sam Rivera")
    assert.ok(waiting && proven, "both members are listed")
    assert.equal(waiting.contact.text, "jordan@household.example")
    assert.ok(waiting.mark, "the waiting member's email has the waiting mark beside it")
    assert.equal(waiting.mark.text, WAITING)
    for (const [what, box] of [["email", waiting.contact], ["waiting mark", waiting.mark]] as const) {
      assert.ok(box.shown, `the ${what} is shown without opening the member`)
      assert.ok(box.inViewport, `the ${what} is whole and inside the window`)
      assert.ok(box.top >= waiting.rowTop && box.bottom <= waiting.rowBottom, `the ${what} is on the member's own row`)
    }
    assert.ok(proven.contact.shown)
    assert.equal(proven.mark, null, "a proven link has no waiting mark")
    assert.deepEqual(rows.map(row => row.spaceLines), [1, 1], "the space used stays on one line beside a long sign-in line")
  })
}
