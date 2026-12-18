// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Build with scenes doctor --build, then run compare:approval <output> [scene|--all].

import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { chromium, type BrowserContext, type Page } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { scenes } from "./scenes/index.ts"
import { seedScene, signIn } from "./seed.ts"
import { closeSceneContext, fillPath, findChromium, SIZES } from "./shoot.ts"
import { startStack, teardownStack } from "./stack.ts"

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

const reviewParts = {
  title: parts.title,
  sections: [".rr-g-group__label, #duration-heading", "main h2"],
  identity: [parts.identity[0], "[data-approval-identity] > p, [data-approval-identity] > [data-authorship=client] > p.pdpp-caption"],
  durationText: ["[data-approval-duration] > p", "[data-hosted-approval-duration]"],
  readNote: [".rr-g-group__note", "[data-approval-note], [data-approval-read] > .pdpp-caption:not([data-approval-source-count])"],
  outcomes: parts.outcomes,
  held: ["[data-approval-held] > p", "[data-approval-held] > p, .hosted-ui-consent-after > p"],
  heldDisclosure: ["[data-approval-held-toggle]", "[data-approval-held-toggle], .hosted-ui-consent-after > details > summary"],
  sourceNames: ["[data-approval-reviewed-source-name]", "[data-approval-reviewed-source-name], .hosted-ui-consent-source-row > label > span"],
  sourceMarks: ["[data-account-head] > :first-child .pdpp-connector-icon", "[data-approval-reviewed-mark] > .hosted-ui-consent-source-mark, [data-approval-request-source] > .hosted-ui-consent-source-mark"],
  typeNames: ["[data-approval-reviewed-type-name]", "[data-approval-reviewed-type-name]"],
  typeTicks: ["[data-approval-reviewed-tick]", "[data-approval-reviewed-tick]"],
  typeLimits: ["[data-approval-reviewed-type-name] + p", "[data-approval-type-content] > p:not([data-approval-reviewed-type-name]):not(:empty)"],
  technical: [parts.technical[0], "[data-approval-foot=technical] > :is(a,summary)"],
  decisionText: ["[data-approval-foot]:not([data-approval-foot=technical])", "[data-approval-foot]:not([data-approval-foot=technical])"],
  inputs: parts.inputs,
  buttons: ["[data-approval-action]", ".hosted-ui-consent-pair button"],
} as const

async function capture(page: Page, side: 0 | 1, picker = true) {
  await page.locator(side === 0 ? "[data-hydrated=true]" : picker ? "[data-hosted-mcp-picker-enhanced]" : "main.hosted-ui-console-page").waitFor({ state: "attached" })
  await page.evaluate(() => document.fonts.ready.then(() => true))
  const selectors = { ...(picker ? parts : reviewParts), ...(picker ? { preview: ["[data-approval-type-preview]", "[data-approval-type-preview]"] } : {}) }
  return page.evaluate(({ selectors, properties, picker }) => {
    // In-app reviews share the operator shell. Compare positions within the approval task.
    const origin = !picker ? document.querySelector("h1")?.getBoundingClientRect() : null
    return Object.fromEntries(selectors.map(([part, selector]) => {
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
        let textLines = ""
        if (part === "preview") {
          const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
          const range = document.createRange()
          const lines = new Map<number, string>()
          for (let next = nodes.nextNode(); next; next = nodes.nextNode()) {
            const value = next.textContent ?? ""
            for (let index = 0; index < value.length; index++) {
              range.setStart(next, index)
              range.setEnd(next, index + 1)
              const box = range.getBoundingClientRect()
              if (box.width > 0) lines.set(box.top, (lines.get(box.top) ?? "") + value[index])
            }
          }
          textLines = [...lines.values()].map(line => line.replace(/\s+/gu, " ").trim()).join(" | ")
        }
        const text = element instanceof HTMLInputElement ? "" : (element.innerText ?? element.textContent ?? "").replace(/\s+/gu, " ").trim()
        return {
          text,
          lines: textLines,
          styles: Object.fromEntries(properties.map(property => [property, style.getPropertyValue(property)])),
          box: { x: box.x - (origin?.x ?? 0), y: box.y - (!picker && (part === "decisionText" || part === "inputs" || part === "buttons") ? 0 : origin?.y ?? 0), width: box.width, height: box.height },
        }
      })]
    }))
  }, { selectors: Object.entries(selectors).map(([part, pair]) => [part, pair[side]] as const), properties, picker })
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
      if (left.lines !== right.lines) differences.push(`${id} line breaks: ${left.lines} → ${right.lines}`)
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

