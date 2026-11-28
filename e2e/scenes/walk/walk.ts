// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `scenes walk`: a model tries a job in a fresh world through three tools, `see`, `act` and
 * `finish`, the only things it gets besides the owner's sentence and a short persona. The tool
 * owns the loop and the clock. The outcome is decided by the job's check on `facts` before and
 * after, never by what the model says.
 *
 * Stop classes: passed (said done or cannot, as the job expects, and the check passed); misled
 * (said done but the check failed); gave up (said cannot where the job can be done); out of
 * steps; out of time; error (the model or the tool failed: not a product result).
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { call, startWorld, stopWorld } from "../hands/commands.ts"
import type { SeeControl } from "../hands/see.ts"
import type { Job } from "../jobs/types.ts"
import type { Dials } from "../world/dials.ts"
import type { WorldFacts } from "../world/facts.ts"
import { chat, type Message, type ModelConfig, ModelError, type Tool } from "./model.ts"

export type StopClass = "passed" | "misled" | "gave-up" | "out-of-steps" | "out-of-time" | "error"

export interface WalkStep {
  readonly n: number
  readonly tool: "see" | "act" | "finish" | "none"
  readonly args: Record<string, unknown>
  readonly change: string | null
  /** The control the act pressed or typed into (its visible name), when it named one. */
  readonly control: string | null
  /** What was observable after the step (the screen text). */
  readonly screen: string | null
  readonly url: string | null
  readonly picture?: string | null
  readonly error?: string
  readonly modelMs: number
  readonly toolMs: number
  readonly thought: string | null
}

export interface WalkResult {
  readonly job: string
  readonly world: string
  readonly dials: Dials
  readonly view: "text" | "picture"
  readonly model: string
  readonly answeredBy: string | null
  readonly stop: StopClass
  readonly said: { readonly result: "done" | "cannot" | null; readonly why: string | null }
  readonly outcome: { readonly passed: boolean; readonly why: string } | null
  /**
   * In a fault world (a dependency the job uses is down or slow), success is "the owner was told
   * what is wrong and what to do": that is for the truth judge to decide (`judge job` on this walk).
   */
  readonly fault: { readonly dials: readonly string[]; readonly told: "for the judge" } | null
  readonly firstStep: { readonly control: string | null; readonly right: boolean | null }
  readonly steps: number
  readonly acts: number
  readonly shortestPath: number
  readonly repeats: number
  readonly deadEnds: number
  readonly recoveries: number
  readonly errors: number
  readonly tokens: { readonly prompt: number; readonly completion: number }
  readonly time: { readonly totalMs: number; readonly modelMs: number; readonly worldMs: number; readonly startMs: number }
  readonly trace: readonly WalkStep[]
  readonly error?: string
}

const PERSONA =
  "You are a person using DataConnect on your phone. You are not an engineer. You only know what is on the screen. You cannot read code, files or logs. Use the tools: `see` shows the screen as text, with each thing you can press or type into numbered; `act` does one thing; `finish` ends the task. Work step by step. If the screen shows you cannot do it here, finish with `cannot` and say why in your own words, quoting what the screen said."

const TOOLS: Tool[] = [
  { function: { description: "Look at the phone screen now.", name: "see", parameters: { properties: {}, type: "object" } }, type: "function" },
  {
    function: {
      description: "Do one thing on the screen. press a numbered control; type text into a numbered field; press a key (Enter, Escape, Tab); scroll up or down; go back.",
      name: "act",
      parameters: {
        properties: {
          action: { enum: ["press", "type", "key", "scroll", "back"], type: "string" },
          direction: { enum: ["up", "down"], type: "string" },
          key: { type: "string" },
          target: { description: "The control's number from the screen", type: "integer" },
          text: { type: "string" },
        },
        required: ["action"],
        type: "object",
      },
    },
    type: "function",
  },
  {
    function: {
      description: "End the task: done (it is done) or cannot (it cannot be done here). Say why.",
      name: "finish",
      parameters: { properties: { result: { enum: ["done", "cannot"], type: "string" }, why: { type: "string" } }, required: ["result", "why"], type: "object" },
    },
    type: "function",
  },
]

const parse = (text: string): Record<string, unknown> => {
  try {
    return JSON.parse(text || "{}") as Record<string, unknown>
  } catch {
    return {}
  }
}

export interface WalkOptions {
  readonly job: Job
  readonly world: string
  readonly dials: Dials
  readonly codeRoot: string
  readonly config: ModelConfig
  readonly view: "text" | "picture"
  readonly maxSteps: number
  readonly maxMs: number
  readonly out: string
}

