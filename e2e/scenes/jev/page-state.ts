// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A page as structured fields, for Jev's state: built in code from the hands' `see` text (one screen,
 * the whole page, or a page read screen by screen), never from the product's code. Jev reads named
 * fields better than one long text (docs: concepts/state), and a question can point at
 * `page.lines[3]` or `controls[2]`.
 */

export interface PageControl {
  /** What it says (its visible name). */
  readonly says: string
  readonly role: string
  /** Expanded, collapsed, checked, disabled... */
  readonly state: readonly string[]
  /** Where it sits: the heading it is under, and whether a person sees it without scrolling. */
  readonly where: { readonly under: string | null; readonly screen: number }
}

export interface PageState {
  readonly address: string
  readonly title: string | null
  /** Each line of words in reading order; a heading starts with "#", a control is written "[its name]". */
  readonly lines: readonly string[]
  readonly controls: readonly PageControl[]
  /** A dialog drawn over the page, if one is open. */
  readonly dialog?: string
}

const CONTROL_LINE = /^(\d+) (\S+) "(.*)"(?: value="[^"]*")?(?: \(([^)]*)\))?$/

/** Parse `see` output: one screen, or several separated by `--- screen n ---` (as judge cases write them). */
export function pageState(text: string): PageState {
  const screens = text.includes("--- screen ") ? text.split(/^--- screen \d+ ---$/m).filter(part => part.trim()) : [text]
  let address = ""
  let dialog: string | undefined
  const lines: string[] = []
  const seenLines = new Set<string>()
  const controls: PageControl[] = []
  const seenControls = new Set<string>()
  screens.forEach((screen, index) => {
    if (/^--- not read/m.test(screen) && !screen.includes("page ")) return
    const parts = screen.split(/\ncontrols\n/)
    const body = parts[0] ?? ""
    const list = parts[1] ?? ""
    const bodyLines = body.split("\n")
    for (const raw of bodyLines) {
      const line = raw.trimEnd()
      if (line.startsWith("page ")) {
        address ||= line.slice(5).trim()
        continue
      }
      const open = /^A dialog is open over the page: "(.*)"$/.exec(line)
      if (open) {
        dialog = open[1]
        continue
      }
      if (!line.trim() || /^--- not read/.test(line)) continue
      const clean = cleanLine(line)
      if (!clean || seenLines.has(clean)) continue
      seenLines.add(clean)
      lines.push(clean)
    }
    // Controls: the heading above the line that first carries the control's number.
    for (const entry of list.split("\n")) {
      const match = CONTROL_LINE.exec(entry.trim())
      if (!match) continue
      const [, n, role, name, state] = match
      const key = `${role} ${name}`
      if (seenControls.has(key)) continue
      seenControls.add(key)
      let under: string | null = null
      for (const raw of bodyLines) {
        if (/^#+ /.test(raw)) under = raw.replace(/^#+ /, "").trim()
        if (raw.includes(`[${n}]`)) break
      }
      controls.push({ role: role!, says: name!.replace(/ \(no visible label\)$/, ""), state: state ? state.split(", ") : [], where: { screen: index + 1, under } })
    }
  })
  const title = lines.find(line => /^# /.test(line))?.slice(2) ?? null
  return { address, controls, lines, title, ...(dialog ? { dialog } : {}) }
}

/** A line as a person reads it: control numbers become brackets around the control's words. */
export function cleanLine(line: string): string {
  // "[3] Remote access ! … →" -> "[Remote access ! … →]": the number goes, the words stay marked as a control.
  const marked = line.replace(/\[\d+\]\s*([^[]*)/g, (_, words: string) => `[${words.trim()}] `).replace(/\s+/g, " ").trim()
  return marked === "[]" ? "" : marked
}

/** The page's own text lines (headings and words, controls inline), at most `max`. */
export const textLines = (page: PageState, max: number) => page.lines.slice(0, max)
