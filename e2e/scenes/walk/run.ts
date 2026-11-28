// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `scenes walk`: attempts of one job in one world, or `--all` jobs in every world they apply
 * to. Writes one `walk.json` per attempt and a summary of distributions (counts with their
 * denominators, never a single mean).
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Job } from "../jobs/types.ts"
import { DEFAULT_DIALS, type Dials, withDials } from "../world/dials.ts"
import type { ModelConfig } from "./model.ts"
import { type JevConfig, walkChoice } from "./choice.ts"
import { type StopClass, walk, type WalkResult } from "./walk.ts"

export interface WalkPlan {
  readonly job: Job
  readonly world: string
  readonly dials: Dials
  readonly dialLabel: string
}

/**
 * A walk's dials: the world's own (a scene may set them, e.g. password=desktop), then the plan's
 * fault dials over them. Walking on the defaults instead would walk another world than the job names.
 */
export function planDials(scene: { readonly dials?: Partial<Dials> } | null, extra: readonly string[] = []): Dials {
  return withDials(withDials(DEFAULT_DIALS, (scene?.dials ?? {}) as Partial<Dials>), [...extra])
}

export interface WalkSummary {
  readonly job: string
  readonly world: string
  readonly dials: string
  readonly view: string
  readonly model: string
  readonly answeredBy: readonly string[]
  readonly attempts: number
  /** How each attempt stopped: counts out of `attempts`. */
  readonly stops: Readonly<Partial<Record<StopClass, number>>>
  /**
   * Product results only: attempts that were neither tool or model errors nor inconclusive, in
   * healthy worlds. Fault worlds are scored apart by `faultVerdicts`; `product` is then null.
   */
  readonly product: { readonly passed: number; readonly achieved: number; readonly of: number } | null
  readonly faultVerdicts: Readonly<Record<string, number>> | null
  /** Attempts that are not product results: errors and inconclusive checks. */
  readonly notProduct: { readonly errors: number; readonly inconclusive: number }
  /** First step right / wrong / no act, out of the attempts that were not errors. */
  readonly firstStep: { readonly right: number; readonly wrong: number; readonly none: number; readonly of: number }
  /** Per attempt, in order (the distribution itself). */
  readonly acts: readonly number[]
  readonly shortestPath: number | null
  readonly repeats: readonly number[]
  readonly deadEnds: readonly number[]
  readonly recoveries: readonly number[]
  readonly tokens: readonly number[]
  readonly modelSeconds: readonly number[]
  readonly worldSeconds: readonly number[]
  readonly outDir: string
}

export function summarize(plan: WalkPlan, results: readonly WalkResult[], outDir: string): WalkSummary {
  const stops: Partial<Record<StopClass, number>> = {}
  for (const result of results) stops[result.stop] = (stops[result.stop] ?? 0) + 1
  const judged = results.filter(result => result.stop !== "error" && result.stop !== "inconclusive")
  const inFault = results.some(result => result.fault)
  const faultVerdicts: Record<string, number> = {}
  for (const result of results) if (result.fault) faultVerdicts[result.fault.verdict] = (faultVerdicts[result.fault.verdict] ?? 0) + 1
  return {
    faultVerdicts: inFault ? faultVerdicts : null,
    notProduct: { errors: results.filter(result => result.stop === "error").length, inconclusive: results.filter(result => result.stop === "inconclusive").length },
    product: inFault ? null : { achieved: judged.filter(result => result.achieved === true).length, of: judged.length, passed: judged.filter(result => result.stop === "passed").length },
    acts: results.map(result => result.acts),
    answeredBy: [...new Set(results.map(result => result.answeredBy).filter((name): name is string => !!name))],
    attempts: results.length,
    deadEnds: results.map(result => result.deadEnds),
    dials: plan.dialLabel,
    firstStep: {
      none: judged.filter(result => result.firstStep.right === null).length,
      of: judged.length,
      right: judged.filter(result => result.firstStep.right === true).length,
      wrong: judged.filter(result => result.firstStep.right === false).length,
    },
    job: plan.job.id,
    model: results[0]?.model ?? "",
    modelSeconds: results.map(result => Math.round(result.time.modelMs / 1000)),
    outDir,
    recoveries: results.map(result => result.recoveries),
    repeats: results.map(result => result.repeats),
    shortestPath: plan.job.pathVerified ? plan.job.shortestPath.length : null,
    stops,
    tokens: results.map(result => result.tokens.prompt + result.tokens.completion),
    view: results[0]?.view ?? "",
    world: plan.world,
    worldSeconds: results.map(result => Math.round(result.time.worldMs / 1000)),
  }
}

export async function runPlan(
  plan: WalkPlan,
  options: { attempts: number; config: ModelConfig; codeRoot: string; view: "text" | "picture"; maxSteps: number; maxMs: number; out: string; log: (line: string) => void; jev?: JevConfig; escalate?: ModelConfig }
): Promise<WalkSummary> {
  // The choice walker's walks sit beside the chat walker's, under their own folder name.
  const dir = join(options.out, plan.job.id, `${plan.world}${plan.dialLabel ? `+${plan.dialLabel}` : ""}`, options.jev ? (options.escalate ? "choice-escalate" : "choice") : options.view)
  mkdirSync(dir, { recursive: true })
  const results: WalkResult[] = []
  for (let attempt = 1; attempt <= options.attempts; attempt++) {
    const run = options.jev ? (walkOptions: Parameters<typeof walk>[0]) => walkChoice({ ...walkOptions, escalate: options.escalate, jev: options.jev! }) : walk
    const result = await run({
      codeRoot: options.codeRoot,
      config: options.config,
      dials: plan.dials,
      job: plan.job,
      maxMs: options.maxMs,
      maxSteps: options.maxSteps,
      out: join(dir, `attempt-${attempt}`),
      view: options.view,
      world: plan.world,
    })
    options.log(`${plan.job.id} ${plan.world}${plan.dialLabel ? ` ${plan.dialLabel}` : ""} attempt ${attempt}: ${result.stop} in ${result.acts} acts${result.error ? ` (${result.error.slice(0, 120)})` : ""}`)
    results.push(result)
  }
  const summary = summarize(plan, results, dir)
  writeFileSync(join(dir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
  return summary
}

export function summaryTable(summaries: readonly WalkSummary[]): string {
  const rows = summaries.map(summary => {
    const stops = Object.entries(summary.stops).map(([stop, count]) => `${stop} ${count}/${summary.attempts}`).join(", ")
    return `| ${summary.job} | ${summary.world}${summary.dials ? ` (${summary.dials})` : ""} | ${summary.view} | ${stops} | ${summary.firstStep.right}/${summary.firstStep.of} right | ${summary.acts.join(", ")} (shortest ${summary.shortestPath}) | ${summary.repeats.join(", ")} | ${summary.tokens.join(", ")} |`
  })
  return ["| Job | World | View | Stops | First step | Acts per attempt | Repeats | Tokens |", "|---|---|---|---|---|---|---|---|", ...rows].join("\n")
}
