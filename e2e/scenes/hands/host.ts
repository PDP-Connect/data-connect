// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The host of one running world: started detached by `scenes up`, it owns the stack
 * (server, console, stand-ins, port claims), the owner's signed-in browser context
 * (for seeding and facts) and the person's browser page (for `see` and `act`). It
 * answers the other commands on a Unix socket in the world's directory and stops on
 * `down`, on SIGTERM/SIGINT, or when its time runs out (`--minutes`).
 */

import { startTime } from "../claims.ts"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"
import { type BrowserContext, chromium, type Dialog, type Page } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../../harness.mjs"
import { publicOriginHeaders, simulatePublicPostOrigin } from "../public-origin.ts"
import type { Scene } from "../scene-types.ts"
import { scenes } from "../scenes/index.ts"
import { autoScript, seedScene, signIn } from "../seed.ts"
import { closeSceneContexts, fillPath, findChromium, maskCapabilities, SIZES, type SizeName, UnmaskedPageError, writeCheckedPicture } from "../shoot.ts"
import { SceneError, startStack, teardownStack } from "../stack.ts"
import { readCalls } from "../world/call-log.ts"
import { DIAL_APPLIES, type Dials, parseDial, readDials, withDials, writeDials } from "../world/dials.ts"
import { worldFacts } from "../world/facts.ts"
import { readShippedManifests } from "../world/registry.ts"
import { worldScene } from "../world/worlds.ts"
import { controlSocket, RUNS_HOME, type WorldState, worldHome, writeState } from "./registry.ts"
import { deliver, describeChange, formatSee, pressElement, resolveDelivered, type SeeResult, settledSee } from "./see.ts"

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
/** This run's evidence (trace, pictures): kept after the world stops, never reused. */
const runDir = join(RUNS_HOME, `${options.id}-${started.replace(/[:.]/g, "-")}`)
mkdirSync(join(runDir, "pictures"), { recursive: true })
const base: WorldState = { id: options.id, pid: process.pid, pidStart: startTime(process.pid), runDir, scene: options.scene, startedAt: started, status: "starting" }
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
      const stack = await startStack({ advertisedOrigin: scene.advertisedOrigin, catalogueWithdrawn: scene.catalogueWithdrawn, localDesktop: scene.localDesktop, dials: options.dials, launch, root, signal }, options.codeRoot)
      const contexts: BrowserContext[] = []
      try {
        const owner = await browser.newContext()
        contexts.push(owner)
        await signIn(owner, stack)
        const seeded = await seedScene(scene, stack, owner)
        // From here a person uses the world: a sync nobody scripted repeats the last plain one (scene-connector.mjs).
        writeFileSync(join(stack.dataDir, "scene-queue", "replay-plain"), "")
        mkdirSync(join(stack.dataDir, "scene-queue", "defaults"), { recursive: true })
        for (const manifest of readShippedManifests(options.codeRoot).values())
          writeFileSync(join(stack.dataDir, "scene-queue", "defaults", `${String(manifest.connector_key)}.json`), JSON.stringify(autoScript(manifest, "added")))
        await signIn(owner, stack, seeded.adminSignInName)
        const viewport = SIZES[options.size]
        const person: BrowserContext = await browser.newContext({
          colorScheme: "light",
          extraHTTPHeaders: publicOriginHeaders(scene.publicOrigin),
          hasTouch: options.size === "phone",
          viewport,
          ...(options.signedOut ? {} : { storageState: await owner.storageState() }),
        })
        contexts.push(person)
        await simulatePublicPostOrigin(person, stack.baseUrl, scene.publicOrigin)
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
        /**
         * A picture kept for this run's evidence. The page stays as the person sees it (never masked), so a page that
         * shows an invitation's token or a recovery code has no picture (writeCheckedPicture).
         */
        const picture = async (wanted: boolean, named?: string) => {
          if (!wanted || dialog) return null
          const file = named ?? join(runDir, "pictures", `${String(++pictures).padStart(3, "0")}.png`)
          try {
            await writeCheckedPicture(page, file, { mask: false })
            return file
          } catch (error) {
            if (error instanceof UnmaskedPageError) return null
            throw error
          }
        }
        /**
         * The picture with each control of the last `see` marked by its number (Set-of-Mark), and
         * the same picture unmarked, kept for audit: a mark makes a control salient.
         */
        const markedPicture = async () => {
          if (dialog) return null
          const plain = await picture(true)
          if (!plain) return null
          const marked = plain.replace(/\.png$/, "-marked.png")
          await page.evaluate(() => {
            const list = (window as unknown as { __handsDelivered?: Element[] }).__handsDelivered ?? []
            const layer = document.createElement("div")
            layer.id = "__hands_marks"
            layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647"
            list.forEach((el, index) => {
              const r = el.getBoundingClientRect()
              const box = document.createElement("div")
              box.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;outline:2px solid #e00;`
              const tag = document.createElement("div")
              tag.textContent = String(index + 1)
              tag.style.cssText = `position:fixed;left:${Math.max(0, r.left - 2)}px;top:${Math.max(0, r.top - 14)}px;background:#e00;color:#fff;font:bold 11px/13px sans-serif;padding:0 3px;border-radius:3px;`
              layer.append(box, tag)
            })
            document.body.append(layer)
          })
          const kept = await picture(true, marked).finally(() => page.evaluate(() => document.getElementById("__hands_marks")?.remove()))
          return kept ? { marked, plain } : null
        }
        /** Run one step and append it to the trace: time, command, the screen before and after, picture, stand-in calls. */
        const traced = async <T extends { see: SeeResult; change?: string; picture?: string | null }>(command: string, run: () => Promise<T>) => {
          const callsBefore = readCalls(stack.worldDir).length
          const before = command.startsWith("see") ? null : await screen()
          const at = new Date().toISOString()
          // The observation an act resolves its numbers against, and the page it ran on (for attribution).
          const shown = delivered ? text(delivered) : null
          const route = page.url()
          const write = (entry: Record<string, unknown>) =>
            appendFileSync(
              join(runDir, "trace.jsonl"),
              // The trace is evidence kept after the world stops: never an invitation's token or a recovery code.
              `${maskCapabilities(JSON.stringify({ at, before: before && text(before), calls: readCalls(stack.worldDir).slice(callsBefore), command, delivered: shown, route, step: ++step, ...entry }))}\n`
            )
          try {
            const result = await run()
            write({ after: text(result.see), change: result.change ?? null, picture: result.picture ?? null })
            return result
          } catch (error) {
            // A failed step is evidence too: what was asked, what was on screen, what went wrong.
            const now = await screen().catch(() => null)
            write({ after: now ? text(now) : null, change: null, error: (error as Error).message, picture: null })
            throw error
          }
        }

        /** What the walker was last shown, and its number: acts resolve against it, never a fresher read. */
        let delivered: SeeResult | null = null
        let observation = 0
        const show = async (result: SeeResult) => {
          if (!result.dialog) await deliver(page)
          delivered = result
          observation++
          return result
        }
        /** The element numbered `n` in the delivered observation, if it is still that control. */
        const control = async (n: number) => {
          if (dialog) throw new HandsError("stale", "A dialog is open; press 1 (OK) or 2 (Cancel)", `scenes see ${options.id}`)
          const element = delivered ? await resolveDelivered(page, n, delivered) : null
          if (!element) throw new HandsError("stale", `Control ${n} is not the control you were shown any more (the screen changed)`, `Look again: scenes see ${options.id}`)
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
            } else
              await pressElement(page, await control(n)).catch((error: Error) => {
                if (/not attached|detached/i.test(error.message)) throw new HandsError("stale", `Control ${n} changed before it could be pressed`, `Look again: scenes see ${options.id}`)
                throw error
              })
          } else if (kind === "type") {
            const n = Number(first)
            const value = rest.join(" ")
            if (!Number.isInteger(n) || n < 1) throw new HandsError("usage", "type takes a control number and the text", `Example: scenes act ${options.id} type 5 sam@example.com`)
            const element = await control(n)
            const tag = await element.evaluate(el => (el as Element).tagName)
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
            // Scene paths may name seeded things ({conn:a}, {run:a}, ...): fill them as shoot does.
            await page.goto(`${stack.baseUrl}${fillPath(first, seeded)}`, { waitUntil: "networkidle" })
          } else throw new HandsError("usage", `Unknown action: ${kind ?? "(none)"}`, "Actions: press <n> | type <n> <text> | key <name> | scroll up|down | back | open <path>")
          await page.waitForTimeout(250)
          const after = await show(await screen())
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
        // One request at a time: a see and an act must never interleave on the page.
        let queue: Promise<void> = Promise.resolve()
        const server = createServer((req, res) => {
          queue = queue.then(() => handle(req, res)).catch(() => undefined)
        })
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
              const marks = Boolean((input as { marks?: boolean }).marks)
              const result = await traced("see", async () => {
                const shot = await show(await screen())
                const pictures = marks ? await markedPicture() : null
                return { picture: pictures ? pictures.marked : await picture(Boolean(input.png)), pictures, see: shot }
              })
              reply(200, { controls: result.see.controls, observation, picture: result.picture, pictures: result.pictures, screen: text(result.see), url: result.see.url })
            } else if (req.url === "/act") {
              const args = input.args ?? []
              const seen = (input as { observation?: number }).observation
              if (seen !== undefined && seen !== observation)
                throw new HandsError("stale", `You acted on screen ${seen}; the current screen is ${observation}`, `Look again: scenes see ${options.id}`)
              const result = await traced(`act ${args.join(" ")}`, () => act(args, Boolean(input.png)))
              reply(200, { change: result.change, controls: result.see.controls, observation, picture: result.picture, screen: text(result.see), url: result.see.url })
            } else if (req.url === "/dial") {
              const changes = input.dials ?? []
              const pairs = changes.map(parseDial)
              const next = withDials(readDials(stack.worldDir), changes)
              const result = await traced(`dial ${changes.join(" ")}`, async () => {
                if (pairs.some(([name]) => DIAL_APPLIES[name] === "boot")) {
                  await stack.restart?.(next)
                  await page.reload({ waitUntil: "networkidle" }).catch(() => null)
                } else writeDials(stack.worldDir, next)
                return { change: `dials: ${changes.join(" ")}`, see: await show(await screen()) }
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
      } finally {
        // In the finally, beside teardownStack: a throw before or
        // during `done` must not leak the contexts into the shared
        // browser.
        for (const error of await closeSceneContexts(contexts))
          console.error(`scene context close failed: ${String(error)}`)
        for (const error of await teardownStack(stack))
          console.error(`scene proxy teardown failed: ${String(error)}`)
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
