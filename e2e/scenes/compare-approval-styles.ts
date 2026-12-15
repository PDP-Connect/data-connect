// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Build with scenes doctor --build, then run compare:approval <output> [scene].

import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { chromium, type BrowserContext, type Page } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { scenes } from "./scenes/index.ts"
import { seedScene, signIn } from "./seed.ts"
import { fillPath, findChromium, SIZES } from "./shoot.ts"
import { releasePorts, startStack } from "./stack.ts"

// Match visible parts by purpose rather than DOM path. React and hosted HTML
// use different markup for the same controls (for example, duration buttons
// and radio labels). A missing part, different order, or changed value fails.
const parts = {
  brand: ["[data-approval-brand] a", "[data-approval-brand] a"],
  title: ["h1", "h1"],
  sections: [".rr-g-group__label, #duration-heading", ".hosted-ui-picker-scroll h2"],
  identity: ["[data-approval-identity] > p", "[data-approval-identity] > p"],
  duration: ["[data-approval-duration-choice]", "[data-approval-duration-choice]"],
  outcomes: ["[data-approval-outcomes] > p", "[data-approval-outcomes] > p"],
  sources: ["[data-account-head]", "[data-hosted-mcp-source] > summary"],
  search: ["[data-approval-search]", "[data-approval-search]"],
  bulk: ["[data-approval-bulk] > button", "[data-approval-bulk] > button"],
  streams: ["[data-approval-stream-head]", "[data-approval-stream-head]"],
  disclosure: ["[data-approval-disclosure]", "[data-approval-disclosure]"],
  technical: [".rr-g-page__foot > a, .rr-g-page__foot > details > summary", "[data-approval-foot=technical] > summary"],
  decisionText: ["[data-approval-foot]", "[data-approval-foot]:not(details)"],
  inputs: ["input:not([type=hidden])", "input:not([type=hidden], [type=radio])"],
  buttons: ["button:not([data-approval-disclosure], [data-approval-duration-choice], [data-approval-bulk] > button)", "button:not([data-approval-bulk] > button)"],
} as const

const properties = [
  "display", "align-items", "justify-content", "column-gap", "row-gap", "box-sizing",
  "min-width", "min-height", "margin", "padding", "border-width", "border-style",
  "border-color", "border-radius", "background-color", "color", "opacity",
  "font-family", "font-size", "font-weight", "line-height", "letter-spacing",
  "text-align", "text-decoration-line", "white-space", "appearance", "accent-color",
]

async function capture(page: Page, side: 0 | 1) {
  await page.locator(side === 0 ? "[data-hydrated=true]" : "[data-hosted-mcp-picker-enhanced]").waitFor({ state: "attached" })
  await page.evaluate(() => document.fonts.ready.then(() => true))
  return page.evaluate(({ selectors, properties }) => Object.fromEntries(selectors.map(([part, selector]) => {
    const elements = [...document.querySelectorAll<HTMLElement>(selector)].filter(element => {
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false
      // A native details element can lay out its closed contents without painting them.
      const closed = element.closest("details:not([open])")
      if (closed && element !== closed && element.closest("summary")?.parentElement !== closed) return false
      const box = element.getBoundingClientRect()
      return box.width > 0 && box.height > 0
    })
    return [part, elements.map(element => {
      const box = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      const text = element instanceof HTMLInputElement ? "" : element.innerText.replace(/\s+/gu, " ").trim()
      return {
        text,
        styles: Object.fromEntries(properties.map(property => [property, style.getPropertyValue(property)])),
        box: { x: box.x, y: box.y, width: box.width, height: box.height },
      }
    })]
  })), { selectors: Object.entries(parts).map(([part, selectors]) => [part, selectors[side]] as const), properties })
}

type Capture = Awaited<ReturnType<typeof capture>>

