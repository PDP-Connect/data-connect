// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "playwright"
import { approvalBarPinned, approvalLabels, approvalSummaryLine } from "../../reference-implementation/vendor/display/src/identity/approval-words.ts"

/**
 * Window sizes the decision bar must survive. `zoom` is browser zoom: a window of 1/zoom the size in CSS
 * pixels, which is what a person at 200% zoom has. `inset` is a device's bottom inset (a home indicator).
 */
const VIEWS = [
  { name: "as shot" },
  { name: "a short phone (390x420)", width: 390, height: 420, state: "pinned" },
  { name: "a very short phone (195x210)", width: 195, height: 210, state: "flow" },
  { name: "a narrow phone (320x568)", width: 320, height: 568 },
  { name: "200% zoom", zoom: 2 },
  { name: "a phone with a 34px bottom inset", inset: 34 },
] as const

type Step = "top" | "bottom" | "focus"
const STEPS: readonly Step[] = ["top", "bottom", "focus"]

type Measured = { problems: string[]; bodyDuration: string; summary: string; allowEnabled: boolean; barState: string; regionHeight: number; viewportHeight: number }

/**
 * The decision bar's rules, checked in every window above, at the top and the bottom of the longest
 * review, and with keyboard focus on Allow:
 *  - a bar pinned to the window (a fixed or sticky box, or the grammar's decision bar) has its summary line
 *    and both buttons whole, uncovered and in the window together, at every scroll end and on focus;
 *  - a bar in the page flow ("flow": no pin) has each of them whole and uncovered once scrolled to, and its
 *    summary sits beside Allow;
 *  - the duration the bar shows is the one "For how long" says, and a duration is shown at all;
 *  - no error alert sits inside the bar, and one in the page's state line is whole once scrolled to.
 * The case it exists to catch is a summary that is cut off, covered or wrong next to an Allow button that
 * can be pressed. It leaves the page as it found it.
 */
export async function decisionVisibleProblems(page: Page, checkPinRule = true): Promise<string[]> {
  const original = page.viewportSize()
  if (!original) return ["The page has no viewport to test"]
  const problems: string[] = []
  const cdp = await page.context().newCDPSession(page)
  const args = (step: Step) => ({ allow: approvalLabels.allow, deny: approvalLabels.deny, duration: approvalLabels.duration, step })
  try {
    for (const view of VIEWS) {
      const zoom = "zoom" in view ? view.zoom : 1
      const width = Math.round(("width" in view ? view.width : original.width) / zoom)
      const height = Math.round(("height" in view ? view.height : original.height) / zoom)
      await page.setViewportSize({ width, height })
      const inset = "inset" in view ? view.inset : 0
      await cdp.send("Emulation.setSafeAreaInsetsOverride" as never, { insets: { top: 0, left: 0, bottom: inset, right: 0 } } as never)
      for (const step of STEPS) {
        const found: Measured = await page.evaluate(measure, args(step))
        const label = `${view.name} (${width}x${height}), ${step}`
        for (const problem of found.problems) problems.push(`${label}: ${problem}`)
        if (checkPinRule && "state" in view && found.barState !== (approvalBarPinned(found.regionHeight, found.viewportHeight) ? "pinned" : "flow"))
          problems.push(`${label}: the bar is ${found.barState}, but the shared one-third rule says ${approvalBarPinned(found.regionHeight, found.viewportHeight) ? "pinned" : "flow"}`)
        if (checkPinRule && "state" in view && found.barState !== view.state)
          problems.push(`${label}: the bar is ${found.barState}, expected ${view.state}`)
        if (!found.allowEnabled) continue
        const wanted = approvalSummaryLine(1, found.bodyDuration).slice("1 data source".length)
        if (!found.bodyDuration) problems.push(`${label}: "${approvalLabels.duration}" has no duration sentence`)
        else if (wanted && !found.summary.endsWith(wanted)) {
          problems.push(found.summary.includes(" · ")
            ? `${label}: The bar says "${found.summary}" but "${approvalLabels.duration}" says "${found.bodyDuration}"`
            : `${label}: The bar shows no duration; "${approvalLabels.duration}" says "${found.bodyDuration}"`)
        }
      }
    }
  } finally {
    await page.setViewportSize(original)
    await cdp.send("Emulation.setSafeAreaInsetsOverride" as never, { insets: { top: 0, left: 0, bottom: 0, right: 0 } } as never)
    await cdp.detach()
    await page.evaluate(measure, args("top"))
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  }
  return problems
}

