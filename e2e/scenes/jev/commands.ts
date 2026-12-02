// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `scenes jev battery|first-press|calibrate`: Jev (TypeSafe System One) as a cheap, calibrated
 * pre-filter. Every request is one state and many atomic questions; every answer is cached by the
 * hash of exactly what was sent (model, state, questions), so a state that did not change is never
 * asked again; every output records the model version, tokens, dollars and seconds.
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { call, type Cli, startWorld, stopWorld } from "../hands/commands.ts"
import { jobs as allJobs } from "../jobs/index.ts"
import type { Job } from "../jobs/types.ts"
import type { Scene } from "../scene-types.ts"
import type { ShotRecord } from "../shoot.ts"
import type { Dials } from "../world/dials.ts"
import { BATTERY_VERSION, batteryRequest, DEFAULT_THRESHOLDS, propertyScores, type Thresholds } from "./battery.ts"
import { costOf, type JevConfig, jevConfig, type JevReply, type Question, reorder, systemOne } from "./client.ts"
import { type FactsByTopic, factsByTopic } from "./facts-now.ts"
import { type PageState, pageState } from "./page-state.ts"
import { addFindings, type NewFinding, readLedger, writeLedger } from "../ledger/ledger.ts"
import { hashOf, stableText } from "../reveal.ts"

export interface JevContext {
  readonly cli: Cli
  readonly codeRoot: string
  readonly findScene: (id: string) => Scene | null
  readonly dialsFor: (scene: Scene) => Dials
}

const at = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path)
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20)

/** One request, or its cached answer when exactly the same request was answered before. */
export async function ask(config: JevConfig, cacheDir: string, state: unknown, questions: Readonly<Record<string, Question>>): Promise<JevReply & { cached: boolean }> {
  const key = sha({ model: config.model, questions, state })
  const file = join(cacheDir, `${key}.json`)
  if (existsSync(file)) return { ...(JSON.parse(readFileSync(file, "utf8")) as JevReply), cached: true }
  const reply = await systemOne(config, state, questions)
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(file, JSON.stringify(reply))
  return { ...reply, cached: false }
}

/** Run `work` over `items`, at most `limit` at a time. */
async function pool<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.max(1, limit) }, async () => {
      for (let i = next++; i < items.length; i = next++) out[i] = await work(items[i]!, i)
    })
  )
  return out
}

interface Spend {
  requests: number
  cached: number
  inputTokens: number
  usd: number
  ms: number[]
  models: Set<string>
}
const newSpend = (): Spend => ({ cached: 0, inputTokens: 0, models: new Set(), ms: [], requests: 0, usd: 0 })
function account(spend: Spend, reply: JevReply & { cached: boolean }) {
  spend.models.add(reply.model)
  if (reply.cached) {
    spend.cached++
    return
  }
  const cost = costOf(reply)
  spend.requests++
  spend.inputTokens += cost.inputTokens
  spend.usd += cost.usd
  spend.ms.push(cost.ms)
}
const spendReport = (spend: Spend) => {
  const sorted = [...spend.ms].sort((a, b) => a - b)
  return {
    cachedRequests: spend.cached,
    inputTokens: spend.inputTokens,
    inputTokensPerRequest: spend.requests ? Math.round(spend.inputTokens / spend.requests) : 0,
    models: [...spend.models],
    requests: spend.requests,
    secondsPerRequest: { median: sorted.length ? sorted[Math.floor(sorted.length / 2)]! / 1000 : 0, p90: sorted.length ? sorted[Math.floor(sorted.length * 0.9)]! / 1000 : 0 },
    usd: Math.round(spend.usd * 1e5) / 1e5,
    usdPerRequest: spend.requests ? Math.round((spend.usd / spend.requests) * 1e7) / 1e7 : 0,
  }
}

export function readThresholds(file: string | undefined): Thresholds {
  if (!file) return DEFAULT_THRESHOLDS
  const body = JSON.parse(readFileSync(at(file), "utf8")) as { thresholds?: Thresholds }
  return { ...DEFAULT_THRESHOLDS, ...(body.thresholds ?? {}) }
}

