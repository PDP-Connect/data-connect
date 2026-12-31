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
import { STILL_LOADING_DELAY_MS } from "../../apps/console/src/app/(console)/components/loading-deadline.ts"
import { personDay } from "../../apps/console/src/app/(console)/history/day-cut.ts"
import { enrollPracticeCollector } from "./practice-collector.ts"
import { approvalOrderProblems } from "./approval-order.ts"
import { decisionVisibleProblems } from "./approval-decision-visible.ts"
import { waitForOneDay } from "./day-boundary.ts"
import type { DelayProxy } from "./delay-proxy.ts"
import { type Finding, outlineCheck, type PageFacts, pageChecks, textChecks, unexpectedConsoleErrors } from "./checks.ts"
import { claimDirectory } from "./claims.ts"
import { writeGallery } from "./gallery.ts"
import { type PublicOriginForwarding, publicOriginHeaders, simulatePublicPostOrigin, withSceneBrowserContext } from "./public-origin.ts"
import { observeRows } from "./observe.ts"
import { forbiddenSeenScript, watchForbiddenText } from "./first-paint.ts"
import type { Scene, ScenePage } from "./scene-types.ts"
import { PRACTICE_RECOVERY_CODE } from "./practice-recovery-code.ts"
import { seededBy } from "./scene-types.ts"
import { releaseHolds, type Seeded, seedScene, signIn } from "./seed.ts"
import { SceneError, type Stack, startStack, teardownStack } from "./stack.ts"
export { teardownSceneProxies } from "./stack.ts"
import { DEFAULT_DIALS, type Dials, readDials } from "./world/dials.ts"
import { worldFacts } from "./world/facts.ts"
import { readCalls } from "./world/call-log.ts"
import { formatSee } from "./hands/see.ts"
import { chooseReveals, findReveals, hashOf, openReveal, pictureSignature, type RevealCandidate, seeWhole, stableText } from "./reveal.ts"

/** `narrow` is the smallest phone the console supports; every size but `desktop` is drawn as a phone. */
export const SIZES = { desktop: { height: 900, width: 1440 }, narrow: { height: 740, width: 360 }, phone: { height: 844, width: 390 } } as const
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
  /** Open at most this many revealing controls per page (reveal.ts); 0 counts them only. */
  readonly reveal?: number
  /** Screenshot pixel density at every size. Default: double on a phone, single on a desktop. */
  readonly deviceScaleFactor?: number
}

export function shotScale(sizeName: SizeName, asked: number | undefined): number {
  return asked ?? (sizeName === "desktop" ? 1 : 2)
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
  expect: { text: string; found: boolean; /** What the page's declared words got wrong, in plain terms. */ problems?: string[] }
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
  /** The whole page as the hands' `see` reads it (reveal.ts `seeWhole`), a file beside the picture. */
  see?: string
  /** Hashes of the state's words (ids and clock times folded) and of its first-screen picture: a judge sees a state again only when one moved. */
  hash?: { text: string; picture: string }
  /** For a state reached by opening a control: which one. */
  reveal?: { kind: RevealCandidate["kind"]; role: string; name: string }
  /** On a page's base shot: the revealing controls found, opened, and left closed (and why). */
  reveals?: { found: number; opened: string[]; skipped: { alike: number; cap: number; shell: number; stale: number } }
  /** Verified summary response order for the held Home fixture. */
  homeSummary?: { readyBeforeResponse: true; responseStatus: number }
  codeRev: string
  /** The scene could not reach the state its page is for, and why (Scene.notReached). */
  notReached?: string
  /** Who was signed in for the photograph, when not the admin: a person's invitation name, or "signed out". */
  viewer?: string
  seed: { connections: Record<string, string>; runs: Record<string, string>; runStatus: Record<string, string> }
}

const PENDING_HOME = "#home-pending:visible"
const LOADING_RECOVERY = "[data-loading-expired] > .rr-g-bounded-loading__expired:visible"
const LOADING_REGION = '[role="status"]:has-text("Loading") + [aria-busy="true"]:visible'
const PAGE_TITLE = ':is(h1, [role="heading"][aria-level="1"]):not([aria-busy="true"] *):visible'

/** Bring the approval facts back into view after clicking a source below the first screen. */
export async function showApprovalStart(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const scroller of document.querySelectorAll(".rr-g-page__scroll, .hosted-ui-picker-scroll")) {
      scroller.scrollTo({ top: 0, behavior: "instant" })
    }
    window.scrollTo({ top: 0, behavior: "instant" })
  })
}

/** A loaded capture must show the page, even when its shell contains the expected text. */
export async function capturePageFailure(page: Page, loading: boolean): Promise<"error_page" | "loading_only" | null> {
  const errorHeading = page.getByRole("heading", { name: /^(.+ couldn.t load\.|This page could not be loaded\.|Something went wrong)$/ })
  if (await errorHeading.locator("visible=true").count()) return "error_page"
  if (loading) return null
  if (await page.locator(PENDING_HOME).count()) return "loading_only"

  const loadingRegion = page.locator(`${LOADING_REGION}, ${LOADING_RECOVERY}`)
  return (await loadingRegion.count()) && !(await page.locator(PAGE_TITLE).count()) ? "loading_only" : null
}

/** What a capture shows against the scene's declared words. */
export async function captureExpectation(page: Page, text: string, scenePage: ScenePage, checkPositive: boolean): Promise<ShotRecord["expect"]> {
  const problems: string[] = []
  if (checkPositive && scenePage.heading && await page.getByRole("heading", { exact: true, name: scenePage.heading }).count() === 0)
    problems.push(`Expected the heading "${scenePage.heading}"`)
  for (const sentence of checkPositive ? (scenePage.also ?? []) : []) {
    if (typeof sentence === "string") {
      if (!text.includes(sentence)) problems.push(`Expected text "${sentence}"`)
      continue
    }
    const section = page.getByRole("heading", { exact: true, name: sentence.in }).first().locator("xpath=ancestor::section[1]")
    const inside = await section.innerText({ timeout: 2_000 }).catch(() => "")
    if (!inside.includes(sentence.text)) problems.push(`Expected text "${sentence.text}" under the heading "${sentence.in}"`)
  }
  if (checkPositive && scenePage.heardOnce?.length) {
    const heard = await page.locator("body").ariaSnapshot().catch(() => null)
    if (heard === null) problems.push("Could not read the page the way a screen reader does")
    else for (const sentence of scenePage.heardOnce) {
      const times = heard.split(sentence).length - 1
      if (times !== 1) problems.push(`"${sentence}" is read out ${times} times; a screen reader must hear it once`)
    }
  }
  for (const sentence of scenePage.absent ?? [])
    if (text.includes(sentence)) problems.push(`"${sentence}" must not be shown`)
  if (scenePage.absent?.length) {
    const seen = await page.evaluate(forbiddenSeenScript).catch(() => null)
    if (seen === null) problems.push("Could not check for forbidden text while the page loaded")
    else for (const sentence of seen)
      if (!text.includes(sentence)) problems.push(`"${sentence}" must not be shown, and was shown while the page loaded`)
  }
  return { found: problems.length === 0 && (!checkPositive || text.includes(scenePage.expect)), text: scenePage.expect, ...(problems.length ? { problems } : {}) }
}

async function waitForSceneText(page: Page, expected: string) {
  // Streaming can settle the network or paint shell text before the content arrives.
  const timeout = 15_000
  const started = Date.now()
  await page.getByText(expected).first().waitFor({ timeout }).catch(() => null)
  const remaining = timeout - (Date.now() - started)
  if (remaining > 0 && await capturePageFailure(page, false) === "loading_only") {
    await page.locator(`${PENDING_HOME}, ${LOADING_REGION}, ${LOADING_RECOVERY}`).first().waitFor({ state: "hidden", timeout: remaining }).catch(() => null)
  }
  await delay(300)
}

/**
 * What a scene world hands a person that works like a key: an invitation's token (in a link, after `token=`)
 * and a recovery code (five groups of four). The worlds are made up, but a picture or a file that carries one
 * teaches readers to share such keys, so every artifact shows a mask of the same shape instead.
 */
