// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The People roster as the console renders it, with the stylesheets the console ships, in phone, wide-phone and
 * desktop windows, on a server with a sign-in service. Each row's method line says how its person signs in; the
 * waiting words for a link no sign-in has proven are inside that line, on the member's own row. The space used is
 * its own item: whole, on one line, beside the method when it fits and on its own line when it does not. Needs the
 * Chromium headless shell; run with:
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
const person = { canRestore: false, canHelpSignIn: false, current: false, role: "person", state: "active" }
const roster = {
  now: 1_000_000,
  activeSignInService: "Pocket ID",
  people: [
    {
      ...person, id: "sam", current: true, role: "admin", name: "Sam Rivera", signInName: "sam", signInContact: "sam@household.example",
      signInMethod: "Password and Pocket ID", signInWays: { password: true, service: "proven" }, storageBytes: 6_400_000_000,
    },
    {
      ...person, id: "jordan", name: "Jordan Okafor", signInName: null, signInContact: "jordan@household.example",
      signInMethod: `Pocket ID ${WAITING}`, signInWays: { password: false, service: "waiting" }, storageBytes: 1_200_000_000,
    },
    {
      ...person, id: "kit", name: "Kit Rivera", signInName: "kit", signInContact: null,
      signInMethod: "Password", signInWays: { password: true, service: null }, storageBytes: 0,
    },
    {
      ...person, id: "ada", name: "Ada Lee", signInName: "ada", signInContact: "ada@household.example",
      signInMethod: `Password and Pocket ID ${WAITING}`, signInWays: { password: true, service: "waiting" }, storageBytes: 350_000_000,
    },
  ],
  invites: [],
}
/** Each row's method line, the waiting words in it (null for none), and its size line. */
const SAID = {
  "Sam Rivera": { method: "Signs in with a password or Pocket ID", mark: null, space: "Space used: 6.40 GB" },
  "Jordan Okafor": { method: `Signs in with Pocket ID ${WAITING}`, mark: WAITING, space: "Space used: 1.20 GB" },
  "Kit Rivera": { method: "Signs in with a password", mark: null, space: "Nothing stored yet" },
  "Ada Lee": {
    method: "Signs in with a password (Pocket ID waiting for their next sign-in)", mark: "(Pocket ID waiting for their next sign-in)", space: "Space used: 350 MB",
  },
} as const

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

/**
 * A service name as long as Settings takes (100 characters at most), in plain words. With the waiting words it is
 * wider than a 390 px phone in the console's type.
 */
const LONG_SERVICE = "Rivera Family Household Sign-In Service at auth.rivera-household.example"
const longRoster = { ...roster, activeSignInService: LONG_SERVICE }

type Page = { markup: string; styles: string }
let browser: Browser
let page: Page
let longPage: Page
function render(data: typeof roster): Page {
  const rendered = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "../../e2e/scenes/people-roster-render.ts", JSON.stringify(data)], {
    cwd: consoleDir, encoding: "utf8", env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.json" },
  })) as { markup: string; styles: string[] }
  return { markup: rendered.markup, styles: [bundled(resolve(consoleDir, "src/app/globals.css")), ...rendered.styles].join("\n") }
}
before(async () => {
  browser = await chromium.launch({ executablePath: findChromium() })
  page = render(roster)
  longPage = render(longRoster)
})
after(() => browser.close())

type Rect = { top: number; bottom: number; left: number; right: number; width: number }
type Box = Rect & { inViewport: boolean; shown: boolean; text: string }
type Row = {
  name: string
  contactLine: string | null
  method: Box
  mark: (Box & { inMethod: boolean }) | null
  space: Box & { lines: number; inMethod: boolean }
  /** Room on the method's line: the ways box's content width, and the gap between its items. */
  room: number
  gap: number
  row: Rect
}

