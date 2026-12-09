// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The hands: commands that open a world and use it as a person would.
 * `up` starts a world host (host.ts) in the background and returns once it is signed in
 * and ready; `see`, `act`, `dial`, `facts`, `trace` and `down` talk to that host over its
 * control socket; `ls` lists running worlds.
 */

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { sceneDir } from "../stack.ts"
import type { Dials } from "../world/dials.ts"
import type { WorldFacts } from "../world/facts.ts"
import type { SeeControl } from "./see.ts"
import { controlSocket, isRunning, listWorlds, newWorldId, readState, RUNS_HOME, type WorldState, worldHome } from "./registry.ts"

export const HANDS_EXIT = { action: 7, no_world: 5, stale: 6 } as const

export interface Cli {
  readonly positional: readonly string[]
  readonly flag: (name: string) => string | undefined
  readonly flags: ReadonlyMap<string, readonly string[]>
  readonly json: boolean
  readonly emit: (value: unknown, human: () => string) => void
  readonly fail: (code: string, message: string, hint: string) => never
}

export const HELP: Record<string, string> = {
  act: `act <id> press <n> | type <n> <text> | key <name> | scroll up|down | back | open <path> [--png]
  Do one thing as a person would, wait for the page to settle, and print one line saying what
  changed, then the new screen (as \`see\`). Numbers come from the last \`see\`.
  Example: scenes act w1 press 4`,
  dial: `dial <id> <name>=<value>...
  Change how an outside dependency behaves in a running world. catalogue, provider and browser act on
  the next call; search and password restart the server (password cannot change in a running world).
  Example: scenes dial w1 catalogue=down`,
  down: `down <id>
  Stop the world and everything it started. Its trace stays readable until the next \`ls\`.
  Example: scenes down w1`,
  facts: `facts <id> | facts <scene> [--dial name=value]
  What is actually so in the world, read from the server and the dials. For judges only: a walker
  doing a job is never given facts.
  Example: scenes facts w1`,
  ls: `ls
  The worlds running on this computer.
  Example: scenes ls`,
  see: `see <id> [--png]
  What a person sees on the screen now: visible text in reading order (headings marked #, controls as
  [n] name), the numbered controls in view, and whether the page continues. --png also saves a picture.
  Example: scenes see w1`,
  trace: `trace <id> [--out file.md]
  Every step so far: time, command, the screen before and after, the picture, the stand-in calls.
  Example: scenes trace w1 --out ~/.tmp/update-trace.md`,
  switcher: `switcher --port <18700-18749>
  Serve one plain page on this computer's LAN address that lists running worlds and every scene by
  the page it shows. Choosing one starts it (or reuses it) and shows its address and dials as buttons;
  Open signs the phone in without showing the password.
  Example: scenes switcher --port 18749`,
  judge: `judge truth|alike --world <w> [--dial name=value] [--pages /a,/b] --out <dir> [--run]
judge job --walks <dir> --out <dir> [--run]; judge look --run-dir <shoot dir> --out <dir>
judge silent-faults --manifest <shoot --faults manifest> [--traces <dir>] [--ledger <file> --head <rev>]
judge collect --out <dir>
  Writes one folder per case (inputs and TASK.md from judge/prompts/); any agent can answer it with
  findings.json; --run sends each to the model endpoint. silent-faults needs no model.
  Example: scenes judge truth --world one-of-each-kind --out ~/.tmp/judge --run`,
  ledger: `ledger add --from <findings.json> --ledger <file> --head <rev> | ledger verify --ledger <file> --head <rev> [--dial name=value] | ledger report --ledger <file>
  One entry per fault (route, world state, kind, element); verify re-runs each entry's world and page.
  Example: scenes ledger report --ledger ~/.tmp/ledger.json`,
  walk: `walk --job <id> [--world <w>] [--dial name=value] [--attempts 3] [--view text|picture] [--steps 25] [--minutes 15] --out <dir>
walk --all [--attempts 3] [--jobs 1] --out <dir>
  A model tries a job through see, act and finish only (SCENES_MODEL_BASE_URL, SCENES_MODEL_KEY,
  SCENES_MODEL). The outcome is decided by the job's check on facts, never by what the model says.
  Example: scenes walk --job update-one --attempts 3 --out ~/.tmp/walks`,
  up: `up <scene|world> [--dial name=value] [--then name=value] [--size phone|desktop] [--signed-out] [--minutes 120] [--shape file]
  Start a world and return when it is ready and signed in (phone size by default). Prints its id and
  address. The owner password is never printed; passwordFile is for a person opening the address.
  Example: scenes up one-of-each-kind --dial catalogue=ok`,
}

type HandsScreen = {
  readonly controls: readonly SeeControl[]
  readonly observation: number
  readonly picture: string | null
  readonly screen: string
  readonly url: string
}

interface HandsReplies {
  "/act": HandsScreen & { readonly change: string }
  "/dial": { readonly change: string; readonly dials: Dials; readonly screen: string }
  "/down": { readonly id: string; readonly stopping: boolean }
  "/facts": WorldFacts
  "/see": HandsScreen & { readonly pictures: { readonly marked: string; readonly plain: string } | null }
}

