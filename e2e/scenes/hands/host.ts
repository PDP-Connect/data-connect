// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The host of one running world: started detached by `scenes up`, it owns the stack
 * (server, console, stand-ins, port claims), the owner's signed-in browser context
 * (for seeding and facts) and the person's browser page (for `see` and `act`). It
 * answers the other commands on a Unix socket in the world's directory and stops on
 * `down`, on SIGTERM/SIGINT, or when its time runs out (`--minutes`).
 */

import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"
import { type BrowserContext, chromium, type Dialog, type Page } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../../harness.mjs"
import type { Scene } from "../scene-types.ts"
import { scenes } from "../scenes/index.ts"
import { seedScene, signIn } from "../seed.ts"
import { findChromium, SIZES, type SizeName } from "../shoot.ts"
import { releasePorts, SceneError, startStack } from "../stack.ts"
import { readCalls } from "../world/call-log.ts"
import { DIAL_APPLIES, type Dials, parseDial, readDials, withDials, writeDials } from "../world/dials.ts"
import { worldFacts } from "../world/facts.ts"
import { worldScene } from "../world/worlds.ts"
import { controlSocket, type WorldState, worldHome, writeState } from "./registry.ts"
import { describeChange, formatSee, type SeeResult, settledSee } from "./see.ts"

export interface HostOptions {
  readonly id: string
  readonly scene: string
  readonly shape?: string
  readonly dials: Dials
  readonly then: readonly string[]
  readonly size: SizeName
  readonly signedOut: boolean
  readonly codeRoot: string
  readonly minutes: number
}

export class HandsError extends Error {
  constructor(
    readonly code: "stale" | "action" | "usage",
    message: string,
    readonly hint: string
  ) {
    super(message)
  }
}

const options = JSON.parse(process.argv[2] ?? "{}") as HostOptions
const home = worldHome(options.id)
const started = new Date().toISOString()
const base: WorldState = { id: options.id, pid: process.pid, scene: options.scene, startedAt: started, status: "starting" }
writeState(base)

function findWorldScene(): Scene {
  const scene = worldScene(options.scene, options.codeRoot, options.shape) ?? scenes.find(item => item.id === options.scene)
  if (!scene) throw new SceneError("usage", `Unknown scene: ${options.scene}`, "List them: scenes list")
  return { ...scene, steps: [...scene.steps, ...options.then.map(dial => ({ dial }))] }
}

