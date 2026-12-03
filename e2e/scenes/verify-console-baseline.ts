// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { NewFinding } from "./ledger/ledger.ts"
import type { ShotRecord } from "./shoot.ts"

type ShotLocation = Pick<ShotRecord, "scene" | "page" | "size" | "theme" | "loading">
type Evidence = { detail: string; finding: NewFinding; locator: string; shot: ShotLocation }
type Capture = readonly [scene: string, page: string, profile: string]
type Measurement = readonly [unit: "px" | "ratio" | "count", ...amounts: number[]]
export type BaselineEntry = readonly [...Capture, kind: string, locator: string, measurement?: Measurement]

export function captureKey(shot: ShotLocation): Capture {
  const profile = `${shot.size.name}-${shot.theme}${shot.loading ? "-loading" : ""}`
  return [shot.scene, shot.page, profile]
}

export function baselineEntry({ detail, finding, locator, shot }: Evidence): BaselineEntry {
  // The generated Base UI ids depend on the render tree. The button name survives tree changes.
  const element = locator.startsWith("#base-ui-_R_") || locator === "body" ? finding.element : locator
  const key = [...captureKey(shot), finding.kind, element] as const
  const measured = measurement(finding.kind, detail, shot.size.name === "phone")
  return measured ? [...key, measured] : key
}

/** Read the measurements written by checks.ts, including in saved manifests.
 * Every amount is oriented so a larger number is worse.
 */
function measurement(kind: string, detail: string, phone: boolean): Measurement | undefined {
  switch (kind) {
    case "overflow": {
      const match = /^(?:page is (\d+)px wide in a|right edge at (\d+)px, window is) (\d+)px/.exec(detail)
      if (match) return ["px", Number(match[1] ?? match[2]) - Number(match[3])]
      break
    }
    case "control-boundary":
    case "contrast":
    case "brand-mark": {
      const contrast = /^(?:border |the product mark has )?([\d.]+):1 .*\(needs ([\d.]+)/.exec(detail)
      if (contrast) return ["ratio", Math.round((Number(contrast[2]) - Number(contrast[1])) * 100) / 100]
      const mark = /^the product mark is (\d+)x(\d+) px;/.exec(detail)
      if (mark) return ["px", 20 - Math.min(Number(mark[1]), Number(mark[2]))]
      break
    }
    case "tap-target":
    case "button-height-phone": {
      const dimensions = /^(?:drawn )?(\d+)x(\d+)/.exec(detail)
      if (dimensions) {
        if (kind === "button-height-phone") return ["px", 44 - Number(dimensions[2])]
        return ["px", Math.max(0, 24 - Number(dimensions[1])), Math.max(0, 24 - Number(dimensions[2]))]
      }
      break
    }
    case "tiny-text": {
      const size = /^([\d.]+)px text:/.exec(detail)
      if (size) return ["px", 12 - Number(size[1])]
      break
    }
    case "two-button-heights":
    case "one-filled-button":
    case "control-text-wraps": {
      const count = /^(?:(\d+) (?:button heights|filled buttons)|the words wrap onto (\d+) lines)/.exec(detail)
      if (count) return ["count", Number(count[1] ?? count[2])]
      break
    }
    case "line-heights-differ": {
      const heights = /^".*" is (\d+)px and ".*" (\d+)px beside it$/.exec(detail)
      if (heights) return ["px", Math.abs(Number(heights[1]) - Number(heights[2]))]
      break
    }
    case "page-margin": {
      const margin = /^page left margin (-?\d+)px, the token is ([\d.]+)px/.exec(detail)
      if (margin) {
        const offset = Number(margin[2]) - Number(margin[1])
        return ["px", phone ? Math.abs(offset) : offset]
      }
      break
    }
    case "loading-outline": {
      const movement = /^title moves (-?\d+)px/.exec(detail)
      if (movement) return ["px", Math.abs(Number(movement[1]))]
      break
    }
  }
}

function withinBaseline(measured: Measurement | undefined, known: Measurement | undefined) {
  if (!measured || !known) return measured === known
  const [unit, ...current] = measured
  const [knownUnit, ...previous] = known
  if (unit !== knownUnit || current.length !== previous.length) return false
  // Rounded layout edges can move 1 CSS px across renders. Contrast values are
  // reported to two decimals, so allow two hundredths for color rounding. Counts are exact.
  const tolerance = { count: 0, px: 1, ratio: 0.02 + Number.EPSILON }[unit]
  return current.every((amount, index) => amount - (previous[index] ?? 0) <= tolerance)
}

export function compareBaseline(baseline: readonly BaselineEntry[], evidence: readonly Evidence[], checked: readonly Capture[]) {
  const available = new Map<string, number[]>()
  for (const [index, entry] of baseline.entries()) {
    const key = JSON.stringify(entry.slice(0, 5))
    const candidates = available.get(key) ?? []
    candidates.push(index)
    available.set(key, candidates)
  }

  const newFindings: NewFinding[] = []
  const unmatched = []
  let skippedBaseline = 0
  for (const item of evidence) {
    if (item.finding.severity !== "low") {
      const entry = baselineEntry(item)
      const key = JSON.stringify(entry.slice(0, 5))
      const candidates = available.get(key) ?? []
      const match = candidates.findIndex(index => withinBaseline(entry[5], baseline[index]?.[5]))
      if (match >= 0) {
        candidates.splice(match, 1)
        skippedBaseline++
        continue
      }
      unmatched.push(key)
    }
    newFindings.push(item.finding)
  }

  // A worsened match is still present. Preserve its old bound so updating the
  // baseline cannot delete or raise it. Pair these after the acceptable matches.
  for (const key of unmatched) available.get(key)?.shift()

  const absent = new Set([...available.values()].flat())
  const checkedKeys = new Set(checked.map(key => JSON.stringify(key)))
  const fixedBaseline: BaselineEntry[] = []
  const nextBaseline = baseline.filter((entry, index) => {
    if (!absent.has(index) || !checkedKeys.has(JSON.stringify(entry.slice(0, 3)))) return true
    fixedBaseline.push(entry)
    return false
  })
  return { fixedBaseline, newFindings, nextBaseline, skippedBaseline }
}

export function formatBaseline(entries: readonly BaselineEntry[]) {
  return `[\n${entries.map(entry => `  ${JSON.stringify(entry)}`).sort().join(",\n")}\n]\n`
}