export type HandsReply<Path extends string> = Path extends keyof HandsReplies ? HandsReplies[Path] : unknown
type HandsFailure = { readonly error?: { readonly code?: string; readonly hint?: string; readonly message?: string } }

export function call<Path extends string>(id: string, path: Path, body: unknown = {}): Promise<{ status: number; body: HandsReply<Path> & HandsFailure }> {
  return new Promise((done, failed) => {
    const req = request({ headers: { "content-type": "application/json" }, method: "POST", path, socketPath: controlSocket(id), timeout: 600_000 }, res => {
      let text = ""
      res.on("data", chunk => {
        text += chunk
      })
      res.on("end", () => {
        try {
          done({ body: JSON.parse(text), status: res.statusCode ?? 0 })
        } catch {
          done({ body: { error: { code: "environment", hint: `See ${join(worldHome(id), "host.log")}`, message: text.slice(0, 300) } } as HandsReply<Path> & HandsFailure, status: 500 })
        }
      })
    })
    req.on("error", failed)
    req.end(JSON.stringify(body))
  })
}

function runningWorld(cli: Cli, id: string | undefined): WorldState {
  if (!id) cli.fail("usage", "Name the world", "List them: scenes ls")
  const state = readState(id)
  if (!(isRunning(state) && state.status === "ready"))
    cli.fail("no_world", `No running world ${id}`, "List them: scenes ls; start one: scenes up one-of-each-kind")
  return state
}

async function ask<Path extends string>(cli: Cli, id: string, path: Path, body?: unknown): Promise<HandsReply<Path>> {
  const answer = await call(id, path, body).catch(error => cli.fail("no_world", `World ${id} does not answer: ${(error as Error).message}`, "scenes ls"))
  if (answer.status >= 400) {
    const error = answer.body?.error ?? {}
    cli.fail(error.code === "stale" || error.code === "action" || error.code === "usage" ? error.code : "action", error.message ?? "failed", error.hint ?? `scenes see ${id}`)
  }
  return answer.body
}

export interface StartOptions {
  readonly scene: string
  readonly dials: Dials
  readonly codeRoot: string
  readonly size?: "phone" | "desktop"
  readonly signedOut?: boolean
  readonly minutes?: number
  readonly shape?: string
  readonly then?: readonly string[]
}

export class StartError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint: string
  ) {
    super(message)
  }
}

/** Start a world host in the background and wait until it is ready (or failed). */
export async function startWorld(options: StartOptions): Promise<WorldState> {
  const id = newWorldId()
  const home = worldHome(id)
  const host = {
    codeRoot: options.codeRoot,
    dials: options.dials,
    id,
    minutes: options.minutes ?? 120,
    scene: options.scene,
    shape: options.shape,
    signedOut: options.signedOut ?? false,
    size: options.size ?? "phone",
    then: options.then ?? [],
  }
  mkdirSync(home, { recursive: true })
  const log = openSync(join(home, "host.log"), "a")
  const child = spawn(process.execPath, ["--import", "tsx", join(sceneDir, "hands/host.ts"), JSON.stringify(host)], {
    cwd: join(sceneDir, ".."),
    detached: true,
    env: process.env,
    stdio: ["ignore", log, log],
  })
  child.unref()
  for (let waited = 0; waited < 15 * 60_000; waited += 500) {
    const state = readState(id)
    if (state?.status === "ready") return state
    if (state?.status === "failed" && state.error) throw new StartError(state.error.code, state.error.message, state.error.hint)
    if (child.exitCode !== null && child.exitCode !== 0) throw new StartError("environment", `The world host stopped (exit ${child.exitCode})`, `See ${join(home, "host.log")}`)
    await delay(500)
  }
  throw new StartError("environment", `World ${id} did not get ready in 15 minutes`, `See ${join(home, "host.log")}; stop it: scenes down ${id}`)
}

/** Stop a world and wait for its host to exit. */
export async function stopWorld(id: string): Promise<boolean> {
  const state = readState(id)
  if (!isRunning(state)) return true
  await call(id, "/down").catch(() => null)
  for (let waited = 0; waited < 90_000 && isRunning(readState(id)); waited += 500) await delay(500)
  if (isRunning(readState(id))) {
    process.kill(state.pid, "SIGTERM")
    await delay(5000)
  }
  return !isRunning(readState(id))
}