const INVITE_TOKEN = /(token(?:=|%3D))[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gi
const RECOVERY_CODE = /(?<![A-Za-z0-9])[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){4}(?![A-Za-z0-9])/g
const MASKED_TOKEN = "•".repeat(43)
const MASKED_CODE = "••••-••••-••••-••••-••••"

export function maskCapabilities(text: string): string {
  return text.replace(INVITE_TOKEN, (_, key: string) => `${key}${MASKED_TOKEN}`).replace(RECOVERY_CODE, MASKED_CODE)
}

/** The page could not be shown to carry no key, so nothing is photographed or read from it. */
export class UnmaskedPageError extends Error {
  override readonly name = "UnmaskedPageError"
}

/**
 * Runs in the page: masks every key in its text, attributes and form values (or, with `change` false, only counts
 * them), then reads them all again. Answers how many keys it masked and how many are still there.
 */
function maskKeysInDocument([token, code, maskedToken, maskedCode, change]: readonly [string, string, string, string, boolean]): { masked: number; left: number } {
  const tokenPattern = new RegExp(token, "gi")
  const codePattern = new RegExp(code, "g")
  const mask = (value: string) => value.replace(tokenPattern, (_, key: string) => `${key}${maskedToken}`).replace(codePattern, maskedCode)
  const carriesKey = (value: string) => mask(value) !== value
  const sweep = (change: boolean) => {
    let found = 0
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!carriesKey(node.nodeValue ?? "")) continue
      found++
      if (change) node.nodeValue = mask(node.nodeValue ?? "")
    }
    for (const element of document.querySelectorAll("*")) {
      for (const attribute of [...element.attributes]) {
        if (!carriesKey(attribute.value)) continue
        found++
        if (change) element.setAttribute(attribute.name, mask(attribute.value))
      }
      if ((element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && carriesKey(element.value)) {
        found++
        if (change) element.value = mask(element.value)
      }
    }
    return found
  }
  return { masked: change ? sweep(true) : 0, left: sweep(false) }
}

const navigated = (error: unknown) => /Execution context was destroyed|navigation/i.test((error as Error).message)

/**
 * Mask the keys in the page itself (text, form values, attributes), so the picture and every reading of it carry
 * the mask. Fails closed: a page that navigated meanwhile is masked again once it has loaded; if that fails too,
 * or a key is still there, it throws UnmaskedPageError and the caller takes nothing from the page.
 * Answers how many keys it masked.
 */
export async function maskCapabilitiesInPage(page: Page): Promise<number> {
  return (await sweepPage(page, true)).masked
}

/** How many keys the page shows, without changing it (for a page a person is still using). Fails closed as above. */
export async function keysInPage(page: Page): Promise<number> {
  return (await sweepPage(page, false)).left
}

async function sweepPage(page: Page, change: boolean): Promise<{ masked: number; left: number }> {
  const args = [INVITE_TOKEN.source, RECOVERY_CODE.source, MASKED_TOKEN, MASKED_CODE, change] as const
  for (let attempt = 1; ; attempt++) {
    try {
      // The function is compiled with name helpers the page must have (as every scene page does from its init script).
      await page.evaluate(NAME_SHIM)
      const found = await page.evaluate(maskKeysInDocument, args)
      if (change && found.left) throw new UnmaskedPageError(`${found.left} key(s) stayed in the page after masking`)
      return found
    } catch (error) {
      if (error instanceof UnmaskedPageError) throw error
      if (attempt === 1 && navigated(error)) {
        await page.waitForLoadState("load", { timeout: 15_000 }).catch(() => null)
        continue
      }
      throw new UnmaskedPageError(`the page's keys could not be read: ${(error as Error).message}`)
    }
  }
}

/**
 * Take one picture and write it to `path` only if the page carried no key just before it and just after it.
 * The picture is held in memory until then, so a run that stops or throws between the two leaves no file.
 * `mask` masks the page first (a scene's last look at it); without it a page that shows a key has no picture
 * (a page a person is still using must keep its real words). This reads the page, not the pixels: a key drawn
 * only as an image or on a canvas is not seen.
 */
export async function writeCheckedPicture(page: Page, path: string, options: { fullPage?: boolean; mask: boolean }): Promise<void> {
  const keys = () => (options.mask ? maskCapabilitiesInPage(page) : keysInPage(page))
  const before = await keys()
  if (!options.mask && before) throw new UnmaskedPageError(`the page shows ${before} key(s); its picture is not kept`)
  const picture = await page.screenshot({ fullPage: options.fullPage ?? false })
  const after = await keys()
  if (after) throw new UnmaskedPageError(`${after} key(s) were on the page while the picture was taken; it is not kept`)
  await writeFile(path, picture)
}

/**
 * Photograph a page twice: the first screen, then the whole page. The app shell scrolls
 * inside its main area, so a tall page needs the viewport grown by the inner scroller's
 * hidden height; the viewport is put back after. Both pictures are masked (writeCheckedPicture).
 */
export async function captureShots(
  page: Page,
  viewport: { width: number; height: number },
  files: { first: string; full: string }
): Promise<{ fold: number; pageHeight: number; fullPicture: boolean }> {
  // A heading drawn before its bold font arrived is a different picture of the same page: wait for the fonts.
  await page.evaluate("document.fonts.ready.then(() => true)").catch(() => null)
  await writeCheckedPicture(page, files.first, { mask: true })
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
    await writeCheckedPicture(page, files.full, { mask: true })
    return { fold: viewport.height, fullPicture: false, pageHeight: viewport.height }
  }
  await page.setViewportSize({ height: viewport.height + grown, width: viewport.width })
  await delay(200)
  await writeCheckedPicture(page, files.full, { fullPage: true, mask: true })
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
    .replace(/\{picker:([\w-]+)\}/g, (_, as) => seeded.pickerQueries[as] ?? "")
    .replace(/\{invite:([\w-]+)\}/g, (_, as) => encodeURIComponent(seeded.invites[as] ?? `missing-${as}`))
    .replace(/\{date\}/g, () => {
      const now = seeded.sceneNow()
      return personDay(now, -new Date(now).getTimezoneOffset())
    })
}

const NAME_SHIM = "globalThis.__name = globalThis.__name || ((f) => f)"

/**
 * The in-page checks, read again once when the page navigated while they ran (a page that forwards by
 * itself after it first paints); a second navigation is a real failure.
 */
async function checksOf(page: Page, phone: boolean): Promise<PageFacts> {
  try {
    return await page.evaluate(pageChecks, phone)
  } catch (error) {
    if (!/Execution context was destroyed|navigation/i.test((error as Error).message)) throw error
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => null)
    await page.evaluate(NAME_SHIM)
    return await page.evaluate(pageChecks, phone)
  }
}

