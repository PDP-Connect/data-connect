// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { SceneEvidencePlan } from "./ci-scope.ts"

export interface SceneEvidence {
  readonly part: string
  readonly shots: readonly { readonly scene: string; readonly size: { readonly name: string }; readonly theme: string }[]
  readonly failures: readonly unknown[]
}

/** A successful job must have actually reported each planned scene, size and theme. */
export function sceneEvidenceProblems(plan: SceneEvidencePlan, reports: readonly SceneEvidence[]): string[] {
  const problems: string[] = []
  if (plan.parts.length === 0 || plan.sizes.length === 0 || plan.themes.length === 0) return ["Scene plan is empty"]
  for (const part of plan.parts) {
    const matching = reports.filter(report => report.part === part.part)
    if (matching.length !== 1) {
      problems.push(`Part ${part.part}: ${matching.length === 0 ? "missing" : "reported more than once"} (${part.scenes.join(", ")})`)
      continue
    }
    const report = matching[0]!
    if (report.failures.length > 0) problems.push(`Part ${part.part}: ${report.failures.length} scene failures`)
    if (part.scenes.length === 0) problems.push(`Part ${part.part}: no planned scenes`)
    const actual = new Set(report.shots.map(shot => JSON.stringify([shot.scene, shot.size.name, shot.theme])))
    for (const scene of part.scenes) {
      for (const size of plan.sizes) for (const theme of plan.themes) {
        if (!actual.has(JSON.stringify([scene, size, theme]))) problems.push(`Part ${part.part}: missing ${scene} (${size}, ${theme})`)
      }
    }
    for (const scene of new Set(report.shots.map(shot => shot.scene))) {
      if (!part.scenes.includes(scene)) problems.push(`Part ${part.part}: unplanned scene ${scene}`)
    }
  }
  for (const report of reports) {
    if (!plan.parts.some(part => part.part === report.part)) problems.push(`Unplanned part ${report.part}`)
  }
  return problems
}

function verify(directory: string): void {
  const plan = JSON.parse(readFileSync(join(directory, "scene-checks-evidence-plan", "scene-plan.json"), "utf8")) as SceneEvidencePlan
  const reports: SceneEvidence[] = []
  const problems: string[] = []
  for (const name of readdirSync(directory).filter(name => name.startsWith("scene-checks-evidence-part-"))) {
    try {
      const part = readFileSync(join(directory, name, "part.txt"), "utf8").trim()
      const manifest = JSON.parse(readFileSync(join(directory, name, "manifest.json"), "utf8")) as Omit<SceneEvidence, "part">
      reports.push({ part, shots: manifest.shots, failures: manifest.failures })
    } catch {
      problems.push(`Missing or unreadable result in ${name}`)
    }
  }
  problems.push(...sceneEvidenceProblems(plan, reports))
  for (const problem of problems) process.stderr.write(`${problem}\n`)
  if (problems.length > 0) process.exitCode = 1
  else process.stdout.write("Every planned scene reported.\n")
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try { verify(process.argv[2] ?? "") }
  catch (error) {
    process.stderr.write(`Could not verify scene evidence: ${String(error)}\n`)
    process.exitCode = 1
  }
}
