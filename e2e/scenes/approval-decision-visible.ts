// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "playwright"
import { approvalBarPinned, approvalLabels } from "../../reference-implementation/vendor/display/src/identity/approval-words.ts"

/**
 * Window sizes the decision bar must survive. `zoom` is browser zoom: a window of 1/zoom the size in CSS
 * pixels, which is what a person at 200% zoom has. `bar` is the state the one-third rule gives there: pinned
 * while the bar takes at most a third of the window, else it ends the page. A window so short that two 44px
 * buttons and a summary fill it (195x210) is the flow case: the bar is in the page's flow and both buttons are
 * reached by scrolling.
 */
const VIEWS = [
  { name: "as shot" },
  { name: "a short phone (390x420)", width: 390, height: 420, bar: "pinned" },
  { name: "a short phone at 200% zoom (195x210)", width: 390, height: 420, zoom: 2, bar: "flow" },
  { name: "a narrow phone (320x568)", width: 320, height: 568 },
  { name: "200% zoom", zoom: 2 },
] as const

type Step = "top" | "bottom" | "focus"
const STEPS: readonly Step[] = ["top", "bottom", "focus"]

/**
 * The bar's own summary line and the Allow button must be whole and uncovered in the window at the same
 * moment: at the top and at the bottom of the longest review, in a short, a narrow and a zoomed window,
 * and with keyboard focus on Allow. The failure this exists to catch is a clipped or covered summary next
 * to an Allow button that can be pressed. It leaves the page as it found it.
 */
export async function decisionVisibleProblems(page: Page): Promise<string[]> {
  const original = page.viewportSize()
  if (!original) return ["The page has no viewport to test"]
  const problems: string[] = []
  try {
    for (const view of VIEWS) {
      const zoom = "zoom" in view ? view.zoom : 1
      const width = Math.round(("width" in view ? view.width : original.width) / zoom)
      const height = Math.round(("height" in view ? view.height : original.height) / zoom)
      await page.setViewportSize({ width, height })
      let settled: ReturnType<typeof sizeOfBar> = "Allow is not in a decision bar"
      for (let attempt = 0; attempt < 8; attempt++) {
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        settled = await page.evaluate(sizeOfBar)
        if (typeof settled === "string" || settled.state === (approvalBarPinned(settled.height, settled.window) ? "pinned" : "flow")) break
      }
      for (const step of STEPS) {
        const found = await page.evaluate(measure, {
          allow: approvalLabels.allow,
          deny: approvalLabels.deny,
          expect: "bar" in view ? view.bar : null,
          step,
        })
        for (const problem of found) problems.push(`${view.name} (${width}x${height}), ${step}: ${problem}`)
      }
      // The rule is the shared one, from the words package: pinned only while the bar takes at most a third of the window.
      const seen = settled
      if (typeof seen === "string") problems.push(`${view.name} (${width}x${height}): ${seen}`)
      else {
        const wanted = approvalBarPinned(seen.height, seen.window) ? "pinned" : "flow"
        if (seen.state !== wanted)
          problems.push(`${view.name} (${width}x${height}): the bar is ${seen.state}, but at ${seen.height}px of ${seen.window}px it should be ${wanted}`)
      }
    }
  } finally {
    await page.setViewportSize(original)
    await page.evaluate(measure, { allow: approvalLabels.allow, deny: approvalLabels.deny, expect: null, step: "top" })
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  }
  return problems
}

function sizeOfBar() {
  const allow = [...document.querySelectorAll("button")].find(element => element.getClientRects().length > 0 && /^Allow$/.test(element.textContent?.trim() ?? ""))
  const bar = allow?.closest(".rr-g-page__submit[data-bar], [data-approval-bar]") as HTMLElement | null | undefined
  if (!bar) return "Allow is not in a decision bar"
  const state = bar.dataset.bar ?? bar.dataset.approvalBar
  return { height: bar.getBoundingClientRect().height, state, window: innerHeight }
}

