// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "playwright"
import { APPROVAL_FOOT_ORDER, APPROVAL_SECTION_ORDER, approvalCopies, approvalDurationChoiceLabels, approvalLabels } from "../../reference-implementation/vendor/display/src/identity/approval-words.ts"
import { approvalSourceCount, approvalSourceWords } from "../../reference-implementation/vendor/display/src/identity/approval-sources.ts"
import type { ScenePage } from "./scene-types.ts"

/**
 * The tallest the pinned decision region may be (summary line, the tick, the reason, both buttons and what sits under
 * them), in px: a third of the shortest window the bar must stay pinned in (390x420).
 */
export const PINNED_REGION_MAX = 140

export async function approvalOrderProblems(page: Page, expected: NonNullable<ScenePage["approvalOrder"]>) {
  const problems = expected.mode === "console-picker" ? await consolePickerLayoutProblems(page, expected) : await approvalOrderLayoutProblems(page, expected)
  if (expected.parity) problems.push(...await sourceParityProblems(page, expected.parity, expected.mode === "console-picker"))
  if (expected.reviewAccounts) problems.push(...await reviewedAccountProblems(page, expected.reviewAccounts))
  return problems
}

/**
 * The console's picker: who is asking, then the list, then what happens afterwards, in the markup and on a narrow
 * window; on a wide one the list stands beside the other two. Don't allow and Allow are one pair on one row in a foot
 * that stays in the window, no taller than a third of the shortest phone, and covers neither the head nor a first row.
 */
async function consolePickerLayoutProblems(page: Page, expected: NonNullable<ScenePage["approvalOrder"]>) {
  return page.evaluate(({ sources, requireAllowEnabled, labels, pinnedMax }) => {
    const visible = (element: Element) => element.getClientRects().length > 0
    const read = (element: Element) => element.textContent?.trim() ?? ""
    const problems: string[] = []
    const rows = [...document.querySelectorAll("[data-account-head]")].filter(visible)
    const identity = document.querySelector("[data-approval-identity]")
    const list = document.querySelector("[data-approval-sources]")
    const after = document.querySelector("[data-approval-after]")
    const foot = document.querySelector("[data-picker-foot]")
    const buttons = [...document.querySelectorAll("button")].filter(visible)
    const allow = buttons.find(element => read(element) === labels.allow)
    const deny = buttons.find(element => read(element) === labels.deny)
    if (rows.length !== sources) problems.push(`Expected ${sources} source rows, found ${rows.length}`)
    if (!identity || !list || !after || !foot || !allow || !deny) return [...problems, "Missing who is asking, the list, what happens afterwards, the foot or a decision button"]
    const follows = (first: Element, second: Element) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING)
    if (!follows(identity, list) || !follows(list, after)) problems.push("Read who is asking, then the list, then what happens afterwards")
    const who = identity.getBoundingClientRect()
    const choice = list.getBoundingClientRect()
    const later = after.getBoundingClientRect()
    if (innerWidth >= 960) {
      if (who.right > choice.left || later.right > choice.left) problems.push("Put who is asking and what happens afterwards beside the list")
    } else if (who.bottom > choice.top + 1 || choice.bottom > later.top + 1) {
      problems.push("Stack who is asking, the list and what happens afterwards")
    }
    const allowBox = allow.getBoundingClientRect()
    const denyBox = deny.getBoundingClientRect()
    if (innerWidth >= 288) {
      if (Math.abs(allowBox.top - denyBox.top) > 1) problems.push("Put Don't allow and Allow on one row")
      else if (denyBox.right > allowBox.left + 1) problems.push("Put Don't allow before Allow")
    }
    if (requireAllowEnabled && allow.disabled) problems.push("Allow is off after selecting a data source")
    const box = foot.getBoundingClientRect()
    const fits = Math.round(box.height) * 3 <= innerHeight
    if (fits !== (getComputedStyle(foot).position === "sticky")) problems.push("Keep the foot in view only while it takes at most a third of the window")
    if (fits) {
      if (box.top < 0 || box.bottom > innerHeight + 1) problems.push("The foot is not inside the window")
      if (box.height > pinnedMax && innerHeight <= pinnedMax * 3) problems.push(`Keep the foot to ${pinnedMax}px; it is ${Math.round(box.height)}px`)
      for (const fact of [identity.querySelector("h1"), rows[0]]) {
        if (fact && fact.getBoundingClientRect().bottom > box.top && fact.getBoundingClientRect().top < box.bottom) problems.push(`The foot covers "${read(fact)}"`)
      }
    }
    const inside = (element: Element) => foot.contains(element)
    if (!inside(allow) || !inside(deny)) problems.push("Allow and Don't allow are outside the foot")
    return problems
  }, { sources: expected.sources, requireAllowEnabled: expected.requireAllowEnabled ?? false, labels: approvalLabels, pinnedMax: PINNED_REGION_MAX })
}

