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
import { collect, PageError, pageScreens, pageShown, walkMarkdown, writeCase } from "./cases.ts"
import { controlsNeeding, silentCheck, traceFilesUnder } from "./silent.ts"
import { situationFor, wholePagePicture } from "../judge-set.ts"
import type { ShotRecord } from "../shoot.ts"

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
  const skipped: { page: string; why: string }[] = []
  try {
    for (const path of pages) {
      let screens: string
      let page = path
      try {
        const shown = await pageShown(world.id, path)
        screens = shown.screens
        // A scene path that forwards by design is judged, and recorded, as the page it landed on.
        if (shown.redirected) page = shown.landed
      } catch (error) {
        if (!(error instanceof PageError)) throw error
        skipped.push({ page: path, why: error.message })
        continue
      }
      // Facts read after the page was shown, so screen and facts are from the same moment.
      const factsAnswer = await call(world.id, "/facts")
      if (factsAnswer.status !== 200) {
        skipped.push({ page: path, why: `facts answered ${factsAnswer.status}` })
        continue
      }
      const facts = JSON.stringify({ readAt: new Date().toISOString(), ...factsAnswer.body }, null, 2)
      const id = `${kind}--${scene.id}${label ? `+${label}` : ""}--${path.replace(/[^\w]+/g, "-").replace(/^-|-$/g, "") || "home"}`
      written.push(writeCase(out, { dials: label, id, kind, page, world: scene.id, ...(page !== path ? { requested: path } : {}) }, { "facts.json": facts, "screen.txt": screens }))
    }
  } finally {
    await stopWorld(world.id)
  }
  return { out, skipped, written }
}

