// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The silent-faults judge, no model: a page "says nothing when X is down" when, with dependency X
 * down or slow, its text is exactly the healthy text, while the page offers a control that needs X.
 * Which controls need X comes from the call log of every traced step (hands and walks): a press
 * whose step made a call to X. Each finding becomes a ledger entry.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

interface Shot {
  readonly scene: string
  readonly page: string
  readonly url: string
  readonly theme: string
  readonly loading: boolean
  readonly text: string
}

interface TracedStep {
  readonly command?: string
  readonly calls?: readonly { dependency: string }[]
  readonly control?: string | null
  readonly tool?: string
  readonly screen?: string | null
}

export interface SilentFault {
  readonly page: string
  readonly scene: string
  readonly dependency: string
  readonly dial: string
  readonly controls: readonly string[]
  readonly visible: string
  readonly evidence: { readonly healthy: string; readonly failing: string }
}

/**
 * Control names that made a call to each dependency when pressed, from hands traces
 * (trace.jsonl: command "act press n" with the `before` screen naming n) and walk traces
 * (walk.json: `control` and the world's calls are not per step there, so walks contribute only
 * through their hands host trace).
 */
export function controlsNeeding(traceFiles: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const file of traceFiles) {
    for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
      const step = JSON.parse(line) as TracedStep & { before?: string | null; change?: string | null }
      const press = /^act press (\d+)$/.exec(step.command ?? "")
      if (!(press && step.before && step.calls?.length)) continue
      // A press that went to another page made that page's loading calls, not calls of its own.
      if (/^navigated to /.test(step.change ?? "")) continue
      const name = new RegExp(`^${press[1]} \\w+ "(.*)"`, "m").exec(step.before)?.[1]
      if (!name) continue
      for (const call of step.calls as readonly { dependency: string; operation?: string }[]) {
        // Reading the catalogue happens whenever a page draws; only what a control asks for counts.
        const asked = ACTION_OPERATIONS[call.dependency]
        if (asked && (asked === "any" || asked.includes(call.operation ?? ""))) {
          const set = out.get(call.dependency) ?? new Set<string>()
          set.add(name.replace(/\s+\(no visible label\)$/, ""))
          out.set(call.dependency, set)
        }
      }
    }
  }
  return out
}

/** Every trace.jsonl under these directories. */
export function traceFilesUnder(dirs: readonly string[]): string[] {
  const found: string[] = []
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const here = join(dir, entry.name)
      if (entry.isDirectory()) walk(here)
      else if (entry.name === "trace.jsonl") found.push(here)
    }
  }
  for (const dir of dirs) walk(dir)
  return found
}

/** Calls a press makes because of what the control does, by dependency. */
const ACTION_OPERATIONS: Record<string, readonly string[] | "any"> = {
  browser: "any",
  catalogue: ["download-artifact", "latest-manifest"],
  provider: "any",
}

const words = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean)

export function silentFaults(manifestFile: string, needs: Map<string, Set<string>>, theme = "light"): SilentFault[] {
  const root = join(manifestFile, "..")
  const shots = (JSON.parse(readFileSync(manifestFile, "utf8")).shots as Shot[]).filter(shot => !shot.loading && shot.theme === theme)
  const healthy = new Map(shots.filter(shot => !shot.scene.includes("~")).map(shot => [`${shot.scene}\n${shot.page}`, shot]))
  const out: SilentFault[] = []
  for (const shot of shots.filter(item => item.scene.includes("~"))) {
    const [scene, fault] = shot.scene.split("~") as [string, string]
    const [dependency, dial] = fault.split("-") as [string, string]
    const base = healthy.get(`${scene}\n${shot.page}`)
    if (!base) continue
    const failingText = readFileSync(join(root, shot.text), "utf8")
    const healthyText = readFileSync(join(root, base.text), "utf8")
    if (words(failingText).join("\n") !== words(healthyText).join("\n")) continue
    // A control is offered when its whole name is a line of the page text (a button's own line).
    const offered = [...(needs.get(dependency) ?? [])].filter(name => words(failingText).some(line => line === name))
    if (!offered.length) continue
    out.push({
      controls: offered,
      dependency,
      dial,
      evidence: { failing: join(root, shot.text), healthy: join(root, base.text) },
      page: shot.page,
      scene,
      visible: words(failingText).find(line => offered.some(name => line.includes(name))) ?? offered[0]!,
    })
  }
  return out
}
