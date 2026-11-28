// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `see`: what a person can see on the screen right now, as text.
 *
 * 1. The text that is rendered and visible in the current view, in document (reading)
 *    order, one line per block, headings marked with `#`. A control appears in the
 *    flow as `[n] name`.
 * 2. The controls in view, numbered: role, visible name, state; for fields the label
 *    and current value (a password shows as dots, as on screen).
 * 3. One line: whether the page continues below or above.
 *
 * Visible means: the element passes `checkVisibility` (display, visibility, opacity),
 * is larger than 1x1 px (so screen-reader-only text is out), and its box meets the
 * viewport after clipping by every scrolling or clipping ancestor. Text that only
 * assistive technology gets (aria-label, title) is used only when a control has no
 * visible name, and then marked `(no visible label)`: that is itself a finding.
 * No ids, class names or test ids are read into the output.
 *
 * The numbered elements are kept on `window` so `act` can find them again; numbers
 * hold until the page changes.
 */

import type { Page } from "playwright"

export interface SeeControl {
  readonly n: number
  readonly role: string
  readonly name: string
  readonly state: readonly string[]
  readonly value?: string
}

export interface SeeResult {
  readonly url: string
  readonly title: string
  readonly lines: readonly string[]
  readonly controls: readonly SeeControl[]
  readonly scroll: { readonly above: number; readonly below: number }
  /** A dialog drawn by the page (`dialog[open]`, role dialog) is in view: its name or "(no name)". */
  readonly modal?: string
  /** A browser dialog (alert, confirm) waiting for an answer, if any. */
  readonly dialog?: { readonly kind: string; readonly message: string }
}

