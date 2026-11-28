// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Judge cases: one self-contained folder per case, holding the inputs and a TASK.md assembled
 * from the prompt files in prompts/. Any agent can judge a folder; `--run` sends it to the model
 * endpoint. A judge writes `findings.json` beside the inputs; `judge collect` reads them back.
 * Task files never hold the answer key, earlier findings or the product's code.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { call } from "../hands/commands.ts"
import type { WalkResult } from "../walk/walk.ts"

const PROMPTS = join(import.meta.dirname, "prompts")
const prompt = (name: string) => readFileSync(join(PROMPTS, `${name}.md`), "utf8")

export type JudgeKind = "truth" | "alike" | "job"

export interface CaseMeta {
  readonly kind: JudgeKind
  readonly id: string
  readonly page?: string
  readonly world: string
  readonly dials: string
  readonly files: readonly string[]
}

/** Every screen of a page as a person scrolls it, from the top. */
export async function pageScreens(worldId: string, path: string): Promise<string> {
  await call(worldId, "/act", { args: ["open", path] })
  const screens: string[] = []
  let screen = (await call(worldId, "/see")).body.screen as string
  for (let n = 1; n <= 12; n++) {
    screens.push(`--- screen ${n} ---\n${screen}`)
    if (!/more below/.test(screen)) break
    const next = await call(worldId, "/act", { args: ["scroll", "down"] })
    if (next.status >= 400 || next.body.change === "nothing changed") break
    screen = next.body.screen as string
  }
  return screens.join("\n\n")
}

export function writeCase(out: string, meta: Omit<CaseMeta, "files">, files: Readonly<Record<string, string>>): string {
  const dir = join(out, meta.id)
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  const full: CaseMeta = { ...meta, files: Object.keys(files) }
  writeFileSync(join(dir, "case.json"), `${JSON.stringify(full, null, 2)}\n`)
  writeFileSync(join(dir, "TASK.md"), `${prompt(meta.kind)}\n${prompt("common")}`)
  return dir
}

/** A walk as the job judge reads it: the sentence, each screen, each action and change. No facts. */
export function walkMarkdown(walk: WalkResult, sentence: string): string {
  const lines = [`# Walk: ${walk.job} in ${walk.world}${walk.dials ? "" : ""}`, "", `The owner's sentence: "${sentence}"`, `View: ${walk.view}. How it ended: the walker said ${walk.said.result ?? "nothing"}${walk.said.why ? `: "${walk.said.why}"` : ""}.`, ""]
  for (const step of walk.trace) {
    lines.push(`## Step ${step.n}: ${step.tool}${step.tool === "act" ? ` ${JSON.stringify(step.args)}${step.control ? ` (on "${step.control}")` : ""}` : ""}`)
    if (step.thought) lines.push(`The walker wrote: "${step.thought}"`)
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

/** Every case folder's findings, with the case it came from. */
export function collect(out: string): { cases: number; answered: number; findings: (Finding & { case: string; judge: JudgeKind })[] } {
  const findings: (Finding & { case: string; judge: JudgeKind })[] = []
  let cases = 0
  let answered = 0
  const walkDirs = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (!name.isDirectory()) continue
      const here = join(dir, name.name)
      if (existsSync(join(here, "case.json"))) {
        cases++
        const meta = JSON.parse(readFileSync(join(here, "case.json"), "utf8")) as CaseMeta
        if (existsSync(join(here, "findings.json"))) {
          answered++
          const body = JSON.parse(readFileSync(join(here, "findings.json"), "utf8")) as { findings?: Finding[] }
          for (const finding of body.findings ?? []) findings.push({ case: here, judge: meta.kind, page: meta.page, world: meta.world, dials: meta.dials, ...finding })
        }
      } else walkDirs(here)
    }
  }
  if (existsSync(out)) walkDirs(out)
  return { answered, cases, findings }
}
