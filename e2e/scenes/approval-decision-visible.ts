// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "playwright"
import { approvalBarPinned, approvalCustomEndLine, approvalEndOfDay, approvalLabels, approvalSummaryLine } from "../../reference-implementation/vendor/display/src/identity/approval-words.ts"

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

type Measured = { problems: string[]; bodyDuration: string; pickedDay: string; summary: string; allowEnabled: boolean; barState: string; regionHeight: number; viewportHeight: number }
type DecisionChecks = { checkPinRule?: boolean; requireAllowEnabled?: boolean }
type RestoreState = {
  scrollX: number
  scrollY: number
  active: HTMLElement | null
  elements: Array<{ element: Element; left: number; top: number }>
}
type RestoreWindow = Window & { __approvalDecisionRestore?: RestoreState }

/**
 * The decision bar's rules, checked in every window above, at the top and the bottom of the longest
 * review, and with keyboard focus on Allow:
 *  - a bar pinned to the window (a fixed or sticky box, or the grammar's decision bar) has its summary line
 *    and both buttons whole and in the window together, at every scroll end and on focus;
 *  - a bar in the page flow ("flow": no pin) has its summary and focused Allow whole in the same viewport,
 *    and both buttons can be reached by scrolling;
 *  - the duration the bar shows is the one "For how long" says, and a duration is shown at all;
 *  - a picker marked actionable has a known duration before Allow is enabled;
 *  - no error alert sits inside the bar, and a visible page error is whole once scrolled to.
 * The case it exists to catch is a summary that is cut off, sampled as occluded or wrong next to an Allow button that
 * can be pressed. Five hit samples check for pointer occlusion; they do not prove that every pixel is clear.
 * The sweep restores the page's viewport, scroll positions and focus.
 */
export async function decisionVisibleProblems(page: Page, { checkPinRule = true, requireAllowEnabled = false }: DecisionChecks = {}): Promise<string[]> {
  const original = page.viewportSize()
  if (!original) return ["The page has no viewport to test"]
  const problems: string[] = []
  const cdp = await page.context().newCDPSession(page)
  await page.evaluate(() => {
    const scrollWindow = window as RestoreWindow
    scrollWindow.__approvalDecisionRestore = {
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      active: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      elements: [...document.querySelectorAll("*")].map(element => ({ element, left: element.scrollLeft, top: element.scrollTop })),
    }
  })
  const args = (step: Step) => ({ allow: approvalLabels.allow, deny: approvalLabels.deny, duration: approvalLabels.duration, customEnd: approvalCustomEndLine, step })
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
        const expectedState = approvalBarPinned(found.regionHeight, found.viewportHeight) ? "pinned" : "flow"
        if (checkPinRule && found.barState !== "missing" && found.barState !== expectedState)
          problems.push(`${label}: the bar is ${found.barState}, but the shared one-third rule says ${expectedState}`)
        // The picker's foot grows by the date field while a day is picked, so there only the one-third rule holds.
        if (checkPinRule && "state" in view && found.barState !== view.state && !(found.pickedDay && found.bodyDuration === approvalCustomEndLine))
          problems.push(`${label}: the bar is ${found.barState}, expected ${view.state}`)
        if (!found.allowEnabled) {
          if (requireAllowEnabled && found.barState !== "missing") problems.push(`${label}: Allow is disabled after selecting a data source`)
          continue
        }
        // A picked day: the line under "Pick a date" does not repeat the date the field holds, so the bar must name that day.
        const pickedDay = found.bodyDuration === approvalCustomEndLine && found.pickedDay
          ? [false, true].map(inUtc => approvalSummaryLine(1, approvalEndOfDay(found.pickedDay, inUtc)).slice("1 data source".length).replace(/\s+/gu, " "))
              .find(words => found.summary.replace(/\s+/gu, " ").endsWith(words))
          : undefined
        const wanted = pickedDay ?? approvalSummaryLine(1, found.bodyDuration).slice("1 data source".length)
        if (!found.bodyDuration) problems.push(`${label}: "${approvalLabels.duration}" has no duration sentence`)
        else if (requireAllowEnabled && !wanted) problems.push(`${label}: Allow is enabled before the duration is known`)
        else if (wanted && !found.summary.replace(/\s+/gu, " ").endsWith(wanted.replace(/\s+/gu, " "))) {
          problems.push(found.summary.includes(" · ")
            ? `${label}: The bar says "${found.summary}" but "${approvalLabels.duration}" says "${found.bodyDuration}"`
            : `${label}: The bar shows no duration; "${approvalLabels.duration}" says "${found.bodyDuration}"`)
        }
      }
    }
  } finally {
    await page.setViewportSize(original)
    await cdp.send("Emulation.setSafeAreaInsetsOverride" as never, { insets: { top: 0, left: 0, bottom: 0, right: 0 } } as never)
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await page.evaluate(() => {
      const scrollWindow = window as RestoreWindow
      const saved = scrollWindow.__approvalDecisionRestore
      if (!saved) return
      saved.active?.focus({ preventScroll: true })
      for (const entry of saved.elements) {
        entry.element.scrollLeft = entry.left
        entry.element.scrollTop = entry.top
      }
      window.scrollTo(saved.scrollX, saved.scrollY)
      delete scrollWindow.__approvalDecisionRestore
    })
    await cdp.detach()
  }
  return problems
}

