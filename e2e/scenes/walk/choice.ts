// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The choice walker (`walk --walker choice`): each step is one TypeSafe System One request (Jev)
 * whose state is the owner's sentence, a short persona, what was done so far and the current
 * screen, and whose main question is a Choice over what can be done now: each numbered control,
 * scroll, back, Enter after typing. Whether to stop is asked apart, as two yes/no questions (Noul)
 * in the same request: is the goal already reached, and does the screen say it cannot be done here.
 * Code stops when either is at least STOP_AT; otherwise it takes the chosen action. (A first version
 * had the two finishes as options of the same Choice; it stopped too early, see walker-choice.md.)
 * The model generates no text.
 *
 * Text comes only from the job: when the chosen control is a text field, the value typed is the
 * answer to a Choice over the values the job supplies (`job.values`); with none, text fields are
 * not offered. A finish's words are built from Choices too: the answer (from `job.answers`, e.g.
 * Yes/No) and the screen line that supports it. These questions ride in the same request as the
 * main one (they are speculative; code reads only the ones the step uses), so a step is one request.
 *
 * Each step keeps the whole probability distribution of its decision in the trace. The outcome is
 * still decided by the job's check on the facts (walk.ts `concludeWalk`).
 */

import { mkdirSync } from "node:fs"
import { call, startWorld, stopWorld } from "../hands/commands.ts"
import type { SeeControl } from "../hands/see.ts"
import type { Job } from "../jobs/types.ts"
import type { WorldFacts } from "../world/facts.ts"
import { ModelError, redact } from "./model.ts"
import { concludeWalk, live, must, settledFacts, type StepChoice, stopLiveOnSignal, ToolError, type WalkOptions, type WalkResult, type WalkStep } from "./walk.ts"

/** Price per input token (Jev 1.13/1.14: $0.042 per million input tokens; output is free). docs.typesafe.ai/models */
export const JEV_INPUT_USD_PER_TOKEN = 0.042 / 1_000_000

export interface JevConfig {
  readonly baseUrl: string
  readonly key: string
  readonly model: string
}

export function jevConfig(env: NodeJS.ProcessEnv = process.env): JevConfig {
  if (!env.TYPESAFE_API_KEY) throw new ModelError("Missing TYPESAFE_API_KEY (the TypeSafe key, passed by environment variable)")
  return { baseUrl: (env.TYPESAFE_BASE_URL ?? "https://api.typesafe.ai").replace(/\/$/, ""), key: env.TYPESAFE_API_KEY, model: env.SCENES_JEV_MODEL ?? "jev-latest" }
}

export interface ChoiceAnswer {
  readonly type?: "choice"
  readonly choice: string
  readonly confidence: number
  readonly probabilities: Readonly<Record<string, number>>
}

export interface NoulAnswer {
  readonly type: "noul"
  readonly noul: number
}

/** A stop question must reach this probability of yes before the walker stops. */
export const STOP_AT = 0.7

export interface JevReply {
  readonly model: string
  readonly answers: Readonly<Record<string, ChoiceAnswer | NoulAnswer>>
  readonly usage: { readonly input_tokens: number; readonly output_tokens: number }
  readonly ms: number
}

type Question =
  | { readonly type: "choice"; readonly instructions: string; readonly criteria: Readonly<Record<string, string>> }
  | { readonly type: "noul"; readonly instructions: string; readonly criteria?: { readonly true: string; readonly false: string } }

/** One System One request; one retry after a pause on 429, 529 or 5xx. */
export async function systemOne(config: JevConfig, state: unknown, questions: Readonly<Record<string, Question>>, fetcher: typeof fetch = fetch): Promise<JevReply> {
  const started = Date.now()
  for (let attempt = 1; ; attempt++) {
    let response: Response
    try {
      response = await fetcher(`${config.baseUrl}/v1/systemone`, {
        body: JSON.stringify({ model: config.model, questions, state }),
        headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
        method: "POST",
        signal: AbortSignal.timeout(120_000),
      })
    } catch (error) {
      if (attempt < 2) continue
      throw new ModelError(`TypeSafe did not answer: ${redact(config, (error as Error).message)}`)
    }
    const text = await response.text()
    if ((response.status === 429 || response.status >= 500) && attempt < 2) {
      await new Promise(done => setTimeout(done, 2000))
      continue
    }
    if (!response.ok) throw new ModelError(`TypeSafe answered ${response.status}: ${redact(config, text)}`)
    const body = JSON.parse(text)
    return { answers: body.answers, model: body.model, ms: Date.now() - started, usage: body.usage }
  }
}

