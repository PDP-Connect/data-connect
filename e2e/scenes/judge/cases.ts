// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Judge cases: one self-contained folder per case, holding the inputs and a TASK.md assembled
 * from the prompt files in prompts/. Any agent can judge a folder; `--run` sends it to the model
 * endpoint. A judge writes `findings.json` beside the inputs; `judge collect` reads them back.
 * Task files never hold the answer key, earlier findings or the product's code.
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { call } from "../hands/commands.ts"
import type { WalkResult } from "../walk/walk.ts"

const PROMPTS = join(import.meta.dirname, "prompts")
const prompt = (name: string) => readFileSync(join(PROMPTS, `${name}.md`), "utf8")

export type JudgeKind = "truth" | "alike" | "job" | "look"

export interface CaseMeta {
  readonly kind: JudgeKind
  readonly id: string
  readonly page?: string
  /** The scene path asked for, when it forwarded to `page`. */
  readonly requested?: string
  readonly world: string
  readonly dials: string
  readonly files: readonly string[]
  /** Pictures sent to the model as images (look); also listed in `files`. */
  readonly pictures?: readonly string[]
  /** What the judge may see of this case.json (look hides the scene, whose name tells the intended state). */
  readonly shown?: Readonly<Record<string, unknown>>
  /** The hash of the inputs and task; findings.json must carry the same one to count. */
  readonly inputs?: string
}

export class PageError extends Error {}

/** The path part of a URL, ids kept: the page a person is on. */
const pathOf = (url: string) => {
  try {
    return new URL(url).pathname.replace(/\/$/, "") || "/"
  } catch {
    return url
  }
}

