// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "playwright"
import { approvalLabels } from "../../reference-implementation/vendor/display/src/identity/approval-words.ts"

/**
 * Window sizes the pinned decision bar must survive. `zoom` is browser zoom: a window of 1/zoom the size
 * in CSS pixels, which is what a person at 200% zoom has. Not swept: zoom on an already short window
 * (195x210), where two 44px buttons and a summary leave no room for any page above them, in any design.
 */
const VIEWS = [
  { name: "as shot" },
  { name: "a short phone (390x420)", width: 390, height: 420 },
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
      for (const step of STEPS) {
        const found = await page.evaluate(measure, { allow: approvalLabels.allow, deny: approvalLabels.deny, step })
        for (const problem of found) problems.push(`${view.name} (${width}x${height}), ${step}: ${problem}`)
      }
    }
  } finally {
    await page.setViewportSize(original)
    await page.evaluate(measure, { allow: approvalLabels.allow, deny: approvalLabels.deny, step: "top" })
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  }
  return problems
}

async function measure({ allow: allowLabel, deny: denyLabel, step }: { allow: string; deny: string; step: "top" | "bottom" | "focus" }) {
  const read = (element: Element) => element.textContent?.trim() ?? ""
  const visible = (element: Element) => element.getClientRects().length > 0
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  const buttons = [...document.querySelectorAll("button")].filter(visible)
  const allow = buttons.find(element => read(element) === allowLabel) as HTMLButtonElement | undefined
  const deny = buttons.find(element => read(element) === denyLabel) as HTMLButtonElement | undefined
  if (!allow || !deny) return ["Allow or Don't allow is not drawn"]
  const pinned = (element: Element) =>
    ["fixed", "sticky"].includes(getComputedStyle(element).position) || element.matches(".rr-g-page__submit[data-sticky]")
  let bar: Element | null = null
  for (let parent: Element | null = allow; parent && !bar; parent = parent.parentElement) if (pinned(parent)) bar = parent
  if (!bar) return ["Allow is not in a pinned bar"]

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

  const problems: string[] = []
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