/** Technical pages are the designated place for raw answers and their disclosures. */
export function ownerChecks(facts: PageFacts, text: string, path: string): Finding[] {
  // An invitation is opened before the person has an account here: by the design lead's ruling its product
  // mark is not a link to Home.
  const invitation = (path.split(/[?#]/)[0] ?? path) === "/invite"
  const findings = [...facts.findings, ...textChecks(text)].filter(item => !(invitation && item.rule === "logo-link"))
  if (facts.technical) return findings.filter(item => item.rule !== "fold-outside-technical" && item.rule !== "raw-code")
  const technicalRoute = /\/technical(\/|$)/.test(path.split("?")[0] ?? path)
  return technicalRoute ? findings.filter(item => item.rule !== "fold-outside-technical") : findings
}

/** The whole page as `see` reads it, written beside the picture, and the state's two hashes. */
async function describeState(page: Page, viewport: { width: number; height: number }, seeFile: string, pictureFile: string, baseUrl: string): Promise<{ hash: { text: string; picture: string } }> {
  await page.evaluate(NAME_SHIM)
  await maskCapabilitiesInPage(page)
  const whole = maskCapabilities(formatSee(await seeWhole(page, viewport), baseUrl))
  await writeFile(seeFile, whole)
  // The picture's signature tolerates rendering noise; compare two with `pictureDistance` (judge/changed.ts).
  const picture = await pictureSignature(pictureFile).catch(() => "")
  return { hash: { picture, text: hashOf(stableText(whole)) } }
}

async function boundedSummary<T>(result: Promise<T>, stage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      result,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Home summary: timed out waiting for ${stage}`)), 15_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function heldHomeRowTargets(page: Page) {
  const section = (name: string) =>
    page.getByRole("heading", { exact: true, name }).first()
      .locator("xpath=ancestor::section[1]")
  const dataSources = section("Data sources")
  const apps = section("Apps that can read your data")
  return {
    home: page.getByRole("heading", { exact: true, name: "Home" }).first(),
    dataSources,
    steam: dataSources.getByRole("link", { name: /^Steam\b/ }).first(),
    apps,
    assistant: apps.getByRole("link", { name: /^Scene Assistant\b/ }).first(),
  }
}

async function heldHomeRowsStatus(page: Page) {
  const targets = heldHomeRowTargets(page)
  const [today, dataSources, steamLinks, steamVisible, apps, assistantLinks, assistantVisible] = await Promise.all([
    targets.home.isVisible().catch(() => false),
    targets.dataSources.isVisible().catch(() => false),
    targets.dataSources.getByRole("link", { name: /^Steam\b/ }).count(),
    targets.steam.isVisible().catch(() => false),
    targets.apps.isVisible().catch(() => false),
    targets.apps.getByRole("link", { name: /^Scene Assistant\b/ }).count(),
    targets.assistant.isVisible().catch(() => false),
  ])
  return { today, dataSources, steamLinks, steamVisible, apps, assistantLinks, assistantVisible }
}

async function waitForHeldHomeRows(page: Page, stage: string, summaryAnswered: boolean) {
  const visible = { state: "visible", timeout: 15_000 } as const
  const targets = heldHomeRowTargets(page)
  try {
    await Promise.all([
      targets.home.waitFor(visible),
      targets.steam.waitFor(visible),
      targets.assistant.waitFor(visible),
    ])
  } catch (error) {
    const status = await heldHomeRowsStatus(page)
    const firstLine = String(error).split("\n", 1)[0].slice(0, 180)
    throw new Error(`Home rows ${stage}; summaryAnswered=${summaryAnswered}; ${JSON.stringify(status)}; ${firstLine}`, { cause: error })
  }
}

async function captureHeldHome(
  page: Page, href: string, proxy: DelayProxy, outcome: NonNullable<ScenePage["holdHomeSummary"]>,
): Promise<{ status: number; observations: NonNullable<ShotRecord["homeSummary"]> }> {
  const hold = proxy.holdSummaryRead()
  const visible = { state: "visible", timeout: 15_000 } as const
  const summaryError = page.getByText(/Couldn’t (?:update this page|load the Home summary)\./).first()
  const warning = page.locator("p").filter({ hasText: /^Couldn’t update this page\. Try again$/ }).first()
  let responseFinished = false
  const answered = hold.answered.then(status => { responseFinished = true; return status })
  try {
    // Network-idle would wait for the very response this test is holding.
    const [response] = await Promise.all([
      page.goto(href, { timeout: 15_000, waitUntil: "commit" }),
      boundedSummary(hold.entered, "the authorization-server proxy to receive the summary read"),
    ])
    if (!response?.ok() || page.url() !== href) throw new Error("The held-summary navigation did not open Home")
    await waitForHeldHomeRows(page, "before response", responseFinished)
    if (responseFinished) throw new Error("The summary request stopped waiting before the Home rows were ready")
    if (await summaryError.isVisible())
      throw new Error("Home displayed a summary error before the held response was answered")
    if (outcome === "release") hold.release()
    else hold.reject()
    const status = await boundedSummary(answered, "the controlled summary HTTP response")
    if (outcome === "release") {
      if (status === null || status < 200 || status >= 300) throw new Error(`Expected a successful summary response, got ${status}`)
      await page.waitForLoadState("load", { timeout: 15_000 })
      if (await summaryError.isVisible()) throw new Error("Home displayed an error after a successful summary response")
    } else {
      if (status !== 503) throw new Error(`Expected a scoped summary 503, got ${status}`)
      await warning.waitFor(visible)
      const retry = warning.getByRole("link", { name: "Try again", exact: true })
      await retry.waitFor(visible)
      const target = await retry.getAttribute("href")
      if (!target) throw new Error("Home summary retry link is missing its destination")
      const retryUrl = new URL(target, href)
      if (retryUrl.origin !== new URL(href).origin || retryUrl.pathname !== "/")
        throw new Error("Home summary retry link does not point back to Home")
    }
    await waitForHeldHomeRows(page, "after response", responseFinished)
    return { status: response.status(), observations: { readyBeforeResponse: true, responseStatus: status } }
  } finally {
    hold.clear()
  }
}

/** Wait for finite animations and transitions (a dialog fading in) to end, at most three seconds. */
async function settleAnimations(page: Page) {
  await page.evaluate(() =>
    Promise.race([
      Promise.all(document.getAnimations().filter(animation => animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY).map(animation => animation.finished.catch(() => null))),
      new Promise(resolve => setTimeout(resolve, 3_000)),
    ])
  )
}

async function capture(
  browser: Browser,
  owner: BrowserContext,
  stack: Stack & { proxies: DelayProxy[] },
  scene: Scene,
  seeded: Seeded,
  options: ShootOptions,
  shotsDir: string
): Promise<{ records: ShotRecord[]; failures: SceneFailure[] }> {
  const records: ShotRecord[] = []
  const failures: SceneFailure[] = []
  const pages = scene.pages.filter(page => !options.pageFilter || options.pageFilter.test(page.path))
  // Who looks at each page: the admin, a person who joined, or nobody signed in.
  const viewerStates = new Map<string, Awaited<ReturnType<BrowserContext["storageState"]>>>()
  for (const viewer of new Set(pages.flatMap(page => (page.signedInAs && !page.signedOut ? [page.signedInAs] : []))))
    viewerStates.set(viewer, await seeded.personState(viewer))
  if (pages.some(page => page.captureFault === "loading-after-deadline")) {
    // Finish the browser's account check before delaying the page's own read.
    // Login can redirect before the browser has received its account CSRF cookie.
    const account = await owner.request.get(`${stack.baseUrl}/owner/sessions?view=account`, { headers: { Accept: "application/json" } })
    if (!account.ok()) throw new SceneError("scene", `The account check before the loading capture returned ${account.status()}`, "Check the scene's owner sign-in")
  }
  const storageState = await owner.storageState()
  const captureViewport = async (sizeName: SizeName, theme: Theme) => {
    const viewport = SIZES[sizeName]
    const openContext = (state: typeof storageState | undefined) => browser.newContext({ extraHTTPHeaders: publicOriginHeaders(scene.publicOrigin), colorScheme: theme, deviceScaleFactor: shotScale(sizeName, options.deviceScaleFactor), hasTouch: sizeName !== "desktop", storageState: state, timezoneId: scene.timezoneId, viewport })
    const adminContext = await openContext(storageState)
    // A person who joined looks in a context of their own; each has its own public-origin forwarding report.
    const viewerContexts = new Map<string, { context: BrowserContext; forwarding: PublicOriginForwarding }>()
    const openViewer = async (viewer: string) => {
      const made = await openContext(viewer ? viewerStates.get(viewer) : undefined)
      await made.addInitScript(NAME_SHIM)
      await made.clock.setFixedTime(new Date(seeded.sceneNow()))
      const opened = { context: made, forwarding: await simulatePublicPostOrigin(made, stack.baseUrl, scene.publicOrigin) }
      viewerContexts.set(viewer, opened)
      return made
    }
    const forwardingFailure = await withViewerContextTeardown(() => [...viewerContexts.values()], failures, scene.id, () =>
      withSceneBrowserContext(adminContext, stack.baseUrl, scene.publicOrigin, async () => {
      await adminContext.addInitScript(NAME_SHIM)
      await adminContext.clock.setFixedTime(new Date(seeded.sceneNow()))
      for (const [index, scenePage] of pages.entries()) {
        const viewer = scenePage.signedOut ? "" : scenePage.signedInAs
        let context = adminContext
        if (viewer !== undefined) {
          context = viewerContexts.get(viewer)?.context ?? await openViewer(viewer)
        }
        let path = fillPath(scenePage.path, seeded)
        if (scenePage.pickerForm) {
          const authorize = new URL(path, stack.baseUrl)
          authorize.pathname = "/oauth/authorize"
          const response = await context.request.get(authorize.href, { maxRedirects: 0 })
          const challenge = new URL(response.headers().location ?? "", stack.baseUrl).searchParams.get("challenge")
          if (!challenge) throw new SceneError("scene", "The server picker needs a pending approval challenge", "Check the authorize handoff")
          path = `/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}`
        }
        const asProxy = stack.proxies[0]
        const initialReadFault = scenePage.failRead ? new RegExp(scenePage.failRead) : undefined
        const delayedRead = scenePage.delayRead ? new RegExp(scenePage.delayRead) : undefined
        const unavailableRead = scenePage.unavailableRead ? new RegExp(scenePage.unavailableRead) : undefined
        if (asProxy) asProxy.failRead = initialReadFault
        // What artifacts say about the address: never an invitation's token (maskCapabilities).
        const shownPath = maskCapabilities(path)
        const pageName = scenePage.name ?? (shownPath.split("#")[0]!.split("/").filter(Boolean).slice(0, 2).join("-").replace(/[^\w-]/g, "") || "home")
        const prolongedLoading = scenePage.captureFault === "loading-after-deadline"
        const serverUnavailable = scenePage.captureFault === "server-unavailable"
        const backendProxies = stack.proxies.slice(0, 2)
        for (const proxy of backendProxies) {
          proxy.unavailable = serverUnavailable && unavailableRead === undefined
          proxy.unavailableRead = unavailableRead
        }
        for (const loading of options.loading && !scenePage.captureFault && !scenePage.holdHomeSummary ? [true, false] : [prolongedLoading]) {
          const page = await context.newPage()
          let observedHealthyReachability = false
          if (scenePage.healthyReachability) {
            await page.route(url => url.origin === stack.baseUrl && url.pathname === "/api/reachability/state", async route => {
              if (route.request().method() !== "GET") return route.fallback()
              await route.fulfill({ json: { ok: true, data: { passwordSet: true } } })
              observedHealthyReachability = true
            })
          }
          if (scenePage.healthyReachability === "no-ways") {
            await page.route(url => url.origin === stack.baseUrl && url.pathname === "/api/reachability/ways", async route => {
              if (route.request().method() !== "GET") return route.fallback()
              await route.fulfill({ json: { ok: true, data: { ways: [], absent: [] } } })
            })
          }
          if (scenePage.practiceRecoveryCode) {
            await page.route(url => url.origin === stack.baseUrl && url.pathname === "/owner/invite/accept", async route => {
              if (route.request().method() !== "POST") return route.fallback()
              const response = await route.fetch({ maxRedirects: 0 })
              if (response.status() !== 201) return route.fulfill({ response })
              const body = await response.json()
              await route.fulfill({ response, json: { ...body, recoveryCode: PRACTICE_RECOVERY_CODE } })
            })
          }
          // Sample forbidden text during rendering as well as checking the settled page.
          if (scenePage.absent?.length) await page.addInitScript(watchForbiddenText, scenePage.absent)
          if (scenePage.desktopWindow) await page.addInitScript("window.__PDPP_DESKTOP_WEBVIEW__ = true")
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
          let homeSummary: ShotRecord["homeSummary"]
          const rejectCapture = async (candidate: Page, consoleErrors: string[], isLoading: boolean) => {
            const code = await capturePageFailure(candidate, isLoading)
            if (!code || (code === "error_page" && (scenePage.captureFault === "error" || serverUnavailable))) return false
            const label = code === "error_page" ? "Application error page" : "Only loading placeholders"
            const message = `${label} on ${shownPath} (${sizeName}, ${theme}${isLoading ? ", loading shot" : ""})`
            failures.push({
              code,
              hint: `Open it: pnpm --dir e2e run scenes serve ${scene.id}`,
              message: consoleErrors.length ? `${message}. ${consoleErrors[0]}` : message,
              scene: scene.id,
            })
            return true
          }
          if (scenePage.holdHomeSummary) {
            try {
              if (!asProxy) throw new Error("The authorization-server proxy is missing")
              const observed = await captureHeldHome(page, `${stack.baseUrl}${path}`, asProxy, scenePage.holdHomeSummary)
              status = observed.status
              homeSummary = observed.observations
              options.log(`${scene.id} ${pageName} ${sizeName}/${theme} readyBeforeResponse=${homeSummary.readyBeforeResponse} summaryStatus=${homeSummary.responseStatus}`)
            } catch (error) {
              failures.push({ code: "expectation", hint: "Check the held Home summary and owner rows", message: `${shownPath} (${sizeName}, ${theme}): ${String(error)}`, scene: scene.id })
              await page.close().catch(() => null)
              continue
            }
          } else if (loading) {
            for (const proxy of backendProxies) {
              proxy.delayMs = prolongedLoading ? STILL_LOADING_DELAY_MS + 8_000 : 6_000
              proxy.delayRead = delayedRead
            }
            await page.goto(`${stack.baseUrl}${path}`, { waitUntil: "commit" }).catch(() => null)
            if (prolongedLoading) {
              try {
                if (!scenePage.beforeRecovery) throw new Error("A prolonged-loading scene needs a pending line")
                const pending = page.getByText(scenePage.beforeRecovery, { exact: true }).first()
                await pending.waitFor({ timeout: 4_000 })
                // Observe both phases in the same region so another pending read can't satisfy this scene.
                const region = pending.locator("xpath=ancestor::*[@data-loading-deadline][1]")
                await region.getByRole("link", { name: "Reload", exact: true }).waitFor({ timeout: STILL_LOADING_DELAY_MS + 3_000 })
                await region.getByText(scenePage.expect, { exact: true }).waitFor({ timeout: 1_000 })
                await pending.waitFor({ state: "hidden", timeout: 1_000 })
              } catch (error) {
                failures.push({ code: "expectation", hint: "Check the pending line, recovery sentence, and Reload action in the same region", message: `${path} (${sizeName}, ${theme}): ${String(error)}`, scene: scene.id })
                await page.close().catch(() => null)
                continue
              }
            } else {
              await delay(1500)
            }
          } else {
            if (scenePage.holdFirstAction) {
              let held = false
              await page.route(`${stack.baseUrl}${path}`, route => {
                if (!held && route.request().method() === "POST" && route.request().headers()["next-action"]) {
                  held = true
                  return
                }
                return route.continue()
              })
            }
            const waitUntil = scenePage.holdFirstAction ? "domcontentloaded" : "networkidle"
            const response = await page.goto(`${stack.baseUrl}${path}`, { timeout: 60_000, waitUntil }).catch(() => null)
            if (response?.ok() && scenePage.healthyReachability && !observedHealthyReachability) {
              failures.push({
                code: "expectation", hint: "Connect must read the modeled desktop host state before capturing setup",
                message: `${shownPath} did not read /api/reachability/state`, scene: scene.id,
              })
              await page.close().catch(() => null)
              continue
            }
            for (const action of scenePage.actions ?? []) {
              if ("text" in action) {
                await page.getByLabel(action.fill, { exact: true }).first().fill(action.text.replace(/\{password\}/g, stack.password), { timeout: 8_000 })
                continue
              }
              if ("open" in action) {
                await page.locator("details:not([open]) > summary", { hasText: action.open }).first().click({ timeout: 8_000 })
                continue
              }
              const control = page.getByRole(action.role, { name: action.name, exact: action.exact ?? (action.role === "button" || action.role === "menuitem") }).first()
              if (action.fill === undefined) await control.click({ timeout: 8_000 })
              else await control.fill(action.fill, { timeout: 8_000 })
              await page.waitForLoadState(waitUntil)
              // A dialog the action opened fades in; the photograph waits for it to stop.
              await settleAnimations(page)
            }
            if (scenePage.reloadAfterActions) await page.reload({ timeout: 60_000, waitUntil })
            if (scenePage.ask && process.env.SCENES_ASK_E2E === "1") {
              for (const question of scenePage.ask) {
                const box = page.getByPlaceholder("Message")
                await box.waitFor({ timeout: 15_000 })
                const answered = await page.locator("summary", { hasText: "Details" }).count()
                await box.fill(question)
                await box.press("Enter")
                await page.locator("summary", { hasText: "Details" }).nth(answered).waitFor({ timeout: 30_000 })
              }
            }
            if (scenePage.enrollCollector) {
              const entry = scenePage.enrollCollector
              seeded.connections[entry.as] = await enrollPracticeCollector(page, stack, entry.records, seeded.sceneNow(), entry.waitForSyncTime)
            }
            status = response?.status() ?? null
            if (scenePage.approveRequest) {
              const { as, readStream } = scenePage.approveRequest
              await page.getByRole("link", { name: "See what it wants to read" }).waitFor()
              const token = await seeded.approveRequest(as)
              if (readStream) {
                await page.getByRole("heading", { name: /can read your data now/ }).waitFor()
                await page.locator('html[data-live-state="live"]').waitFor({ state: "attached" })
                await seeded.readAsApp(token, readStream)
              }
            }
            if (scenePage.file) {
              const { name, mimeType, text } = scenePage.file
              await page.locator('input[type="file"]').first().setInputFiles({ buffer: Buffer.from(text), mimeType, name })
            }
            if (scenePage.folder) {
              const directory = join(stack.worldDir, "scene-folders", scenePage.folder.name)
              await mkdir(directory, { recursive: true })
              await Promise.all(Object.entries(scenePage.folder.files).map(([name, contents]) => writeFile(join(directory, name), contents)))
              await page.locator('input[webkitdirectory]').setInputFiles(directory)
            }
            if (scenePage.holdFileChunk) {
              await page.route(/\/file-upload\/[^/]+\/chunk\?/, () => {})
              for (const [id, text] of Object.entries(scenePage.holdFileChunk)) await page.locator(`#${id}`).fill(text)
            }
            if (scenePage.acceptInvite) {
              const { landOnHome, password, signInName } = scenePage.acceptInvite
              await page.getByRole("button", { exact: true, name: "Continue" }).click()
              // With no sign-in service set up the method step is skipped and the form comes straight up.
              await page.getByLabel("Sign-in name").or(page.getByRole("button", { exact: true, name: "Set a password" })).first().waitFor()
              if (await page.getByLabel("Sign-in name").count() === 0) await page.getByRole("button", { exact: true, name: "Set a password" }).click()
              await page.getByLabel("Sign-in name").fill(signInName)
              await page.getByLabel("Password", { exact: true }).fill(password)
              await page.getByRole("button", { exact: true, name: "Continue" }).click()
              if (landOnHome) {
                await page.getByRole("heading", { name: "Save your recovery code" }).waitFor()
                await page.getByLabel("I saved it").check()
                await page.getByRole("link", { exact: true, name: "Continue" }).click()
                await page.waitForURL(url => url.pathname === "/", { timeout: 30_000 })
              }
            }
            if (scenePage.press) {
              if (asProxy && scenePage.failReadBeforePress)
                asProxy.failRead = new RegExp(scenePage.failReadBeforePress)
              if (scenePage.approvalSubmitRetryable !== undefined) {
                if (!asProxy) throw new Error("The authorization-server proxy is missing")
                asProxy.approvalSubmitRetryable = scenePage.approvalSubmitRetryable
              }
              await page.getByRole("button", { exact: true, name: scenePage.press }).click()
            }
            try {
              await waitForSceneText(page, scenePage.expect)
            } finally {
              if (asProxy) asProxy.approvalSubmitRetryable = undefined
            }
            if (scenePage.actions?.length) await settleAnimations(page)
          }
          if (await rejectCapture(page, errors, loading)) {
            for (const proxy of backendProxies) {
              proxy.delayMs = 0
              proxy.delayRead = undefined
            }
            await page.close()
            continue
          }
          if (!loading && scenePage.expect && scenePage.approvalOrder) {
            const { mode, requireAllowEnabled } = scenePage.approvalOrder
            if (requireAllowEnabled) await showApprovalStart(page)
            if (sizeName !== "desktop") {
              const problems = await approvalOrderProblems(page, scenePage.approvalOrder)
              if (problems.length) failures.push({
                code: "approval_order",
                hint: "Check the order of the approval facts and the decision controls at phone size",
                message: `${pageName} (${theme}): ${problems.join("; ")}`,
                scene: scene.id,
              })
            }
            if (mode !== "review" && (sizeName !== "desktop" || requireAllowEnabled)) {
              const hidden = await decisionVisibleProblems(page, { requireAllowEnabled })
              if (hidden.length) failures.push({
                code: "approval_decision_visible",
                hint: "Pinned: the summary and both buttons fit together. Flow: the summary and focused Allow fit together. Five hit points check sampled pointer occlusion.",
                message: `${pageName} (${theme}): ${hidden.join("; ")}`,
                scene: scene.id,
              })
            }
            // The parity check fills the find field, which focuses and scrolls it into view;
            // the picture is of the page as it opens, at its top (sweep 12-14 row 15).
            if (requireAllowEnabled) await showApprovalStart(page)
          }
          const facts = await checksOf(page, sizeName !== "desktop")
          const shots = await captureShots(page, viewport, { first: join(shotsDir, `${base}.png`), full: join(shotsDir, `${base}--full.png`) })
          if (loading) for (const proxy of backendProxies) {
            proxy.delayMs = 0
            proxy.delayRead = undefined
          }
          await maskCapabilitiesInPage(page)
          const text = maskCapabilities(await page.innerText("body").catch(() => ""))
          const aria = maskCapabilities(await page.locator("body").ariaSnapshot().catch(() => ""))
          await writeFile(join(shotsDir, `${base}.txt`), text)
          await writeFile(join(shotsDir, `${base}.aria.yml`), aria)
          // A prolonged-loading fault expects its recovery state and has no settled shot.
          const expect = await captureExpectation(page, text, scenePage, !loading || prolongedLoading)
          const checks = loading && !prolongedLoading ? [] : ownerChecks(facts, text, path)
          const unexpected = unexpectedConsoleErrors(errors, scenePage.expectedConsole, text)
          if (unexpected.length && !loading)
            checks.push({ bar: "C3", box: [0, 0, 0, 0], detail: unexpected.slice(0, 3).join(" | "), rule: "console-error", selector: "page", severity: "medium" })
          const record: ShotRecord = {
            aria: `shots/${base}.aria.yml`,
            checks,
            codeRev: options.codeRev,
            consoleErrors: errors,
            expect,
            journey: scene.journey ?? null,
            ...(homeSummary ? { homeSummary } : {}),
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
            ...(scene.notReached ? { notReached: scene.notReached } : {}),
            ...(viewer === undefined ? {} : { viewer: viewer || "signed out" }),
            url: shownPath,
          }
          if (loading && !prolongedLoading) (record as ShotRecord & { outline?: PageFacts }).outline = facts
          records.push(record)
          if (!loading && !scenePage.captureFault) try {
            Object.assign(record, await describeState(page, viewport, join(shotsDir, `${base}.see.txt`), join(shotsDir, `${base}.png`), stack.baseUrl))
            record.see = `shots/${base}.see.txt`
            // Accepting an invite spends it, so a page that does is photographed once and not opened again.
            if (options.reveal !== undefined && !scenePage.acceptInvite) {
              await page.evaluate(NAME_SHIM)
              const chosen = chooseReveals(await page.evaluate(findReveals), { firstPage: index === 0, max: options.reveal })
              const opened: string[] = []
              let stale = 0
              for (const [k, candidate] of chosen.opened.entries()) {
                const child = await context.newPage()
                // A control that navigates away while it is read (a link that also declares a popup)
                // destroys the page under the reader: that state is counted as stale, not a failed scene.
                try {
                const childErrors: string[] = []
                child.on("console", message => {
                  if (message.type() === "error") childErrors.push(message.text().slice(0, 300))
                })
                child.on("pageerror", error => childErrors.push(`pageerror: ${error.message.slice(0, 300)}`))
                await child.goto(`${stack.baseUrl}${path}`, { timeout: 60_000, waitUntil: "networkidle" }).catch(() => null)
                await waitForSceneText(child, scenePage.expect)
                const callsAt = readCalls(stack.worldDir).length
                if (!(await openReveal(child, candidate))) {
                  stale++
                  await child.close()
                  continue
                }
                if (await rejectCapture(child, childErrors, false)) {
                  await child.close()
                  continue
                }
                const childBase = `${base}--open-${String(k + 1).padStart(2, "0")}`
                await maskCapabilitiesInPage(child)
                const childFacts = await child.evaluate(pageChecks, sizeName !== "desktop")
                const childShots = await captureShots(child, viewport, { first: join(shotsDir, `${childBase}.png`), full: join(shotsDir, `${childBase}--full.png`) })
                await maskCapabilitiesInPage(child)
                const childText = maskCapabilities(await child.innerText("body").catch(() => ""))
                await writeFile(join(shotsDir, `${childBase}.txt`), childText)
                await writeFile(join(shotsDir, `${childBase}.aria.yml`), maskCapabilities(await child.locator("body").ariaSnapshot().catch(() => "")))
                const childChecks = ownerChecks(childFacts, childText, path)
                const childUnexpected = unexpectedConsoleErrors(childErrors, scenePage.expectedConsole, childText)
                if (childUnexpected.length) childChecks.push({ bar: "C3", box: [0, 0, 0, 0], detail: childUnexpected.slice(0, 3).join(" | "), rule: "console-error", selector: "page", severity: "medium" })
                const childRecord: ShotRecord = {
                  ...record,
                  aria: `shots/${childBase}.aria.yml`,
                  checks: childChecks,
                  consoleErrors: childErrors,
                  fold: childShots.fold,
                  fullPicture: childShots.fullPicture ? `shots/${childBase}--full.png` : `shots/${childBase}.png`,
                  pageHeight: childShots.pageHeight,
                  picture: `shots/${childBase}.png`,
                  reveal: { kind: candidate.kind, name: candidate.name, role: candidate.role },
                  reveals: undefined,
                  see: `shots/${childBase}.see.txt`,
                  text: `shots/${childBase}.txt`,
                  touched: readCalls(stack.worldDir)
                    .slice(callsAt)
                    .reduce<Record<string, number>>((counts, call) => ({ ...counts, [call.dependency]: (counts[call.dependency] ?? 0) + 1 }), {}),
                }
                Object.assign(childRecord, await describeState(child, viewport, join(shotsDir, `${childBase}.see.txt`), join(shotsDir, `${childBase}.png`), stack.baseUrl))
                records.push(childRecord)
                opened.push(candidate.name)
                } catch (error) {
                  stale++
                  options.log(`${scene.id} ${shownPath}: opening "${candidate.name}" failed: ${(error as Error).message.split("\n")[0]}`)
                }
                await child.close().catch(() => null)
              }
              record.reveals = { found: chosen.found, opened, skipped: { ...chosen.skipped, stale } }
            }
          } catch (error) {
            // The page went away while it was read (it navigated by itself): its shot stands, its extras do not.
            options.log(`${scene.id} ${shownPath}: reading the whole page failed: ${(error as Error).message.split("\n")[0]}`)
          }
          await page.close()
        }
        // Compare each loading shot with the page that followed it.
        const pair = records.slice(-2)
        if (pair.length === 2 && options.loading && !scenePage.captureFault && !scenePage.holdHomeSummary && !scenePage.acceptInvite && pair[0].loading && !pair[1].loading) {
          const loadingFacts = (pair[0] as ShotRecord & { outline?: PageFacts }).outline
          const loadedFacts = await (async () => {
            // The fresh navigation compares the same state as the loading shot.
            if (asProxy) asProxy.failRead = initialReadFault
            const page = await context.newPage()
            await page.goto(`${stack.baseUrl}${path}`, { waitUntil: "networkidle" }).catch(() => null)
            const result = await checksOf(page, sizeName !== "desktop")
            await page.close()
            return result
          })()
          if (loadingFacts) pair[0].checks.push(...outlineCheck(loadingFacts.outline, loadedFacts.outline, loadingFacts.title))
          delete (pair[0] as ShotRecord & { outline?: PageFacts }).outline
        }
      }
      }))
    const viewerForwardingFailed = [...viewerContexts.values()].some(viewer => viewer.forwarding.failed)
    if (forwardingFailure || viewerForwardingFailed) {
      failures.push({ code: "scene", hint: "Check the practice server's public-origin route", message: forwardingFailure ?? "A public-origin scene request could not be forwarded to its practice server.", scene: scene.id })
    }
  }
  for (const sizeName of options.sizes) {
    for (const theme of options.themes) await captureViewport(sizeName, theme)
  }
  return { records, failures }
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