/** Where a page may not end: the sign-in and OAuth pages, the not-found and error pages (the consent page is a real page). */
export const NOT_THE_PAGE = { routes: /^\/(owner|oauth)(\/|$)/, words: /^# (This page does not exist\.|This page could not be loaded\.|.+ couldn.t load\.)$/m }

/** A scene path as a pattern: placeholders ({conn:a}, ...) match one path segment. */
export const pathPattern = (path: string) => new RegExp(`^${pathOf(new URL(path.replace(/\{[\w:-]+\}/g, "PLACEHOLDER"), "http://x").href).replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/PLACEHOLDER/g, "[^/]+")}$`)

/**
 * Every screen of a page as a person scrolls it, from the top. Throws PageError when the page did
 * not open, or ended on the sign-in, not-found or error page: no case is made for a page that was
 * not shown. A redirect to another console page (a scene path that forwards by design) is kept,
 * and the page it landed on is returned. Content past the last screen read is marked.
 */
export async function pageScreens(worldId: string, path: string, maxScreens = 12): Promise<string> {
  return (await pageShown(worldId, path, maxScreens)).screens
}

export async function pageShown(worldId: string, path: string, maxScreens = 12): Promise<{ screens: string; landed: string; redirected: boolean }> {
  const opened = await call(worldId, "/act", { args: ["open", path] })
  if (opened.status !== 200) throw new PageError(`${path} did not open: ${opened.body?.error?.message ?? opened.status}`)
  const first = await call(worldId, "/see")
  if (first.status !== 200) throw new PageError(`${path}: see answered ${first.status}`)
  const landed = pathOf(String(first.body.url ?? ""))
  if (NOT_THE_PAGE.routes.test(landed)) throw new PageError(`${path} ended on ${landed}`)
  if (NOT_THE_PAGE.words.test(String(first.body.screen ?? ""))) throw new PageError(`${path} showed the not-found or error page`)
  const redirected = !pathPattern(path).test(landed)
  const screens: string[] = []
  let screen = first.body.screen as string
  for (let n = 1; ; n++) {
    screens.push(`--- screen ${n} ---\n${screen}`)
    if (!/more below/.test(screen)) break
    if (n >= maxScreens) {
      screens.push(`--- not read: the page goes on below screen ${n} ---`)
      break
    }
    const next = await call(worldId, "/act", { args: ["scroll", "down"] })
    if (next.status !== 200) {
      screens.push(`--- not read: scrolling failed after screen ${n} (${next.body?.error?.message ?? next.status}) ---`)
      break
    }
    if (next.body.change === "nothing changed") {
      screens.push(`--- not read: the page says there is more below screen ${n}, but scrolling changed nothing ---`)
      break
    }
    screen = next.body.screen as string
  }
  return { landed, redirected, screens: screens.join("\n\n") }
}

/** A hash of a case's inputs: an answer is valid only for the inputs it was given. */
export const inputsHash = (files: Readonly<Record<string, string | Buffer>>, task: string) =>
  createHash("sha256")
    .update(JSON.stringify([task, Object.entries(files).map(([name, body]) => [name, typeof body === "string" ? body : createHash("sha256").update(body).digest("hex")]).sort(([a], [b]) => String(a).localeCompare(String(b)))]))
    .digest("hex")
    .slice(0, 16)

export function writeCase(out: string, meta: Omit<CaseMeta, "files">, files: Readonly<Record<string, string | Buffer>>, extraTask = ""): string {
  const dir = join(out, meta.id)
  mkdirSync(dir, { recursive: true })
  const task = `${prompt(meta.kind)}\n${extraTask}${extraTask ? "\n" : ""}${prompt("common")}`
  const inputs = inputsHash(files, task)
  const before = existsSync(join(dir, "case.json")) ? (JSON.parse(readFileSync(join(dir, "case.json"), "utf8")) as CaseMeta).inputs : undefined
  // New inputs make an earlier answer stale: it is removed, never inherited.
  if (before !== inputs) for (const name of ["findings.json", "answer.md"]) rmSync(join(dir, name), { force: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  const full: CaseMeta = { ...meta, files: Object.keys(files), inputs }
  writeFileSync(join(dir, "case.json"), `${JSON.stringify(full, null, 2)}\n`)
  writeFileSync(join(dir, "TASK.md"), task)
  return dir
}

/** A walk as the job judge reads it: the sentence, each screen, each action and change. No facts. */
export function walkMarkdown(walk: WalkResult, sentence: string): string {
  const lines = [`# Walk: ${walk.job} in ${walk.world}`, "", `The owner's sentence: "${sentence}"`, `View: ${walk.view}. How it ended: the walker said ${walk.said.result ?? "nothing"}${walk.said.why ? `: "${walk.said.why}"` : ""}.`, ""]
  if (walk.fault) {
    lines.push(
      "## Fault world",
      `Something this job needs was failing on purpose: ${walk.fault.dials.join(", ")}.`,
      `The job's check on the stored state after the walk: ${walk.outcome ? `${walk.outcome.passed === null ? "could not tell" : walk.outcome.passed ? "done" : "not done"} (${walk.outcome.why})` : "not run"}.`,
      "Give `faultVerdict` in your answer (see TASK.md).",
      ""
    )
  }
  for (const step of walk.trace) {
    lines.push(`## Step ${step.n}: ${step.tool}${step.tool === "act" ? ` ${JSON.stringify(step.args)}${step.control ? ` (on "${step.control}")` : ""}` : ""}`)
    if (step.thought) lines.push(`The walker wrote: "${step.thought}"`)
    if (step.choice) {
      // The choice walker writes nothing; how sure it was, and what else it weighed, is the evidence.
      const describe = (option: string) => step.choice!.options?.[option] ?? option
      const others = step.choice.probabilities.slice(1, 4).filter(([, p]) => p >= 0.05).map(([option, p]) => `${describe(option)} (${p.toFixed(2)})`)
      lines.push(`The walker chose: ${describe(step.choice.chosen)}, confidence ${step.choice.confidence.toFixed(2)}${others.length ? `; it also weighed: ${others.join("; ")}` : ""}${step.choice.confidence < 0.5 ? ". LOW CONFIDENCE: the screen did not make the next step clear." : ""}`)
    }
    if (step.error) lines.push(`It failed: ${step.error}`)
    if (step.change) lines.push(`What changed: ${step.change}`)
    if (step.screen) lines.push("Screen after:", "```", step.screen, "```")
    lines.push("")
  }
  return lines.join("\n")
}

export interface Finding {
  readonly page?: string
  readonly world?: string
  readonly dials?: string
  readonly visible?: string
  readonly did?: string
  readonly consequence?: string
  readonly kind?: string
  readonly element?: string
  readonly severity?: string
  readonly evidence?: string
}

const KINDS = ["contradicts-facts", "omits-needed-fact", "no-cause", "no-next-step", "unexplained-difference", "hesitation", "wrong-turn", "misled", "other"]

/** Why a finding is not usable, or null: it must quote the screen, name a kind, a severity and an element. */
export function invalidFinding(finding: unknown): string | null {
  if (!finding || typeof finding !== "object") return "not an object"
  const value = finding as Record<string, unknown>
  for (const field of ["visible", "consequence", "element"]) if (typeof value[field] !== "string" || !(value[field] as string).trim()) return `no ${field}`
  if (!KINDS.includes(String(value.kind))) return `unknown kind ${String(value.kind)}`
  if (!["high", "medium", "low"].includes(String(value.severity))) return `unknown severity ${String(value.severity)}`
  return null
}

/**
 * Every case folder's findings, with the case it came from. A case counts as answered only when
 * its findings.json was written for its current inputs and is a findings list; others are listed
 * as unanswered or invalid, so a reader of the findings alone is not told "no faults".
 */
export function collect(out: string): {
  cases: number
  answered: number
  complete: boolean
  unanswered: string[]
  invalid: string[]
  dropped: { case: string; why: string }[]
  findings: (Finding & { case: string; judge: JudgeKind })[]
} {
  const findings: (Finding & { case: string; judge: JudgeKind })[] = []
  const unanswered: string[] = []
  const invalid: string[] = []
  const dropped: { case: string; why: string }[] = []
  let cases = 0
  let answered = 0
  const walkDirs = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (!name.isDirectory()) continue
      const here = join(dir, name.name)
      if (existsSync(join(here, "case.json"))) {
        cases++
        const meta = JSON.parse(readFileSync(join(here, "case.json"), "utf8")) as CaseMeta
        if (!existsSync(join(here, "findings.json"))) {
          unanswered.push(here)
          continue
        }
        let body: { findings?: unknown; inputs?: string }
        try {
          body = JSON.parse(readFileSync(join(here, "findings.json"), "utf8"))
        } catch {
          invalid.push(here)
          continue
        }
        if (!Array.isArray(body.findings) || (meta.inputs && body.inputs !== meta.inputs)) {
          invalid.push(here)
          continue
        }
        answered++
        for (const finding of body.findings) {
          const why = invalidFinding(finding)
          if (why) dropped.push({ case: here, why })
          else findings.push({ ...(finding as Finding), case: here, dials: meta.dials, judge: meta.kind, page: meta.page, world: meta.world })
        }
      } else walkDirs(here)
    }
  }
  if (existsSync(out)) walkDirs(out)
  return { answered, cases, complete: answered === cases, dropped, findings, invalid, unanswered }
}
