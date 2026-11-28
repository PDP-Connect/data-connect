// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `scenes judge <truth|alike|job|look|silent-faults|collect>` and `scenes ledger <add|verify|report>`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { call, type Cli, startWorld, stopWorld } from "../hands/commands.ts"
import { findJob } from "../jobs/index.ts"
import type { Scene } from "../scene-types.ts"
import type { Dials } from "../world/dials.ts"
import type { WalkResult } from "../walk/walk.ts"
import { addFindings, applyRecheck, ledgerReport, type NewFinding, readLedger, writeLedger } from "../ledger/ledger.ts"
import { collect, pageScreens, walkMarkdown, writeCase } from "./cases.ts"
import { controlsNeeding, silentFaults, traceFilesUnder } from "./silent.ts"

export interface JudgeContext {
  readonly cli: Cli
  readonly codeRoot: string
  readonly findScene: (id: string) => Scene | null
  readonly dialsFor: (scene: Scene) => Dials
  readonly writeJudgeSet: (options: { bar: string; runDir: string; out: string; size: string; theme: string; includeLoading: boolean }) => unknown
}

const at = (cli: Cli, path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path)
const dialLabel = (dials: Dials) =>
  Object.entries(dials)
    .filter(([, value]) => !["ok", "env", "scene", "real", "absent", "unconfigured", "none"].includes(value))
    .map(([name, value]) => `${name}=${value}`)
    .join(",")

/** judge truth|alike --world <w> [--dial] [--pages a,b] --out <dir> [--run] */
async function pageCases(context: JudgeContext, kind: "truth" | "alike") {
  const cli: Cli = context.cli
  const worldId = cli.flag("world")
  const scene = worldId ? context.findScene(worldId) : null
  if (!scene) cli.fail("usage", `judge ${kind} needs --world <scene or world>`, "Example: judge truth --world one-of-each-kind --out ~/.tmp/judge")
  const out = at(cli, cli.flag("out") ?? "judge-cases")
  const dials = context.dialsFor(scene)
  const label = dialLabel(dials)
  const pages = cli.flags.get("pages") ?? scene.pages.map(page => page.path).filter(path => kind === "truth" || /packages|^\/sources$|provider-apps|\/grants$/.test(path))
  const world = await startWorld({ codeRoot: context.codeRoot, dials, scene: scene.id })
  const written: string[] = []
  try {
    const facts = JSON.stringify((await call(world.id, "/facts")).body, null, 2)
    for (const path of pages) {
      const screens = await pageScreens(world.id, path)
      const id = `${kind}--${scene.id}${label ? `+${label}` : ""}--${path.replace(/[^\w]+/g, "-").replace(/^-|-$/g, "") || "home"}`
      written.push(writeCase(out, { dials: label, id, kind, page: path, world: scene.id }, { "facts.json": facts, "screen.txt": screens }))
    }
  } finally {
    await stopWorld(world.id)
  }
  return { out, written }
}

/** judge job --walks <dir> --out <dir> [--run]: one case per walk.json under the directory. */
function jobCases(context: JudgeContext) {
  const cli: Cli = context.cli
  const walks = cli.flag("walks")
  if (!walks) cli.fail("usage", "judge job needs --walks <dir with walk.json files>", "Example: judge job --walks ~/.tmp/walks --out ~/.tmp/judge")
  const out = at(cli, cli.flag("out") ?? "judge-cases")
  const written: string[] = []
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const here = join(dir, entry.name)
      if (entry.isDirectory()) visit(here)
      else if (entry.name === "walk.json") {
        const walk = JSON.parse(readFileSync(here, "utf8")) as WalkResult
        const sentence = findJob(walk.job)?.sentence ?? walk.job
        const id = `job--${walk.job}--${walk.world}${walk.fault ? `+${walk.fault.dials.join(",")}` : ""}--${walk.view}--${here.split("/").slice(-2, -1)[0]}`
        written.push(writeCase(out, { dials: walk.fault?.dials.join(",") ?? "", id, kind: "job", world: walk.world }, { "walk.md": walkMarkdown(walk, sentence) }))
      }
    }
  }
  visit(at(cli, walks))
  return { out, written }
}