/**
 * What both approval pages must show for the same offered sources: numeric order, a count on every row and a search
 * box that narrows the list; the server's page also names the service once, over its accounts. Reads words from the
 * shared modules, never its own copies.
 */
async function sourceParityProblems(page: Page, parity: NonNullable<NonNullable<ScenePage["approvalOrder"]>["parity"]>, console_: boolean) {
  const problems = await page.evaluate(({ prefix, find, countPattern, headText }) => {
    const visible = (element: Element) => element.getClientRects().length > 0
    const rows = [...document.querySelectorAll("[data-account-head], [data-hosted-mcp-source] > summary")].filter(visible)
    const found: string[] = []
    // The name sits in its own element; the row's whole text also holds the count that follows it ("Library 1" then "0 of 5").
    const nameOf = (row: Element) => [...row.querySelectorAll("*")]
      .filter(element => element.children.length === 0)
      .map(element => new RegExp(`^${prefix} (\\d+)$`).exec((element.textContent ?? "").trim())?.[1])
      .find(Boolean)
    const names = rows.map(nameOf)
    const numbers = names.map(Number)
    if (names.some(name => name === undefined)) found.push(`A source row does not name "${prefix} N"`)
    else if (numbers.some((number, index) => number !== index + 1)) found.push(`Sources are not in numeric order: ${numbers.join(", ")}`)
    const noCount = rows.filter(row => !new RegExp(countPattern).test((headText ? row.closest("section, details") ?? row : row).textContent ?? ""))
    if (noCount.length) found.push(`${noCount.length} source rows show no count of types`)
    const heads = [...document.querySelectorAll("*")].filter(element => visible(element) && element.children.length === 0 && (element.textContent ?? "").trim() === headText)
    if (headText && heads.length !== 1) found.push(`Expected one service head reading "${headText}", found ${heads.length}`)
    const search = [...document.querySelectorAll('input[type="search"]')].filter(visible)
    if (search.length !== 1) found.push(`Expected one search box, found ${search.length}`)
    else if (search[0]!.getAttribute("placeholder") !== find) found.push(`The search box says "${search[0]!.getAttribute("placeholder")}", not "${find}"`)
    return found
  }, {
    prefix: parity.accountPrefix,
    find: approvalSourceWords.find,
    countPattern: console_ ? "\\d+ types?" : "\\d+ of \\d+ types? of data",
    headText: console_ ? "" : approvalSourceCount(parity.sources),
  })
  if (problems.length) return problems
  // Typing one account's name leaves exactly that account showing; clearing the search brings everything back.
  const box = page.locator('input[type="search"]:visible')
  const rowsLeft = () => page.locator("[data-account-head]:visible, [data-hosted-mcp-source]:visible").count()
  await box.fill(`${parity.accountPrefix} ${parity.sources}`)
  const narrowed = await rowsLeft()
  await box.fill("")
  const restored = await rowsLeft()
  return [
    ...(narrowed === 1 ? [] : [`Searching "${parity.accountPrefix} ${parity.sources}" should leave 1 source, left ${narrowed}`]),
    ...(restored === parity.sources ? [] : [`Clearing the search should bring back ${parity.sources} sources, brought back ${restored}`]),
  ]
}

