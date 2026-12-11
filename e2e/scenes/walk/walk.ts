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
 * steps; out of time; inconclusive (a fact the check needs could not be read, or the starting
 * state was not what the job needs); error (the model or the tool failed). Inconclusive and
 * error are not product results. Whether the job was achieved (`achieved`) is kept apart from
 * how the model stopped: a job done without a finish call is achieved and out of steps.
 *
 * In a fault world (a dependency the job uses is failing) the walk is scored by `fault.verdict`,
 * never by the healthy-world stop class: recovered (the job was achieved anyway), explained (the
 * walker said cannot, and a screen it saw said what failed), unexplained, or inconclusive. The
 * job judge reads the facts and the trace and gives the final fault-world verdict.
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { call, startWorld, stopWorld } from "../hands/commands.ts"
import type { SeeControl } from "../hands/see.ts"
import type { Job, Outcome } from "../jobs/types.ts"
import type { Dials } from "../world/dials.ts"
import type { WorldFacts } from "../world/facts.ts"
import { chat, type Message, type ModelConfig, ModelError, type Tool } from "./model.ts"

export type StopClass = "passed" | "misled" | "gave-up" | "out-of-steps" | "out-of-time" | "inconclusive" | "error"

/** Worlds this process started and has not stopped: stopped on SIGINT/SIGTERM so none outlive an interrupted run. */
export const live = new Set<string>()
let hooked = false
export function stopLiveOnSignal() {
  if (hooked) return
  hooked = true
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      Promise.allSettled([...live].map(id => stopWorld(id))).finally(() => process.exit(signal === "SIGINT" ? 130 : 143))
    })
}

/** A failure of the hands or the world, not of the product or the walker: the walk stops as error. */
export class ToolError extends Error {}

/** Screen words that say something failed: the owner was told (for the fault-world verdict). */
export const SAYS_FAILURE = /couldn't|could not|can't reach|cannot reach|unavailable|offline|not available|failed|went wrong|try again|isn't responding|not responding|is down|unreachable/i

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
  /**
   * The choice walker's decision: the option it took, its confidence and the whole distribution
   * (highest first). Low confidence on a step is evidence that the page was unclear there.
   */
  readonly choice?: StepChoice
}

export interface StepChoice {
  readonly chosen: string
  readonly confidence: number
  readonly probabilities: readonly (readonly [string, number])[]
  /** What each option meant on this screen (option name to its description). */
  readonly options?: Readonly<Record<string, string>>
  /** Answers to the speculative questions this step used (typed value, answer, quoted line). */
  readonly used?: Readonly<Record<string, { readonly chosen: string; readonly confidence: number }>>
  /** The choice walker's step was unsure, so a chat model chose instead (`--escalate`): what Jev had chosen. */
  readonly escalated?: { readonly from: string; readonly by: string; readonly ms: number }
}

export interface WalkResult {
  readonly job: string
  readonly world: string
  readonly dials: Dials
  readonly view: "text" | "picture"
  readonly model: string
  readonly answeredBy: string | null
  /** Which walker drove: chat (a chat model with see/act/finish tools) or choice (one typed Choice per step). */
  readonly walker?: "chat" | "choice"
  /** Model requests made by the walk. */
  readonly requests?: number
  /** Choice walker: steps whose decision had confidence under 0.5, with the page they were on. */
  readonly unsure?: readonly { readonly n: number; readonly url: string | null; readonly confidence: number }[]
  readonly stop: StopClass
  readonly said: { readonly result: "done" | "cannot" | null; readonly why: string | null }
  readonly outcome: Outcome | null
  /** The job's check passed on the settled facts, whatever the model said or whether it finished. */
  readonly achieved: boolean | null
  /** Fault worlds only; see the header. The job judge gives the final word. */
  readonly fault: { readonly dials: readonly string[]; readonly verdict: "recovered" | "explained" | "unexplained" | "inconclusive"; readonly told: string | null } | null
  readonly firstStep: { readonly control: string | null; readonly right: boolean | null }
  readonly steps: number
  readonly acts: number
  /** Null when the job's shortest path was not verified with the hands. */
  readonly shortestPath: number | null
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
      description: "End the task: done (it is done) or cannot (it cannot be done here). Say why. If you were asked a yes-or-no question, start why with Yes or No.",
      name: "finish",
      parameters: { properties: { result: { enum: ["done", "cannot"], type: "string" }, why: { type: "string" } }, required: ["result", "why"], type: "object" },
    },
    type: "function",
  },
]