/** The battery on one page: one request, its scores, its candidate findings. */
export async function batteryOn(config: JevConfig, cacheDir: string, page: PageState, facts: FactsByTopic | null, thresholds: Thresholds) {
  const request = batteryRequest(page, facts)
  const reply = await ask(config, cacheDir, request.state, request.questions)
  const scores = propertyScores(page, request.index, reply.answers as never)
  return { findings: scores.filter(item => item.score >= thresholds[item.property]), index: request.index, questions: Object.keys(request.questions).length, reply, scores }
}

/** A shot's identity across runs: the same scene, page, size, theme and opened control. */
export const stateKey = (shot: Pick<ShotRecord, "scene" | "page" | "size" | "theme" | "loading"> & { reveal?: { name: string } }) =>
  [shot.scene, shot.page, shot.size.name, shot.theme, shot.loading ? "loading" : "", shot.reveal ? `open:${shot.reveal.name}` : ""].join("|")

async function battery(context: JevContext) {
  const cli: Cli = context.cli
  const manifestPath = cli.flag("manifest")
  const out = cli.flag("out")
  if (!(manifestPath && out)) cli.fail("usage", "jev battery needs --manifest <shoot manifest.json> and --out <dir>", "Example: jev battery --manifest ~/.tmp/shots/manifest.json --out ~/.tmp/jev")
  const runDir = dirname(at(manifestPath))
  const manifest = JSON.parse(readFileSync(at(manifestPath), "utf8")) as { codeRev: string; shots: (ShotRecord & { reveal?: { name: string } })[] }
  const config = jevConfig()
  const thresholds = readThresholds(cli.flag("thresholds"))
  const only = cli.flag("scene") ? new RegExp(cli.flag("scene")!) : null
  const changedFile = cli.flag("changed-only")
  const judged = changedFile && existsSync(at(changedFile)) ? (JSON.parse(readFileSync(at(changedFile), "utf8")) as Record<string, { text: string }>) : null
  // The battery reads words, not pictures: one theme stands for both (the text is the same), unless asked.
  const themes = cli.flags.get("theme") ?? ["light"]
  const sizes = cli.flags.get("size") ?? ["phone", "desktop"]
  const shots = manifest.shots.filter(shot => !shot.loading && shot.see && themes.includes(shot.theme) && sizes.includes(shot.size.name) && (!only || only.test(shot.scene)))
  const todo = shots.filter(shot => !judged || judged[stateKey(shot)]?.text !== shot.hash?.text)
  const cacheDir = join(at(out), "cache")
  const spend = newSpend()
  mkdirSync(join(at(out), "states"), { recursive: true })
  const results = await pool(todo, Number(cli.flag("concurrency") ?? 4), async shot => {
    const page = pageState(readFileSync(join(runDir, shot.see!), "utf8"))
    const facts = shot.facts && existsSync(join(runDir, shot.facts)) ? factsByTopic(JSON.parse(readFileSync(join(runDir, shot.facts), "utf8"))) : null
    try {
      const result = await batteryOn(config, cacheDir, page, facts, thresholds)
      account(spend, result.reply)
      const record = {
        answers: result.reply.answers,
        cached: result.reply.cached,
        facts,
        factsFile: shot.facts ? join(runDir, shot.facts) : null,
        findings: result.findings,
        hash: shot.hash,
        index: result.index,
        key: stateKey(shot),
        model: result.reply.model,
        ms: result.reply.ms,
        page: shot.page,
        picture: join(runDir, shot.picture),
        questions: result.questions,
        scene: shot.scene,
        see: join(runDir, shot.see!),
        state: page,
        usage: result.reply.usage,
        version: BATTERY_VERSION,
      }
      const file = join(at(out), "states", `${basename(shot.picture, ".png")}.battery.json`)
      writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`)
      process.stderr.write(`${result.reply.cached ? "cached" : `${result.reply.ms}ms`} ${result.findings.length} findings ${basename(file)}\n`)
      return { file, findings: result.findings.length, found: result.findings, shot }
    } catch (error) {
      process.stderr.write(`FAILED ${shot.picture}: ${(error as Error).message}\n`)
      return { error: (error as Error).message, file: null, findings: 0, found: [], shot }
    }
  })
  const summary = {
    codeRev: manifest.codeRev,
    failed: results.filter(item => item.file === null).map(item => ({ error: (item as { error?: string }).error, picture: item.shot.picture })),
    findings: results.reduce((n, item) => n + item.findings, 0),
    judgedBefore: judged ? Object.keys(judged).length : 0,
    model: config.model,
    spend: spendReport(spend),
    states: shots.length,
    statesAsked: todo.length,
    thresholds,
  }
  writeFileSync(join(at(out), "battery.json"), `${JSON.stringify(summary, null, 2)}\n`)
  const ledgerPath = cli.flag("ledger")
  if (ledgerPath) {
    // Every finding is a candidate: the battery is a pre-filter, never the last word.
    const findings: NewFinding[] = results.flatMap(item =>
      item.file
        ? item.found.map(found => {
            const [scene, variant] = item.shot.scene.split("~") as [string, string | undefined]
            return {
              dials: variant ? variant.split("~")[0]!.replace("-", "=") : "",
              element: found.element,
              evidence: item.file!,
              kind: found.property,
              layer: "jev",
              page: item.shot.page,
              quote: found.quote,
              severity: found.property === "jargon" || found.property === "confusable-controls" ? "low" : "medium",
              title: `${found.property}: "${found.quote.slice(0, 120)}" (score ${found.score.toFixed(2)})`,
              world: scene,
            }
          })
        : []
    )
    const book = readLedger(at(ledgerPath))
    const added = addFindings(book, findings, cli.flag("head") ?? manifest.codeRev)
    writeLedger(at(ledgerPath), book)
    process.stderr.write(`ledger: ${added.added} added, ${added.seenAgain} seen again\n`)
  }
  if (cli.flags.has("record") && changedFile) {
    // The states just judged become the judged head: their hashes are what a judge has now seen.
    const now = judged ?? {}
    for (const item of results) if (item.file) now[stateKey(item.shot)] = { text: item.shot.hash!.text, ...(item.shot.hash ? { picture: item.shot.hash.picture } : {}) } as { text: string }
    writeFileSync(at(changedFile), `${JSON.stringify(now, null, 2)}\n`)
  }
  cli.emit(summary, () => `${summary.statesAsked} of ${summary.states} states asked (${summary.spend.requests} requests, ${summary.spend.cachedRequests} cached, $${summary.spend.usd}); ${summary.findings} candidate findings; model ${[...spend.models].join(", ")}`)
}

// --- First press -----------------------------------------------------------------------------

const PERSON = "A person using DataConnect, a personal data app, on a phone. Not an engineer. Knows only what is on the screen."

/** Read the current page as screens, scrolling down, then scroll back to the top. */
async function readWholePage(id: string): Promise<{ text: string; url: string; browserDialog: boolean }> {
  const screens: string[] = []
  let shown = (await call(id, "/see", {})).body
  const url = String(shown.url ?? "")
  // A browser dialog (confirm, alert) blocks the page: read it as it is, never scroll under it.
  if (/^A (confirm|alert|prompt|beforeunload) dialog is open/m.test(String(shown.screen))) return { browserDialog: true, text: String(shown.screen), url }
  let scrolled = 0
  for (let n = 1; n <= 8; n++) {
    screens.push(`--- screen ${n} ---\n${shown.screen}`)
    if (!/more below/.test(shown.screen)) break
    const next = await call(id, "/act", { args: ["scroll", "down"] })
    if (next.status !== 200 || next.body.change === "nothing changed") break
    scrolled++
    shown = next.body
  }
  for (let i = 0; i < scrolled + 1; i++) await call(id, "/act", { args: ["scroll", "up"] })
  return { browserDialog: false, text: screens.join("\n\n"), url }
}

/** Press the first control whose name contains `name`, scrolling down to find it. */
async function pressNamed(id: string, name: string): Promise<boolean> {
  for (let n = 0; n < 8; n++) {
    const shown = (await call(id, "/see", {})).body
    const control = (shown.controls ?? []).find((item: { name: string; state: string[] }) => item.name.toLowerCase().includes(name.toLowerCase()) && !item.state.includes("disabled"))
    if (control) {
      const pressed = await call(id, "/act", { args: ["press", String(control.n)], observation: shown.observation })
      return pressed.status === 200
    }
    if (!/more below/.test(shown.screen)) return false
    await call(id, "/act", { args: ["scroll", "down"] })
  }
  return false
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40) || "control"

export function firstPressRequest(job: Job, page: PageState, valid: readonly string[]) {
  const options: { key: string; index: number; valid: boolean; criteria: Record<string, unknown> }[] = []
  const used = new Set<string>()
  page.controls.forEach((control, index) => {
    if (control.state.includes("disabled") || !control.says) return
    let key = `${control.role}_${slug(control.says)}`
    while (used.has(key)) key = `${key}_2`
    used.add(key)
    options.push({
      criteria: { role: control.role, says: control.says, where: control.where.under ? `under "${control.where.under}"` : "at the top of the page", ...(control.where.screen > 1 ? { needs_scrolling: true } : {}) },
      index,
      key,
      valid: valid.some(name => control.says.toLowerCase().includes(name.toLowerCase())),
    })
  })
  const state = { goal: job.sentence, ...(job.knows ? { knows: job.knows } : {}), page: { address: page.address, lines: page.lines, title: page.title }, person: PERSON }
  const instructions = { focus: "Pick what this person would actually press, judging only by what the page shows.", question: "You are the person in `person`, looking at `page`, and you want `goal`. Which control do you press next?" }
  const questions: Record<string, Question> = {}
  // Three orders: Jev leans to the first option (model-jaggedness #8); code checks the answer holds.
  const orders = [options, [...options].reverse(), reorder(options, 7)]
  orders.forEach((order, k) => {
    questions[`next_${k}`] = { criteria: Object.fromEntries(order.map(option => [option.key, option.criteria])), instructions, type: "choice" }
  })
  questions.any = {
    criteria: {
      false: { what: "No control on the page leads toward `goal`; the person would have to go somewhere else first" },
      true: { what: "At least one control on the page is a sensible next step toward `goal`" },
    },
    instructions: "Is there any control on `page` that the person in `person` would press as their next step toward `goal`?",
    type: "noul",
  }
  return { options, questions, state }
}

export function readFirstPress(options: ReturnType<typeof firstPressRequest>["options"], answers: JevReply["answers"]) {
  const validKeys = new Set(options.filter(option => option.valid).map(option => option.key))
  const perOrder = [0, 1, 2].map(k => answers[`next_${k}`] as { choice: string; probabilities: Record<string, number> } | undefined).filter(Boolean) as { choice: string; probabilities: Record<string, number> }[]
  const pValid = perOrder.map(answer => Object.entries(answer.probabilities).filter(([key]) => validKeys.has(key)).reduce((sum, [, p]) => sum + p, 0))
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)
  const avg = new Map<string, number>()
  for (const answer of perOrder) for (const [key, p] of Object.entries(answer.probabilities)) avg.set(key, (avg.get(key) ?? 0) + p / perOrder.length)
  const competitor = [...avg].filter(([key]) => !validKeys.has(key)).sort((a, b) => b[1] - a[1])[0] ?? null
  const says = (key: string) => (options.find(option => option.key === key)?.criteria.says as string | undefined) ?? key
  return {
    any: (answers.any as { noul?: number } | undefined)?.noul ?? null,
    choices: perOrder.map(answer => says(answer.choice)),
    competitor: competitor ? { p: Math.round(competitor[1] * 1000) / 1000, says: says(competitor[0]) } : null,
    held: perOrder.every(answer => answer.choice === perOrder[0]!.choice),
    pValid: Math.round(mean(pValid) * 1000) / 1000,
    spread: Math.round((Math.max(...pValid) - Math.min(...pValid)) * 1000) / 1000,
    validOptions: options.filter(option => option.valid).map(option => option.criteria.says as string),
  }
}

async function firstPress(context: JevContext) {
  const cli: Cli = context.cli
  const out = cli.flag("out")
  if (!out) cli.fail("usage", "jev first-press needs --out <dir>", "Example: jev first-press --out ~/.tmp/jev-first --job update-one")
  const from = cli.flag("from")
  if (from) {
    // Ingest an earlier run's rows into the ledger without starting a world.
    const earlier = JSON.parse(readFileSync(at(from), "utf8")) as { rows: Record<string, unknown>[] }
    return firstPressLedger(cli, earlier.rows, at(from))
  }
  const wanted = cli.flags.get("job")
  const skip = cli.flags.get("skip-job") ?? []
  const chosen = allJobs.filter(job => !job.blocked && job.worlds.length && (!wanted || wanted.includes(job.id)) && !skip.includes(job.id))
  const config = jevConfig()
  const cacheDir = join(at(out), "cache")
  const spend = newSpend()
  const rows: Record<string, unknown>[] = []
  const low = Number(cli.flag("low") ?? 0.5)
  for (const job of chosen) {
    const worldId = job.worlds[0]!
    const scene = context.findScene(worldId)
    if (!scene) continue
    let world: Awaited<ReturnType<typeof startWorld>> | null = null
    try {
      world = await startWorld({ codeRoot: context.codeRoot, dials: context.dialsFor(scene), minutes: 20, scene: scene.id })
      if (job.start !== "/") await call(world.id, "/act", { args: ["open", job.start] })
      // The pages along the job's shortest path: code presses the path; Jev only judges each page.
      const steps = job.shortestPath.length ? job.shortestPath : job.validFirstSteps.slice(0, 1)
      for (let i = 0; i < steps.length; i++) {
        const whole = await readWholePage(world.id)
        const page = pageState(whole.text)
        const valid = i === 0 ? [...new Set([...job.validFirstSteps, steps[0]!])] : [steps[i]!]
        const request = firstPressRequest(job, page, valid)
        if (!request.options.some(option => option.valid)) {
          rows.push({ job: job.id, note: `no control on this page matches ${valid.join(" / ")}`, page: page.address, step: i, world: worldId })
          break
        }
        const reply = await ask(config, cacheDir, request.state, request.questions)
        account(spend, reply)
        const read = readFirstPress(request.options, reply.answers)
        const candidate = read.pValid < low ? (read.any !== null && read.any < 0.3 ? "no control here a person would press for this job" : `a person would likely press "${read.competitor?.says}" instead`) : null
        rows.push({ job: job.id, ...read, candidate, cached: reply.cached, model: reply.model, ms: reply.ms, page: page.address, pathVerified: !!job.pathVerified, sentence: job.sentence, step: i, tokens: reply.usage.input_tokens, world: worldId })
        process.stderr.write(`${job.id} step ${i} ${page.address}: pValid ${read.pValid} spread ${read.spread} held ${read.held}${candidate ? ` CANDIDATE: ${candidate}` : ""}\n`)
        // A browser dialog asks to confirm a change: judge it, never answer it (the world would change).
        if (whole.browserDialog) break
        if (i + 1 < steps.length && !(await pressNamed(world.id, steps[i]!))) {
          rows.push({ job: job.id, note: `could not press "${steps[i]}" to reach the next page`, page: page.address, step: i, world: worldId })
          break
        }
      }
    } catch (error) {
      rows.push({ error: (error as Error).message.split("\n")[0], job: job.id, world: worldId })
    } finally {
      if (world) await stopWorld(world.id).catch(() => false)
    }
  }
  mkdirSync(at(out), { recursive: true })
  const summary = { low, model: config.model, rows, spend: spendReport(spend) }
  writeFileSync(join(at(out), "first-press.json"), `${JSON.stringify(summary, null, 2)}\n`)
  firstPressLedger(cli, rows, join(at(out), "first-press.json"))
  cli.emit(summary, () => rows.map(row => `${row.job} ${row.step ?? ""} ${row.page ?? ""} pValid=${row.pValid ?? "-"} ${row.candidate ?? row.note ?? row.error ?? ""}`).join("\n"))
}

/** First-press candidates into the ledger (`--ledger`), each a candidate: the valid-step lists are hand-made and can be incomplete. */
function firstPressLedger(cli: Cli, rows: readonly Record<string, unknown>[], evidence: string) {
  const ledgerPath = cli.flag("ledger")
  if (ledgerPath) {
    const findings: NewFinding[] = rows
      .filter(row => row.candidate)
      .map(row => ({
        dials: "",
        element: `next step for "${row.job}"`,
        evidence,
        kind: String(row.candidate).startsWith("no control") ? "no control for the job" : "first press misleads",
        layer: "first-press",
        page: String(row.page),
        quote: (row.competitor as { says?: string } | null)?.says ?? String(row.page),
        severity: "medium",
        title: `"${row.sentence}": on ${row.page}, ${row.candidate} (probability on a right step ${row.pValid}, spread ${row.spread})`,
        world: String(row.world),
      }))
    const book = readLedger(at(ledgerPath))
    const added = addFindings(book, findings, cli.flag("head") ?? "unknown")
    writeLedger(at(ledgerPath), book)
    process.stderr.write(`ledger: ${added.added} added, ${added.seenAgain} seen again\n`)
  }
}

/**
 * `jev walk-states --walks <dir> --out <dir>`: the screens walks reached (after each act), as a
 * manifest the battery reads. States reached by doing a job (a failed Update, a confirm) are states
 * too; one per distinct screen.
 */
function walkStates(context: JevContext) {
  const cli: Cli = context.cli
  const walks = cli.flag("walks")
  const out = cli.flag("out")
  if (!(walks && out)) cli.fail("usage", "jev walk-states needs --walks <dir> and --out <dir>", "Example: jev walk-states --walks ~/.tmp/walks --out ~/.tmp/walk-states")
  mkdirSync(join(at(out), "screens"), { recursive: true })
  const shots: Record<string, unknown>[] = []
  const seen = new Set<string>()
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const here = join(dir, entry.name)
      if (entry.isDirectory()) visit(here)
      else if (entry.name === "walk.json") {
        const walk = JSON.parse(readFileSync(here, "utf8")) as { world: string; fault?: { dials: string[] } | null; trace: { screen: string | null; url: string | null }[] }
        const dials = walk.fault?.dials ?? []
        for (const step of walk.trace) {
          if (!step.screen) continue
          const text = hashOf(stableText(step.screen))
          const key = `${walk.world}|${dials.join(",")}|${text}`
          if (seen.has(key)) continue
          seen.add(key)
          const name = `walk-${sha(key).slice(0, 12)}`
          writeFileSync(join(at(out), "screens", `${name}.see.txt`), step.screen)
          const path = (() => {
            try {
              return new URL(step.url ?? "/", "http://x").pathname
            } catch {
              return step.url ?? "/"
            }
          })()
          shots.push({ hash: { picture: "", text }, loading: false, page: path, picture: `screens/${name}.png`, scene: dials.length ? `${walk.world}~${dials[0]!.replace("=", "-")}~walk` : walk.world, see: `screens/${name}.see.txt`, size: { name: "phone" }, theme: "light", walk: here })
        }
      }
    }
  }
  visit(at(walks))
  writeFileSync(join(at(out), "manifest.json"), `${JSON.stringify({ codeRev: "walks", shots }, null, 2)}\n`)
  cli.emit({ out: at(out), states: shots.length }, () => `${shots.length} distinct screens from walks in ${out}/manifest.json`)
}

export async function jevCommand(context: JevContext) {
  const sub = context.cli.positional[0]
  if (sub === "walk-states") return walkStates(context)
  if (sub === "battery") return battery(context)
  if (sub === "first-press") return firstPress(context)
  if (sub === "calibrate") {
    const { calibrate } = await import("./calibrate.ts")
    return calibrate(context.cli)
  }
  context.cli.fail("usage", `Unknown jev command: ${sub ?? "(none)"}`, "Use: jev battery | first-press | calibrate | walk-states")
}