async function reviewedAccountProblems(page: Page, accounts: readonly string[]) {
  return page.evaluate(({ accounts, count }) => {
    const problems: string[] = []
    const names = [...document.querySelectorAll("[data-approval-reviewed-source-name]")].map(element => element.textContent?.trim())
    if (names.join("\n") !== accounts.join("\n")) problems.push(`Expected the Data sources names, found ${names.join(", ")}`)

    const summaries = document.querySelectorAll("[data-approval-summary]")
    const summary = summaries[0]
    const duplicate = [...document.querySelectorAll("main p")].some(paragraph =>
      !paragraph.closest("[data-approval-summary]") && paragraph.getClientRects().length > 0
      && paragraph.textContent?.trim().split(" · ")[0] === count)
    if (summaries.length !== 1 || summary?.textContent?.trim().split(" · ")[0] !== count || duplicate) {
      problems.push(`Show "${count}" once, in the decision bar`)
    }

    return problems
  }, { accounts, count: approvalSourceCount(accounts.length) })
}

async function approvalOrderLayoutProblems(page: Page, expected: NonNullable<ScenePage["approvalOrder"]>) {
  const appMarker = "\0"
  const keepTemplate = approvalCopies(appMarker)
  const appPosition = keepTemplate.indexOf(appMarker)
  return page.evaluate(({ expected, foot, labels, lengths, order, keepPrefix, keepSuffix, pinnedMax }) => {
    const visible = (element: Element) => element.getClientRects().length > 0
    const read = (element: Element) => element.textContent?.trim() ?? ""
    const sources = [...document.querySelectorAll(
      "[data-account-head], .hosted-ui-consent-account-group > .hosted-ui-consent-source:first-child, [data-hosted-mcp-source] > summary",
    )].filter(visible)
    const headings = [...document.querySelectorAll("h2")].filter(visible)
    const section = (name: (typeof order)[number]) => headings.find(element => read(element) === labels[name]) ??
      (name === "read" ? headings.find(element => element.closest("#hosted-mcp-sources")) : undefined)
    const duration = section("duration")
    const keep = [...document.querySelectorAll("p")].find(element => {
      const text = read(element)
      return visible(element) && text.startsWith(keepPrefix) && text.endsWith(keepSuffix) &&
        text.length > keepPrefix.length + keepSuffix.length
    })
    const buttons = [...document.querySelectorAll("button")].filter(visible)
    const allow = buttons.find(element => read(element) === labels.allow)
    const deny = buttons.find(element => read(element) === labels.deny)
    const confirmation = document.querySelector('input[name="confirm_reviewed_decision"]')?.closest("label")
    const problems: string[] = []

    if (expected.mode === "pinned-review") {
      for (const tick of document.querySelectorAll("[data-approval-reviewed-tick]")) {
        const name = tick.parentElement?.querySelector("[data-approval-reviewed-type-name]")
        const box = tick.getBoundingClientRect()
        const text = name?.getBoundingClientRect()
        const center = box.top + box.height / 2
        if (!text || box.right > text.left + 1 || center < text.top || center > text.bottom)
          problems.push(`Put the tick beside "${name?.textContent ?? "the data type"}"`)
      }
    }
    if (sources.length !== expected.sources) problems.push(`Expected ${expected.sources} source rows, found ${sources.length}`)
    if (!duration || !keep || !allow || !deny || !sources[0]) {
      return [...problems, "Missing the duration, keep sentence, source list, or a decision button"]
    }

    const before = (first: Element, second: Element) =>
      Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING)
      && first.getBoundingClientRect().bottom <= second.getBoundingClientRect().top + 1
    // Pinned by position, or by the page grammar's decision bar: a row under the page's own scroller.
    const pinned = (element: Element) =>
      ["fixed", "sticky"].includes(getComputedStyle(element).position) || element.matches(".rr-g-page__submit[data-sticky]")
    const pinnedAncestor = (element: Element) => {
      for (let parent: Element | null = element; parent; parent = parent.parentElement) {
        if (pinned(parent)) return parent
      }
      return null
    }
    const overlays = [...document.querySelectorAll("body *")].filter(element => visible(element) && pinned(element))
    const overlap = (element: Element, overlay: Element) => {
      if (overlay.contains(element)) return false
      const a = element.getBoundingClientRect()
      const b = overlay.getBoundingClientRect()
      const left = Math.max(a.left, b.left, 0)
      const right = Math.min(a.right, b.right, innerWidth)
      const top = Math.max(a.top, b.top, 0)
      const bottom = Math.min(a.bottom, b.bottom, innerHeight)
      if (left >= right || top >= bottom) return false
      const stack = document.elementsFromPoint((left + right) / 2, (top + bottom) / 2)
      const overlayIndex = stack.findIndex(item => overlay.contains(item))
      const elementIndex = stack.findIndex(item => element.contains(item))
      return overlayIndex !== -1 && (elementIndex === -1 || overlayIndex < elementIndex)
    }
    const checkOverlap = (element: Element) => {
      if (overlays.some(overlay => overlap(element, overlay))) {
        problems.push(`A fixed or sticky element is above "${read(element)}" at the sampled center point`)
      }
    }

    for (const [index, name] of order.entries()) {
      const heading = section(name)
      if (!heading) problems.push(`Missing approval section "${labels[name]}"`)
      const previous = index > 0 ? section(order[index - 1]!) : undefined
      if (previous && heading && !before(previous, heading)) problems.push(`Put "${labels[name]}" after "${read(previous)}"`)
    }
    // The foot reads in one order on every approval page: what is shown of it, top to bottom.
    const footPart = (name: (typeof foot)[number]) => name === "actions" ? allow
      : name === "technical" ? document.querySelector('[data-approval-foot="technical"], footer.rr-g-page__foot')
      : document.querySelector(`[data-approval-foot="${name}"]`)
    const shown = foot.flatMap(name => {
      const element = footPart(name)
      return element && visible(element) ? [{ element, name }] : []
    })
    for (const [index, { element, name }] of shown.entries()) {
      const previous = shown[index - 1]
      if (previous && !(previous.element.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        problems.push(`Put the foot's ${name} after its ${previous.name}`)
      }
    }
    // And on the screen, not only in the markup: the bar's parts are stacked in that order, none beginning above the end of
    // the one before it, and Allow and Don't allow are one pair on one row. (Technical details end the scrolling page,
    // so they sit wherever the page is scrolled to.)
    const stacked = shown.filter(({ name }) => name !== "technical")
    for (const [index, { element, name }] of stacked.entries()) {
      const previous = stacked[index - 1]
      if (previous && element.getBoundingClientRect().top < previous.element.getBoundingClientRect().bottom - 1) {
        problems.push(`The foot's ${name} starts above the end of its ${previous.name}`)
      }
    }
    // A window narrower than 18rem stacks the two buttons on purpose.
    if (innerWidth >= 288) {
      const allowBox = allow.getBoundingClientRect()
      const denyBox = deny.getBoundingClientRect()
      if (Math.abs(allowBox.top - denyBox.top) > 1) problems.push("Put Allow and Don't allow on one row")
      else if (allowBox.right > denyBox.left + 1) problems.push("Put Allow before Don't allow")
    }
    if (expected.mode === "picker" || expected.mode === "pinned-review") {
      if (!before(keep, sources[0])) problems.push("Put the duration and keep sentence above the first source")
      // The pin is measured where it really is: the nearest ancestor Allow and Don't allow share that is fixed,
      // sticky or the grammar's decision bar. A pin of any kind gets the same size and contents checks.
      const pin = pinnedAncestor(allow)
      if (!pin || pin !== pinnedAncestor(deny)) problems.push("Keep both picker decision buttons pinned")
      else {
        const box = pin.getBoundingClientRect()
        const inside = (element: Element) => {
          const inner = element.getBoundingClientRect()
          return inner.left >= box.left - 1 && inner.right <= box.right + 1 && inner.top >= box.top - 1 && inner.bottom <= box.bottom + 1
        }
        const summary = [...pin.querySelectorAll("p")].find(element => visible(element) && element.getAttribute("role") !== "alert")
        if (!summary || !read(summary)) problems.push("Put the duration summary inside the pinned bar")
        else if (!inside(summary)) problems.push(`The summary "${read(summary)}" is outside the pinned bar`)
        if (!inside(allow) || !inside(deny)) problems.push("Allow and Don't allow are outside the pinned bar")
        if (box.top < 0 || box.bottom > innerHeight + 1) problems.push("The pinned bar is not inside the window")
        // Measure to the bottom of the viewport, less only the device's explicit safe-area inset.
        const scroller = pin.matches(".rr-g-page__submit[data-sticky]") ? document.querySelector(".rr-g-page__scroll") : null
        const top = Math.min(box.top, scroller ? scroller.getBoundingClientRect().bottom : Infinity)
        const insetProbe = document.createElement("div")
        insetProbe.style.cssText = "position:fixed;visibility:hidden;padding-bottom:env(safe-area-inset-bottom)"
        document.body.append(insetProbe)
        const deviceInset = Number.parseFloat(getComputedStyle(insetProbe).paddingBottom) || 0
        insetProbe.remove()
        const height = Math.round(innerHeight - top - deviceInset)
        if (height > pinnedMax) problems.push(`Keep the pinned region to ${pinnedMax}px; it is ${height}px`)
      }
      if (expected.mode === "picker") {
        // Both pickers offer the same lengths in the same order: the app's page as pressed buttons, the server's as
        // radios. A chosen "Pick a date" may show its day instead of its name.
        const choices = [...document.querySelectorAll('label:has(> input[name="grant_duration"]), button[aria-pressed]')]
          .filter(element => visible(element) && before(duration, element) && before(element, sources[0]!))
        const named = choices.map((element, index) => {
          const chosen = element.getAttribute("aria-pressed") === "true" || Boolean(element.querySelector("input:checked"))
          return index === lengths.length - 1 && chosen ? lengths[index] : read(element)
        })
        if (named.join(" | ") !== lengths.join(" | ")) problems.push(`Offer the lengths ${lengths.join(", ")} in that order; found ${named.join(", ")}`)
      }
      for (const fact of [duration, keep]) {
        const bounds = fact.getBoundingClientRect()
        if (bounds.top < 0 || bounds.bottom > innerHeight) problems.push(`Show "${read(fact)}" on the first screen`)
        checkOverlap(fact)
      }
    } else {
      const facts = [...sources, duration, keep]
      for (const control of [allow, deny, ...(confirmation ? [confirmation] : [])]) {
        if (pinnedAncestor(control)) problems.push(`Put "${read(control)}" in the page flow`)
        if (!facts.every(fact => before(fact, control))) problems.push(`Put all approval facts above "${read(control)}"`)
      }
      for (const fact of facts) checkOverlap(fact)
    }
    return problems
  }, {
    expected,
    foot: APPROVAL_FOOT_ORDER,
    pinnedMax: PINNED_REGION_MAX,
    keepPrefix: keepTemplate.slice(0, appPosition),
    keepSuffix: keepTemplate.slice(appPosition + appMarker.length),
    labels: approvalLabels,
    lengths: Object.values(approvalDurationChoiceLabels),
    order: APPROVAL_SECTION_ORDER,
  })
}
