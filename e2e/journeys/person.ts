// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The person who walks a journey: opens pages, presses, types, waits for the result and comes back later.
 *
 * A journey has three possible answers, and the program decides which, from what the browser saw:
 *
 *   works           every claim held, and the person pressed or typed something and came back later
 *   broken          a claim did not hold while the app was up; the claim is named
 *   could not tell  anything else: made-up data could not be put in, the app was down, the journey claimed nothing
 *
 * "Could not tell" is never a pass. Only `claim` can say "broken", so a fault in the check's own preparation cannot
 * be mistaken for a fault in the app.
 */
import { expect, type BrowserContext, type Locator, type Page } from "@playwright/test"
import { randomBytes } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import type { SceneStep } from "../scenes/scene-types.ts"
import type { Seeded } from "../scenes/seed.ts"

export const DESKTOP = { width: 1440, height: 1000 }
export const PHONE = { width: 390, height: 844 }

/** How long a person would wait for a page to answer a press. */
export const ANSWER_MS = 20_000
/** How long a person would wait for a small sync to finish. */
export const SYNC_MS = 45_000

export interface World {
  readonly baseUrl: string
  readonly asUrl: string
  readonly rsUrl: string
  readonly dataDir: string
  readonly worldDir: string
  readonly password: string
  /** The names of the made-up data that `prepare` put in. */
  readonly seeded: Seeded
  /** Made-up words that are new in every run, so an old, empty or example screen cannot show them. */
  readonly word: (name: string) => string
  /** What the next sync of a data source will find. The key is the manifest's folder name, e.g. "steam". */
  readonly nextSync: (connector: string, script: object) => Promise<void>
  /** Put in more made-up data while the journey is under way. */
  readonly add: (steps: SceneStep[]) => Promise<Seeded>
}

export interface Journey {
  readonly id: string
  /** What the person wants, in their words. */
  readonly title: string
  /** Feature-map ids this journey checks. */
  readonly covers: readonly string[]
  /** Start signed out. The default is signed in, with setup skipped. */
  readonly signedOut?: true
  readonly size?: typeof PHONE
  /** The person's browser time zone, when the journey checks a local clock. */
  readonly timeZone?: string
  /** Made-up data, put in through the app's own routes before the person arrives. */
  readonly prepare?: (word: World["word"]) => SceneStep[]
  readonly walk: (me: Person, world: World) => Promise<void>
}

export const journey = (value: Journey): Journey => value

export interface ClaimResult {
  readonly id: string
  readonly says: string
  readonly held: boolean
  readonly saw?: string
}

export interface JourneyResult {
  readonly journey: string
  readonly verdict: "works" | "broken" | "could not tell"
  /** The claim that did not hold. */
  readonly claim?: string
  readonly why?: string
  readonly presses: number
  readonly returns: number
  readonly claims: readonly ClaimResult[]
}

export class Broken extends Error {
  readonly claimId: string
  constructor(claimId: string, message: string) {
    super(message)
    this.claimId = claimId
  }
}

type Role = "button" | "link" | "checkbox" | "combobox" | "menuitem" | "option" | "radio" | "switch"
interface Where {
  readonly role?: Role
  /** Look only inside this part of the page. */
  readonly in?: Locator
}

export class Person {
  readonly claims: ClaimResult[] = []
  presses = 0
  returns = 0
  readonly context: BrowserContext
  private current: Page
  private readonly baseUrl: string
  private readonly evidence: string
  private readonly appIsUp: () => Promise<boolean>

  constructor(page: Page, baseUrl: string, evidence: string, appIsUp: () => Promise<boolean>) {
    this.current = page
    this.context = page.context()
    this.baseUrl = baseUrl
    this.evidence = evidence
    this.appIsUp = appIsUp
  }

  get page(): Page {
    return this.current
  }

  /** The part of the page below the menu. While a page comes in, a hidden second one can be in it for a moment. */
  get main(): Locator {
    return this.current.locator("main").filter({ visible: true }).first()
  }