const PERSON = "A person using DataConnect on a phone. Not an engineer. Knows only what is on the screen; cannot read code, files or logs."

const TEXT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"])

/** A step's state and questions, from the screen and the run so far. Pure, for tests. */
export function stepRequest(job: Job, screen: string, controls: readonly SeeControl[], history: readonly string[], typedLast: boolean) {
  const options: Record<string, string> = {}
  const values = Object.entries(job.values ?? {})
  for (const control of controls) {
    if (control.state.includes("disabled")) continue
    if (TEXT_ROLES.has(control.role)) {
      // The walker cannot invent text: a field is offered only when the job supplies values.
      if (values.length) options[`type into ${control.n}`] = `type into [${control.n}] ${control.role} "${control.name}"`
    } else options[`press ${control.n}`] = `press [${control.n}] ${control.role} "${control.name}"`
  }
  if (/more below/.test(screen)) options["scroll down"] = "scroll down to see more of this page"
  if (typedLast) options.enter = "press Enter to submit what was just typed"
  options.back = "go back to the previous page"
  const state = {
    done_so_far: history.length ? history : ["nothing yet"],
    goal: job.sentence,
    ...(job.knows ? { knows: job.knows } : {}),
    person: PERSON,
    screen,
  }
  const questions: Record<string, Question> = {
    next: {
      criteria: options,
      instructions:
        "You are the person in `person`, holding the phone that shows `screen`, and you want `goal`. `done_so_far` lists what you already did, oldest first; do not repeat a step that did not help. Pick the one thing you do next.",
      type: "choice",
    },
    done: {
      criteria:
        job.kind === "answer"
          ? { false: "The answer is not on `screen` yet.", true: "`screen` shows the answer to the question in `goal`." }
          : { false: "Something still has to be done, or `screen` does not show that it was done.", true: "`done_so_far` and `screen` show that `goal` has been done." },
      instructions: "Has the person in `person` already reached `goal`?",
      type: "noul",
    },
    cannot: {
      criteria: { false: "`screen` does not say so, or offers a way forward.", true: "`screen` says this cannot be done here, or that it is done somewhere else." },
      instructions: "Does `screen` tell the person that `goal` cannot be done here?",
      type: "noul",
    },
  }
  if (values.length && controls.some(control => TEXT_ROLES.has(control.role)))
    questions.value = {
      criteria: Object.fromEntries(values.map(([label, value], index) => [`v${index + 1}`, `${label}: ${value}`])),
      instructions: "If the person types into a field on `screen` now, which of these do they type? Match the field's label.",
      type: "choice",
    }
  if (job.answers?.length)
    questions.answer = {
      criteria: Object.fromEntries(job.answers.map(answer => [answer, answer])),
      instructions: "Going only by `screen`, what is the answer to the question in `goal`?",
      type: "choice",
    }
  const lines = screenLines(screen)
  if (lines.length)
    questions.line = {
      criteria: Object.fromEntries(lines.map((line, index) => [`l${index + 1}`, line])),
      instructions: "Which line of `screen` best says the answer to `goal`, or why it cannot be done?",
      type: "choice",
    }
  return { lines, options, questions, state }
}

/** The page's own lines (not the numbered-control list), each once, at most 200 of them. */
export function screenLines(screen: string): string[] {
  const body = screen.split(/\ncontrols\n/)[0] ?? screen
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of body.split("\n").slice(1)) {
    const line = raw.replace(/\[\d+\]\s*/g, "").trim().slice(0, 200)
    if (line.length < 3 || seen.has(line)) continue
    seen.add(line)
    out.push(line)
    if (out.length >= 200) break
  }
  return out
}