/** Runs inside the page, where nothing of this module exists: every word it needs comes in its argument. */
async function measure({ allow: allowLabel, deny: denyLabel, duration: durationLabel, customEnd, step }: { allow: string; deny: string; duration: string; customEnd: string; step: "top" | "bottom" | "focus" }): Promise<Measured> {
  const read = (element: Element) => element.textContent?.trim() ?? ""
  const visible = (element: Element) => element.getClientRects().length > 0
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  const none = { bodyDuration: "", pickedDay: "", summary: "", allowEnabled: false, barState: "missing", regionHeight: 0, viewportHeight: innerHeight }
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
  const pinnedBox = (element: Element) => {
    if (["fixed", "sticky"].includes(getComputedStyle(element).position) || element.matches(".rr-g-page__submit[data-sticky]")) return true
    // The hosted desktop picker pins by placing its controls after a separate scroller in the form grid.
    const scroller = element.previousElementSibling
    const form = element.parentElement
    return element.matches(".hosted-ui-decision-actions") &&
      !!form?.matches("[data-hosted-mcp-picker-form]") && getComputedStyle(form).display === "grid" &&
      !!scroller?.matches(".hosted-ui-picker-scroll") && ["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)
  }
  const pinOf = () => {
    for (let parent: Element | null = allow; parent; parent = parent.parentElement) if (pinnedBox(parent)) return parent
    return null
  }
  const bar = allow.closest(".rr-g-page__submit, [data-bar], [data-approval-bar]") ?? pinOf()
  if (!bar) return { ...none, problems: ["Allow is not in a decision bar"] }
  await settle(bar)
  const pin = pinOf()
  const regionHeight = bar.getBoundingClientRect().height
  const barState = pin ? "pinned" : "flow"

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
        problems.push(`${name} is occluded at one of five sampled points by ${top?.tagName.toLowerCase() ?? "nothing"}`)
        break
      }
    }
  }

  // The console's picker marks its sentence, which holds the length's own control; the other bars have a line of text.
  const summary = [...bar.querySelectorAll("[data-approval-summary]")].find(visible) ??
    [...bar.querySelectorAll("p")].find(element => visible(element) && element.getAttribute("role") !== "alert")
  let summaryText = summary ? read(summary) : ""
  const section = [...document.querySelectorAll("h2")].find(element => read(element) === durationLabel)?.parentElement
  const bodyParagraphs = section ? [...section.querySelectorAll("p")].filter(element => visible(element) && element.getAttribute("role") !== "alert") : []
  let bodyDuration = bodyParagraphs.length ? read(bodyParagraphs[bodyParagraphs.length - 1]!) : ""
  let pickedDay = section?.querySelector<HTMLInputElement>('input[type="date"]')?.value ?? ""
  let dateNarrow = false
  // The console's picker says the length once, in the foot's sentence ("N data sources until [date]"), and its
  // list of lengths is inside that sentence: read the words drawn, not the list's options.
  if (bar.matches("[data-picker-foot]") && summary) {
    const drawn = summary.querySelector("[data-approval-duration-drawn]")
    const date = summary.querySelector<HTMLInputElement>('input[type="date"]')
    const shown = date ? `until the end of ${read(date.nextElementSibling ?? date)}` : drawn ? `until ${read(drawn)}` : ""
    pickedDay = date?.value ?? ""
    // The day's words are drawn over the field by its frame: a narrower field has its calendar button under them.
    const box = date?.parentElement
    if (date && box && Math.abs(box.getBoundingClientRect().right - date.getBoundingClientRect().right) > 1) dateNarrow = true
    bodyDuration = date ? customEnd : shown ? `${shown.replace(/^u/u, "U")}.` : ""
    summaryText = `${read(summary.querySelector("b") ?? summary)} · ${shown}`
  }

  if (dateNarrow) problems.push("The end date's field is narrower than its frame, so its calendar button is covered")

  // An error belongs to the page, never to the bar; check it wherever the page renders it.
  for (const alert of [...document.querySelectorAll('[role="alert"]')].filter(visible)) {
    if (bar.contains(alert)) problems.push(`The error "${read(alert)}" is inside the decision bar`)
    else if (step === "top") {
      // The page moves focus to its error, which scrolls it into view; the error must then be whole.
      alert.scrollIntoView({ block: "center" })
      await frame()
      whole(alert, `The error "${read(alert)}"`, true)
    }
  }

  const allowEnabled = !allow.disabled
  if (!allowEnabled) return { problems, bodyDuration, pickedDay, summary: summaryText, allowEnabled, barState, regionHeight, viewportHeight: innerHeight }
  if (!summary || !summaryText) problems.push("Allow can be pressed but the bar has no summary line")
  if (isPinned) {
    // Pinned: everything is in the window at once, wherever the page is scrolled.
    if (summary && summaryText) whole(summary, `The summary "${summaryText}"`, true)
    whole(allow, "Allow")
    whole(deny, "Don't allow")
  } else {
    // In the page flow, focus Allow after scrolling to it. The summary and focused button must share a viewport.
    allow.scrollIntoView({ block: "nearest" })
    allow.focus()
    await frame()
    if (summary && summaryText) whole(summary, `The summary "${summaryText}"`, true)
    whole(allow, "Allow")
    if (step === "bottom") {
      deny.scrollIntoView({ block: "nearest" })
      await frame()
      whole(deny, "Don't allow")
    }
  }
  if (step === "focus" && document.activeElement !== allow) problems.push("Allow did not take keyboard focus")
  if (!isPinned && summary) {
    // The foot's order puts the person's tick, what the app can keep, and the reason while Allow is off, between the summary and Allow. They
    // are the bar's own parts, not air: only the space around them counts against "beside the button".
    const ownParts = [...bar.querySelectorAll('[data-approval-foot="confirmation"], [data-approval-foot="keeps"], [data-approval-foot="reason"]')]
      .filter(visible)
      .reduce((total, part) => total + part.getBoundingClientRect().height, 0)
    const gap = allow.getBoundingClientRect().top - summary.getBoundingClientRect().bottom - ownParts
    if (gap > 24) problems.push(`The summary is ${Math.round(gap)}px above Allow; keep the term beside the button`)
  }
  return { problems, bodyDuration, pickedDay, summary: summaryText, allowEnabled, barState, regionHeight, viewportHeight: innerHeight }
}