async function shootInto(shootOptions: ShootOptions): Promise<{ records: ShotRecord[]; failures: SceneFailure[]; manifest: string }> {
  // A log line can quote an address or a server's answer: it carries masks, never keys.
  const options: ShootOptions = { ...shootOptions, log: line => shootOptions.log(maskCapabilities(line)) }
  const shotsDir = join(options.out, "shots")
  await mkdir(shotsDir, { recursive: true })
  const browser = await launchSceneBrowser(30_000, { executablePath: options.chromium })
  const records: ShotRecord[] = []
  const failures: SceneFailure[] = []
  const queue = options.scenes.flatMap(scene => {
    if (!scene.pages.some(page => page.press || page.changesWorld || page.approveRequest || page.enrollCollector || page.acceptInvite)) return [{ scene, options, suffix: "" }]
    return options.sizes.flatMap(size => options.themes.map(theme => ({
      scene,
      options: { ...options, sizes: [size], themes: [theme] },
      suffix: `--${size}-${theme}`,
    })))
  })
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const { scene: current, options: shotOptions, suffix } = job
      const untilNextDay = waitForOneDay(current, Date.now())
      if (untilNextDay) await delay(untilNextDay)
      const started = Date.now()
      try {
        await runOwnedHarness(
          async ({ root, launch, signal }: { root: string; launch: never; signal: AbortSignal }) => {
            const stack = await startStack({ advertisedOrigin: current.advertisedOrigin, catalogueWithdrawn: current.catalogueWithdrawn, localDesktop: current.localDesktop, deployedImage: current.image === "deployed", dials: options.dialsFor?.(current) ?? DEFAULT_DIALS, launch, root, signal }, options.codeRoot)
            // Owner creation is inside the try whose finally tears the
            // proxies down: if newContext throws (shared browser died
            // between scenes), the started stack's proxies still close
            // and its ports are released/quarantined, not leaked.
            let owner!: Awaited<ReturnType<typeof browser.newContext>>
            let sceneError: unknown
            try {
              owner = await browser.newContext()
              try {
              await signIn(owner, stack)
              const seeded = await seedScene(current, stack, owner)
              // A clock step can outlive the owner session; sign in again as the owner would.
              await signIn(owner, stack, seeded.adminSignInName)
              const observedRows = await observeRows(owner.request, stack.asUrl, seeded.connections, seeded.sceneNow(), stack.codeRoot)
              const factsFile = `facts/${current.id}${suffix}.json`
              const facts = await worldFacts(stack, owner.request, seeded.connections).catch((error: Error) => ({ error: error.message }))
              await mkdir(join(options.out, "facts"), { recursive: true })
              await writeFile(join(options.out, factsFile), `${JSON.stringify(facts, null, 2)}\n`)
              const dials = readDials(stack.worldDir)
              const captured = await capture(browser, owner, stack, current, seeded, shotOptions, shotsDir)
              const shot = captured.records
              failures.push(...captured.failures)
              // A collector enrolls while its page is open, so its connection is new since the first read.
              const rowsAfter = current.pages.some(page => page.enrollCollector)
                ? await observeRows(owner.request, stack.asUrl, seeded.connections, seeded.sceneNow(), stack.codeRoot)
                : observedRows
              for (const record of shot) Object.assign(record, { consoleDecided: { SourceStatusRow: rowsAfter }, dials, facts: factsFile })
              records.push(...shot)
              const declared = options.states[current.id]?.SourceStatusRow
              if (declared && !declared.includes(String(rowsAfter.a)))
                failures.push({
                  code: "state_mismatch",
                  hint: "Fix the scene or its coverage entry in e2e/scenes/coverage.ts",
                  message: `Declared SourceStatusRow ${declared.join("/")} but connection "a" is in row ${rowsAfter.a}`,
                  scene: current.id,
                })
              const missing = shot.filter(record => !record.expect.found)
              if ((missing.length || captured.failures.length) && process.env.SCENE_DEBUG) process.stderr.write(`${maskCapabilities(stack.diagnostic())}\n`)
              if (missing.length)
                failures.push({
                  code: "expect_missing",
                  hint: `Open it: pnpm --dir e2e run scenes serve ${current.id}`,
                  message: missing[0].expect.problems?.[0]
                    ? `${missing[0].expect.problems[0]} on ${missing[0].url}`
                    : `Expected text "${missing[0].expect.text}" not on ${missing[0].url}`,
                  scene: current.id,
                })
              await releaseHolds(stack)
              await seeded.closePeople()
              } catch (error) {
                if (error instanceof Error && process.env.SCENE_DEBUG) error.message += `\n${stack.diagnostic()}`
                sceneError = error
              }
            } finally {
              try {
                if (owner) await closeSceneContext(owner)
              } catch (closeError) {
                // Never let a close timeout mask the scene's own error: keep
                // the original as the failure and record the close beside it.
                failures.push({
                  code: "scene",
                  hint: "Check owner context teardown",
                  message: sceneError
                    ? `Owner context close also failed (${String(closeError)}); original scene error: ${String(sceneError)}`
                    : `Owner context did not close cleanly: ${String(closeError)}`,
                  scene: current.id,
                })
              } finally {
                // Every proxy gets its own bounded close attempt; ports of
                // proxies whose close did not settle cleanly are
                // quarantined (not returned to the pool), the rest are
                // released. A
                // proxy-close error is recorded beside (never instead of)
                // the scene error. Proxy ports are ports[3..] (stack.ts).
                for (const proxyError of await teardownStack(stack))
                  failures.push({
                    code: "scene",
                    hint: "Check scene proxy teardown",
                    message: sceneError
                      ? `Scene proxy close also failed (${String(proxyError)}); original scene error: ${String(sceneError)}`
                      : `A scene proxy did not close cleanly: ${String(proxyError)}`,
                    scene: current.id,
                  })
              }
            }
            if (sceneError) throw sceneError
            return 0
          },
          // Five minutes per size and theme, doubled when opening what pages hide: a large world needs it.
          { timeoutMs: 300_000 * options.sizes.length * options.themes.length * (options.reveal ? 2 : 1) }
        )
        options.log(`${current.id}${suffix}: ${((Date.now() - started) / 1000).toFixed(1)}s`)
      } catch (error) {
        const known = error instanceof SceneError
        failures.push({
          code: known ? error.code : "scene",
          hint: known ? error.hint : `Run it alone: pnpm --dir e2e run scenes shoot --scene ${current.id}`,
          message: (error as Error).message.slice(0, 1200),
          scene: current.id,
        })
        options.log(`${current.id}${suffix}: FAILED ${(error as Error).message.split("\n")[0]}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, options.jobs) }, worker))
  const manifest = join(options.out, "manifest.json")
  const writeOutputs = async () => {
    const order = new Map(options.scenes.map((scene, index) => [scene.id, index]))
    records.sort((a, b) => (order.get(a.scene) ?? 0) - (order.get(b.scene) ?? 0) || a.picture.localeCompare(b.picture))
    // Messages and console lines can quote an address; the manifest carries masks, never keys.
    for (const failure of failures) failure.message = maskCapabilities(failure.message)
    for (const record of records) record.consoleErrors = record.consoleErrors.map(maskCapabilities)
    await writeFile(manifest, maskCapabilities(`${JSON.stringify({ codeRev: options.codeRev, failures, generatedAt: new Date().toISOString(), shots: records }, null, 2)}\n`))
    const journeys: Record<string, { scene: string; step: number | null; shots: string[] }[]> = {}
    for (const scene of options.scenes) {
      const key = scene.journey ?? scene.id
      journeys[key] ??= []
      journeys[key].push({ scene: scene.id, shots: records.filter(r => r.scene === scene.id).map(r => r.picture), step: scene.step ?? null })
    }
    for (const list of Object.values(journeys)) list.sort((a, b) => (a.step ?? 0) - (b.step ?? 0))
    await writeFile(join(options.out, "journeys.json"), `${JSON.stringify(journeys, null, 2)}\n`)
    await writeGallery(options.out, records, journeys, failures)
  }
  // Write the run's results before closing the browser, so a hung or failed
  // close cannot lose a manifest for shots that all succeeded.
  await finishSceneOutputs(writeOutputs, () => closeSceneBrowser(browser), failures)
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

/** Fail fast instead of hanging a suite hook when browser launch or release never settles. */
export async function withSceneDeadline<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${timeoutMs}ms`), { code: "SCENE_DEADLINE" })), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export interface SceneBrowserProcessLike {
  kill(signal?: string): boolean
  exitCode?: number | null
  signalCode?: string | null
  once?: (event: "exit", listener: () => void) => unknown
}