/** The hands arguments for a chosen option; null for a finish. */
export function actionFor(option: string, value: string | null): string[] | null {
  const press = /^press (\d+)$/.exec(option)
  if (press) return ["press", press[1]!]
  const type = /^type into (\d+)$/.exec(option)
  if (type) return ["type", type[1]!, value ?? ""]
  if (option === "scroll down") return ["scroll", "down"]
  if (option === "enter") return ["key", "Enter"]
  if (option === "back") return ["back"]
  return null
}

const ranked = (probabilities: Readonly<Record<string, number>>) => Object.entries(probabilities).sort((a, b) => b[1] - a[1]) as [string, number][]

export async function walkChoice(options: WalkOptions & { readonly jev: JevConfig; readonly fetcher?: typeof fetch }): Promise<WalkResult> {
  const started = Date.now()
  mkdirSync(options.out, { recursive: true })
  const trace: WalkStep[] = []
  const tokens = { completion: 0, prompt: 0 }
  let modelMs = 0
  let worldMs = 0
  let requests = 0
  let answeredBy: string | null = null
  let said: WalkResult["said"] = { result: null, why: null }
  let stop: WalkResult["stop"] = "out-of-steps"
  let error: string | undefined
  let before: WorldFacts | null = null
  let after: WorldFacts | null = null
  let id: string | null = null
  let startMs = 0
  try {
    const state = await startWorld({ codeRoot: options.codeRoot, dials: options.dials, minutes: Math.ceil(options.maxMs / 60_000) + 10, scene: options.world })
    id = state.id
    live.add(id)
    stopLiveOnSignal()
    startMs = Date.now() - started
    if (options.job.start !== "/") await must(id, "/act", { args: ["open", options.job.start] })
    before = (await must(id, "/facts")) as WorldFacts
    // The choice walker is shown the screen at every step: no separate "look" step.
    let shown = await must(id, "/see", {})
    let screen: string = shown.screen
    let controls: readonly SeeControl[] = shown.controls ?? []
    let observation: number | undefined = shown.observation
    let url: string | null = shown.url ?? null
    // The first screen is evidence too (a job can be answered from it): it is step 0 of the trace.
    trace.push({ args: {}, change: null, control: null, modelMs: 0, n: 0, screen, thought: null, tool: "see", toolMs: 0, url })
    const history: string[] = []
    let typedLast = false
    for (let n = 1; n <= options.maxSteps; n++) {
      if (Date.now() - started > options.maxMs) {
        stop = "out-of-time"
        break
      }
      const request = stepRequest(options.job, screen, controls, history.slice(-8), typedLast)
      const reply = await systemOne(options.jev, request.state, request.questions, options.fetcher)
      requests++
      modelMs += reply.ms
      answeredBy = reply.model
      tokens.prompt += reply.usage.input_tokens
      tokens.completion += reply.usage.output_tokens
      const next = reply.answers.next as ChoiceAnswer
      const done = (reply.answers.done as NoulAnswer | undefined)?.noul ?? 0
      const cannot = (reply.answers.cannot as NoulAnswer | undefined)?.noul ?? 0
      const lineAnswer = reply.answers.line as ChoiceAnswer | undefined
      const answerAnswer = reply.answers.answer as ChoiceAnswer | undefined
      const valueAnswer = reply.answers.value as ChoiceAnswer | undefined
      const used: Record<string, { chosen: string; confidence: number }> = { cannot: { chosen: "yes", confidence: cannot }, done: { chosen: "yes", confidence: done } }
      const finish = done >= STOP_AT || cannot >= STOP_AT ? (done >= cannot ? "finish done" : "finish cannot") : null
      const choice = (extra: Record<string, { chosen: string; confidence: number }>): StepChoice => ({
        chosen: finish ?? next.choice,
        // A stop is as sure as its yes/no; an action as sure as its Choice.
        confidence: finish ? Math.max(done, cannot) : next.confidence,
        options: request.options,
        probabilities: ranked(next.probabilities),
        ...(Object.keys(extra).length ? { used: extra } : {}),
      })
      if (finish) {
        const line = lineAnswer ? request.lines[Number(lineAnswer.choice.slice(1)) - 1] ?? null : null
        if (lineAnswer) used.line = { chosen: line ?? lineAnswer.choice, confidence: lineAnswer.confidence }
        const answer = finish === "finish done" && answerAnswer ? answerAnswer.choice : null
        if (answer && answerAnswer) used.answer = { chosen: answer, confidence: answerAnswer.confidence }
        // The finish's words are chosen, not written: the answer, then the screen line that supports it.
        const why = [answer ? `${answer}.` : null, line ? `The screen says: "${line}"` : null].filter(Boolean).join(" ") || null
        said = { result: finish === "finish done" ? "done" : "cannot", why }
        trace.push({ args: { result: said.result }, change: null, choice: choice(used), control: null, modelMs: reply.ms, n, screen: null, thought: null, tool: "finish", toolMs: 0, url })
        stop = "passed"
        break
      }
      let value: string | null = null
      if (next.choice.startsWith("type into") && valueAnswer) {
        const entries = Object.entries(options.job.values ?? {})
        value = entries[Number(valueAnswer.choice.slice(1)) - 1]?.[1] ?? null
        used.value = { chosen: value ?? valueAnswer.choice, confidence: valueAnswer.confidence }
      }
      const args = actionFor(next.choice, value)
      if (!args || (args[0] === "type" && !value)) throw new ToolError(`the choice ${next.choice} has no action`)
      const target = /^\D+ (\d+)$/.exec(next.choice)?.[1]
      const control = target ? (controls.find(item => item.n === Number(target))?.name ?? null) : null
      const toolStarted = Date.now()
      const answer = await call(id, "/act", { args, observation, png: false })
      const toolMs = Date.now() - toolStarted
      worldMs += toolMs
      // 409 (stale) and 400 (bad input) are recoverable; anything else is the tool's failure.
      if (answer.status >= 400 && answer.status !== 409 && answer.status !== 400) throw new ToolError(`/act answered ${answer.status}: ${answer.body?.error?.message ?? "no message"}`)
      const label = args[0] === "type" ? `typed "${value}" into "${control}"` : args[0] === "press" ? `pressed "${control}"` : args.join(" ")
      if (answer.status >= 400) {
        history.push(`${label}: it did not work (${answer.body?.error?.message ?? "error"})`)
        trace.push({ args: { action: args[0], target: target ? Number(target) : undefined, text: value ?? undefined }, change: null, choice: choice(used), control, error: answer.body?.error?.message ?? "failed", modelMs: reply.ms, n, screen: null, thought: null, tool: "act", toolMs, url: null })
        shown = await must(id, "/see", {})
      } else {
        shown = answer.body
        history.push(`${label}: ${answer.body.change}`)
        trace.push({ args: { action: args[0], target: target ? Number(target) : undefined, text: value ?? undefined }, change: answer.body.change, choice: choice(used), control, modelMs: reply.ms, n, screen: answer.body.screen, thought: null, tool: "act", toolMs, url: answer.body.url })
      }
      screen = shown.screen
      controls = shown.controls ?? []
      observation = shown.observation
      url = shown.url ?? url
      typedLast = args[0] === "type"
    }
    const world = id
    after = await settledFacts(async () => (await must(world, "/facts")) as WorldFacts)
  } catch (failure) {
    stop = "error"
    error = failure instanceof ModelError ? `model: ${failure.message}` : `tool: ${(failure as Error).message}`
    after = null
  } finally {
    if (id) {
      await stopWorld(id).catch(() => false)
      live.delete(id)
    }
  }
  return concludeWalk(options, { after, answeredBy, before, error, model: options.jev.model, modelMs, requests, said, startMs, started, stop, tokens, trace, walker: "choice", worldMs })
}