const browser = await chromium.launch({ executablePath: findChromium() })
let stopWorld: () => void = () => undefined
let exitCode = 0
try {
  await runOwnedHarness(
    async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
      const scene = findWorldScene()
      const stack = await startStack({ dials: options.dials, launch, root, signal }, options.codeRoot)
      try {
        const owner = await browser.newContext()
        await signIn(owner, stack)
        const seeded = await seedScene(scene, stack, owner)
        await signIn(owner, stack)
        const viewport = SIZES[options.size]
        const person: BrowserContext = await browser.newContext({
          colorScheme: "light",
          hasTouch: options.size === "phone",
          viewport,
          ...(options.signedOut ? {} : { storageState: await owner.storageState() }),
        })
        const page: Page = await person.newPage()
        let dialog: Dialog | null = null
        page.on("dialog", opened => {
          dialog = opened
        })
        await page.goto(`${stack.baseUrl}${options.signedOut ? "/owner/login" : "/"}`, { waitUntil: "networkidle" })
        const passwordFile = join(home, "owner-password")
        writeFileSync(passwordFile, stack.password)
        chmodSync(passwordFile, 0o600)

        let step = 0
        let pictures = 0
        const screen = async (): Promise<SeeResult> => {
          if (dialog) return { controls: [], dialog: { kind: dialog.type(), message: dialog.message() }, lines: [], scroll: { above: 0, below: 0 }, title: "", url: page.url() }
          return settledSee(page)
        }
        const text = (result: SeeResult) => formatSee(result, stack.baseUrl)
        const picture = async (wanted: boolean) => {
          if (!wanted || dialog) return null
          const file = join(home, "pictures", `${String(++pictures).padStart(3, "0")}.png`)
          await page.screenshot({ path: file })
          return file
        }
        /** Run one step and append it to the trace: time, command, the screen before and after, picture, stand-in calls. */
        const traced = async <T extends { see: SeeResult; change?: string; picture?: string | null }>(command: string, run: () => Promise<T>) => {
          const callsBefore = readCalls(stack.worldDir).length
          const before = command.startsWith("see") ? null : await screen()
          const at = new Date().toISOString()
          const result = await run()
          const calls = readCalls(stack.worldDir).slice(callsBefore)
          appendFileSync(
            join(home, "trace.jsonl"),
            `${JSON.stringify({ after: text(result.see), at, before: before && text(before), calls, change: result.change ?? null, command, picture: result.picture ?? null, step: ++step })}\n`
          )
          return result
        }

        /** The element numbered `n` by the last `see`, if it is still on the page and visible. */
        const control = async (n: number) => {
          if (dialog) throw new HandsError("stale", "A dialog is open; press 1 (OK) or 2 (Cancel)", `scenes see ${options.id}`)
          const handle = await page.evaluateHandle(index => {
            const list = (window as unknown as { __hands?: Element[] }).__hands
            const el = list?.[index - 1]
            return el && el.isConnected && (el as HTMLElement).checkVisibility?.() !== false ? el : null
          }, n)
          const element = handle.asElement()
          if (!element) throw new HandsError("stale", `Control ${n} is no longer on the page`, `Look again: scenes see ${options.id}`)
          return element
        }

        const act = async (args: readonly string[], png: boolean) => {
          const [kind, first, ...rest] = args
          const before = await screen()
          const url = page.url()
          if (kind === "press") {
            const n = Number(first)
            if (!Number.isInteger(n) || n < 1) throw new HandsError("usage", "press takes a control number", `Example: scenes act ${options.id} press 3`)
            const open = dialog as Dialog | null
            if (open) {
              if (n === 1) await open.accept()
              else if (n === 2) await open.dismiss()
              else throw new HandsError("stale", "A dialog is open: 1 is OK, 2 is Cancel", `scenes see ${options.id}`)
              dialog = null
            } else await (await control(n)).click({ timeout: 10_000 })
          } else if (kind === "type") {
            const n = Number(first)
            const value = rest.join(" ")
            if (!Number.isInteger(n) || n < 1) throw new HandsError("usage", "type takes a control number and the text", `Example: scenes act ${options.id} type 5 sam@example.com`)
            const element = await control(n)
            const tag = await element.evaluate(el => el.tagName)
            if (tag === "SELECT") await element.selectOption({ label: value })
            else await element.fill(value)
          } else if (kind === "key") {
            if (!first) throw new HandsError("usage", "key takes a key name", `Example: scenes act ${options.id} key Enter`)
            await page.keyboard.press(first)
          } else if (kind === "scroll") {
            if (first !== "up" && first !== "down") throw new HandsError("usage", "scroll takes up or down", `Example: scenes act ${options.id} scroll down`)
            await page.evaluate(direction => {
              const vh = window.innerHeight
              const candidates = [document.scrollingElement as Element, ...document.querySelectorAll("*")].filter(el => {
                if (!el || el.scrollHeight <= el.clientHeight + 4) return false
                if (el === document.scrollingElement) return true
                const r = el.getBoundingClientRect()
                return /(auto|scroll)/.test(getComputedStyle(el).overflowY) && r.height >= vh * 0.4
              })
              const target = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0]
              if (target) target.scrollBy({ behavior: "instant", top: (direction === "down" ? 1 : -1) * Math.round(target.clientHeight * 0.85) })
            }, first)
          } else if (kind === "back") {
            await page.goBack({ waitUntil: "networkidle" }).catch(() => null)
          } else if (kind === "open") {
            if (!first?.startsWith("/")) throw new HandsError("usage", "open takes a path that starts with /", `Example: scenes act ${options.id} open /settings`)
            await page.goto(`${stack.baseUrl}${first}`, { waitUntil: "networkidle" })
          } else throw new HandsError("usage", `Unknown action: ${kind ?? "(none)"}`, "Actions: press <n> | type <n> <text> | key <name> | scroll up|down | back | open <path>")
          await page.waitForTimeout(250)
          const after = await screen()
          const change = describeChange(before, after, url, page.url(), stack.baseUrl)
          return { change, picture: await picture(png), see: after }
        }

        const ready: WorldState = {
          ...base,
          dials: readDials(stack.worldDir),
          passwordFile,
          signedIn: !options.signedOut,
          size: options.size,
          status: "ready",
          url: stack.baseUrl,
        }
        const done = new Promise<void>(resolve => {
          stopWorld = resolve
        })
        const socket = controlSocket(options.id)
        rmSync(socket, { force: true })
        const server = createServer((req, res) => void handle(req, res))
        async function handle(req: IncomingMessage, res: ServerResponse) {
          let body = ""
          for await (const chunk of req) body += chunk
          const input = body ? (JSON.parse(body) as { args?: string[]; png?: boolean; dials?: string[] }) : {}
          const reply = (status: number, value: unknown) => {
            res.writeHead(status, { "content-type": "application/json" })
            res.end(JSON.stringify(value))
          }
          try {
            if (req.url === "/see") {
              const result = await traced("see", async () => {
                const shot = await screen()
                return { picture: await picture(Boolean(input.png)), see: shot }
              })
              reply(200, { picture: result.picture, screen: text(result.see) })
            } else if (req.url === "/act") {
              const args = input.args ?? []
              const result = await traced(`act ${args.join(" ")}`, () => act(args, Boolean(input.png)))
              reply(200, { change: result.change, picture: result.picture, screen: text(result.see) })
            } else if (req.url === "/dial") {
              const changes = input.dials ?? []
              const pairs = changes.map(parseDial)
              const next = withDials(readDials(stack.worldDir), changes)
              const result = await traced(`dial ${changes.join(" ")}`, async () => {
                if (pairs.some(([name]) => DIAL_APPLIES[name] === "boot")) {
                  await stack.restart?.(next)
                  await page.reload({ waitUntil: "networkidle" }).catch(() => null)
                } else writeDials(stack.worldDir, next)
                return { change: `dials: ${changes.join(" ")}`, see: await screen() }
              })
              writeState({ ...ready, dials: next })
              reply(200, { change: result.change, dials: next, screen: text(result.see) })
            } else if (req.url === "/facts") {
              reply(200, await worldFacts(stack, owner.request, seeded.connections))
            } else if (req.url === "/down") {
              reply(200, { id: options.id, stopping: true })
              stopWorld()
            } else reply(404, { error: { code: "usage", hint: "scenes --help", message: `Unknown request ${req.url}` } })
          } catch (error) {
            if (error instanceof HandsError)
              reply(409, { error: { code: error.code, hint: error.hint, message: error.message } })
            else if (error instanceof SceneError || (error as Error).name === "DialError")
              reply(400, { error: { code: "usage", hint: (error as SceneError).hint ?? "Dials: see e2e/scenes/world/dials.ts", message: (error as Error).message } })
            else reply(500, { error: { code: "action", hint: `Look again: scenes see ${options.id}`, message: (error as Error).message.split("\n")[0] } })
          }
        }
        await new Promise<void>(resolve => server.listen(socket, resolve))
        writeState(ready)
        const timer = setTimeout(() => stopWorld(), options.minutes * 60_000)
        signal.addEventListener("abort", () => stopWorld(), { once: true })
        await done
        clearTimeout(timer)
        server.close()
        await person.close()
        await owner.close()
      } finally {
        for (const proxy of stack.proxies) await new Promise(resolve => (proxy as { server: { close: (cb: () => void) => void } }).server.close(() => resolve(null)))
        releasePorts(stack.ports)
      }
      return 0
    },
    { timeoutMs: (options.minutes + 15) * 60_000 }
  )
} catch (error) {
  exitCode = 1
  const known = error instanceof SceneError
  writeState({
    ...base,
    error: {
      code: known ? error.code : "environment",
      hint: known ? error.hint : `See ${join(home, "host.log")}`,
      message: ((error as Error).message ?? String(error)).slice(0, 1200),
    },
    status: "failed",
  })
  process.stderr.write(`${(error as Error).stack ?? error}\n`)
} finally {
  await browser.close().catch(() => null)
  rmSync(controlSocket(options.id), { force: true })
  if (exitCode === 0 && existsSync(join(home, "state.json"))) {
    const last = JSON.parse(readFileSync(join(home, "state.json"), "utf8")) as WorldState
    writeState({ ...last, status: "stopped" })
  }
}
process.exit(exitCode)