export interface SceneBrowserLike {
  close(): Promise<void>
  process?: () => SceneBrowserProcessLike | null
}

export async function launchSceneBrowser(
  timeoutMs = 30_000,
  deps: {
    launch?: (options: { executablePath: string | undefined; timeout: number }) => Promise<Browser>
    executablePath?: string | undefined
    closeTimeoutMs?: number
    /** Outer-deadline grace past timeoutMs; injectable so tests are load-independent. */
    graceMs?: number
    /** Bound on awaiting late-launch cleanup; injectable so tests are load-independent. */
    cleanupTimeoutMs?: number
  } = {}
): Promise<Browser> {
  const launch = deps.launch ?? (options => chromium.launch(options))
  const launched = launch({ executablePath: deps.executablePath ?? findChromium(), timeout: timeoutMs })
  // The outer deadline is strictly longer than Playwright's own launch
  // timeout, so Playwright's kill of a hung launch wins the race instead of
  // this helper abandoning a launch that is still settling.
  const graceMs = deps.graceMs ?? Math.min(5_000, Math.max(250, timeoutMs))
  try {
    return await withSceneDeadline(launched, timeoutMs + graceMs, "scene browser launch")
  } catch (error) {
    // A launch that resolves after the deadline must not leak its browser:
    // await a bounded cleanup (close, killing the process if close does not
    // settle) before rethrowing. The bound also caps the wait when the
    // launch itself never settles. closeSceneBrowser spends at most its
    // one closeTimeoutMs deadline across close, exit wait and SIGKILL
    // wait, so closeTimeoutMs + graceMs covers the launch settling
    // (grace) plus the whole close, kill included.
    const cleanup = launched.then(browser => closeSceneBrowser(browser, deps.closeTimeoutMs)).catch(() => {})
    await withSceneDeadline(cleanup, deps.cleanupTimeoutMs ?? (deps.closeTimeoutMs ?? 5_000) + graceMs, "scene browser late-launch cleanup").catch(() => {})
    throw error
  }
}