/** Runs in the page. Self-contained: no closure over Node values. */
function readScreen() {
  const vw = window.innerWidth
  const vh = window.innerHeight
  type Box = { top: number; left: number; bottom: number; right: number }
  const clipCache = new Map<Element, Box>()
  const viewport: Box = { bottom: vh, left: 0, right: vw, top: 0 }

  /** The visible area an element's content can show in: the viewport cut by clipping ancestors. */
  function clipOf(el: Element | null): Box {
    if (!el || el === document.documentElement) return viewport
    const cached = clipCache.get(el)
    if (cached) return cached
    const parent = clipOf(el.parentElement)
    const style = getComputedStyle(el)
    let box = parent
    if (style.overflowX !== "visible" || style.overflowY !== "visible" || style.clipPath !== "none") {
      const r = el.getBoundingClientRect()
      box = {
        bottom: Math.min(parent.bottom, r.bottom),
        left: Math.max(parent.left, r.left),
        right: Math.min(parent.right, r.right),
        top: Math.max(parent.top, r.top),
      }
    }
    clipCache.set(el, box)
    return box
  }

  function meets(rect: DOMRect, clip: Box): boolean {
    if (rect.width <= 1 || rect.height <= 1) return false
    const top = Math.max(rect.top, clip.top)
    const bottom = Math.min(rect.bottom, clip.bottom)
    const left = Math.max(rect.left, clip.left)
    const right = Math.min(rect.right, clip.right)
    return bottom - top >= 4 && right - left >= 2
  }

  const visibleElement = (el: Element) =>
    (el as HTMLElement).checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true } as never) ?? true

  const CONTROL =
    'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"], [role="combobox"], [role="textbox"], [role="slider"], [contenteditable="true"]'

  function roleOf(el: Element): string {
    const explicit = el.getAttribute("role")
    if (explicit) return explicit
    const tag = el.tagName.toLowerCase()
    if (tag === "a") return "link"
    if (tag === "button" || tag === "summary") return "button"
    if (tag === "select") return (el as HTMLSelectElement).multiple ? "listbox" : "combobox"
    if (tag === "textarea") return "textbox"
    if (tag === "input") {
      const type = (el as HTMLInputElement).type
      if (type === "checkbox") return "checkbox"
      if (type === "radio") return "radio"
      if (type === "range") return "slider"
      if (type === "number") return "spinbutton"
      if (type === "search") return "searchbox"
      if (["button", "submit", "reset", "image"].includes(type)) return "button"
      return "textbox"
    }
    return "generic"
  }

  const squash = (text: string) => text.replace(/\s+/g, " ").trim()
  const isField = (el: Element) => /^(input|select|textarea)$/i.test(el.tagName) || el.getAttribute("contenteditable") === "true"

  /** Text of the elements `aria-labelledby` names, only those a person can see. */
  function visibleLabelledBy(el: Element): string {
    const ids = el.getAttribute("aria-labelledby")
    if (!ids) return ""
    return squash(
      ids
        .split(/\s+/)
        .map(id => document.getElementById(id))
        .filter((label): label is HTMLElement => !!label && visibleElement(label) && label.getBoundingClientRect().width > 1)
        .map(label => label.innerText)
        .join(" ")
    )
  }

  function hiddenName(el: Element): string {
    const labelledBy = el.getAttribute("aria-labelledby")
    const fromIds = labelledBy
      ? squash(labelledBy.split(/\s+/).map(id => document.getElementById(id)?.textContent ?? "").join(" "))
      : ""
    const img = el.querySelector("img[alt]")?.getAttribute("alt") ?? ""
    return squash(el.getAttribute("aria-label") || fromIds || el.getAttribute("title") || img || "")
  }

  function nameOf(el: Element): string {
    if (isField(el)) {
      const labels = (el as HTMLInputElement).labels
      const label = labels?.length ? squash([...labels].map(l => (l as HTMLElement).innerText).join(" ")) : ""
      if (label) return label
      const labelledBy = visibleLabelledBy(el)
      if (labelledBy) return labelledBy
      const placeholder = (el as HTMLInputElement).placeholder
      if (placeholder && !(el as HTMLInputElement).value) return squash(placeholder)
      const hidden = hiddenName(el)
      return hidden ? `${hidden} (no visible label)` : "(no visible label)"
    }
    const type = (el as HTMLInputElement).type
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(type)) return squash((el as HTMLInputElement).value)
    const text = squash((el as HTMLElement).innerText ?? "") || visibleLabelledBy(el)
    if (text) return text
    const hidden = hiddenName(el)
    return hidden ? `${hidden} (no visible label)` : "(no visible label)"
  }

  function stateOf(el: Element): string[] {
    const state: string[] = []
    if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") state.push("disabled")
    const role = roleOf(el)
    if (role === "checkbox" || role === "radio" || role === "switch") {
      const checked = (el as HTMLInputElement).checked ?? el.getAttribute("aria-checked") === "true"
      state.push(checked || el.getAttribute("aria-checked") === "true" ? "checked" : "not checked")
    }
    if (el.tagName === "SUMMARY") state.push((el.parentElement as HTMLDetailsElement | null)?.open ? "expanded" : "collapsed")
    else if (el.hasAttribute("aria-expanded")) state.push(el.getAttribute("aria-expanded") === "true" ? "expanded" : "collapsed")
    if (el.getAttribute("aria-current") && el.getAttribute("aria-current") !== "false") state.push("current")
    if (el.getAttribute("aria-selected") === "true") state.push("selected")
    if ((el as HTMLInputElement).required) state.push("required")
    if ((el as HTMLInputElement).readOnly) state.push("read-only")
    return state
  }

  function valueOf(el: Element): string | undefined {
    if (el.tagName === "SELECT") return squash((el as HTMLSelectElement).selectedOptions[0]?.innerText ?? "")
    if (el.tagName === "INPUT") {
      const input = el as HTMLInputElement
      if (["checkbox", "radio", "button", "submit", "reset", "image", "range"].includes(input.type)) return undefined
      return input.type === "password" ? "•".repeat(input.value.length) : input.value
    }
    if (el.tagName === "TEXTAREA") return (el as HTMLTextAreaElement).value
    if (el.getAttribute("contenteditable") === "true") return squash((el as HTMLElement).innerText)
    return undefined
  }

  const controls: { n: number; role: string; name: string; state: string[]; value?: string }[] = []
  const handles: Element[] = []
  const out: string[] = []
  let line = ""
  const flush = () => {
    const text = line.replace(/[ \t]+/g, " ").replace(/^(\s*\|\s*)+|(\s*\|\s*)+$/g, "").replace(/(\s*\|\s*){2,}/g, " | ").trim()
    if (text) out.push(text)
    line = ""
  }
  const BLOCK = /^(block|flex|grid|list-item|table|table-row|table-caption|flow-root)$/

  /** `inRow`: inside a table row, cells stay on one line, separated by " | ". */
  function walk(node: Node, inheritedVisible: boolean, inRow = false) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!inheritedVisible) return
      const text = node.textContent?.replace(/\s+/g, " ") ?? ""
      if (!text.trim()) {
        if (text && line && !line.endsWith(" ")) line += " "
        return
      }
      const range = document.createRange()
      range.selectNodeContents(node)
      const clip = clipOf(node.parentElement)
      if ([...range.getClientRects()].some(rect => meets(rect, clip))) line += text
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as Element
    const tag = el.tagName.toLowerCase()
    if (["script", "style", "noscript", "template", "head", "svg", "img", "picture", "video", "canvas", "iframe"].includes(tag)) return
    if (!visibleElement(el)) return
    const display = getComputedStyle(el).display
    if (display === "contents") {
      for (const child of el.childNodes) walk(child, inheritedVisible, inRow)
      return
    }
    const block = (BLOCK.test(display) && (!inRow || display === "table-row")) || tag === "br"
    if (tag === "br") {
      flush()
      return
    }
    if (el.matches(CONTROL) && !(tag === "a" && el.closest("button"))) {
      const rect = el.getBoundingClientRect()
      if (!meets(rect, clipOf(el.parentElement))) return
      const n = controls.length + 1
      const name = nameOf(el)
      const value = valueOf(el)
      controls.push({ n, name, role: roleOf(el), state: stateOf(el), ...(value === undefined ? {} : { value }) })
      handles.push(el)
      if (block) flush()
      line += isField(el) ? ` [${n}] ` : ` [${n}] ${name} `
      if (block) flush()
      return
    }
    const heading = /^h[1-6]$/.test(tag) ? Number(tag[1]) : el.getAttribute("role") === "heading" ? Number(el.getAttribute("aria-level") ?? 2) : 0
    if (block || heading) flush()
    if (display === "table-cell" && line.trim()) line += " | "
    const start = out.length
    for (const child of el.childNodes) walk(child, inheritedVisible, inRow || display === "table-row")
    if (heading) {
      flush()
      for (let i = start; i < out.length; i++) out[i] = `${"#".repeat(heading)} ${out[i]}`
    }
    if (block || heading) flush()
  }
  // A dialog drawn over the page takes the person's attention and the page behind it cannot be
  // used: read only the dialog.
  const modalEl = [...document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]')].find(
    el => visibleElement(el) && meets(el.getBoundingClientRect(), viewport)
  )
  walk(modalEl ?? document.body, true)
  flush()

  // Scroll: the page scrolls in the document or in one large inner scroller (the app shell's main area).
  const scrollers = [document.scrollingElement as Element, ...document.querySelectorAll("*")].filter(el => {
    if (!el) return false
    if (el !== document.scrollingElement) {
      const style = getComputedStyle(el)
      if (!/(auto|scroll)/.test(style.overflowY)) return false
      const r = el.getBoundingClientRect()
      if (r.height < vh * 0.4 || r.width < vw * 0.6) return false
    }
    return el.scrollHeight > el.clientHeight + 4
  })
  let above = 0
  let below = 0
  for (const el of scrollers) {
    const height = el === document.scrollingElement ? vh : el.clientHeight
    above = Math.max(above, el.scrollTop / height)
    below = Math.max(below, (el.scrollHeight - el.scrollTop - el.clientHeight) / height)
  }
  ;(window as unknown as { __hands: Element[] }).__hands = handles
  const modal = modalEl
    ? squash((modalEl.querySelector("h1, h2, h3, [role=heading]") as HTMLElement | null)?.innerText ?? "") || hiddenName(modalEl) || "(no name)"
    : undefined
  return { controls, lines: out, ...(modal ? { modal } : {}), scroll: { above: Math.round(above * 10) / 10, below: Math.round(below * 10) / 10 }, title: document.title }
}