async function measure({ allow: allowLabel, deny: denyLabel, duration: durationLabel, step }: { allow: string; deny: string; duration: string; step: "top" | "bottom" | "focus" }): Promise<Measured> {
  const read = (element: Element) => element.textContent?.trim() ?? ""
  const visible = (element: Element) => element.getClientRects().length > 0
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  const none = { bodyDuration: "", summary: "", allowEnabled: false, barState: "missing", regionHeight: 0, viewportHeight: innerHeight }
  // A resize is answered over a few frames (a resize handler, then an observer): wait until the bar's pin has held still.
  const settle = async (watch: Element | null) => {
    let held = 0
    let last = ""
    for (let tries = 0; tries < 60 && held < 3; tries++) {
      await frame()
      const now = `${watch?.hasAttribute("data-sticky")}:${Math.round(watch?.getBoundingClientRect().height ?? 0)}`
      held = now === last ? held + 1 : 0
      last = now
    }
  }
  const buttons = [...document.querySelectorAll("button")].filter(visible)
  const allow = buttons.find(element => read(element) === allowLabel) as HTMLButtonElement | undefined
  const deny = buttons.find(element => read(element) === denyLabel) as HTMLButtonElement | undefined
  if (!allow || !deny) return { ...none, problems: ["Allow or Don't allow is not drawn"] }
  const pinnedBox = (element: Element) =>
    ["fixed", "sticky"].includes(getComputedStyle(element).position) || element.matches(".rr-g-page__submit[data-sticky]")
  const pinOf = () => {
    for (let parent: Element | null = allow; parent; parent = parent.parentElement) if (pinnedBox(parent)) return parent
    return null
  }
  const bar = allow.closest(".rr-g-page__submit") ?? pinOf()
  if (!bar) return { ...none, problems: ["Allow is not in a decision bar"] }
  await settle(bar)
  const pin = pinOf()
  let below = 0
  for (let parent = bar.parentElement; parent; parent = parent.parentElement)
    below += Number.parseFloat(getComputedStyle(parent).paddingBottom) || 0
  const regionHeight = bar.getBoundingClientRect().height + below
  const barState = bar.getAttribute("data-bar") ?? bar.getAttribute("data-approval-bar") ?? (pin ? "pinned" : "flow")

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
  const isPinned = pin !== null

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

  const summary = [...bar.querySelectorAll("p")].find(element => visible(element) && element.getAttribute("role") !== "alert")
  const section = [...document.querySelectorAll("h2")].find(element => read(element) === durationLabel)?.parentElement
  const bodyParagraphs = section ? [...section.querySelectorAll("p")].filter(element => visible(element) && element.getAttribute("role") !== "alert") : []
  const bodyDuration = bodyParagraphs.length ? read(bodyParagraphs[bodyParagraphs.length - 1]!) : ""

  // An error belongs to the page, never to the bar; one in the page's state line must be whole once scrolled to.
  for (const alert of [...document.querySelectorAll('[role="alert"]')].filter(visible)) {
    if (bar.contains(alert)) problems.push(`The error "${read(alert)}" is inside the decision bar`)
    else if (step === "top" && alert.closest(".rr-g-page__state")) {
      // The page moves focus to its error, which scrolls it into view; the error must then be whole and uncovered.
      alert.scrollIntoView({ block: "center" })
      await frame()
      whole(alert, `The error "${read(alert)}"`)
    }
  }

  const allowEnabled = !allow.disabled
  if (!allowEnabled) return { problems, bodyDuration, summary: summary ? read(summary) : "", allowEnabled, barState, regionHeight, viewportHeight: innerHeight }
  if (!summary || !read(summary)) problems.push("Allow can be pressed but the bar has no summary line")
  if (isPinned) {
    // Pinned: everything is in the window at once, wherever the page is scrolled.
    if (summary && read(summary)) whole(summary, `The summary "${read(summary)}"`, true)
    whole(allow, "Allow")
    whole(deny, "Don't allow")
  } else if (step === "bottom") {
    // In the page flow: each part is reachable by scrolling.
    for (const [element, name, truncatable] of [[summary, `The summary "${summary ? read(summary) : ""}"`, true], [allow, "Allow", false], [deny, "Don't allow", false]] as const) {
      if (!element) continue
      element.scrollIntoView({ block: "nearest" })
      await frame()
      whole(element, name, truncatable)
    }
  } else if (step === "focus") {
    whole(allow, "Allow")
  }
  if (step === "focus" && document.activeElement !== allow) problems.push("Allow did not take keyboard focus")
  if (!isPinned && summary) {
    const gap = allow.getBoundingClientRect().top - summary.getBoundingClientRect().bottom
    if (gap > 24) problems.push(`The summary is ${Math.round(gap)}px above Allow; keep the term beside the button`)
  }
  return { problems, bodyDuration, summary: summary ? read(summary) : "", allowEnabled, barState, regionHeight, viewportHeight: innerHeight }
}