export async function closeSceneBrowser(browser: SceneBrowserLike | undefined, timeoutMs = 5_000): Promise<void> {
  if (!browser) return
  // One absolute deadline for the whole teardown: close, the
  // post-close exit wait and the post-SIGKILL exit wait share
  // timeoutMs instead of each spending it again. With a live
  // process handle, reserve the tail of the budget for SIGKILL
  // plus its exit wait, so a slow-resolving close cannot consume
  // the time the kill needs and leave the browser alive.
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(0, deadline - Date.now())
  // Capture the process handle before close: on the failure path the
  // browser may be wedged and process() may then throw or return
  // null, which must be recorded, not silently mean no kill.
  let proc: SceneBrowserProcessLike | undefined
  let processUnavailable: string | undefined
  try {
    if (typeof browser.process !== "function") processUnavailable = "no process() method"
    else {
      proc = browser.process() ?? undefined
      if (!proc) processUnavailable = "process() returned null"
    }
  } catch (error) {
    processUnavailable = `process() threw: ${String(error)}`
  }
  const exited = () => proc !== undefined && (proc.exitCode != null || proc.signalCode != null)
  // Reserve a fixed slice for SIGKILL plus the exit wait (a killed
  // process still takes a few to tens of ms to be reaped). Capped at
  // 250ms so a real close bound keeps nearly all of its graceful time;
  // only a tiny bound gives up half.
  const killReserveMs = proc && !exited() ? Math.min(250, Math.ceil(timeoutMs / 2)) : 0
  const waitForExitUntil = async (until: number): Promise<boolean> => {
    if (!proc || exited()) return exited()
    return new Promise<boolean>(resolve => {
      let settled = false
      const done = (value: boolean) => { if (!settled) { settled = true; clearInterval(poll); clearTimeout(timer); resolve(value) } }
      const poll = setInterval(() => { if (exited()) done(true) }, 10)
      const timer = setTimeout(() => done(exited()), Math.max(0, until - Date.now()))
      try { proc.once?.("exit", () => done(true)) } catch { /* polling still applies */ }
      if (exited()) done(true)
    })
  }
  let closeError: unknown
  let closeFailed = false
  try {
    await withSceneDeadline(browser.close(), Math.max(0, remaining() - killReserveMs), "scene browser close")
  } catch (error) {
    closeFailed = true
    closeError = error
  }
  if (exited()) {
    if (closeFailed) throw closeError
    return
  }
  if (!proc) {
    // Close succeeded with no process handle (e.g. remote browser):
    // nothing to kill. Close failed with none: say so in the error.
    if (closeFailed)
      throw new Error(`${String(closeError)}; browser process unavailable (${processUnavailable ?? "no process handle"}) so no kill could be attempted and exit is unproven`, { cause: closeError })
    return
  }
  // Process present and not positively exited, whether close failed,
  // timed out, or resolved while it is still alive: give a resolved
  // close the budget up to the kill reserve to finish exiting, then
  // SIGKILL and wait for actual exit within the same deadline. Only
  // the main process can be signalled through this handle; its exit
  // is what is proven here.
  if (!closeFailed && await waitForExitUntil(deadline - killReserveMs)) return
  let killNote = ""
  try {
    if (!proc.kill("SIGKILL")) killNote = "kill(SIGKILL) returned false; "
  } catch (error) {
    killNote = `kill(SIGKILL) threw: ${String(error)}; `
  }
  if (await waitForExitUntil(deadline)) {
    if (closeFailed) throw closeError
    throw new Error(`scene browser close resolved but the browser process had not exited; it was killed with SIGKILL`)
  }
  const prefix = closeFailed ? `${String(closeError)}; ` : "scene browser close resolved but the browser process had not exited; "
  throw new Error(`${prefix}${killNote}browser process did not exit within the ${timeoutMs}ms close bound`, closeFailed ? { cause: closeError } : undefined)
}