export async function see(page: Page): Promise<SeeResult> {
  // tsx names inner functions with a `__name` helper the page does not have (as in shoot.ts).
  await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
  const screen = await page.evaluate(readScreen)
  return { ...screen, url: page.url() }
}

/** The plain-text form an agent reads. */
export function formatSee(result: SeeResult, base?: string): string {
  const url = base && result.url.startsWith(base) ? result.url.slice(base.length) || "/" : result.url
  const parts = [`page ${url}`]
  if (result.dialog) {
    parts.push(`A ${result.dialog.kind} dialog is open: "${result.dialog.message}"`, "[1] OK", ...(result.dialog.kind === "alert" ? [] : ["[2] Cancel"]))
    return parts.join("\n")
  }
  if (result.modal) parts.push(`A dialog is open over the page: "${result.modal}"`)
  parts.push("", ...result.lines, "", "controls")
  for (const control of result.controls) {
    const state = control.state.length ? ` (${control.state.join(", ")})` : ""
    const value = control.value === undefined ? "" : ` value="${control.value}"`
    parts.push(`${control.n} ${control.role} "${control.name}"${value}${state}`)
  }
  if (result.controls.length === 0) parts.push("(none in view)")
  const { above, below } = result.scroll
  parts.push(
    "",
    below > 0 || above > 0
      ? `${below > 0 ? `more below (about ${below < 1 ? "part of a" : Math.ceil(below)} screen${below > 1 ? "s" : ""})` : "end of page"}${above > 0 ? `; more above (about ${above < 1 ? "part of a" : Math.ceil(above)} screen${above > 1 ? "s" : ""})` : ""}`
      : "the whole page is in view"
  )
  return parts.join("\n")
}