export async function judge(context: JudgeContext) {
  const cli: Cli = context.cli
  const kind = cli.positional[0]
  if (kind === "collect") {
    const out = at(cli, cli.flag("out") ?? "judge-cases")
    const result = collect(out)
    writeFileSync(join(out, "findings.json"), `${JSON.stringify(result, null, 2)}\n`)
    return cli.emit(result, () => `${result.findings.length} findings from ${result.answered} of ${result.cases} cases`)
  }
  if (kind === "run") {
    // Send every unanswered case folder under --out to the model endpoint.
    const out = at(cli, cli.flag("out") ?? "judge-cases")
    const { modelConfig } = await import("../walk/model.ts")
    const { runCases } = await import("./run.ts")
    const ran = await runCases(out, modelConfig(), line => process.stderr.write(`${line}\n`))
    return cli.emit(ran, () => `ran ${ran.ran}, parsed ${ran.parsed}, failed ${ran.failed.length}`)
  }
  if (kind === "look") {
    const run = cli.flag("run-dir")
    const out = cli.flag("out")
    if (!(run && out)) cli.fail("usage", "judge look needs --run-dir <shoot dir> and --out <dir>", "Example: judge look --run-dir ~/.tmp/shots --out ~/.tmp/look")
    const bar = readFileSync(at(cli, cli.flag("bar") ?? join(process.env.HOME ?? "", ".tmp/dc-design/scenes/judge/BAR.md")), "utf8")
    const result = context.writeJudgeSet({ bar, includeLoading: !cli.flags.has("skip-loading"), out: at(cli, out), runDir: at(cli, run), size: cli.flag("size") ?? "phone", theme: cli.flag("theme") ?? "dark" })
    return cli.emit(result, () => `look judge set in ${out}`)
  }
  if (kind === "silent-faults") {
    const manifest = cli.flag("manifest")
    if (!manifest) cli.fail("usage", "judge silent-faults needs --manifest <a shoot --faults manifest>", "Example: judge silent-faults --manifest ~/.tmp/shots/manifest.json --traces ~/.tmp/dc-scenes-runs")
    const traces = traceFilesUnder((cli.flags.get("traces") ?? [join(process.env.HOME ?? "", ".tmp/dc-scenes-runs")]).map(dir => at(cli, dir)))
    const needs = controlsNeeding(traces)
    const found = silentFaults(at(cli, manifest), needs)
    const findings: NewFinding[] = found.map(fault => ({
      dials: `${fault.dependency}=${fault.dial}`,
      element: fault.controls.join(", "),
      evidence: `${fault.evidence.failing} (identical to ${fault.evidence.healthy})`,
      kind: `says nothing when ${fault.dependency} is ${fault.dial}`,
      layer: "silent-faults",
      page: fault.page,
      quote: fault.visible,
      severity: "medium",
      title: `${fault.page} says nothing when ${fault.dependency} is ${fault.dial}, yet offers ${fault.controls.join(", ")}, which needs it`,
      world: fault.scene,
    }))
    const out = cli.flag("out")
    if (out) {
      mkdirSync(at(cli, out), { recursive: true })
      writeFileSync(join(at(cli, out), "silent-faults.json"), `${JSON.stringify({ controlsNeeding: Object.fromEntries([...needs].map(([dep, set]) => [dep, [...set]])), findings, traces: traces.length }, null, 2)}\n`)
    }
    const ledgerPath = cli.flag("ledger")
    let ledger: { added: number; seenAgain: number } | null = null
    if (ledgerPath) {
      const book = readLedger(at(cli, ledgerPath))
      ledger = addFindings(book, findings, cli.flag("head") ?? "unknown")
      writeLedger(at(cli, ledgerPath), book)
    }
    return cli.emit({ controlsNeeding: Object.fromEntries([...needs].map(([dep, set]) => [dep, [...set]])), findings, ledger, traces: traces.length }, () =>
      [`${findings.length} pages say nothing when a dependency fails (controls from ${traces.length} traces)`, ...findings.map(item => `- ${item.title}`)].join("\n")
    )
  }
  let result: { out: string; written: string[] }
  if (kind === "truth" || kind === "alike") result = await pageCases(context, kind)
  else if (kind === "job") result = jobCases(context)
  else return cli.fail("usage", `Unknown judge: ${kind ?? "(none)"}`, "Judges: truth, alike, job, look, silent-faults; then run, collect")
  let ran: unknown = null
  if (cli.flags.has("run")) {
    const { modelConfig } = await import("../walk/model.ts")
    const { runCases } = await import("./run.ts")
    ran = await runCases(result.out, modelConfig(), line => process.stderr.write(`${line}\n`))
  }
  cli.emit({ cases: result.written, out: result.out, ran }, () => `${result.written.length} ${kind} cases in ${result.out}${ran ? `; ran ${JSON.stringify(ran)}` : ""}`)
}

