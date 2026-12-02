// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { NewFinding } from "./ledger/ledger.ts"
import type { ShotRecord } from "./shoot.ts"

type ShotLocation = Pick<ShotRecord, "scene" | "page" | "size" | "theme" | "loading">
type Evidence = { finding: NewFinding; locator: string; shot: ShotLocation }
type Capture = readonly [scene: string, page: string, profile: string]
export type BaselineEntry = readonly [...Capture, kind: string, locator: string]

export function captureKey(shot: ShotLocation): Capture {
  const profile = `${shot.size.name}-${shot.theme}${shot.loading ? "-loading" : ""}`
  return [shot.scene, shot.page, profile]
}

export function baselineEntry({ finding, locator, shot }: Evidence): BaselineEntry {
  // The generated Base UI ids depend on the render tree. The button name survives tree changes.
  const element = locator.startsWith("#base-ui-_R_") || locator === "body" ? finding.element : locator
  return [...captureKey(shot), finding.kind, element]
}

export function compareBaseline(baseline: readonly BaselineEntry[], evidence: readonly Evidence[], checked: readonly Capture[]) {
  const available = new Map<string, number>()
  for (const entry of baseline) {
    const key = JSON.stringify(entry)
    available.set(key, (available.get(key) ?? 0) + 1)
  }

  const newFindings: NewFinding[] = []
  let skippedBaseline = 0
  for (const item of evidence) {
    const key = JSON.stringify(baselineEntry(item))
    const remaining = available.get(key) ?? 0
    if (item.finding.severity !== "low" && remaining > 0) {
      available.set(key, remaining - 1)
      skippedBaseline++
    } else {
      newFindings.push(item.finding)
    }
  }

  const checkedKeys = new Set(checked.map(key => JSON.stringify(key)))
  const fixedBaseline: BaselineEntry[] = []
  const nextBaseline = baseline.filter(entry => {
    const key = JSON.stringify(entry)
    const remaining = available.get(key) ?? 0
    if (remaining === 0 || !checkedKeys.has(JSON.stringify(entry.slice(0, 3)))) return true
    available.set(key, remaining - 1)
    fixedBaseline.push(entry)
    return false
  })
  return { fixedBaseline, newFindings, nextBaseline, skippedBaseline }
}

export function formatBaseline(entries: readonly BaselineEntry[]) {
  return `[\n${entries.map(entry => `  ${JSON.stringify(entry)}`).sort().join(",\n")}\n]\n`
}