/**
 * `see` once the screen has settled: the same text and controls twice, 400 ms apart, after
 * the network is idle (at most `limitMs`). Pages stream in parts, so one read right after
 * loading can catch a loading state that a person would see only for a moment.
 */
export async function settledSee(page: Page, limitMs = 10_000): Promise<SeeResult> {
  const started = Date.now()
  await page.waitForLoadState("networkidle", { timeout: limitMs }).catch(() => null)
  let last = await see(page)
  while (Date.now() - started < limitMs) {
    await page.waitForTimeout(400)
    const next = await see(page)
    if (formatSee(next) === formatSee(last)) return next
    last = next
  }
  return last
}

/** One line saying what an action changed. */
export function describeChange(before: SeeResult, after: SeeResult, urlBefore: string, urlAfter: string, base: string): string {
  if (after.dialog && !before.dialog) return `a dialog opened: "${after.dialog.message}"`
  if (before.dialog && !after.dialog) return "the dialog closed"
  if (urlAfter !== urlBefore) return `navigated to ${urlAfter.startsWith(base) ? urlAfter.slice(base.length) || "/" : urlAfter}`
  // Control numbers move when anything above them changes; compare the words.
  const words = (line: string) => line.replace(/\[\d+\] ?/g, "").trim()
  const was = new Set(before.lines.map(words))
  const added = after.lines.map(words).filter(line => line && !was.has(line))
  const now = new Set(after.lines.map(words))
  const removed = before.lines.map(words).filter(line => line && !now.has(line))
  const dialogNow = Boolean(after.modal) && !before.modal
  if (before.modal && !after.modal) return `the dialog closed${added.length ? `; now in view: "${added[0]}"` : ""}`
  if (!added.length && !removed.length && JSON.stringify(before.controls) === JSON.stringify(after.controls) && before.scroll.above === after.scroll.above)
    return "nothing changed"
  if (dialogNow) return `a dialog opened${after.modal ? `: "${after.modal}"` : ""}`
  if (before.scroll.above !== after.scroll.above && added.length + removed.length > 0 && JSON.stringify(after.lines) !== JSON.stringify(before.lines))
    return added.length ? `scrolled; now in view: "${added[0]}"` : "scrolled"
  if (added.length) return `the page changed: "${added[0]}"${added.length > 1 ? ` and ${added.length - 1} more new line${added.length > 2 ? "s" : ""}` : ""}${removed.length ? `; ${removed.length} line${removed.length > 1 ? "s" : ""} gone` : ""}`
  if (removed.length) return `the page changed: ${removed.length} line${removed.length > 1 ? "s" : ""} gone, first "${removed[0]}"`
  return "the page changed: a control's state changed"
}
