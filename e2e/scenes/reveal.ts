// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reach into what a page hides. A control that says it reveals content (a closed `<details>`, a
 * control with `aria-expanded="false"`, a menu or dialog trigger with `aria-haspopup`, a tab not
 * selected) is found from the page itself, never from a hand list. `shoot --reveal N` opens each one,
 * on a fresh load of the page, and records the opened page as a state of its own.
 *
 * Bounds, all recorded on the shot: at most N opened per page (the rest are counted, not opened);
 * one of each repeated control (the same menu on every row: `familyOf`);
 * depth one (a fold inside a fold is counted when its parent is opened, not opened); a control in the
 * app shell (header, the menu) is opened only on a scene's first page, since it is the same on every
 * page. A dialog a button opens without declaring it (no `aria-haspopup`) is not found: pressing every
 * button would change the world (Remove, Sync now), so this reach is limited to declared reveals.
 */

import { createHash } from "node:crypto"
import type { Page } from "playwright"
import { type SeeResult, see } from "./hands/see.ts"

export interface RevealCandidate {
  readonly index: number
  readonly kind: "details" | "expanded" | "popup" | "tab"
  readonly role: string
  readonly name: string
  /** In the app shell (header or the navigation), the same on every page. */
  readonly shell: boolean
}

/** Runs in the page; self-contained. Keeps the elements on `window.__reveals` in the same order. */
export function findReveals(): RevealCandidate[] {
  const squash = (value: string) => value.replace(/\s+/g, " ").trim()
  const shown = (el: Element) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[aria-hidden='true'],[hidden],[inert]")
  }
  const out: RevealCandidate[] = []
  const elements: Element[] = []
  const seen = new Set<Element>()
  const selector = 'details:not([open]) > summary, [aria-expanded="false"], [aria-haspopup]:not([aria-haspopup="false"]):not([aria-expanded="true"]), [role="tab"]:not([aria-selected="true"])'
  for (const el of document.querySelectorAll(selector)) {
    if (seen.has(el) || !shown(el)) continue
    if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") continue
    seen.add(el)
    const kind: RevealCandidate["kind"] =
      el.tagName === "SUMMARY" ? "details" : el.getAttribute("role") === "tab" ? "tab" : el.hasAttribute("aria-haspopup") && el.getAttribute("aria-haspopup") !== "false" ? "popup" : "expanded"
    const role = el.tagName === "SUMMARY" || el.tagName === "BUTTON" ? "button" : (el.getAttribute("role") ?? el.tagName.toLowerCase())
    const name = squash(el.getAttribute("aria-label") || (el as HTMLElement).innerText || el.getAttribute("title") || "").slice(0, 100)
    out.push({ index: out.length, kind, name, role, shell: !!el.closest("header, nav, [data-slot='sidebar'], [role='banner']") })
    elements.push(el)
  }
  ;(window as unknown as { __reveals: Element[] }).__reveals = elements
  return out
}

/**
 * One control of a repeated kind stands for the rest: "More actions for Steam · account 1" and
 * "… account 2" open the same menu on different rows.
 */
export const familyOf = (candidate: RevealCandidate) => `${candidate.kind} ${candidate.name.replace(/\s(for|of|on)\s.*$/i, " $1 …").replace(/\d+/g, "#")}`

/** Which candidates to open on this page, and how many were found. */
export function chooseReveals(candidates: readonly RevealCandidate[], options: { readonly max: number; readonly firstPage: boolean }) {
  const eligible = candidates.filter(candidate => options.firstPage || !candidate.shell)
  const families = new Set<string>()
  const distinct = eligible.filter(candidate => {
    const family = familyOf(candidate)
    if (families.has(family)) return false
    families.add(family)
    return true
  })
  return {
    found: candidates.length,
    opened: distinct.slice(0, options.max),
    skipped: { alike: eligible.length - distinct.length, cap: Math.max(0, distinct.length - options.max), shell: candidates.length - eligible.length },
  }
}