const approvalPairs = [
  { name: "chooser", scene: "approval-order-picker-large", consolePage: "console-picker", hostedPage: "server-picker" },
  { name: "review", scene: "approval-same-account-labels", consolePage: "console-review", hostedPage: "server-review" },
  { name: "consent", scene: "routes-app-request", consolePage: "approval", hostedPage: "consent" },
  { name: "batch-request", scene: "approval-two-sources", consolePage: "console-request-entry", hostedPage: "server-request" },
  { name: "batch-review", scene: "approval-two-sources", consolePage: "console-review-entry", hostedPage: "server-review" },
] as const

async function captureReview(context: BrowserContext, url: string, side: 0 | 1) {
  const page = await context.newPage()
  try {
    await page.goto(url)
    return await capture(page, side, false)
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
    const sceneId = process.argv[3] ?? "--all"
    const exitCode = await runOwnedHarness(async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
      const pairs = sceneId === "--all"
        ? approvalPairs
        : [{ ...approvalPairs[0], scene: sceneId }]
      for (const pair of pairs) {
        const scene = scenes.find(item => item.id === pair.scene)
        const consolePath = scene?.pages.find(page => page.name === pair.consolePage)?.path
        const hostedScenePath = scene?.pages.find(page => page.name === pair.hostedPage)?.path
        if (!scene || !consolePath || !hostedScenePath) throw new Error(`Missing approval pair in ${pair.scene}`)
        const stack = await startStack({ launch, root: join(root, pair.name), signal })
        let owner!: Awaited<ReturnType<typeof browser.newContext>>
        try {
          owner = await browser.newContext()
          await signIn(owner, stack)
          const seeded = await seedScene(scene, stack, owner)
          const url = stack.baseUrl + fillPath(consolePath, seeded)
          const storageState = await owner.storageState()
          for (const viewport of [SIZES.desktop, SIZES.phone]) {
            for (const theme of ["light", "dark"] as const) {
              const context = await browser.newContext({ viewport, colorScheme: theme, hasTouch: viewport === SIZES.phone, storageState, reducedMotion: "reduce" })
              try {
                await context.clock.setFixedTime(new Date(seeded.sceneNow()))
                const profile = `${pair.name}${pair.name.startsWith("batch-") ? " (console hand-off)" : ""} ${viewport.width}x${viewport.height} ${theme}`
                if (pair.name === "chooser") {
                  const hosted = await hostedPath(context, url)
                  const left = await comparison(context, url, 0)
                  const right = await comparison(context, stack.baseUrl + hosted, 1)
                  for (const state of ["initial", "expanded", "custom"] as const) {
                    report.push({ profile: `${profile} ${state}`, ...compare(left[state], right[state]) })
                  }
                } else {
                  const left = await captureReview(context, url, pair.name.startsWith("batch-") ? 1 : 0)
                  const right = await captureReview(context, stack.baseUrl + fillPath(hostedScenePath, seeded), 1)
                  report.push({ profile, ...compare(left, right) })
                }
              } finally {
                await context.close()
              }
            }
          }
        } finally {
          try {
            if (owner) await closeSceneContext(owner)
          } finally {
            // Shared teardown: unsettled proxy ports are quarantined,
            // never handed to the next pair's stack in this process.
            for (const error of await teardownStack(stack))
              console.error(`scene proxy teardown failed for ${pair.name}: ${String(error)}`)
          }
        }
      }
      return 0
    })
    const expectedProfiles = sceneId === "--all" ? 28 : 12
    for (const { profile, values, differences } of report) console.log(`${profile}: ${values} values, ${differences.length} differences`)
    if (exitCode !== 0 || report.length !== expectedProfiles || report.some(result => result.differences.length)) process.exitCode = 1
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