function compare(consolePage: Capture, hostedPage: Capture) {
  const differences: string[] = []
  let values = 0
  for (const [part, consoleElements] of Object.entries(consolePage)) {
    const hostedElements = hostedPage[part] ?? []
    if (consoleElements.length !== hostedElements.length) {
      differences.push(`${part}: ${consoleElements.length} console elements, ${hostedElements.length} hosted elements`)
    }
    for (const [index, left] of consoleElements.entries()) {
      const right = hostedElements[index]
      if (!right) continue
      const id = `${part}[${index + 1}]`
      if (left.text !== right.text) differences.push(`${id} text: ${left.text} → ${right.text}`)
      for (const property of properties) {
        values++
        if (left.styles[property] !== right.styles[property])
          differences.push(`${id} ${property}: ${left.styles[property]} → ${right.styles[property]}`)
      }
      for (const dimension of ["x", "y", "width", "height"] as const) {
        values++
        if (Math.abs(left.box[dimension] - right.box[dimension]) > 0.5)
          differences.push(`${id} ${dimension}: ${left.box[dimension]} → ${right.box[dimension]}`)
      }
    }
  }
  if (values === 0) differences.push("No comparable approval controls")
  return { values, differences }
}

async function hostedPath(context: BrowserContext, from: string) {
  const request = await context.request.get(from, { maxRedirects: 0 })
  const challenge = new URL(request.headers().location ?? "", from).searchParams.get("challenge")
  if (!challenge) throw new Error(`Authorize did not return a challenge (${request.status()})`)
  return `/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}`
}

async function comparison(context: BrowserContext, url: string, side: 0 | 1) {
  const page = await context.newPage()
  try {
    await page.goto(url)
    const initial = await capture(page, side)
    const disclosure = page.locator("[data-approval-disclosure]").first()
    await disclosure.click()
    // The pointer may otherwise rest over a different control after scrolling.
    await page.mouse.move(0, 0)
    await page.evaluate(async () => {
      document.querySelector(".rr-g-page__scroll, .hosted-ui-picker-scroll")?.scrollTo(0, 0)
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    })
    const expanded = await capture(page, side)
    await page.locator("[data-approval-duration-choice]").filter({ hasText: "Pick a date" }).click()
    await page.mouse.move(0, 0)
    await page.evaluate(() => document.querySelector(".rr-g-page__scroll, .hosted-ui-picker-scroll")?.scrollTo(0, 0))
    const custom = await capture(page, side)
    return { initial, expanded, custom }
  } finally {
    await page.close()
  }
}

async function main() {
  const out = resolve(process.argv[2] ?? "approval-style-proof")
  await mkdir(out, { recursive: true })
  const browser = await chromium.launch({ executablePath: findChromium() })
  const report: Array<{ profile: string } & ReturnType<typeof compare>> = []
  try {
    const exitCode = await runOwnedHarness(async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
      const sceneId = process.argv[3] ?? "approval-order-picker-large"
      const scene = scenes.find(item => item.id === sceneId)
      const consolePath = scene?.pages.find(page => page.name === "console-picker")?.path
      if (!scene || !consolePath) throw new Error(`Missing the console picker in ${sceneId}`)
      const stack = await startStack({ launch, root, signal })
      const owner = await browser.newContext()
      try {
        await signIn(owner, stack)
        const seeded = await seedScene(scene, stack, owner)
        const url = stack.baseUrl + fillPath(consolePath, seeded)
        const storageState = await owner.storageState()
        for (const viewport of [SIZES.desktop, SIZES.phone]) {
          for (const theme of ["light", "dark"] as const) {
            const context = await browser.newContext({ viewport, colorScheme: theme, hasTouch: viewport === SIZES.phone, storageState, reducedMotion: "reduce" })
            try {
              await context.clock.setFixedTime(new Date(seeded.sceneNow()))
              const hosted = await hostedPath(context, url)
              const left = await comparison(context, url, 0)
              const right = await comparison(context, stack.baseUrl + hosted, 1)
              for (const state of ["initial", "expanded", "custom"] as const) {
                const profile = `${viewport.width}x${viewport.height} ${theme} ${state}`
                const result = compare(left[state], right[state])
                console.log(`${profile}: ${result.values} values, ${result.differences.length} differences`)
                report.push({ profile, ...result })
              }
            } finally {
              await context.close()
            }
          }
        }
      } finally {
        await owner.close()
        for (const proxy of stack.proxies) await new Promise<void>(done => proxy.server.close(() => done()))
        releasePorts(stack.ports)
      }
      return 0
    })
    if (exitCode !== 0 || report.length !== 12 || report.some(result => result.differences.length)) process.exitCode = 1
  } finally {
    await writeFile(join(out, "comparison.json"), `${JSON.stringify(report, null, 2)}
`)
    await browser.close()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
