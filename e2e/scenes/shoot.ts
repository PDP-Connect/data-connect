// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Seed each scene on its own stack, then photograph its pages at every size
 * and theme. Writes one record per shot to manifest.json, plus journeys.json
 * and index.html. Pictures and text sit beside them under shots/.
 */

import { existsSync, readdirSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { type Browser, type BrowserContext, chromium, type Page } from "playwright"
// @ts-expect-error: plain JavaScript module without types.
import { runOwnedHarness } from "../harness.mjs"
import { type Finding, outlineCheck, type PageFacts, pageChecks, textChecks, unexpectedConsoleErrors } from "./checks.ts"
import { claimDirectory } from "./claims.ts"
import { writeGallery } from "./gallery.ts"
import { observeRows } from "./observe.ts"
import type { Scene } from "./scene-types.ts"
import { seededBy } from "./scene-types.ts"
import { releaseHolds, type Seeded, seedScene, signIn } from "./seed.ts"
import { releasePorts, SceneError, type Stack, startStack } from "./stack.ts"
import { DEFAULT_DIALS, type Dials, readDials } from "./world/dials.ts"
import { worldFacts } from "./world/facts.ts"
import { readCalls } from "./world/call-log.ts"

export const SIZES = { desktop: { height: 900, width: 1280 }, phone: { height: 844, width: 390 } } as const
export type SizeName = keyof typeof SIZES
export type Theme = "light" | "dark"

export interface ShootOptions {
  readonly scenes: readonly Scene[]
  readonly states: Record<string, Record<string, string[]>>
  readonly sizes: readonly SizeName[]
  readonly themes: readonly Theme[]
  readonly pageFilter?: RegExp
  readonly loading: boolean
  readonly out: string
  readonly jobs: number
  readonly codeRoot?: string
  readonly codeRev: string
  readonly chromium?: string
  readonly log: (line: string) => void
  /** The dials of each scene's world (its own, then the command line's). Default: every dependency answers. */
  readonly dialsFor?: (scene: Scene) => Dials
}

export interface ShotRecord {
  scene: string
  title: string
  journey: string | null
  step: number | null
  states: Record<string, string[]>
  seededBy: "runtime" | "store"
  page: string
  url: string
  size: { name: SizeName; w: number; h: number }
  theme: Theme
  loading: boolean
  status: number | null
  ms: number
  /** The first screen, as a person sees it without scrolling. */
  picture: string
  /** The whole page: the viewport grown to the scroll height of the inner scroller. Same as `picture` when nothing scrolls. */
  fullPicture: string
  /** Pixels from the top of the page that are seen without scrolling (the fold line). */
  fold: number
  /** Height of the whole page in pixels. */
  pageHeight: number
  text: string
  aria: string
  consoleErrors: string[]
  checks: Finding[]
  expect: { text: string; found: boolean }
  /**
   * What the console decided from the server's answers: its own status function run on them
   * (observe.ts). Not a fact; the facts of the world are in `facts`.
   */
  consoleDecided?: { SourceStatusRow: Record<string, number | null> }
  /** The world's facts after seeding (world/facts.ts), a file beside the manifest. */
  facts?: string
  /** The world's dials when the shot was taken. */
  dials?: Dials
  /** Stand-in calls made while this page loaded, by dependency (the world's call log). */
  touched: Record<string, number>
  codeRev: string
  seed: { connections: Record<string, string>; runs: Record<string, string>; runStatus: Record<string, string> }
}

/**
 * Photograph a page twice: the first screen, then the whole page. The app shell scrolls
 * inside its main area, so a tall page needs the viewport grown by the inner scroller's
 * hidden height; the viewport is put back after.
 */
export async function captureShots(
  page: Page,
  viewport: { width: number; height: number },
  files: { first: string; full: string }
): Promise<{ fold: number; pageHeight: number; fullPicture: boolean }> {
  await page.screenshot({ fullPage: false, path: files.first })
  const hidden = await page.evaluate(() => {
    let extra = Math.max(0, document.documentElement.scrollHeight - innerHeight)
    for (const el of document.querySelectorAll("*")) {
      const overflow = getComputedStyle(el).overflowY
      if ((overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight + 1)
        extra = Math.max(extra, el.scrollHeight - el.clientHeight)
    }
    return extra
  })
  const grown = Math.min(hidden, 16_000)
  if (grown <= 0) {
    await page.screenshot({ fullPage: false, path: files.full })
    return { fold: viewport.height, fullPicture: false, pageHeight: viewport.height }
  }
  await page.setViewportSize({ height: viewport.height + grown, width: viewport.width })
  await delay(200)
  await page.screenshot({ fullPage: true, path: files.full })
  await page.setViewportSize(viewport)
  return { fold: viewport.height, fullPicture: true, pageHeight: viewport.height + grown }
}

export interface SceneFailure {
  scene: string
  code: string
  message: string
  hint: string
}

export function fillPath(path: string, seeded: Seeded): string {
  return path
    .replace(/\{conn:([\w-]+)\}/g, (_, as) => encodeURIComponent(seeded.connections[as] ?? `missing-${as}`))
    .replace(/\{run:([\w-]+)\}/g, (_, as) => encodeURIComponent(seeded.runs[as] ?? `missing-${as}`))
    .replace(/\{grant:([\w-]+)\}/g, (_, as) => encodeURIComponent(seeded.grants[as] ?? `missing-${as}`))
    .replace(/\{trace:([\w-]+)\}/g, (_, as) => encodeURIComponent(seeded.traces[as] ?? `missing-${as}`))
    .replace(/\{request:([\w-]+)\}/g, (_, as) => encodeURIComponent(seeded.requests[as] ?? `missing-${as}`))
    .replace(/\{approval:([\w-]+)\}/g, (_, as) => encodeURIComponent(seeded.approvals[as] ?? `missing-${as}`))
    .replace(/\{date\}/g, () => new Date(seeded.sceneNow()).toISOString().slice(0, 10))
}

const NAME_SHIM = "globalThis.__name = globalThis.__name || ((f) => f)"

async function capture(
  browser: Browser,
  owner: BrowserContext,
  stack: Stack & { proxies: { delayMs: number }[] },
  scene: Scene,
  seeded: Seeded,
  options: ShootOptions,
  shotsDir: string
): Promise<ShotRecord[]> {
  const records: ShotRecord[] = []
  const storageState = await owner.storageState()
  const pages = scene.pages.filter(page => !options.pageFilter || options.pageFilter.test(page.path))
  for (const sizeName of options.sizes) {
    for (const theme of options.themes) {
      const viewport = SIZES[sizeName]
      const context = await browser.newContext({ colorScheme: theme, hasTouch: sizeName === "phone", storageState, viewport })
      await context.addInitScript(NAME_SHIM)
      await context.clock.setFixedTime(new Date(seeded.sceneNow()))
      for (const [index, scenePage] of pages.entries()) {
        const path = fillPath(scenePage.path, seeded)
        const pageName = scenePage.name ?? (path.split("/").filter(Boolean).slice(0, 2).join("-").replace(/[^\w-]/g, "") || "home")
        for (const loading of options.loading ? [true, false] : [false]) {
          const page = await context.newPage()
          const errors: string[] = []
          page.on("console", message => {
            if (message.type() === "error") errors.push(`${message.text().slice(0, 300)}${message.location().url ? ` [${message.location().url.replace(/^https?:\/\/[^/]+/, "")}]` : ""}`)
          })
          page.on("pageerror", error => errors.push(`pageerror: ${error.message.slice(0, 300)}`))
          const base = `${scene.id}--${String(index + 1).padStart(2, "0")}-${pageName}--${sizeName}-${theme}${loading ? "--loading" : ""}`
          const started = Date.now()
          // Stand-in calls made while this page loads: which outside dependencies it touches.
          const callsBefore = readCalls(stack.worldDir).length
          let status: number | null = null
          let facts: PageFacts
          let shots: Awaited<ReturnType<typeof captureShots>>
          if (loading) {
            for (const proxy of stack.proxies) proxy.delayMs = 6000
            await page.goto(`${stack.baseUrl}${path}`, { waitUntil: "commit" }).catch(() => null)
            await delay(1500)
            facts = await page.evaluate(pageChecks, sizeName === "phone")
            shots = await captureShots(page, viewport, { first: join(shotsDir, `${base}.png`), full: join(shotsDir, `${base}--full.png`) })
            for (const proxy of stack.proxies) proxy.delayMs = 0
          } else {
            const response = await page.goto(`${stack.baseUrl}${path}`, { timeout: 60_000, waitUntil: "networkidle" }).catch(() => null)
            status = response?.status() ?? null
            // Streaming pages can settle the network before their content arrives.
            await page.getByText(scenePage.expect).first().waitFor({ timeout: 15_000 }).catch(() => null)
            await delay(300)
            facts = await page.evaluate(pageChecks, sizeName === "phone")
            shots = await captureShots(page, viewport, { first: join(shotsDir, `${base}.png`), full: join(shotsDir, `${base}--full.png`) })
          }
          const text = await page.innerText("body").catch(() => "")
          const aria = await page.locator("body").ariaSnapshot().catch(() => "")
          await writeFile(join(shotsDir, `${base}.txt`), text)
          await writeFile(join(shotsDir, `${base}.aria.yml`), aria)
          const checks = loading ? [] : [...facts.findings, ...textChecks(text)]
          const unexpected = unexpectedConsoleErrors(errors, scenePage.expectedConsole, text)
          if (unexpected.length && !loading)
            checks.push({ bar: "C3", box: [0, 0, 0, 0], detail: unexpected.slice(0, 3).join(" | "), rule: "console-error", selector: "page", severity: "medium" })
          const record: ShotRecord = {
            aria: `shots/${base}.aria.yml`,
            checks,
            codeRev: options.codeRev,
            consoleErrors: errors,
            expect: { found: loading || text.includes(scenePage.expect), text: scenePage.expect },
            journey: scene.journey ?? null,
            loading,
            ms: Date.now() - started,
            page: scenePage.path,
            fold: shots.fold,
            fullPicture: shots.fullPicture ? `shots/${base}--full.png` : `shots/${base}.png`,
            pageHeight: shots.pageHeight,
            picture: `shots/${base}.png`,
            scene: scene.id,
            seed: { connections: seeded.connections, runStatus: seeded.runStatus, runs: seeded.runs },
            seededBy: seededBy(scene),
            size: { h: viewport.height, name: sizeName, w: viewport.width },
            states: options.states[scene.id] ?? {},
            status,
            step: scene.step ?? null,
            text: `shots/${base}.txt`,
            theme,
            touched: readCalls(stack.worldDir)
              .slice(callsBefore)
              .reduce<Record<string, number>>((counts, call) => ({ ...counts, [call.dependency]: (counts[call.dependency] ?? 0) + 1 }), {}),
            title: scene.title,
            url: path,
          }
          if (loading) (record as ShotRecord & { outline?: PageFacts }).outline = facts
          records.push(record)
          await page.close()
        }
        // Compare each loading shot with the page that followed it.
        const pair = records.slice(-2)
        if (pair.length === 2 && pair[0].loading && !pair[1].loading) {
          const loadingFacts = (pair[0] as ShotRecord & { outline?: PageFacts }).outline
          const loadedFacts = await (async () => {
            const page = await context.newPage()
            await page.goto(`${stack.baseUrl}${path}`, { waitUntil: "networkidle" }).catch(() => null)
            const result = await page.evaluate(pageChecks, sizeName === "phone")
            await page.close()
            return result
          })()
          if (loadingFacts) pair[0].checks.push(...outlineCheck(loadingFacts.outline, loadedFacts.outline, loadingFacts.title))
          delete (pair[0] as ShotRecord & { outline?: PageFacts }).outline
        }
      }
      await context.close()
    }
  }
  return records
}

export async function shoot(options: ShootOptions): Promise<{ records: ShotRecord[]; failures: SceneFailure[]; manifest: string }> {
  let release: () => void
  try {
    release = claimDirectory(options.out)
  } catch (error) {
    throw new SceneError("usage", (error as Error).message, "Give this run its own --out directory")
  }
  try {
    return await shootInto(options)
  } finally {
    release()
  }
}

async function shootInto(options: ShootOptions): Promise<{ records: ShotRecord[]; failures: SceneFailure[]; manifest: string }> {
  const shotsDir = join(options.out, "shots")
  await mkdir(shotsDir, { recursive: true })
  const browser = await chromium.launch({ executablePath: options.chromium })
  const records: ShotRecord[] = []
  const failures: SceneFailure[] = []
  const queue = [...options.scenes]
  const worker = async () => {
    for (let scene = queue.shift(); scene; scene = queue.shift()) {
      const current = scene
      const started = Date.now()
      try {
        await runOwnedHarness(
          async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
            const stack = await startStack({ deployedImage: current.image === "deployed", dials: options.dialsFor?.(current) ?? DEFAULT_DIALS, launch, root, signal }, options.codeRoot)
            const owner = await browser.newContext()
            try {
              try {
              await signIn(owner, stack)
              const seeded = await seedScene(current, stack, owner)
              // A clock step can outlive the owner session; sign in again as the owner would.
              await signIn(owner, stack)
              const observedRows = await observeRows(owner.request, stack.asUrl, seeded.connections, seeded.sceneNow(), stack.codeRoot)
              const factsFile = `facts/${current.id}.json`
              const facts = await worldFacts(stack, owner.request, seeded.connections).catch((error: Error) => ({ error: error.message }))
              await mkdir(join(options.out, "facts"), { recursive: true })
              await writeFile(join(options.out, factsFile), `${JSON.stringify(facts, null, 2)}\n`)
              const dials = readDials(stack.worldDir)
              const shot = await capture(browser, owner, stack, current, seeded, options, shotsDir)
              for (const record of shot) Object.assign(record, { consoleDecided: { SourceStatusRow: observedRows }, dials, facts: factsFile })
              records.push(...shot)
              const declared = options.states[current.id]?.SourceStatusRow
              if (declared && !declared.includes(String(observedRows.a)))
                failures.push({
                  code: "state_mismatch",
                  hint: "Fix the scene or its coverage entry in e2e/scenes/coverage.ts",
                  message: `Declared SourceStatusRow ${declared.join("/")} but connection "a" is in row ${observedRows.a}`,
                  scene: current.id,
                })
              const missing = shot.filter(record => !record.expect.found)
              if (missing.length && process.env.SCENE_DEBUG) process.stderr.write(`${stack.diagnostic()}\n`)
              if (missing.length)
                failures.push({
                  code: "expect_missing",
                  hint: `Open it: npm --prefix e2e run scenes -- serve ${current.id}`,
                  message: `Expected text "${missing[0].expect.text}" not on ${missing[0].url}`,
                  scene: current.id,
                })
              await releaseHolds(stack)
              } catch (error) {
                if (error instanceof Error && process.env.SCENE_DEBUG) error.message += `\n${stack.diagnostic()}`
                throw error
              }
            } finally {
              await owner.close()
              for (const proxy of stack.proxies) await new Promise(done => (proxy as { server: { close: (cb: () => void) => void } }).server.close(() => done(null)))
              releasePorts(stack.ports)
            }
            return 0
          },
          { timeoutMs: 300_000 }
        )
        options.log(`${current.id}: ${((Date.now() - started) / 1000).toFixed(1)}s`)
      } catch (error) {
        const known = error instanceof SceneError
        failures.push({
          code: known ? error.code : "scene",
          hint: known ? error.hint : `Run it alone: npm --prefix e2e run scenes -- shoot --scene ${current.id}`,
          message: (error as Error).message.slice(0, 1200),
          scene: current.id,
        })
        options.log(`${current.id}: FAILED ${(error as Error).message.split("\n")[0]}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, options.jobs) }, worker))
  await browser.close()
  const order = new Map(options.scenes.map((scene, index) => [scene.id, index]))
  records.sort((a, b) => (order.get(a.scene) ?? 0) - (order.get(b.scene) ?? 0) || a.picture.localeCompare(b.picture))
  const manifest = join(options.out, "manifest.json")
  await writeFile(manifest, `${JSON.stringify({ codeRev: options.codeRev, failures, generatedAt: new Date().toISOString(), shots: records }, null, 2)}\n`)
  const journeys: Record<string, { scene: string; step: number | null; shots: string[] }[]> = {}
  for (const scene of options.scenes) {
    const key = scene.journey ?? scene.id
    journeys[key] ??= []
    journeys[key].push({ scene: scene.id, shots: records.filter(r => r.scene === scene.id).map(r => r.picture), step: scene.step ?? null })
  }
  for (const list of Object.values(journeys)) list.sort((a, b) => (a.step ?? 0) - (b.step ?? 0))
  await writeFile(join(options.out, "journeys.json"), `${JSON.stringify(journeys, null, 2)}\n`)
  await writeGallery(options.out, records, journeys, failures)
  return { failures, manifest, records }
}

export function findChromium(): string | undefined {
  if (process.env.SCENE_CHROMIUM) return process.env.SCENE_CHROMIUM
  const root = join(process.env.HOME ?? "", ".cache/ms-playwright")
  if (!existsSync(root)) return undefined
  const shells = readdirSync(root).filter(name => name.startsWith("chromium_headless_shell-")).sort().reverse()
  for (const name of shells) {
    const path = join(root, name, "chrome-headless-shell-linux64/chrome-headless-shell")
    if (existsSync(path)) return path
  }
  return undefined
}
