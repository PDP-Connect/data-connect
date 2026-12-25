// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Mechanical checks, no model. `pageChecks` runs in the browser through
 * `page.evaluate`, so it must not close over anything. The rest run on the
 * captured text and boxes. Each finding names the bar line it maps to
 * (~/.tmp/dc-design/scenes/judge/BAR.md, W and L lines).
 */

export type Severity = "high" | "medium" | "low"

export interface Finding {
  rule: string
  severity: Severity
  bar: string
  selector: string
  box: [number, number, number, number]
  detail: string
}

export interface PageFacts {
  findings: Finding[]
  controlBorders?: {
    minimumContrast: number
    buttons: { name: string; width: number; alpha: number; contrast: number; textContrast: number; fillLuminance: number }[]
  }
  /** Top-level outline for the loading-screen comparison. */
  outline: { selector: string; box: [number, number, number, number] }[]
  title: string
  technical: boolean
  trail: string[]
}

export function pageChecks(input: boolean | { phone: boolean; inspectControlBorders: string }): PageFacts {
  const phone = typeof input === "boolean" ? input : input.phone
  const minimumControlBorderContrast = 3
  const findings: Finding[] = []
  const vw = window.innerWidth
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D
  const rgba = (color: string): number[] => {
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = "rgba(0,0,0,0)"
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 1, 1)
    const d = ctx.getImageData(0, 0, 1, 1).data
    return [d[0], d[1], d[2], d[3] / 255]
  }
  const over = (top: number[], bottom: number[]) => [0, 1, 2].map(i => top[i] * top[3] + bottom[i] * (1 - top[3]))
  const luminance = (c: number[]) => {
    const [r, g, b] = c.map(v => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const ratio = (a: number[], b: number[]) => {
    const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m)
    return (x + 0.05) / (y + 0.05)
  }
  const backdrop = (el: Element) => {
    const layers: number[][] = []
    for (let node: Element | null = el; node; node = node.parentElement) {
      const c = rgba(getComputedStyle(node).backgroundColor)
      if (c[3] > 0) layers.push(c)
      if (c[3] >= 1) break
    }
    let base = rgba(getComputedStyle(document.documentElement).backgroundColor)
    if (base[3] < 1) base = [255, 255, 255, 1]
    let out = base.slice(0, 3)
    for (const layer of layers.reverse()) out = over(layer, out)
    return out
  }
  const borderContrast = (color: number[], around: number[]) => ratio(over(color, around), around)
  const drawn = (el: Element) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05
  }
  const visible = (el: Element) => drawn(el) && !el.closest("[aria-hidden='true'],[hidden],.sr-only")
  const selector = (el: Element): string => {
    const parts: string[] = []
    for (let node: Element | null = el; node && parts.length < 5 && node !== document.body; node = node.parentElement) {
      const testId = node.getAttribute("data-testid")
      if (node.id) {
        parts.unshift(`#${CSS.escape(node.id)}`)
        break
      }
      if (testId) {
        parts.unshift(`[data-testid="${testId}"]`)
        break
      }
      const parent = node.parentElement
      const same = parent ? [...parent.children].filter(c => c.tagName === node!.tagName) : []
      parts.unshift(same.length > 1 ? `${node.tagName.toLowerCase()}:nth-of-type(${same.indexOf(node) + 1})` : node.tagName.toLowerCase())
    }
    return parts.join(" > ")
  }
  const box = (el: Element): [number, number, number, number] => {
    const r = el.getBoundingClientRect()
    return [Math.round(r.x + scrollX), Math.round(r.y + scrollY), Math.round(r.width), Math.round(r.height)]
  }
  const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim()
  const ownText = (el: Element) => [...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim())
  const add = (rule: string, severity: Severity, bar: string, el: Element, detail: string) =>
    findings.push({ bar, box: box(el), detail, rule, selector: selector(el), severity })

  if (document.documentElement.scrollWidth > vw + 1)
    findings.push({ bar: "L2", box: [0, 0, document.documentElement.scrollWidth, 0], detail: `page is ${document.documentElement.scrollWidth}px wide in a ${vw}px window`, rule: "overflow", selector: "html", severity: "high" })

  const all = [...document.body.querySelectorAll("*")].filter(visible)
  const rowSeparator = (el: Element) => {
    if (!el.matches("a.rr-g-row[href],button.rr-g-row") || !el.parentElement) return false
    const { width, height } = el.getBoundingClientRect()
    const parent = el.parentElement
    const parentWidth = Math.min(parent.clientWidth, parent.getBoundingClientRect().width)
    const style = getComputedStyle(el)
    const name = el.querySelector(".rr-g-row__name")
    const chevron = el.querySelector(".rr-g-row__trail > .rr-g-row__chevron")
    return height >= 55.5 && width >= parentWidth - 1 &&
      Boolean(name && text(name)) &&
      Boolean(chevron && chevron.getBoundingClientRect().width > 0 && getComputedStyle(chevron).visibility === "visible") &&
      parseFloat(style.borderTopWidth) > 0 &&
      rgba(style.backgroundColor)[3] === 0 &&
      [style.borderLeftWidth, style.borderRightWidth, style.borderBottomWidth].every(edge => parseFloat(edge) === 0)
  }
  const recordPath = (path: string) => /^\/(?:data-)?sources\/[^/]+\/[^/]+\/[^/]+$/.test(path)
  const fullRecordTextAvailable = (el: Element) => {
    const link = el.matches(".rr-g-record-name") ? el.closest<HTMLAnchorElement>("a.rr-g-row[href]") : null
    if (link) {
      const destination = new URL(link.href)
      return destination.origin === location.origin && recordPath(destination.pathname) && !destination.search && !destination.hash
    }
    if (!el.matches("main h1.rr-g-page__title") || !recordPath(location.pathname)) return false
    const preview = text(el).replace(/(?:…|\.\.\.)$/u, "").trim()
    return Boolean(preview) && [...document.querySelectorAll("main .rr-g-record-text")]
      .some(body => visible(body) && text(body).startsWith(preview))
  }
  for (const el of all) {
    const s = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    if (r.right > vw + 1) {
      let scroller = false
      for (let p = el.parentElement; p; p = p.parentElement)
        if (/auto|scroll/.test(getComputedStyle(p).overflowX)) {
          scroller = true
          break
        }
      if (!scroller) add("overflow", "high", "L2", el, `right edge at ${Math.round(r.right)}px, window is ${vw}px: "${text(el).slice(0, 60)}"`)
    }
    // A control's edge is what tells a person it can be used: its boundary needs 3:1 against what is behind it
    // (WCAG 1.4.11). A control filled with a colour that itself reaches 3:1 has its edge in the fill.
    if (el.matches("input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]), select, textarea, button, [role=button], a.pdpp-btn") && !el.closest("[disabled],[aria-disabled='true'],[data-pdpp-stream-ui],.pdpp-stream-corner-controls")) {
      // The helper's corner controls float over the remote browser's picture, which this page cannot see.
      const width = parseFloat(s.borderTopWidth)
      // A transparent border draws nothing, so it is not an edge to measure.
      if (!rowSeparator(el) && width > 0 && s.borderTopStyle !== "none" && rgba(s.borderTopColor)[3] > 0.1) {
        const around = backdrop(el.parentElement ?? el)
        const edge = borderContrast(rgba(s.borderTopColor), around)
        const fillColor = rgba(s.backgroundColor)
        const fill = fillColor[3] > 0.5 ? ratio(over(fillColor, around), around) : 1
        if (edge < minimumControlBorderContrast && fill < minimumControlBorderContrast) add("control-boundary", "medium", "L7", el, `border ${edge.toFixed(2)}:1 against its surroundings (needs ${minimumControlBorderContrast}): "${(text(el) || el.getAttribute("name") || el.tagName).slice(0, 60)}"`)
      }
    }
    if (ownText(el)) {
      const clamped = s.webkitLineClamp !== "none" && s.webkitLineClamp !== "" && el.scrollHeight > el.clientHeight + 2
      const ellipsis = s.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1
      const clipped = /hidden|clip/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 2
      // A code or address box that scrolls sideways hides part of its value from anyone who is not scrolling it.
      const scrollsCode = (el.matches("code, pre, [data-command]") || s.whiteSpace === "nowrap") && /auto|scroll/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 2
      // Explore keeps source and account names on one line. The full name is available on the filter button.
      const fullFacetNameAvailable = ellipsis &&
        el.matches("#explore-data-sources .rr-x-facet__identity > span, #explore-data-sources .rr-x-facet__name--source > .rr-x-facet__label") &&
        el.closest("button.rr-x-facet > .rr-x-facet__name[title]")?.getAttribute("title")?.includes(text(el))
      if ((clamped || ellipsis || clipped || scrollsCode) && !fullFacetNameAvailable && !fullRecordTextAvailable(el))
        add("cut-off", "high", "L1", el, `${clamped ? "line-clamped" : ellipsis ? "ellipsised" : scrollsCode ? "scrolls sideways" : "clipped"}: "${text(el).slice(0, 80)}"`)
      const size = parseFloat(s.fontSize)
      if (size < 12) add("tiny-text", "medium", "L8", el, `${size}px text: "${text(el).slice(0, 60)}"`)
      const fg = rgba(s.color)
      const bg = backdrop(el)
      const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700)
      const contrast = ratio(over(fg, bg), bg)
      // A separator ("/", "·") carries no words: it is decoration, not text to read.
      const readable = /[\p{L}\p{N}]/u.test(text(el))
      if (readable && contrast < (large ? 3 : 4.5) && !el.closest("[disabled],[aria-disabled='true']"))
        add("contrast", "high", "L7", el, `${contrast.toFixed(2)}:1 at ${size}px (needs ${large ? 3 : 4.5}): "${text(el).slice(0, 60)}"`)
      const words = text(el)
      if (/this data source|the source\b/i.test(words.replace(/^(this data source|the source)/i, "")))
        add("placeholder-name", "medium", "W3", el, `placeholder name inside a sentence: "${words.slice(0, 100)}"`)
    }
  }

  // A button that draws its own box (a border or a fill) must be drawn 44px high on the phone; the
  // invisible ::after hit area below only excuses a bare text link or an unboxed control.
  const drawnButton = (el: Element) => {
    if (!el.matches("button,[role=button],a.pdpp-btn,[data-slot=button]") || rowSeparator(el)) return false
    if (el.matches("input,select,textarea,summary")) return false
    const st = getComputedStyle(el)
    const border = Number.parseFloat(st.borderTopWidth) > 0 && st.borderTopStyle !== "none" && rgba(st.borderTopColor)[3] > 0.1
    return border || rgba(st.backgroundColor)[3] > 0.1
  }
  const interactive = all.filter(el => el.matches("a[href],button,[role=button],[role=link],input:not([type=hidden]),select,textarea,summary"))
  for (const el of interactive) {
    // A checkbox or radio inside a label is pressed through the label: measure the label.
    const labelled = el.matches("input[type=checkbox],input[type=radio]") ? el.closest("label") : null
    const r = (labelled ?? el).getBoundingClientRect()
    if (el.matches("a[href]") && getComputedStyle(el).display === "inline" && el.closest("p,li") && text(el.closest("p,li") as Element).length > text(el).length + 3)
      continue // a link inside running text is exempt (WCAG 2.5.8 inline exception)
    // WCAG 2.5.8 spacing exception: an undersized target passes when a 24px
    // square on its centre touches no other target.
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    const crowded = interactive.some(other => {
      if (other === el || other.contains(el) || el.contains(other)) return false
      const o = other.getBoundingClientRect()
      return o.left < cx + 12 && o.right > cx - 12 && o.top < cy + 12 && o.bottom > cy - 12
    })
    // An invisible ::after hit area (position:absolute, real size) counts as part of the target.
    const after = getComputedStyle(el, "::after")
    const grown = after.content !== "none" && after.position === "absolute"
    const width = Math.max(r.width, grown ? Number.parseFloat(after.width) || 0 : 0)
    const height = Math.max(r.height, grown ? Number.parseFloat(after.height) || 0 : 0)
    if ((width < 24 || height < 24) && crowded) add("tap-target", "high", "L3", el, `${Math.round(width)}x${Math.round(height)} under 24x24 and crowded: "${text(el).slice(0, 40)}"`)
    else if (phone && drawnButton(el) && r.height < 44) add("button-height-phone", "medium", "L3", el, `drawn ${Math.round(r.width)}x${Math.round(r.height)}, under 44 high on the phone (an invisible hit area does not make a drawn button taller): "${text(el).slice(0, 40)}"`)
    else if (phone && (width < 44 || height < 44)) add("tap-target-phone", "low", "L3", el, `${Math.round(width)}x${Math.round(height)} under 44x44 on the phone: "${text(el).slice(0, 40)}"`)
  }
  // A drawn mark (an arrow, a dot, a border) that a control draws with ::before or ::after must not sit on that control's own
  // words. Only a pulled-out (absolute) mark can: one in the flow has its own place. The invisible hit area is not drawn,
  // so it is skipped. The box is the untransformed one; a rotation about the centre stays within it for a square mark.
  for (const el of all.filter(e => e.matches("summary,button,a[href]"))) {
    const words = [...el.querySelectorAll("*"), el].flatMap(n => [...n.childNodes].filter(c => c.nodeType === Node.TEXT_NODE && (c.textContent ?? "").trim()))
      .flatMap(n => { const range = document.createRange(); range.selectNodeContents(n); return [...range.getClientRects()] })
    let anchor: Element | null = el
    while (anchor && getComputedStyle(anchor).position === "static") anchor = anchor.parentElement
    const origin = anchor?.getBoundingClientRect()
    if (!anchor || !origin || words.length === 0) continue
    for (const which of ["::before", "::after"] as const) {
      const mark = getComputedStyle(el, which)
      if (mark.content === "none" || mark.content === "normal" || mark.position !== "absolute") continue
      const edge = (side: "Top" | "Right" | "Bottom" | "Left") => Number.parseFloat(mark[`border${side}Width`]) > 0 && mark[`border${side}Style`] !== "none" && rgba(mark[`border${side}Color`])[3] > 0.1
      const drawn = edge("Top") || edge("Right") || edge("Bottom") || edge("Left") || rgba(mark.backgroundColor)[3] > 0.1 || mark.content.replace(/["']/g, "").trim() !== ""
      if (!drawn) continue
      const left = origin.left + anchor.clientLeft + (Number.parseFloat(mark.left) || 0)
      const top = origin.top + anchor.clientTop + (Number.parseFloat(mark.top) || 0)
      const width = Number.parseFloat(mark.width) || 0
      const height = Number.parseFloat(mark.height) || 0
      const hit = words.find(w => Math.min(left + width, w.right) - Math.max(left, w.left) > 1 && Math.min(top + height, w.bottom) - Math.max(top, w.top) > 1)
      if (hit) add("mark-over-text", "high", "L1", el, `a drawn mark ${Math.round(width)}x${Math.round(height)} at ${Math.round(left)},${Math.round(top)} sits on the words of the control it belongs to: "${text(el).slice(0, 40)}"`)
    }
  }
  const actionName = (el: Element) => el.getAttribute("aria-label")?.trim() || text(el)
  for (let i = 0; i + 1 < interactive.length; i++) {
    const [a, b] = [interactive[i], interactive[i + 1]]
    const role = (el: Element) => el.getAttribute("role") ?? (el.tagName === "A" ? "link" : el.tagName === "BUTTON" ? "button" : el.tagName.toLowerCase())
    const name = actionName(a)
    if (role(a) === role(b) && name && name === actionName(b) && Math.abs(a.getBoundingClientRect().top - b.getBoundingClientRect().top) < 120 && !a.contains(b) && !b.contains(a))
      add("duplicate-neighbour", "medium", "L4", b, `two ${role(a)}s in a row both say "${name.slice(0, 40)}"`)
  }

  // Orphan heading (W5): a heading or group label with nothing under it, or whose only
  // content says the same words again.
  const isLabel = (el: Element) => /^H[1-6]$/.test(el.tagName) || el.matches("[role=heading],legend")
  const labels = all.filter(isLabel)
  const flow = [...document.body.querySelectorAll("*")]
  const norm = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
  for (const h of labels) {
    const level = h.matches("legend") ? 7 : Number(h.getAttribute("aria-level") ?? h.tagName[1] ?? 2) || 2
    const own = norm(text(h))
    let content = false
    for (let i = flow.indexOf(h) + 1; i < flow.length; i++) {
      const el = flow[i]
      if (h.contains(el)) continue
      if (isLabel(el) && !el.matches("legend") && (Number(el.getAttribute("aria-level") ?? el.tagName[1]) || 2) <= level) break
      if (!visible(el)) continue
      const real = ownText(el) || el.matches("a[href],button,input,img,svg,table,select,textarea")
      if (real && !(own && norm(text(el)) === own && !el.matches("a[href],button,input,img,svg,table,select,textarea"))) {
        content = true
        break
      }
    }
    if (!content) add("orphan-heading", "medium", "W5", h, `heading with nothing under it, or only a repeat of itself: "${text(h).slice(0, 60)}"`)
  }
  for (const group of all.filter(el => el.matches("[role=group][aria-label],[role=list][aria-label],ul[aria-label],ol[aria-label]"))) {
    if (!text(group) && !group.querySelector("a[href],button,input,img,svg,select,textarea"))
      add("orphan-heading", "medium", "W5", group, `group "${(group.getAttribute("aria-label") ?? "").slice(0, 60)}" has nothing in it`)
  }

  const brand = document.querySelector("header") ?? document.body
  const mark = brand.querySelector("svg,img,[class*=logo],[class*=brand]")
  if (mark && !mark.closest("a[href='/']"))
    add("logo-link", "high", "B1", mark, "the product mark at the top is not a link to Home")

  if (mark && mark.closest("a[href='/']") && visible(mark)) {
    const r = mark.getBoundingClientRect()
    const short = Math.min(r.width, r.height)
    if (short < 20) add("brand-mark", "medium", "B1", mark, `the product mark is ${Math.round(r.width)}x${Math.round(r.height)} px; its short side is under 20`)
    // The mark's own colour: an SVG's fill (else its text colour) against the bar behind it.
    const style = getComputedStyle(mark)
    const paint = style.fill && style.fill !== "none" && !style.fill.startsWith("url") ? style.fill : style.color
    const shape = mark.querySelector("path,rect,circle,polygon")
    const shapeFill = shape ? getComputedStyle(shape).fill : ""
    const color = shapeFill && shapeFill !== "none" && !shapeFill.startsWith("url") ? shapeFill : paint
    const bar = backdrop(brand)
    const markContrast = ratio(over(rgba(color), bar), bar)
    if (mark.tagName.toLowerCase() === "svg" && markContrast < 3)
      add("brand-mark", "high", "L7", mark, `the product mark has ${markContrast.toFixed(2)}:1 against the top bar (needs 3:1)`)
  }

  const trailNav = document.querySelector("nav[aria-label*='readcrumb' i], [data-slot=breadcrumb], nav[aria-label*='trail' i]")
  const trail = trailNav ? [...trailNav.querySelectorAll("li, a, span[aria-current], :scope > span, :scope > ol > span")].map(item => text(item).replace(/^\/\s*/, "")).filter(Boolean) : []
  const h1 = document.querySelector("main h1, h1")
  const title = h1 ? text(h1) : ""
  const currentCrumb = trailNav?.querySelector('[aria-current="page"]')
  const lastRenderedCrumb = trailNav && [...trailNav.querySelectorAll("li, a[href], span")]
    .filter(item => visible(item) && norm(text(item)))
    .at(-1)
  const parentLink = lastRenderedCrumb?.closest("a[href]") || lastRenderedCrumb?.querySelector("a[href]")
  const titleCrumb = currentCrumb ?? (parentLink ? null : lastRenderedCrumb)
  const last = titleCrumb ? text(titleCrumb).replace(/^\/\s*/, "") : ""
  if (trailNav && last && title && !title.toLowerCase().includes(last.toLowerCase()) && !last.toLowerCase().includes(title.toLowerCase()))
    add("trail-title", "medium", "W9", trailNav, `trail ends "${last}" but the title is "${title.slice(0, 60)}"`)

  // The design grammar, measured on the drawn page (~/.tmp/dc-design/design/GRAMMAR.md; checks G1-G6).
  const rectOf = (el: Element) => el.getBoundingClientRect()
  const main = document.querySelector("main")
  const pageColor = backdrop(main ?? document.body)
  /** A labelled button: the brand's `.pdpp-btn`, operator-ui's `[data-slot=button]`, or any drawn button with words. */
  const labelledButtons = all.filter(el => (!main || main.contains(el)) && (el.matches(".pdpp-btn, [data-slot='button']") || drawnButton(el)) && !rowSeparator(el) && !el.matches("[class*='size-'], .rr-g-copy__button") && /[\p{L}\p{N}]/u.test(text(el)))
  const filled = (el: Element) => {
    const fill = rgba(getComputedStyle(el).backgroundColor)
    if (fill[3] < 0.5) return false
    // Filled means it stands out from the page by its fill, not by its edge.
    return ratio(over(fill, pageColor), pageColor) >= 1.5
  }
  // Heights within a pixel are one height (sub-pixel layout).
  const families = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b)
    const out: number[] = []
    for (const v of sorted) if (!out.length || v - out[out.length - 1]! > 1.5) out.push(v)
    return out
  }
  const buttonHeights = families(labelledButtons.map(el => rectOf(el).height))
  if (buttonHeights.length > 2)
    add("two-button-heights", "medium", "G1", labelledButtons[0]!, `${buttonHeights.length} button heights on one page: ${buttonHeights.map(Math.round).join(", ")}px (at most two)`)
  const filledButtons = labelledButtons.filter(filled)
  const outlined = labelledButtons.filter(el => !filled(el))
  if (filledButtons.length > 1)
    add("one-filled-button", "medium", "G1", filledButtons[1]!, `${filledButtons.length} filled buttons: ${filledButtons.slice(0, 4).map(el => `"${text(el).slice(0, 30)}"`).join(", ")}`)
  const smallestFilled = filledButtons.reduce<Element | null>((min, el) => (!min || rectOf(el).height < rectOf(min).height ? el : min), null)
  const tallestOutlined = outlined.reduce<Element | null>((max, el) => (!max || rectOf(el).height > rectOf(max).height ? el : max), null)
  if (smallestFilled && tallestOutlined && rectOf(smallestFilled).height + 1 < rectOf(tallestOutlined).height)
    add("filled-not-smaller", "low", "G1", smallestFilled, `the filled "${text(smallestFilled).slice(0, 30)}" is ${Math.round(rectOf(smallestFilled).height)}px, the outlined "${text(tallestOutlined).slice(0, 30)}" ${Math.round(rectOf(tallestOutlined).height)}px`)
  // Controls side by side in one line share a height.
  const lineControls = all.filter(el => drawnButton(el) || el.matches("input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea, [role=tab], [role=combobox]"))
  const reported = new Set<Element>()
  for (const a of lineControls) {
    for (const b of lineControls) {
      if (a === b || reported.has(b) || a.contains(b) || b.contains(a)) continue
      const [ra, rb] = [rectOf(a), rectOf(b)]
      const sameLine = Math.abs(ra.top + ra.height / 2 - (rb.top + rb.height / 2)) < 4
      const near = rb.left >= ra.right && rb.left - ra.right < 48
      if (sameLine && near && Math.abs(ra.height - rb.height) > 2) {
        reported.add(b)
        add("line-heights-differ", "medium", "G1", b, `"${text(a).slice(0, 30) || a.tagName}" is ${Math.round(ra.height)}px and "${text(b).slice(0, 30) || b.tagName}" beside it ${Math.round(rb.height)}px`)
      }
    }
  }
  // A control's words fit on one line inside it.
  for (const el of labelledButtons.concat(all.filter(el => el.matches("[role=tab], .pdpp-chip, [data-slot='badge']")))) {
    const range = document.createRange()
    range.selectNodeContents(el)
    // A new line starts below the previous one's bottom; a small box beside the words (a key hint) is the same line.
    let lines = 0
    let lineBottom = Number.NEGATIVE_INFINITY
    for (const r of [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0).sort((a, b) => a.top - b.top)) {
      if (r.top >= lineBottom - 2) {
        lines++
        lineBottom = r.bottom
      } else lineBottom = Math.max(lineBottom, r.bottom)
    }
    const cs = getComputedStyle(el)
    if (lines > 1) add("control-text-wraps", "medium", "G5", el, `the words wrap onto ${lines} lines inside the control: "${text(el).slice(0, 60)}"`)
    else if (el.scrollWidth > el.clientWidth + 2 && /hidden|clip/.test(cs.overflowX)) add("control-text-clipped", "high", "G5", el, `the words are cut off inside the control: "${text(el).slice(0, 60)}"`)
  }
  // One row-height family per list: wrapping only makes a row taller, so a row shorter than its list's usual row is another family.
  // A real list's children are its rows. A block that merely holds a row among paragraphs ("Who is asking") is not a list.
  const rowsOf = (list: Element) => [...list.children].filter(child =>
    visible(child) && rectOf(child).height > 0 && (list.matches("ul, ol, [role=list]") || child.matches(".rr-g-row")))
  const lists = all.filter(el => el.matches("ul, ol, [role=list]") || (el.querySelector(":scope > .rr-g-row") !== null))
  for (const list of lists) {
    const rows = rowsOf(list)
    if (rows.length < 3) continue
    const heights = rows.map(row => Math.round(rectOf(row).height))
    const counts = new Map<number, number>()
    for (const h of heights) counts.set(h, (counts.get(h) ?? 0) + 1)
    const usual = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]![0]
    const short = rows.filter((_, i) => heights[i]! < usual - 4)
    if (short.length) add("row-height-family", "low", "G2", short[0]!, `${short.length} of ${rows.length} rows are shorter than the list's usual ${usual}px row (${Math.round(rectOf(short[0]!).height)}px): "${text(short[0]!).slice(0, 50)}"`)
  }
  for (const row of all.filter(el => el.matches(".rr-g-row")))
    if (rectOf(row).height < 55.5) add("row-min-height", "low", "G2", row, `row ${Math.round(rectOf(row).height)}px, under 56: "${text(row).slice(0, 50)}"`)
  // A row whose second line holds only a button: the action belongs at the row's end.
  for (const row of all.filter(el => el.matches("li, [role=listitem], .rr-g-row"))) {
    const rowButtons = [...row.querySelectorAll("button, a.pdpp-btn, [data-slot='button'], [role=button]")].filter(b => visible(b) && drawnButton(b))
    if (!rowButtons.length) continue
    const words = [...row.querySelectorAll("*")].filter(el => visible(el) && ownText(el) && !rowButtons.some(b => b.contains(el)))
    for (const b of rowButtons) {
      const rb = rectOf(b)
      const beside = words.some(el => {
        const r = rectOf(el)
        return r.bottom > rb.top + 2 && r.top < rb.bottom - 2
      })
      const above = words.some(el => rectOf(el).bottom <= rb.top + 2)
      if (!beside && above) {
        add("button-alone-on-line", "low", "G6", b, `the button "${text(b).slice(0, 30)}" sits alone on a line under the row's words: "${text(row).slice(0, 60)}"`)
        break
      }
    }
  }
  // The page margin equals the token (only on pages built on the grammar's frame).
  const frame = document.querySelector(".rr-g-page")
  if (frame) {
    const token = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--page-margin")) || (phone ? 16 : 32)
    const content = document.querySelector(".rr-content")
    const left = rectOf(frame).left - (content ? rectOf(content).left : 0)
    if (phone ? Math.abs(left - token) > 0.5 : left + 0.5 < token) add("page-margin", "medium", "G3", frame, `page left margin ${Math.round(left)}px, the token is ${token}px`)
  } else if (document.querySelector("main h1")) findings.push({ bar: "G3", box: [0, 0, 0, 0], detail: "the page is not built on the grammar's page frame (.rr-g-page)", rule: "no-page-kind", selector: "main", severity: "low" })
  // Nothing that matters is folded: a fold lives only behind "Technical details" (the caller exempts technical pages).
  for (const details of all.filter(el => el.matches("details"))) {
    const summaryElement = details.querySelector(":scope > summary")
    if (!phone && summaryElement && getComputedStyle(summaryElement).display === "none" &&
      getComputedStyle(details, "::details-content").contentVisibility !== "hidden" &&
      [...details.children].some(child => child !== summaryElement && visible(child))) continue
    const summary = text(summaryElement ?? details)
    if (details.closest(".rr-g-page__foot") || /^technical details/i.test(summary)) continue
    // The shell's account menu (the signed-in person's name, opening onto Sign out) is a fold by the design lead's
    // ruling. Only that component is exempt: it marks itself (shell-account.tsx), and a fold around it is not.
    if (details.matches("[data-account-menu]")) continue
    add("fold-outside-technical", "medium", "G4", details, `a fold outside "Technical details": "${summary.slice(0, 60)}"`)
  }

  const outline = [document.querySelector("header"), h1, ...document.querySelectorAll("main > *")]
    .filter((el): el is Element => Boolean(el) && visible(el as Element))
    .slice(0, 8)
    .map(el => ({ box: box(el), selector: selector(el) }))
  const facts = { findings, outline, title, technical: frame?.getAttribute("data-page-kind") === "technical", trail }
  if (typeof input === "boolean") return facts

  // A box asked for by name is measured if it is drawn, also one kept from screen readers because the real control lies over it.
  const buttons = [...document.querySelectorAll(input.inspectControlBorders)].filter(drawn).map(el => {
    const style = getComputedStyle(el)
    const opacity = Number(style.opacity)
    const color = rgba(style.borderTopColor)
    const parent = backdrop(el.parentElement ?? el)
    const fill = over(rgba(style.backgroundColor), parent)
    const renderedFill = over([...fill.slice(0, 3), opacity], parent)
    const ink = over(rgba(style.color), fill)
    return {
      name: text(el),
      width: parseFloat(style.borderTopWidth),
      alpha: color[3] * opacity,
      contrast: borderContrast([...color.slice(0, 3), color[3]! * opacity], parent),
      textContrast: ratio(over([...ink.slice(0, 3), opacity], parent), renderedFill),
      fillLuminance: luminance(renderedFill),
    }
  })
  return { ...facts, controlBorders: { minimumContrast: minimumControlBorderContrast, buttons } }
}