export async function closeSceneContext(context: { close(): Promise<void> }, timeoutMs = 5_000): Promise<void> {
  await withSceneDeadline(context.close(), timeoutMs, "scene browser context close")
}

/** Close every context, returning every rejection reason instead of throwing. */
export async function closeSceneContexts(
  contexts: readonly { close(): Promise<void> }[],
  timeoutMs = 5_000
): Promise<unknown[]> {
  const results = await Promise.allSettled(contexts.map(context => closeSceneContext(context, timeoutMs)))
  // A rejection with no reason is still a failed close, never a success.
  return results
    .filter((result): result is PromiseRejectedResult => result.status === "rejected")
    .map(result => result.reason ?? new Error("scene browser context close rejected without a reason"))
}

/**
 * Run `run` (sign-in, seeding, the scene itself), then close every
 * context it opened and run `teardown` -- on the throw path too, so
 * a throwing signIn/seed cannot leak a context into the shared
 * browser. `contexts` is read at teardown time so contexts opened
 * during `run` are included. Close/teardown errors go to `report`
 * (kind "context" or "teardown") and never mask `run`'s own error;
 * teardown runs even if listing or closing contexts fails.
 */
export async function withSceneContextsTeardown<T>(
  contexts: () => readonly { close(): Promise<void> }[],
  teardown: () => Promise<unknown[]>,
  report: (kind: "context" | "teardown", error: unknown) => void,
  run: () => Promise<T>,
  timeoutMs = 5_000
): Promise<T> {
  try {
    return await run()
  } finally {
    // A throwing reporter (e.g. a closed stderr) must not skip teardown or mask run's error.
    const tell = (kind: "context" | "teardown", error: unknown) => {
      try { report(kind, error) } catch { /* reporter failed: nothing safer to do */ }
    }
    let opened: readonly { close(): Promise<void> }[] = []
    try { opened = contexts() } catch (error) { tell("context", error) }
    for (const error of await closeSceneContexts(opened, timeoutMs)) tell("context", error)
    try {
      for (const error of await teardown()) tell("teardown", error)
    } catch (error) {
      tell("teardown", error)
    }
  }
}