/** Press candidate `index` of a freshly loaded page; true if it was the same control (name and kind). */
export async function openReveal(page: Page, candidate: RevealCandidate): Promise<boolean> {
  await page.evaluate("globalThis.__name = globalThis.__name || ((f) => f)")
  const now = await page.evaluate(findReveals)
  const same = now[candidate.index]
  if (!same || same.name !== candidate.name || same.kind !== candidate.kind) return false
  const handle = (await page.evaluateHandle(i => (window as unknown as { __reveals: Element[] }).__reveals[i] ?? null, candidate.index)).asElement()
  if (!handle) return false
  await handle.click({ timeout: 5000 }).catch(() => null)
  await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => null)
  await page.waitForTimeout(500)
  return true
}

/**
 * `see` of the whole page at once: the viewport grown to the page's scroll height, read, put back.
 * What a person would read by scrolling to the end, in one text (the hands' `see` shows one screen).
 */
export async function seeWhole(page: Page, viewport: { width: number; height: number }): Promise<SeeResult> {
  const hidden = await page.evaluate(() => {
    let extra = Math.max(0, document.documentElement.scrollHeight - innerHeight)
    for (const el of document.querySelectorAll("*")) {
      const overflow = getComputedStyle(el).overflowY
      if ((overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight + 1) extra = Math.max(extra, el.scrollHeight - el.clientHeight)
    }
    return extra
  })
  const grown = Math.min(hidden, 16_000)
  if (grown > 0) {
    await page.setViewportSize({ height: viewport.height + grown, width: viewport.width })
    await page.waitForTimeout(150)
  }
  try {
    return await see(page)
  } finally {
    if (grown > 0) await page.setViewportSize(viewport)
  }
}

/**
 * The words of a state, with what changes between two shoots of the same world taken out (ids in
 * paths, clock times that follow the real seeding time), so a hash moves only when the page does.
 */
export function stableText(seeText: string): string {
  return (
    seeText
      // Ids the world mints per run (also inside encoded URLs, so no word boundary before them).
      .replace(/(cin|run|grt|appr|trc|cli|dc|tok|req)_[0-9a-f][\w-]*/g, "$1_ID")
      // Each run listens on its own port.
      .replace(/(127\.0\.0\.1|localhost):\d+/g, "$1:PORT")
      // Clock times and relative times follow the real seeding time.
      .replace(/\b\d{1,2}:\d{2}(:\d{2})?\s?(AM|PM|am|pm)?\b/g, "HH:MM")
      .replace(/\b(just now|a minute ago|an hour ago|\d+ (second|minute|hour)s? ago)\b/g, "RECENTLY")
      // One-time codes shown to the owner (pairing, consent).
      .replace(/\b(?=[0-9A-F]*\d)(?=[0-9A-F]*[A-F])[0-9A-F]{6}\b/g, "CODE")
  )
}

/**
 * A picture's signature for "did it change": a difference hash of the picture shrunk to 33x64 grey
 * pixels (2048 bits). Two runs of the same page differ in a few bits (anti-aliasing, a clock); a moved
 * or restyled element flips many. Compare with `pictureDistance`.
 */
export async function pictureSignature(file: string): Promise<string> {
  const sharp = (await import("sharp")).default
  const { data } = await sharp(file).resize(33, 64, { fit: "fill" }).greyscale().raw().toBuffer({ resolveWithObject: true })
  const bits: number[] = []
  for (let y = 0; y < 64; y++) for (let x = 0; x < 32; x++) bits.push(data[y * 33 + x]! > data[y * 33 + x + 1]! ? 1 : 0)
  let hex = ""
  for (let i = 0; i < bits.length; i += 4) hex += ((bits[i]! << 3) | (bits[i + 1]! << 2) | (bits[i + 2]! << 1) | bits[i + 3]!).toString(16)
  return hex
}

/** The share of differing bits between two signatures (0 the same, about 0.5 unrelated). */
export function pictureDistance(a: string, b: string): number {
  if (a.length !== b.length) return 1
  let differ = 0
  for (let i = 0; i < a.length; i++) {
    let x = Number.parseInt(a[i]!, 16) ^ Number.parseInt(b[i]!, 16)
    for (; x; x >>= 1) differ += x & 1
  }
  return differ / (a.length * 4)
}

export const hashOf = (value: string | Buffer) => createHash("sha256").update(value).digest("hex").slice(0, 16)