const ALLOWED_CODES = new Set(["e_mail"])

/** Owner-text checks on the visible text. */
export function textChecks(visibleText: string): Finding[] {
  const findings: Finding[] = []
  const lines = visibleText.split("\n").map(line => line.trim()).filter(Boolean)
  for (const line of lines) {
    const codes = [...line.matchAll(/\b[a-z]+(?:_[a-z0-9]+)+\b/g)].map(m => m[0]).filter(code => !ALLOWED_CODES.has(code))
    if (codes.length) findings.push({ bar: "W4", box: [0, 0, 0, 0], detail: `code in owner text: ${codes.slice(0, 3).join(", ")} in "${line.slice(0, 100)}"`, rule: "raw-code", selector: "body", severity: "high" })
    if (/\b\w+Error:|\bat .+:\d+:\d+/.test(line))
      findings.push({ bar: "W4", box: [0, 0, 0, 0], detail: `stack or error text: "${line.slice(0, 100)}"`, rule: "raw-code", selector: "body", severity: "high" })
    if (/^!\s/.test(line)) findings.push({ bar: "G4", box: [0, 0, 0, 0], detail: `a line starts with "!": "${line.slice(0, 100)}"`, rule: "bang-mark", selector: "body", severity: "medium" })
    const emoji = line.match(/\p{Emoji_Presentation}|[\u{1F000}-\u{1FAFF}]|\u26A0/u)
    if (emoji) findings.push({ bar: "G4", box: [0, 0, 0, 0], detail: `emoji ${emoji[0]} in "${line.slice(0, 100)}"`, rule: "emoji", selector: "body", severity: "low" })
  }
  return findings
}