async function rosterRows(width: number, picture?: string, shown: Page = page): Promise<Row[]> {
  const context = await browser.newContext({ colorScheme: "light", hasTouch: width < 640, viewport: { height: 844, width } })
  const tab = await context.newPage()
  await tab.route("https://scene.example/inter.ttf", route => route.fulfill({ body: readFileSync(INTER), contentType: "font/ttf" }))
  await tab.route("https://scene.example/settings/**", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>${shown.styles}\n${BUILT}</style></head>
<body><main class="rr-content" style="padding:16px">${shown.markup}</main></body></html>`,
  }))
  await tab.goto("https://scene.example/settings/people")
  await tab.evaluate("document.fonts.ready")
  try {
    if (picture) await tab.screenshot({ path: picture })
    return await tab.evaluate(`[...document.querySelectorAll("li.person")].map((row) => {
      const rect = (element) => { const r = element.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width } }
      const box = (element) => {
        const style = getComputedStyle(element)
        const r = rect(element)
        return {
          ...r,
          // Shown without opening anything: drawn, not hidden, and not inside a closed disclosure.
          shown: r.width > 0 && r.bottom > r.top && style.visibility === "visible" && Number(style.opacity) > 0 && !element.closest("details:not([open])"),
          inViewport: r.left >= 0 && r.right <= innerWidth && element.scrollWidth <= element.clientWidth + 1,
          text: element.textContent,
        }
      }
      const method = row.querySelector(".method")
      const mark = row.querySelector(".waiting")
      const space = row.querySelector(".space")
      const ways = row.querySelector(".ways")
      const range = document.createRange()
      range.selectNodeContents(space)
      const lines = new Set([...range.getClientRects()].map((line) => Math.round(line.top))).size
      const waysStyle = getComputedStyle(ways)
      const contact = row.querySelector(".signInName .contact")
      return {
        name: row.querySelector(".name").firstChild.textContent,
        contactLine: contact ? contact.parentElement.textContent : null,
        method: box(method),
        mark: mark ? { ...box(mark), inMethod: method.contains(mark) } : null,
        space: { ...box(space), lines, inMethod: method.contains(space) },
        room: ways.clientWidth - parseFloat(waysStyle.paddingLeft) - parseFloat(waysStyle.paddingRight),
        gap: parseFloat(waysStyle.columnGap) || 0,
        row: rect(row),
      }
    })`) as Row[]
  } finally {
    await context.close()
  }
}

/** Every row's method line: the ruled sentence, shown whole on the member's own row, with the waiting words inside it. */
function checkMethodLines(rows: Row[]) {
  assert.deepEqual(rows.map(row => row.name), ["Sam Rivera", "Jordan Okafor", "Kit Rivera", "Ada Lee"])
  for (const row of rows) {
    const said = SAID[row.name as keyof typeof SAID]
    assert.equal(row.method.text, said.method, `${row.name}: the method line`)
    assert.equal(row.space.text, said.space, `${row.name}: the size line`)
    assert.ok(row.method.shown && row.method.inViewport, `${row.name}: the method line is shown whole, inside the window`)
    assert.ok(row.method.top >= row.row.top && row.method.bottom <= row.row.bottom, `${row.name}: the method line is on their own row`)
    if (said.mark) {
      assert.ok(row.mark, `${row.name}: the waiting words are marked`)
      assert.equal(row.mark.text, said.mark)
      assert.ok(row.mark.inMethod, `${row.name}: the waiting words are inside the method line`)
      assert.ok(row.mark.shown && row.mark.inViewport, `${row.name}: the waiting words are shown whole`)
      assert.ok(row.mark.top >= row.row.top && row.mark.bottom <= row.row.bottom, `${row.name}: the waiting words are on their own row`)
    } else {
      assert.equal(row.mark, null, `${row.name}: no waiting words`)
    }
    if (row.contactLine !== null) assert.ok(!row.contactLine.includes("waiting"), `${row.name}: the email's line has no waiting words`)
    assert.ok(!row.space.inMethod, `${row.name}: the size is never inside the sentence`)
    assert.equal(row.space.lines, 1, `${row.name}: the size is whole, on one line`)
    assert.ok(row.space.shown && row.space.inViewport, `${row.name}: the size is shown inside the window`)
  }
}

/** On a phone-width layout: the size sits beside the method exactly when both fit on one line, else on its own line. */
function checkSizeFlows(rows: Row[]) {
  const placed = { beside: 0, below: 0 }
  for (const row of rows) {
    const fits = row.method.width + row.gap + row.space.width <= row.room + 1
    const beside = row.space.top < row.method.bottom - 1
    if (fits) {
      assert.ok(beside, `${row.name}: the size fits beside the method, so it is there`)
      assert.ok(row.space.left >= row.method.right, `${row.name}: beside, after the sentence`)
      placed.beside += 1
    } else {
      assert.ok(!beside && row.space.top >= row.method.bottom - 1, `${row.name}: the size does not fit beside the method, so it has its own line`)
      placed.below += 1
    }
  }
  return placed
}

test("on a phone, each row's method line is the ruled sentence with any waiting words inside it, and the size drops whole to its own line", async () => {
  const rows = await rosterRows(390, process.env.PEOPLE_ROSTER_PICTURE)
  checkMethodLines(rows)
  assert.deepEqual(checkSizeFlows(rows), { beside: 0, below: 4 }, "at 390 px no size fits beside its method")
})

test("on a wide phone, the size sits beside a short method line and drops below a long one", async () => {
  const rows = await rosterRows(600)
  checkMethodLines(rows)
  const placed = checkSizeFlows(rows)
  assert.ok(placed.beside > 0 && placed.below > 0, `both placements happen at 600 px: ${JSON.stringify(placed)}`)
})

test("on a desktop, the method line is under the name and the size is in its own column, on one line", async () => {
  const rows = await rosterRows(1280)
  checkMethodLines(rows)
  for (const row of rows) {
    assert.ok(row.space.left >= row.method.right, `${row.name}: the size is in its own column, right of the method`)
  }
})

test("on a phone, a service name as long as Settings takes wraps inside the method line, with nothing cut off", async () => {
  assert.ok(LONG_SERVICE.length <= 100, "a name Settings accepts")
  const rows = await rosterRows(390, process.env.PEOPLE_ROSTER_LONG_PICTURE, longPage)
  const waiting = rows.filter(row => row.mark)
  assert.deepEqual(waiting.map(row => row.name), ["Jordan Okafor", "Ada Lee"])
  for (const row of rows) {
    assert.ok(row.method.text.includes(LONG_SERVICE) || row.name === "Kit Rivera", `${row.name}: the method line names the service`)
    assert.ok(row.method.shown && row.method.inViewport, `${row.name}: the method line is shown whole, inside the window`)
    assert.ok(row.method.top >= row.row.top && row.method.bottom <= row.row.bottom, `${row.name}: the method line is on their own row`)
  }
  for (const row of waiting) {
    assert.ok(row.mark?.inMethod && row.mark.shown && row.mark.inViewport, `${row.name}: the waiting words are shown whole, inside the window`)
    assert.ok(row.mark.right <= row.row.right, `${row.name}: the waiting words end inside the row`)
  }
})