  /**
   * One thing that must be true for the person. Everything done inside is part of it: a button that is not there, a
   * page that does not come or a word that is missing all mean that this claim did not hold.
   */
  async claim<T>(id: string, says: string, body: () => Promise<T>): Promise<T> {
    let answer: T
    try {
      answer = await body()
    } catch (error) {
      const saw = await this.photograph(`${id}--broken`)
      if (!(await this.appIsUp()))
        throw new Error(`The app stopped answering while checking "${says}"`, { cause: error })
      const message = stripVTControlCharacters(error instanceof Error ? error.message : String(error))
      this.claims.push({ held: false, id, saw: saw.slice(0, 1500), says })
      throw new Broken(id, `${says}: ${message.split("\n").slice(0, 6).join("\n")}`)
    }
    await this.photograph(id)
    this.claims.push({ held: true, id, says })
    return answer
  }

  /** A path of the app, or a whole address. */
  async open(path: string): Promise<void> {
    await this.current.goto(new URL(path, this.baseUrl).href, { waitUntil: "domcontentloaded" })
    await this.settled()
  }

  /** Close the page and open it again later: only what the app kept can still be there. */
  async comeBack(path = this.current.url()): Promise<void> {
    const size = this.current.viewportSize()
    const next = await this.context.newPage()
    if (size) await next.setViewportSize(size)
    await this.current.close()
    this.current = next
    this.returns++
    await this.open(path)
  }

  async press(name: string | RegExp, { role = "button", in: scope }: Where = {}): Promise<void> {
    const exact = typeof name === "string"
    await (scope ?? this.current).getByRole(role, { exact, name }).filter({ visible: true }).first().click({ timeout: ANSWER_MS })
    this.presses++
  }

  async type(label: string | RegExp, value: string, { in: scope }: Where = {}): Promise<void> {
    await (scope ?? this.current).getByLabel(label).filter({ visible: true }).first().fill(value, { timeout: ANSWER_MS })
    this.presses++
  }

  /** Choose from a list; answers with the words of the option that was chosen. */
  async choose(label: string | RegExp, option: string | RegExp): Promise<string> {
    await this.press(label, { role: "combobox" })
    const words = await this.current.getByRole("option", { name: option }).first().innerText({ timeout: ANSWER_MS })
    await this.press(option, { role: "option" })
    return words.trim()
  }

  /** The words are on the page, where a person can see them. */
  async sees(words: string | RegExp, { in: scope, within = ANSWER_MS }: { in?: Locator; within?: number } = {}): Promise<void> {
    await expect(scope ?? this.main).toContainText(words, { timeout: within, useInnerText: true })
  }

  /** Use only after `sees` proved that the page had arrived: an empty page also lacks the words. */
  async doesNotSee(words: string | RegExp, { in: scope }: { in?: Locator } = {}): Promise<void> {
    await expect(scope ?? this.main).not.toContainText(words, { timeout: ANSWER_MS, useInnerText: true })
  }

  /** Wait until the page has loaded its own reads; a live page may never be fully quiet. */
  async settled(): Promise<void> {
    await this.current.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined)
  }

  private async photograph(name: string): Promise<string> {
    const text = await this.current.locator("body").innerText({ timeout: 3_000 }).catch(() => "")
    await mkdir(this.evidence, { recursive: true })
    const file = `${String(this.claims.length + 1).padStart(2, "0")}-${name}`
    await writeFile(join(this.evidence, `${file}.txt`), `${this.current.url()}\n\n${text}\n`)
    await this.current.screenshot({ fullPage: true, path: join(this.evidence, `${file}.png`), timeout: 10_000 }).catch(() => undefined)
    return text.replace(/\s+/g, " ").trim()
  }
}

/** The answer of a finished walk. A walk that did nothing, claimed nothing or never came back proves nothing. */
export function answerOf(id: string, me: Pick<Person, "claims" | "presses" | "returns">, error?: unknown): JourneyResult {
  const facts = { claims: me.claims, journey: id, presses: me.presses, returns: me.returns }
  if (error instanceof Broken) return { ...facts, claim: error.claimId, verdict: "broken", why: error.message }
  if (error) return { ...facts, verdict: "could not tell", why: error instanceof Error ? error.message : String(error) }
  const missing = [
    me.claims.length === 0 && "claimed nothing",
    me.presses === 0 && "never pressed or typed anything",
    me.returns === 0 && "never came back later",
  ].filter(Boolean)
  if (missing.length) return { ...facts, verdict: "could not tell", why: `The journey ${missing.join(" and ")}.` }
  return { ...facts, verdict: "works" }
}

export const newWord = (name: string, run: string) => `${name} ${run}`
export const newRun = () => randomBytes(3).toString("hex")