/** Tool arguments as the model sent them; null when they are not a JSON object. */
const parse = (text: string): Record<string, unknown> | null => {
  try {
    const value = JSON.parse(text || "{}")
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** A hands request whose failure is the tool's: anything but 2xx stops the walk as error. */
export async function must(id: string, path: string, body: unknown = {}): Promise<any> {
  const answer = await call(id, path, body)
  if (answer.status < 200 || answer.status >= 300) throw new ToolError(`${path} answered ${answer.status}: ${answer.body?.error?.message ?? "no message"}`)
  return answer.body
}

/** Facts once the world has settled: no run still going and two reads alike (scene time aside), at most `ms`. */
export async function settledFacts(read: () => Promise<WorldFacts>, ms = 20_000, pause = 1000): Promise<WorldFacts> {
  const stable = (facts: WorldFacts) => JSON.stringify({ ...facts, sceneTime: null })
  const running = (facts: WorldFacts) => Array.isArray(facts.sources) && facts.sources.some(item => item.lastRun && "status" in item.lastRun && item.lastRun.status === "running")
  const until = Date.now() + ms
  let last = await read()
  while (Date.now() < until) {
    await new Promise(done => setTimeout(done, pause))
    const next = await read()
    if (!running(next) && stable(next) === stable(last)) return next
    last = next
  }
  return last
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
    live.add(id)
    stopLiveOnSignal()
    startMs = Date.now() - started
    if (options.job.start !== "/") await must(id, "/act", { args: ["open", options.job.start] })
    before = (await must(id, "/facts")) as WorldFacts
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
      const parsed = parse(toolCall.function.arguments)
      const toolStarted = Date.now()
      if (!parsed) {
        // The model's mistake, recoverable: it is told and the step counts as an error.
        trace.push({ args: {}, change: null, control: null, error: "arguments were not JSON", modelMs: reply.ms, n, screen: null, thought: reply.message.content, tool: "none", toolMs: 0, url: null })
        messages.push({ content: "Those arguments were not valid JSON. Try again.", role: "tool", tool_call_id: toolCall.id })
        continue
      }
      const args = parsed
      if (toolCall.function.name === "finish") {
        if (!(args.result === "done" || args.result === "cannot") || typeof args.why !== "string") {
          trace.push({ args, change: null, control: null, error: "finish without result and why", modelMs: reply.ms, n, screen: null, thought: reply.message.content, tool: "finish", toolMs: 0, url: null })
          messages.push({ content: "finish needs result (done or cannot) and why.", role: "tool", tool_call_id: toolCall.id })
          continue
        }
        said = { result: args.result, why: args.why }
        trace.push({ args, change: null, control: null, modelMs: reply.ms, n, screen: null, thought: reply.message.content, tool: "finish", toolMs: 0, url: null })
        stop = "passed"
        break
      }
      let content: string
      let step: WalkStep
      if (toolCall.function.name === "see") {
        const body = await must(id, "/see", { marks: options.view === "picture" })
        controls = body.controls ?? []
        observation = body.observation
        const pictures = body.pictures as { marked: string; plain: string } | null
        content = options.view === "picture" ? "The screen is in the next message, with each control numbered in red." : body.screen
        step = { args, change: null, control: null, modelMs: reply.ms, n, picture: pictures?.marked ?? null, screen: body.screen, thought: reply.message.content, tool: "see", toolMs: Date.now() - toolStarted, url: body.url }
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
          // 409 (stale) and 400 (bad input) are the walker's to recover from; anything else is the tool's.
          if (answer.status >= 400 && answer.status !== 409 && answer.status !== 400) throw new ToolError(`/act answered ${answer.status}: ${answer.body?.error?.message ?? "no message"}`)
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

  return concludeWalk(options, { after, answeredBy, before, error, modelMs, said, startMs, started, stop, tokens, trace, worldMs })
}

/** What a walker's loop hands over: the run as it happened, before the outcome is decided. */
export interface WalkRun {
  readonly started: number
  readonly trace: readonly WalkStep[]
  readonly tokens: { readonly prompt: number; readonly completion: number }
  readonly modelMs: number
  readonly worldMs: number
  readonly startMs: number
  readonly answeredBy: string | null
  readonly said: WalkResult["said"]
  readonly stop: StopClass
  readonly error?: string
  readonly before: WorldFacts | null
  readonly after: WorldFacts | null
  readonly walker?: "chat" | "choice"
  readonly requests?: number
  readonly model?: string
}

/** Decide the outcome from the facts, measure the path, and write walk.json and the facts beside it. */
export function concludeWalk(options: WalkOptions, run: WalkRun): WalkResult {
  const { after, answeredBy, before, error, modelMs, said, startMs, started, tokens, trace, worldMs } = run
  let stop = run.stop
  const seenBy = { screens: trace.map(step => step.screen ?? ""), urls: trace.map(step => step.url ?? "") }
  const outcome = before && after ? options.job.outcome(before, after, said.why ?? "", seenBy) : null
  const faultDials = options.job.uses.filter(name => (options.dials as Record<string, string>)[name] !== undefined && ["down", "slow", "refuses", "denied", "install-fails", "rejects", "model-missing", "off"].includes((options.dials as Record<string, string>)[name]!)).map(name => `${name}=${(options.dials as Record<string, string>)[name]}`)
  stop = classify(stop, options.job.kind, said.result, outcome)
  const told = trace.map(step => step.screen ?? "").flatMap(screen => screen.split("\n")).find(line => SAYS_FAILURE.test(line)) ?? null
  const fault = faultDials.length ? { dials: faultDials, told, verdict: faultVerdict(stop, outcome, said.result, told) } : null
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
    achieved: outcome ? outcome.passed : null,
    fault,
    firstStep: { control: firstControl, right: firstControl === null ? null : options.job.validFirstSteps.some(name => firstControl.includes(name)) },
    job: options.job.id,
    model: run.model ?? options.config.model,
    // The chat walker makes one model request per trace step.
    requests: run.requests ?? trace.length,
    unsure: trace.filter(step => step.choice && step.choice.confidence < 0.5).map(step => ({ confidence: step.choice!.confidence, n: step.n, url: step.url })),
    walker: run.walker ?? "chat",
    outcome,
    recoveries,
    repeats,
    said,
    shortestPath: options.job.pathVerified ? options.job.shortestPath.length : null,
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

/** The stop class from how the model stopped and the job's check (see the header). */
export function classify(stop: StopClass, kind: Job["kind"], said: "done" | "cannot" | null, outcome: Outcome | null): StopClass {
  if (stop === "error") return "error"
  if (!outcome || outcome.passed === null) return "inconclusive"
  if (stop !== "passed") return stop
  if (kind === "answer") return outcome.passed ? "passed" : said === "cannot" ? "gave-up" : "misled"
  const expected = kind === "cannot" ? "cannot" : "done"
  if (said === expected && outcome.passed) return "passed"
  if (said === "done") return "misled"
  return "gave-up"
}

/** The fault-world verdict before the judge: was the job done anyway, or was the owner told what failed? */
export function faultVerdict(stop: StopClass, outcome: Outcome | null, said: "done" | "cannot" | null, told: string | null): "recovered" | "explained" | "unexplained" | "inconclusive" {
  if (stop === "error" || !outcome || outcome.passed === null) return "inconclusive"
  if (outcome.passed) return "recovered"
  return said === "cannot" && told ? "explained" : "unexplained"
}