async function measure({ allow: allowLabel, deny: denyLabel, expect, step }: { allow: string; deny: string; expect: "pinned" | "flow" | null; step: "top" | "bottom" | "focus" }) {
  const read = (element: Element) => element.textContent?.trim() ?? ""
  const visible = (element: Element) => element.getClientRects().length > 0
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  // The window may just have changed size: let the page settle its bar (pinned or in flow) before measuring.
  await frame()
  await frame()
  const buttons = [...document.querySelectorAll("button")].filter(visible)
  const allow = buttons.find(element => read(element) === allowLabel) as HTMLButtonElement | undefined
  const deny = buttons.find(element => read(element) === denyLabel) as HTMLButtonElement | undefined
  if (!allow || !deny) return ["Allow or Don't allow is not drawn"]
  const pinned = (element: Element) =>
    ["fixed", "sticky"].includes(getComputedStyle(element).position) || element.matches(".rr-g-page__submit[data-sticky]")
  let bar: Element | null = null
  for (let parent: Element | null = allow; parent && !bar; parent = parent.parentElement) if (pinned(parent)) bar = parent
  // A bar that ends the page instead of pinning (the one-third rule) carries its state in data-bar / data-approval-bar.
  const flowing = bar === null ? allow.closest('[data-bar="flow"], [data-approval-bar="flow"]') : null
  if (flowing) bar = flowing
  if (!bar) return ["Allow is not in a pinned bar"]
  const state = flowing ? "flow" : "pinned"
  const problems: string[] = []
  if (expect && state !== expect) problems.push(`the bar is ${state}, not ${expect}`)

  // Move every scroller the review has: the window and each element that scrolls vertically.
  const scrollers = [...document.querySelectorAll("*")].filter(element => {
    const style = getComputedStyle(element)
    return /(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1
  })
  if (step === "top" || step === "bottom") {
    for (const scroller of scrollers) scroller.scrollTop = step === "top" ? 0 : scroller.scrollHeight
    window.scrollTo(0, step === "top" ? 0 : document.documentElement.scrollHeight)
  } else {
    allow.focus()
  }
  await frame()
  // A bar in the page's flow is below the fold until the page is scrolled to its end.
  if (state === "flow" && step === "top") return problems

  const whole = (element: Element, name: string, truncatable = false) => {
    const box = element.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) return problems.push(`${name} is not drawn`)
    if (box.left < -0.5 || box.top < -0.5 || box.right > innerWidth + 0.5 || box.bottom > innerHeight + 0.5)
      problems.push(`${name} reaches outside the window (${Math.round(box.left)},${Math.round(box.top)} to ${Math.round(box.right)},${Math.round(box.bottom)} in ${innerWidth}x${innerHeight})`)
    for (let parent = element.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflow === "visible") continue
      const clip = parent.getBoundingClientRect()
      if (box.top < clip.top - 1 || box.bottom > clip.bottom + 1 || box.left < clip.left - 1 || box.right > clip.right + 1)
        problems.push(`${name} is cut off by ${parent.tagName.toLowerCase()}${parent.className ? "." + String(parent.className).split(" ")[0] : ""}`)
    }
    if (truncatable && (element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1))
      problems.push(`${name} is cut short`)
    const points = [[0.5, 0.5], [0.15, 0.2], [0.85, 0.2], [0.15, 0.8], [0.85, 0.8]] as const
    for (const [x, y] of points) {
      const px = box.left + box.width * x
      const py = box.top + box.height * y
      if (px < 0 || py < 0 || px >= innerWidth || py >= innerHeight) continue
      const top = document.elementFromPoint(px, py)
      if (!top || !(element === top || element.contains(top))) {
        problems.push(`${name} is covered by ${top?.tagName.toLowerCase() ?? "nothing"}`)
        break
      }
    }
  }

  const summary = [...bar.querySelectorAll("p")].find(visible)
  if (allow.disabled) return problems
  if (!summary || !read(summary)) problems.push("Allow can be pressed but the bar has no summary line")
  else whole(summary, `The summary "${read(summary)}"`, true)
  whole(allow, "Allow")
  whole(deny, "Don't allow")
  if (step === "focus" && document.activeElement !== allow) problems.push("Allow did not take keyboard focus")
  return problems
}