/** judge look --cases: one case per shot of a shoot run (size, theme, not loading; optionally some scenes). */
export function lookCases(runDir: string, out: string, bar: string, options: { scenes: readonly string[] | null; size: string; theme: string }) {
  const manifest = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8")) as { shots: ShotRecord[] }
  const written: string[] = []
  for (const shot of manifest.shots) {
    if (shot.loading || shot.size.name !== options.size || shot.theme !== options.theme) continue
    if (options.scenes && !options.scenes.includes(shot.scene)) continue
    const [scene, variant] = shot.scene.split("~") as [string, string | undefined]
    const dials = variant ? variant.split("~")[0]!.replace("-", "=") : ""
    const id = `look--${shot.scene.replace(/~/g, "+")}--${shot.page.replace(/[^\w]+/g, "-").replace(/^-|-$/g, "") || "home"}`
    const text = join(runDir, shot.text)
    written.push(
      writeCase(
        out,
        { dials, id, kind: "look", page: shot.page, pictures: ["picture.png"], shown: { page: shot.page, situation: situationFor(shot) }, world: scene },
        { "picture.png": readFileSync(join(runDir, wholePagePicture(shot))), "shot.txt": existsSync(text) ? readFileSync(text, "utf8") : "" },
        `## The bar\n\n${bar}\n`
      )
    )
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
        const id = `job--${walk.job}--${walk.world}${walk.fault ? `+${walk.fault.dials.join(",")}` : ""}--${walk.walker === "choice" ? "choice" : walk.view}--${here.split("/").slice(-2, -1)[0]}`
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
    if (!result.complete) process.exitCode = 1
    return cli.emit(result, () => `${result.findings.length} findings from ${result.answered} of ${result.cases} cases${result.complete ? "" : ` (INCOMPLETE: ${result.unanswered.length} unanswered, ${result.invalid.length} invalid)`}${result.dropped.length ? `; ${result.dropped.length} malformed findings dropped` : ""}`)
  }
  if (kind === "run") {
    // Send every unanswered case folder under --out to the model endpoint.
    const out = at(cli, cli.flag("out") ?? "judge-cases")
    const { modelConfig } = await import("../walk/model.ts")
    const { runCases } = await import("./run.ts")
    const ran = await runCases(out, modelConfig(), line => process.stderr.write(`${line}\n`))
    if (ran.failed.length) process.exitCode = 1
    return cli.emit(ran, () => `ran ${ran.ran}, parsed ${ran.parsed}, failed ${ran.failed.length}`)
  }
  if (kind === "look") {
    const run = cli.flag("run-dir")
    const out = cli.flag("out")
    if (!(run && out)) cli.fail("usage", "judge look needs --run-dir <shoot dir> and --out <dir>", "Example: judge look --run-dir ~/.tmp/shots --out ~/.tmp/look")
    const bar = readFileSync(at(cli, cli.flag("bar") ?? join(process.env.HOME ?? "", ".tmp/dc-design/scenes/judge/BAR.md")), "utf8")
    if (cli.flags.has("cases")) {
      // One case folder per shot for the case runner: the picture is sent as an image; the scene is hidden.
      const result = lookCases(at(cli, run), at(cli, out), bar, { scenes: cli.flags.get("scenes") ?? null, size: cli.flag("size") ?? "phone", theme: cli.flag("theme") ?? "dark" })
      let ran: unknown = null
      if (cli.flags.has("run")) {
        const { modelConfig } = await import("../walk/model.ts")
        const { runCases } = await import("./run.ts")
        ran = await runCases(at(cli, out), modelConfig(), line => process.stderr.write(`${line}\n`))
      }
      return cli.emit({ ...result, ran }, () => `${result.written.length} look cases in ${out}`)
    }
    const result = context.writeJudgeSet({ bar, includeLoading: !cli.flags.has("skip-loading"), out: at(cli, out), runDir: at(cli, run), size: cli.flag("size") ?? "phone", theme: cli.flag("theme") ?? "dark" })
    return cli.emit(result, () => `look judge set in ${out}`)
  }
  if (kind === "mechanical") {
    // No model: each check a shoot measured on a drawn page is a finding; one per page, rule and element.
    const manifestPath = cli.flag("manifest")
    if (!manifestPath) cli.fail("usage", "judge mechanical needs --manifest <shoot manifest.json>", "Example: judge mechanical --manifest ~/.tmp/shots/manifest.json --ledger ~/.tmp/ledger.json")
    const { mechanicalFindings } = await import("./mechanical.ts")
    const findings = mechanicalFindings(at(cli, manifestPath), { skip: cli.flags.get("skip-rule") ?? ["no-page-kind", "tap-target-phone"] })
    const ledgerPath = cli.flag("ledger")
    let ledger: ReturnType<typeof addFindings> | null = null
    if (ledgerPath) {
      const book = readLedger(at(cli, ledgerPath))
      ledger = addFindings(book, findings, cli.flag("head") ?? "unknown")
      writeLedger(at(cli, ledgerPath), book)
    }
    return cli.emit({ findings: findings.length, ledger }, () => `${findings.length} mechanical findings${ledger ? `; ledger: ${ledger.added} added, ${ledger.seenAgain} seen again` : ""}`)
  }
  if (kind === "silent-faults") {
    const manifest = cli.flag("manifest")
    if (!manifest) cli.fail("usage", "judge silent-faults needs --manifest <a shoot --faults manifest>", "Example: judge silent-faults --manifest ~/.tmp/shots/manifest.json --traces ~/.tmp/dc-scenes-runs")
    const traces = traceFilesUnder((cli.flags.get("traces") ?? [join(process.env.HOME ?? "", ".tmp/dc-scenes-runs")]).map(dir => at(cli, dir)))
    const needs = controlsNeeding(traces)
    const check = silentCheck(at(cli, manifest), needs)
    const found = check.faults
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
      writeFileSync(join(at(cli, out), "silent-faults.json"), `${JSON.stringify({ checked: check.checked, controlsNeeding: Object.fromEntries([...needs].map(([dep, set]) => [dep, [...set]])), findings, notExercised: check.notExercised, traces: traces.length }, null, 2)}\n`)
    }
    const ledgerPath = cli.flag("ledger")
    let ledger: { added: number; seenAgain: number; reopened: number } | null = null
    if (ledgerPath) {
      const book = readLedger(at(cli, ledgerPath))
      ledger = addFindings(book, findings, cli.flag("head") ?? "unknown")
      // An open silent-faults entry on a page this run compared, and did not find again, is gone.
      for (const entry of book.entries.filter(item => item.status === "open" && item.recheck?.check === "silent-faults")) {
        const compared = check.checked.find(item => item.scene === entry.recheck!.world && item.page === entry.recheck!.page && entry.recheck!.dials.includes(`${item.dependency}=${item.dial}`))
        const again = findings.some(item => item.world === entry.recheck!.world && item.page === entry.recheck!.page && item.dials === entry.recheck!.dials.join(","))
        if (compared && !again) applyRecheck(entry, { how: `silent-faults compared ${compared.page} under ${compared.dependency}=${compared.dial} with a traced control; the page now says something`, kind: "gone" }, manifest, cli.flag("head") ?? "unknown")
      }
      writeLedger(at(cli, ledgerPath), book)
    }
    return cli.emit({ checked: check.checked.length, controlsNeeding: Object.fromEntries([...needs].map(([dep, set]) => [dep, [...set]])), findings, ledger, notExercised: check.notExercised.length, traces: traces.length }, () =>
      [`${findings.length} pages say nothing when a dependency fails, of ${check.checked.length} compared; ${check.notExercised.length} fault pages not exercised (controls from ${traces.length} traces)`, ...findings.map(item => `- ${item.title}`)].join("\n")
    )
  }
  let result: { out: string; written: string[]; skipped?: { page: string; why: string }[] }
  if (kind === "truth" || kind === "alike") result = await pageCases(context, kind)
  else if (kind === "job") result = jobCases(context)
  else return cli.fail("usage", `Unknown judge: ${kind ?? "(none)"}`, "Judges: truth, alike, job, look, silent-faults, mechanical; then run, collect")
  let ran: unknown = null
  if (cli.flags.has("run")) {
    const { modelConfig } = await import("../walk/model.ts")
    const { runCases } = await import("./run.ts")
    ran = await runCases(result.out, modelConfig(), line => process.stderr.write(`${line}\n`))
  }
  cli.emit({ cases: result.written, out: result.out, ran, skipped: result.skipped ?? [] }, () => `${result.written.length} ${kind} cases in ${result.out}${result.skipped?.length ? `; ${result.skipped.length} pages not shown: ${result.skipped.map(item => item.why).join("; ")}` : ""}${ran ? `; ran ${JSON.stringify(ran)}` : ""}`)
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
    const { observe, NOT_REPLAYED } = await import("../ledger/verify.ts")
    const { modelConfig } = await import("../walk/model.ts")
    let config: ReturnType<typeof modelConfig> | null = null
    try {
      config = modelConfig()
    } catch {
      config = null
    }
    for (const entry of book.entries.filter(item => (item.status === "open" || item.status === "fixed") && (!only || only.includes(item.id)))) {
      const recheck = entry.recheck
      const check = recheck?.check ?? entry.layers[0] ?? "unknown"
      if (!recheck || NOT_REPLAYED[check]) {
        // No world is started for a check this command cannot re-run.
        results.push({ id: entry.id, result: applyRecheck(entry, { kind: "inconclusive", why: recheck ? NOT_REPLAYED[check]! : "the entry has no recheck" }, "none", head) })
        continue
      }
      const scene = context.findScene(recheck.world)
      if (!scene) {
        results.push({ id: entry.id, result: `no world ${recheck.world}` })
        continue
      }
      const { withDials } = await import("../world/dials.ts")
      // The entry's own dials, then any --dial: a boot dial is turned after the steps (a restart).
      const dials = withDials(context.dialsFor(scene), recheck.dials)
      let world: Awaited<ReturnType<typeof startWorld>>
      try {
        world = await startWorld({ codeRoot: context.codeRoot, dials, scene: scene.id, then: overrides })
      } catch (error) {
        results.push({ id: entry.id, result: applyRecheck(entry, { kind: "inconclusive", why: `the world did not start: ${(error as Error).message.split("\n")[0]}` }, "none", head) })
        continue
      }
      try {
        const id = world.id
        const show = async () => {
          const screens = await pageScreens(id, recheck.page)
          const facts = await call(id, "/facts")
          if (facts.status !== 200) throw new Error(`facts answered ${facts.status}`)
          return { facts: JSON.stringify(facts.body, null, 2), screens }
        }
        const observation = await observe(entry, show, config)
        results.push({ id: entry.id, result: applyRecheck(entry, observation, world.runDir ?? world.id, head) })
      } finally {
        await stopWorld(world.id)
      }
    }
    writeLedger(file, book)
    return cli.emit({ results }, () => results.map(item => `${item.id}: ${item.result}`).join("\n") || "nothing to verify")
  }
  if (sub === "merge") {
    // A cheap model proposes same-fault pairs within one page and world state; the identity rule decides.
    const { modelConfig } = await import("../walk/model.ts")
    const { proposePairs } = await import("../ledger/ground.ts")
    const { mayMerge, merge } = await import("../ledger/ledger.ts")
    const config = modelConfig()
    const groups = new Map<string, typeof book.entries>()
    for (const entry of book.entries.filter(item => item.status === "open" || item.status === "candidate")) {
      const key = `${entry.identity.route}\n${entry.identity.state}`
      groups.set(key, [...(groups.get(key) ?? []), entry])
    }
    let proposed = 0
    let merged = 0
    let refused = 0
    for (const entries of groups.values()) {
      if (entries.length < 2) continue
      const pairs = await proposePairs(entries, config)
      proposed += pairs.length
      for (const [i, j] of pairs) {
        const a = entries[i]!
        const b = entries[j]!
        if (!(book.entries.includes(a) && book.entries.includes(b))) continue
        if (mayMerge(a, b)) {
          merge(book, a, b, head, config.model)
          merged++
        } else refused++
      }
    }
    writeLedger(file, book)
    const { mergeUsage } = await import("../ledger/ground.ts")
    return cli.emit({ entries: book.entries.length, merged, modelCalls: mergeUsage.calls, proposed, refused, tokens: mergeUsage.tokens }, () => `${proposed} pairs proposed, ${merged} merged, ${refused} refused by the identity rule; ${book.entries.length} entries`)
  }
  if (sub === "ground") {
    const { modelConfig } = await import("../walk/model.ts")
    const { ground } = await import("../ledger/ground.ts")
    const config = modelConfig()
    const limit = Number(cli.flag("limit") ?? 1000)
    const rank = (severity: string) => ["high", "medium", "low"].indexOf(severity)
    const todo = book.entries.filter(entry => (entry.status === "open" || entry.status === "candidate") && !entry.grounding).sort((a, b) => rank(a.severity) - rank(b.severity)).slice(0, limit)
    const verdicts: Record<string, number> = {}
    for (const entry of todo) {
      entry.grounding = await ground(entry, context.codeRoot, config)
      entry.groundedBy = entry.grounding.verdict === "real" ? "yes" : entry.grounding.verdict === "partly" ? "partly" : entry.grounding.verdict === "not a fault" ? "not a fault" : "not checked"
      entry.history.push({ at: new Date().toISOString(), event: `grounded: ${entry.grounding.verdict} (${entry.grounding.where ?? "no source"}) by ${entry.grounding.by}`, head })
      verdicts[entry.grounding.verdict] = (verdicts[entry.grounding.verdict] ?? 0) + 1
      writeLedger(file, book)
      process.stderr.write(`${entry.id}: ${entry.grounding.verdict} ${entry.grounding.where ?? ""}\n`)
    }
    return cli.emit({ grounded: todo.length, verdicts }, () => `${todo.length} grounded: ${JSON.stringify(verdicts)}`)
  }
  if (sub === "ground-cases") {
    // One folder per candidate for a strong second check (any agent; never the model that found it).
    const out = cli.flag("out")
    if (!out) cli.fail("usage", "ledger ground-cases needs --out <dir>", "Example: ledger ground-cases --ledger ~/.tmp/ledger.json --out ~/.tmp/ground")
    const { groundCases } = await import("../ledger/grounding.ts")
    const only = cli.flags.get("id") ?? null
    const layers = cli.flags.get("layers") ?? null
    const written = groundCases(book, at(cli, out), { layers, only })
    return cli.emit({ out: at(cli, out), written }, () => `${written.length} grounding cases in ${out}`)
  }
  if (sub === "ground-collect") {
    const out = cli.flag("out")
    if (!out) cli.fail("usage", "ledger ground-collect needs --out <dir>", "Example: ledger ground-collect --ledger ~/.tmp/ledger.json --out ~/.tmp/ground")
    const { collectGrounding } = await import("../ledger/grounding.ts")
    const result = collectGrounding(book, at(cli, out), head)
    writeLedger(file, book)
    return cli.emit(result, () => `${result.applied.length} applied (${result.applied.filter(item => item.status === "open").length} opened, ${result.applied.filter(item => item.status === "not a fault").length} not a fault); ${result.refused.length} refused; ${result.unanswered} unanswered`)
  }
  if (sub === "report") {
    const report = ledgerReport(book)
    return cli.emit({ entries: book.entries, report }, () => report)
  }
  cli.fail("usage", `Unknown ledger command: ${sub ?? "(none)"}`, "Use: ledger add | merge | ground | ground-cases | ground-collect | verify | report")
}