export async function up(cli: Cli, options: { dials: Dials; scene: string; codeRoot: string }) {
  const size = cli.flag("size") ?? "phone"
  if (size !== "phone" && size !== "desktop") cli.fail("usage", `Unknown size ${size}`, "Use --size phone or --size desktop")
  try {
    const state = await startWorld({
      ...options,
      minutes: Number(cli.flag("minutes") ?? 120),
      shape: cli.flag("shape") ? resolve(process.env.INIT_CWD ?? process.cwd(), cli.flag("shape") as string) : undefined,
      signedOut: cli.flags.has("signed-out"),
      size,
      then: cli.flags.get("then") ?? [],
    })
    const id = state.id
    cli.emit(
      { dials: state.dials, id, next: `scenes see ${id}`, passwordFile: state.passwordFile, scene: state.scene, signedIn: state.signedIn, size: state.size, url: state.url },
      () => `${id} is ready at ${state.url} (${state.size}, ${state.signedIn ? "signed in" : "signed out"})\nNext: scenes see ${id}`
    )
  } catch (error) {
    if (error instanceof StartError) cli.fail(error.code === "usage" ? "usage" : error.code === "scene" ? "scene" : "environment", error.message, error.hint)
    throw error
  }
}

export async function see(cli: Cli) {
  const id = runningWorld(cli, cli.positional[0]).id
  const answer = await ask(cli, id, "/see", { png: cli.flags.has("png") })
  cli.emit({ id, ...answer }, () => `${answer.screen}${answer.picture ? `\npicture ${answer.picture}` : ""}`)
}

export async function act(cli: Cli) {
  const id = runningWorld(cli, cli.positional[0]).id
  const args = cli.positional.slice(1)
  if (!args.length) cli.fail("usage", "act needs an action", "Example: scenes act w1 press 3")
  const answer = await ask(cli, id, "/act", { args, png: cli.flags.has("png") })
  cli.emit({ id, ...answer }, () => `${answer.change}\n\n${answer.screen}${answer.picture ? `\npicture ${answer.picture}` : ""}`)
}

export async function dialWorld(cli: Cli) {
  const id = runningWorld(cli, cli.positional[0]).id
  const dials = cli.positional.slice(1)
  if (!dials.length) cli.fail("usage", "dial needs name=value", "Example: scenes dial w1 catalogue=down")
  const answer = await ask(cli, id, "/dial", { dials })
  cli.emit({ id, ...answer }, () => `${answer.change}\n\n${answer.screen}`)
}

export async function factsOf(cli: Cli, id: string) {
  runningWorld(cli, id)
  const answer = await ask(cli, id, "/facts")
  cli.emit({ facts: answer, id }, () => JSON.stringify(answer, null, 2))
}

interface TraceStep {
  readonly step: number
  readonly at: string
  readonly command: string
  readonly change: string | null
  readonly before: string | null
  readonly after: string | null
  readonly picture: string | null
  readonly error?: string
  readonly calls: readonly { dependency: string; operation: string; dial: string; answer: string }[]
}

export function traceMarkdown(id: string, steps: readonly TraceStep[]): string {
  const out = [`# Trace of world ${id}`, ""]
  for (const step of steps) {
    out.push(`## ${step.step}. ${step.at} \`scenes ${step.command.replace(/^(\w+)/, `$1 ${id}`)}\``, "")
    if (step.change) out.push(`Change: ${step.change}`, "")
    if (step.error) out.push(`Failed: ${step.error}`, "")
    if (step.calls.length) out.push("Stand-in calls:", ...step.calls.map(item => `- ${item.dependency} ${item.operation} (dial ${item.dial}): ${item.answer.slice(0, 200)}`), "")
    else out.push("Stand-in calls: none", "")
    if (step.before) out.push("Before:", "```", step.before, "```", "")
    if (step.after) out.push("After:", "```", step.after, "```", "")
    if (step.picture) out.push(`Picture: ${step.picture}`, "")
  }
  return out.join("\n")
}

export function trace(cli: Cli) {
  const id = cli.positional[0]
  if (!id) cli.fail("usage", "Name the world", "scenes trace w1")
  // A world's trace lives in its run directory (state.json names it); --run reads a stopped world's.
  const runDir = cli.flag("run") ?? readState(id)?.runDir
  const file = runDir ? join(runDir, "trace.jsonl") : ""
  if (!(file && existsSync(file))) cli.fail("no_world", `No trace for world ${id}`, `scenes ls; stopped worlds' traces are under ${RUNS_HOME}: scenes trace ${id} --run <dir>`)
  const steps = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as TraceStep)
  const out = cli.flag("out")
  if (out) writeFileSync(resolve(process.env.INIT_CWD ?? process.cwd(), out), `${traceMarkdown(id, steps)}\n`)
  if (out) cli.emit({ id, out, steps: steps.length }, () => `${steps.length} steps written to ${out}`)
  else cli.emit({ id, steps }, () => traceMarkdown(id, steps))
}

export async function down(cli: Cli) {
  const state = runningWorld(cli, cli.positional[0])
  const stopped = await stopWorld(state.id)
  cli.emit({ id: state.id, stopped }, () => `${state.id} stopped`)
}

export function ls(cli: Cli) {
  const worlds = listWorlds()
  cli.emit(
    worlds.map(world => ({ dials: world.dials, id: world.id, runDir: world.runDir, scene: world.scene, size: world.size, startedAt: world.startedAt, status: world.status, url: world.url })),
    () => worlds.map(world => `${world.id}  ${world.status}  ${world.scene}  ${world.url ?? ""}`).join("\n") || "No worlds running"
  )
}
