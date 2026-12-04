// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Mechanical findings for the ledger: every check a shoot measured on a drawn page (checks.ts), as a
 * ledger finding of layer "mechanical". A measurement is grounded by construction (ledger.ts), so its
 * entry is open. The element is the quoted words of the thing measured when the check names them, else
 * its selector, so the same control found at two sizes or themes is one entry.
 */

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { NewFinding } from "../ledger/ledger.ts"
import type { ShotRecord } from "../shoot.ts"

/** Pages for ids, raw answers and logs (the same rule as the Jev battery's), and the developer showcase. */
const TECHNICAL = /\/technical(\/|$)|^\/activity\/|^\/design-system/
/** Developer pages no owner is sent to: nothing on them is an owner's fault. */
const DEVELOPER = /^\/(design-system|stream-playground)(\/|$)/

export function mechanicalFindings(manifestPath: string, options: { readonly skip: readonly string[] }): NewFinding[] {
  const runDir = dirname(manifestPath)
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { shots: (ShotRecord & { reveal?: { name: string } })[] }
  return mechanicalEvidence(manifest.shots, runDir, options).map(item => item.finding)
}

/** Keep the measured locator alongside the ledger finding for callers that compare captures. */
export function mechanicalEvidence(shots: readonly ShotRecord[], runDir: string, options: { readonly skip: readonly string[] }) {
  const out: { finding: NewFinding; shot: ShotRecord; locator: string; detail: string }[] = []
  for (const shot of shots) {
    const [scene, variant] = shot.scene.split("~") as [string, string | undefined]
    const dials = variant ? variant.split("~")[0]!.replace("-", "=") : ""
    // A technical page is where ids, raw answers and code belong (GRAMMAR.md section 7).
    const technical = TECHNICAL.test(shot.page.split("?")[0] ?? shot.page)
    if (DEVELOPER.test(shot.page.split("?")[0] ?? shot.page)) continue
    for (const check of shot.checks) {
      if (options.skip.includes(check.rule)) continue
      if (technical && (check.rule === "raw-code" || (check.rule === "cut-off" && check.detail.startsWith("scrolls sideways")))) continue
      const quoted = /"([^"]{2,})"/.exec(check.detail)?.[1]
      const where = `${shot.size.name} ${shot.theme}${shot.loading ? ", loading" : ""}${shot.reveal ? `, with "${shot.reveal.name}" open` : ""}`
      const finding: NewFinding = {
        dials,
        element: quoted ?? check.selector,
        evidence: join(runDir, shot.picture),
        kind: check.rule,
        layer: "mechanical",
        page: shot.page,
        quote: quoted ?? check.detail,
        severity: check.severity,
        title: `${check.rule} (${check.bar}, ${where}): ${check.detail}`,
        world: scene,
      }
      out.push({ detail: check.detail, finding, locator: check.selector, shot })
    }
  }
  return out
}