export interface SceneViewerLike {
  context: { close(): Promise<void> }
  forwarding: { closing: boolean }
}

/**
 * Run a capture, then close every viewer context it opened — on the throw
 * path too, not only on success. Forwarding is marked closing first, each
 * close error is recorded in `failures`, and the capture's own error (if
 * any) propagates unmasked. `viewers` is read at teardown time so contexts
 * opened during the capture are included.
 */
export async function withViewerContextTeardown<T>(
  viewers: () => readonly SceneViewerLike[],
  failures: SceneFailure[],
  sceneId: string,
  run: () => Promise<T>,
  timeoutMs = 5_000
): Promise<T> {
  try {
    return await run()
  } finally {
    // Guard viewers(): a throw here must not mask the capture error.
    let opened: SceneViewerLike[] = []
    try { opened = [...viewers()] } catch (error) {
      failures.push({ code: "scene", hint: "Check viewer context teardown", message: `Listing viewer contexts for teardown failed: ${String(error)}`, scene: sceneId })
    }
    for (const { forwarding } of opened) forwarding.closing = true
    for (const closeError of await closeSceneContexts(opened.map(viewer => viewer.context), timeoutMs))
      failures.push({ code: "scene", hint: "Check viewer context teardown", message: `A viewer context did not close cleanly: ${String(closeError)}`, scene: sceneId })
  }
}

/**
 * Write the run's outputs, then close the browser. A close failure is
 * recorded as a run-level failure and the outputs are refreshed
 * best-effort so it reaches the manifest/gallery even when the first
 * write already failed; that first output error still throws.
 */
export async function finishSceneOutputs(
  writeOutputs: () => Promise<void>,
  closeBrowser: () => Promise<void>,
  failures: SceneFailure[]
): Promise<void> {
  let outputError: unknown
  try {
    await writeOutputs()
  } catch (error) {
    outputError = error
  }
  try {
    await closeBrowser()
  } catch (closeError) {
    failures.push({ code: "scene", hint: "Check browser teardown", message: `Scene browser did not close cleanly: ${String(closeError)}`, scene: "(run)" })
    // Refresh the outputs so the recorded failure is in them; the copies
    // written before the close already stand if this rewrite fails.
    await writeOutputs().catch(() => {})
  }
  if (outputError) throw outputError
}
