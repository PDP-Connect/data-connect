// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `scenes jev calibrate --labels <file> --out <dir>`: the battery on labelled pages, and how often it
 * agrees with the labels at each threshold. Thresholds are picked from this, with their
 * denominators, before anything depends on the battery (docs: confidence, "test thresholds by
 * plotting confidence against accuracy on your data").
 *
 * A label names a page (its `see`/screen text, and facts if any), one battery property, the words it
 * is about (`match`, for line and control properties) and whether a careful reader found the fault
 * there (`fault`) or found the claim of a fault wrong (`no-fault`). Labels are kept outside the
 * repository; they quote evidence from runs.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { Cli } from "../hands/commands.ts"
import { DEFAULT_THRESHOLDS, type Property, type Thresholds } from "./battery.ts"
import { jevConfig } from "./client.ts"
import { batteryOn } from "./commands.ts"
import { factsByTopic } from "./facts-now.ts"
import { pageState } from "./page-state.ts"

export interface Label {
  readonly id: string
  readonly source: string
  readonly property: Property
  readonly label: "fault" | "no-fault"
  readonly screen: string
  readonly facts?: string | null
  readonly match?: string
  readonly note?: string
}

const at = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path)
/** Fewer labels than this cannot move a threshold: with four, one label decides it. */
const MIN_LABELS = 8
const STEPS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]

export async function calibrate(cli: Cli) {
  const labelsFile = cli.flag("labels")
  const out = cli.flag("out")
  if (!(labelsFile && out)) cli.fail("usage", "jev calibrate needs --labels <file> and --out <dir>", "Example: jev calibrate --labels ~/.tmp/labels.json --out ~/.tmp/jev-cal")
  const labels = JSON.parse(readFileSync(at(labelsFile), "utf8")) as Label[]
  const config = jevConfig()
  const scored: (Label & { score: number | null; why?: string; quote?: string; model?: string; tokens?: number })[] = []
  for (const label of labels) {
    if (!existsSync(label.screen)) {
      scored.push({ ...label, score: null, why: "no screen file" })
      continue
    }
    const page = pageState(readFileSync(label.screen, "utf8"))
    const facts = label.facts && existsSync(label.facts) ? factsByTopic(JSON.parse(readFileSync(label.facts, "utf8"))) : null
    const result = await batteryOn(config, join(at(out), "cache"), page, facts, DEFAULT_THRESHOLDS)
    const match = label.match?.toLowerCase()
    const candidates = result.scores.filter(item => item.property === label.property && (!match || item.quote.toLowerCase().includes(match) || item.element.toLowerCase().includes(match) || ["no-cause", "no-next-step"].includes(item.property)))
    if (!candidates.length) {
      scored.push({ ...label, model: result.reply.model, score: null, why: `no ${label.property} question on a line or control matching "${label.match ?? ""}"` })
      continue
    }
    const best = candidates.reduce((a, b) => (b.score > a.score ? b : a))
    scored.push({ ...label, model: result.reply.model, quote: best.quote, score: Math.round(best.score * 1000) / 1000, tokens: result.reply.usage.input_tokens })
    process.stderr.write(`${label.id} ${label.property} ${label.label}: ${best.score.toFixed(3)}\n`)
  }
  const usable = scored.filter(item => item.score !== null)
  const byProperty = new Map<Property, typeof usable>()
  for (const item of usable) byProperty.set(item.property, [...(byProperty.get(item.property) ?? []), item])
  const sweep = (items: typeof usable, t: number) => {
    const tp = items.filter(item => item.label === "fault" && item.score! >= t).length
    const fp = items.filter(item => item.label === "no-fault" && item.score! >= t).length
    const fn = items.filter(item => item.label === "fault" && item.score! < t).length
    const tn = items.filter(item => item.label === "no-fault" && item.score! < t).length
    return { agree: tp + tn, fn, fp, of: items.length, t, tn, tp }
  }
  const thresholds: Record<string, number> = { ...DEFAULT_THRESHOLDS }
  const properties: Record<string, unknown> = {}
  for (const [property, items] of byProperty) {
    const table = STEPS.map(t => sweep(items, t))
    const faults = items.filter(item => item.label === "fault").length
    // Pick the threshold with the most agreement; ties go to the higher one (fewer false alarms). With
    // fewer than MIN_LABELS labels, or fewer than two of either kind, keep the docs' starting point and say so.
    const best = table.reduce((a, b) => (b.agree >= a.agree ? b : a))
    const enough = items.length >= MIN_LABELS && faults >= 2 && items.length - faults >= 2
    if (enough) thresholds[property] = best.t
    properties[property] = { atDefault: sweep(items, DEFAULT_THRESHOLDS[property]), chosen: enough ? best : null, faults, labels: items.length, noFaults: items.length - faults, reason: enough ? "most agreement on the labels" : `fewer than ${MIN_LABELS} labels, or fewer than two of a kind: kept the docs' starting point`, table }
  }
  const overallDefault = usable.reduce((n, item) => n + (item.score! >= DEFAULT_THRESHOLDS[item.property] === (item.label === "fault") ? 1 : 0), 0)
  const overallChosen = usable.reduce((n, item) => n + (item.score! >= (thresholds as Thresholds)[item.property] === (item.label === "fault") ? 1 : 0), 0)
  const summary = {
    agreement: { atChosen: `${overallChosen}/${usable.length}`, atDefault: `${overallDefault}/${usable.length}` },
    labels: labels.length,
    model: config.model,
    notScored: scored.filter(item => item.score === null).map(item => ({ id: item.id, why: item.why })),
    properties,
    scored,
    thresholds,
  }
  mkdirSync(at(out), { recursive: true })
  writeFileSync(join(at(out), "calibration.json"), `${JSON.stringify(summary, null, 2)}\n`)
  cli.emit(summary, () => `agreement ${summary.agreement.atDefault} at the docs' thresholds, ${summary.agreement.atChosen} at the chosen ones; ${summary.notScored.length} labels not scored`)
}