/** The loading screen should have the page's shape: same top-level boxes within 24px. */
export function outlineCheck(loading: PageFacts["outline"], loaded: PageFacts["outline"], loadingTitle: string): Finding[] {
  const findings: Finding[] = []
  const loadingHeading0 = loading.find(item => /h1/.test(item.selector)) ?? loading[1]
  // A grey bar where the title will be has the page's shape; only a screen with nothing there has no title.
  if (!loadingTitle && !loadingHeading0)
    findings.push({ bar: "L6", box: [0, 0, 0, 0], detail: "the loading screen has no title", rule: "loading-outline", selector: "h1", severity: "medium" })
  const loadedHeading = loaded.find(item => /h1/.test(item.selector)) ?? loaded[1]
  const loadingHeading = loading.find(item => /h1/.test(item.selector)) ?? loading[1]
  if (loadedHeading && loadingHeading && Math.abs(loadedHeading.box[1] - loadingHeading.box[1]) > 24)
    findings.push({ bar: "L6", box: loadingHeading.box, detail: `title moves ${loadedHeading.box[1] - loadingHeading.box[1]}px when the page arrives`, rule: "loading-outline", selector: loadingHeading.selector, severity: "medium" })
  return findings
}

/** The console messages left once the ones a scene expects are taken out. */
export function unexpectedConsoleErrors(
  errors: readonly string[],
  expected: readonly { match: string; requireText?: string }[] | undefined,
  pageText: string
): string[] {
  return errors.filter(error => !(expected ?? []).some(rule => new RegExp(rule.match).test(error) && (!rule.requireText || pageText.includes(rule.requireText))))
}