/** The act arguments as the hands take them. */
function handsArgs(args: Record<string, unknown>): string[] | null {
  const action = String(args.action ?? "")
  if (action === "press" && Number.isInteger(args.target)) return ["press", String(args.target)]
  if (action === "type" && Number.isInteger(args.target) && typeof args.text === "string") return ["type", String(args.target), args.text]
  if (action === "key" && typeof args.key === "string") return ["key", args.key]
  if (action === "scroll" && (args.direction === "up" || args.direction === "down")) return ["scroll", args.direction]
  if (action === "back") return ["back"]
  return null
}

export async function walk(options: WalkOptions): Promise<WalkResult> {
  const started = Date.now()
  mkdirSync(options.out, { recursive: true })
  const trace: WalkStep[] = []
  const tokens = { completion: 0, prompt: 0 }
  let modelMs = 0
  let worldMs = 0
  let answeredBy: string | null = null
  let said: WalkResult["said"] = { result: null, why: null }
  let stop: StopClass = "out-of-steps"
  let error: string | undefined
  let before: WorldFacts | null = null
  let after: WorldFacts | null = null
  let id: string | null = null
  let startMs = 0
  try {
    const state = await startWorld({ codeRoot: options.codeRoot, dials: options.dials, minutes: Math.ceil(options.maxMs / 60_000) + 10, scene: options.world })
    id = state.id
    startMs = Date.now() - started
    if (options.job.start !== "/") await call(id, "/act", { args: ["open", options.job.start] })
    before = (await call(id, "/facts")).body as WorldFacts
    const messages: Message[] = [
      { content: PERSONA, role: "system" },
      { content: `${options.job.sentence}${options.job.knows ? `\n${options.job.knows}` : ""}`, role: "user" },
    ]
    let controls: readonly SeeControl[] = []
    /** The screen the model was last shown: its acts are checked against it (stale, never re-pointed). */
    let observation: number | undefined
    for (let n = 1; n <= options.maxSteps; n++) {
      if (Date.now() - started > options.maxMs) {
        stop = "out-of-time"
        break
      }
      const reply = await chat(options.config, messages, TOOLS)
      modelMs += reply.ms
      answeredBy = reply.answeredBy ?? answeredBy
      tokens.prompt += reply.usage.prompt
      tokens.completion += reply.usage.completion
      const toolCall = reply.message.tool_calls?.[0]
      messages.push({ content: reply.message.content, role: "assistant", ...(toolCall ? { tool_calls: [toolCall] } : {}) })
      if (!toolCall) {
        trace.push({ args: {}, change: null, control: null, modelMs: reply.ms, n, screen: null, thought: reply.message.content, tool: "none", toolMs: 0, url: null })
        messages.push({ content: "Use one of the tools: see, act or finish.", role: "user" })
        continue
      }
      const args = parse(toolCall.function.arguments)
      const toolStarted = Date.now()
      if (toolCall.function.name === "finish") {
        said = { result: args.result === "done" || args.result === "cannot" ? args.result : null, why: typeof args.why === "string" ? args.why : null }
        trace.push({ args, change: null, control: null, modelMs: reply.ms, n, screen: null, thought: reply.message.content, tool: "finish", toolMs: 0, url: null })
        stop = "passed"
        break
      }
      let content: string
      let step: WalkStep
      if (toolCall.function.name === "see") {
        const answer = await call(id, "/see", { marks: options.view === "picture" })
        controls = answer.body.controls ?? []
        observation = answer.body.observation
        const pictures = answer.body.pictures as { marked: string; plain: string } | null
        content = options.view === "picture" ? "The screen is in the next message, with each control numbered in red." : answer.body.screen
        step = { args, change: null, control: null, modelMs: reply.ms, n, picture: pictures?.marked ?? null, screen: answer.body.screen, thought: reply.message.content, tool: "see", toolMs: Date.now() - toolStarted, url: answer.body.url }
        messages.push({ content, role: "tool", tool_call_id: toolCall.id })
        if (options.view === "picture" && pictures) {
          const { readFileSync } = await import("node:fs")
          messages.push({ content: [{ text: "The screen now:", type: "text" }, { image_url: { url: `data:image/png;base64,${readFileSync(pictures.marked).toString("base64")}` }, type: "image_url" }], role: "user" })
        }
      } else {
        const handsArgsList = handsArgs(args)
        const target = Number.isInteger(args.target) ? controls.find(item => item.n === args.target) : undefined
        if (!handsArgsList) {
          content = "That action is not complete. Example: {action: press, target: 3}."
          step = { args, change: null, control: null, error: "bad arguments", modelMs: reply.ms, n, screen: null, thought: reply.message.content, tool: "act", toolMs: 0, url: null }
        } else {
          const answer = await call(id, "/act", { args: handsArgsList, observation, png: options.view === "picture" })
          if (answer.status >= 400) {
            content = `${answer.body?.error?.message ?? "That did not work."} ${answer.body?.error?.hint ? "Look at the screen again." : ""}`
            step = { args, change: null, control: target?.name ?? null, error: answer.body?.error?.message ?? "failed", modelMs: reply.ms, n, screen: null, thought: reply.message.content, tool: "act", toolMs: Date.now() - toolStarted, url: null }
          } else {
            controls = answer.body.controls ?? []
            observation = answer.body.observation
            content = options.view === "picture" ? `${answer.body.change}. Use see to look at the screen.` : `${answer.body.change}\n\n${answer.body.screen}`
            step = { args, change: answer.body.change, control: target?.name ?? null, modelMs: reply.ms, n, screen: answer.body.screen, thought: reply.message.content, tool: "act", toolMs: Date.now() - toolStarted, url: answer.body.url }
          }
        }
        messages.push({ content, role: "tool", tool_call_id: toolCall.id })
      }
      worldMs += step.toolMs
      trace.push(step)
    }
    after = (await call(id, "/facts")).body as WorldFacts
  } catch (failure) {
    stop = "error"
    error = failure instanceof ModelError ? `model: ${failure.message}` : `tool: ${(failure as Error).message}`
  } finally {
    if (id) await stopWorld(id).catch(() => false)
  }

  const outcome = before && after ? options.job.outcome(before, after, said.why ?? "") : null
  const faultDials = options.job.uses.filter(name => (options.dials as Record<string, string>)[name] !== undefined && ["down", "slow", "refuses", "denied", "install-fails", "rejects", "model-missing", "off"].includes((options.dials as Record<string, string>)[name]!)).map(name => `${name}=${(options.dials as Record<string, string>)[name]}`)
  if (stop === "passed") {
    const expected = options.job.kind === "cannot" ? "cannot" : "done"
    if (options.job.kind === "answer") stop = outcome?.passed ? "passed" : said.result === "cannot" ? "gave-up" : "misled"
    else if (said.result === expected && outcome?.passed) stop = "passed"
    else if (said.result === "done") stop = "misled"
    else stop = "gave-up"
  }
  const acts = trace.filter(step => step.tool === "act")
  const firstAct = acts[0]
  const seen = new Map<string, number>()
  let repeats = 0
  for (const step of trace) {
    if (!step.screen) continue
    const key = `${step.url}\n${step.screen.replace(/\[\d+\]/g, "")}`
    if (seen.has(key) && step.tool === "act") repeats++
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  // A dead end: a page entered by an act and left by Back with only looking or scrolling in between.
  let deadEnds = 0
  for (let i = 0; i < acts.length; i++) {
    if (acts[i]!.args.action !== "back") continue
    const previous = acts.slice(0, i).reverse().find(step => step.args.action !== "scroll")
    if (previous && /navigated/.test(previous.change ?? "")) deadEnds++
  }
  // A recovery: an act that failed or showed an error, followed later by an act that changed something.
  let recoveries = 0
  for (let i = 0; i < acts.length; i++) {
    const failedHere = acts[i]!.error || /couldn't|could not|went wrong|error/i.test(acts[i]!.change ?? "")
    if (failedHere && acts.slice(i + 1).some(step => step.change && step.change !== "nothing changed" && !step.error)) recoveries++
  }
  const firstControl = firstAct?.control ?? null
  const result: WalkResult = {
    acts: acts.length,
    answeredBy,
    deadEnds,
    dials: options.dials,
    error,
    errors: trace.filter(step => step.error).length,
    fault: faultDials.length ? { dials: faultDials, told: "for the judge" } : null,
    firstStep: { control: firstControl, right: firstControl === null ? null : options.job.validFirstSteps.some(name => firstControl.includes(name)) },
    job: options.job.id,
    model: options.config.model,
    outcome,
    recoveries,
    repeats,
    said,
    shortestPath: options.job.shortestPath.length,
    steps: trace.length,
    stop,
    time: { modelMs, startMs, totalMs: Date.now() - started, worldMs },
    tokens,
    trace,
    view: options.view,
    world: options.world,
  }
  writeFileSync(join(options.out, "walk.json"), `${JSON.stringify(result, null, 2)}\n`)
  // The facts the outcome was decided on, for a judge or a person checking it (never shown to the walker).
  if (before) writeFileSync(join(options.out, "facts-before.json"), `${JSON.stringify(before, null, 2)}\n`)
  if (after) writeFileSync(join(options.out, "facts-after.json"), `${JSON.stringify(after, null, 2)}\n`)
  return result
}