/** ledger add --from <findings.json> --ledger <path> --head <rev> | verify --ledger --head [--dial] | report --ledger */
export async function ledgerCommand(context: JudgeContext) {
  const cli: Cli = context.cli
  const path = cli.flag("ledger")
  if (!path) cli.fail("usage", "ledger needs --ledger <path outside the repository>", "Example: ledger report --ledger ~/.tmp/ledger.json")
  const file = at(cli, path)
  const head = cli.flag("head") ?? "unknown"
  const book = readLedger(file)
  const sub = cli.positional[0]
  if (sub === "add") {
    const from = cli.flag("from")
    if (!(from && existsSync(at(cli, from)))) cli.fail("usage", "ledger add needs --from <findings.json from judge collect>", "Example: ledger add --from ~/.tmp/judge/findings.json")
    const body = JSON.parse(readFileSync(at(cli, from), "utf8")) as { findings: (Record<string, string> & { judge?: string })[] }
    const findings: NewFinding[] = body.findings.map(item => ({
      dials: item.dials,
      element: item.element ?? item.visible ?? "page",
      evidence: item.evidence ? `${item.case ?? ""}/${item.evidence}` : item.case,
      groundedBy: "not checked",
      kind: item.kind ?? "other",
      layer: item.judge ?? cli.flag("layer") ?? "judge",
      page: item.page ?? "/",
      quote: item.visible,
      severity: item.severity,
      title: item.consequence ? `${item.visible ?? item.element}: ${item.consequence}` : (item.visible ?? item.element ?? "finding"),
      world: item.world ?? "unknown",
    }))
    const result = addFindings(book, findings, head)
    writeLedger(file, book)
    return cli.emit(result, () => `${result.added} added, ${result.seenAgain} seen again (${book.entries.length} entries)`)
  }
  if (sub === "verify") {
    const overrides = cli.flags.get("dial") ?? []
    const results: { id: string; result: string }[] = []
    const only = cli.flags.get("id")
    for (const entry of book.entries.filter(item => (item.status === "open" || item.status === "fixed") && item.recheck && (!only || only.includes(item.id)))) {
      const recheck = entry.recheck!
      const scene = context.findScene(recheck.world)
      if (!scene) {
        results.push({ id: entry.id, result: `no world ${recheck.world}` })
        continue
      }
      const { withDials } = await import("../world/dials.ts")
      // The entry's own dials, then any --dial: a boot dial is turned after the steps (a restart).
      const dials = withDials(context.dialsFor(scene), recheck.dials)
      const world = await startWorld({ codeRoot: context.codeRoot, dials, scene: scene.id, then: overrides })
      try {
        const screens = await pageScreens(world.id, recheck.page)
        results.push({ id: entry.id, result: applyRecheck(entry, screens.includes(recheck.quote), world.runDir ?? world.id, head) })
      } finally {
        await stopWorld(world.id)
      }
    }
    writeLedger(file, book)
    return cli.emit({ results }, () => results.map(item => `${item.id}: ${item.result}`).join("\n") || "nothing to verify")
  }
  if (sub === "report") {
    const report = ledgerReport(book)
    return cli.emit({ entries: book.entries, report }, () => report)
  }
  cli.fail("usage", `Unknown ledger command: ${sub ?? "(none)"}`, "Use: ledger add | verify | report")
}
