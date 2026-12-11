// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The page question battery: for one page state, ONE System One request of atomic questions, each
 * about one property, with explicit criteria (docs: how-to-build-with-system-one, sections 4-6;
 * patterns/fan-out). Code picks what to ask about (which lines, which buttons, which pairs of
 * controls) and composes the answers; nothing is counted, dated or compared by the model.
 *
 * Page-level: does the page state a problem; if so, does it say the cause; does it say what to do; how
 * specific is that next step (a Score). Per line: a word a non-engineer would not know; a statement
 * the facts show is untrue. Per button: the facts say pressing it cannot succeed now. Per pair of
 * similarly named controls: a person could confuse them. Facts are in the state for this judge only
 * (a walker never gets them). Raw probabilities are kept as evidence; findings are candidates.
 */

import type { Question } from "./client.ts"
import type { FactsByTopic } from "./facts-now.ts"
import type { PageState } from "./page-state.ts"

export const BATTERY_VERSION = "battery-3"

/** Caps that keep one request inside Jev's context and away from irrelevant state. */
export const MAX_LINES = 60
export const MAX_BUTTONS = 12
export const MAX_PAIRS = 10

const PERSON = "A person who uses DataConnect, a personal data app, on a phone. Not an engineer. They know only what the page shows."

/** Pages for ids, raw answers and logs: technical words belong there. */
const TECHNICAL = /\/technical(\/|$)|^\/activity\/|^\/deployment\/technical|^\/design-system/

const SHELL = /^(DataConnect|Open navigation|Close|Menu|Search or jump to.*)$/i
const STOP = new Set(["your", "this", "that", "with", "from", "data", "dataconnect", "have", "more", "about", "what", "which"])

export interface BatteryIndex {
  /** `page.lines` index of each per-line question. */
  readonly lines: readonly number[]
  /** Controls asked about as buttons (index into `page.controls`). */
  readonly buttons: readonly number[]
  readonly pairs: readonly (readonly [number, number])[]
  readonly withFacts: boolean
}

/** Pairs of controls whose names share a content word (different names, not the app shell). */
export function similarPairs(page: PageState, max = MAX_PAIRS): [number, number][] {
  const words = (text: string) => new Set(text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(" ").filter(word => word.length >= 4 && !STOP.has(word)))
  const eligible = page.controls.map((control, index) => ({ control, index })).filter(({ control }) => control.says && !SHELL.test(control.says))
  const pairs: [number, number][] = []
  for (let i = 0; i < eligible.length; i++)
    for (let j = i + 1; j < eligible.length; j++) {
      const [a, b] = [eligible[i]!, eligible[j]!]
      if (a.control.says.toLowerCase() === b.control.says.toLowerCase()) continue
      const shared = [...words(a.control.says)].filter(word => words(b.control.says).has(word))
      if (shared.length) pairs.push([a.index, b.index])
    }
  return pairs.slice(0, max)
}

/** The facts a line or control is about: the named sources' own facts, else the general ones. Code does this lookup. */
function factsFor(text: string, facts: FactsByTopic): string[] {
  const named = Object.keys(facts.sources).filter(name => text.toLowerCase().includes(name.toLowerCase()))
  return named.length ? named.map(name => `\`facts_now.sources[${JSON.stringify(name)}]\``) : ["`facts_now.general`"]
}

export function batteryRequest(page: PageState, facts: FactsByTopic | null) {
  // Every line with words, the app shell's own controls left out.
  const lines = page.lines.map((line, index) => ({ index, line })).filter(({ line }) => /[A-Za-z]{3}/.test(line) && !SHELL.test(line.replace(/^\[|\]$/g, ""))).slice(0, MAX_LINES)
  const buttons = page.controls.map((control, index) => ({ control, index })).filter(({ control }) => control.role === "button" && !SHELL.test(control.says) && !control.state.includes("collapsed") && !control.state.includes("expanded") && !control.state.includes("disabled")).slice(0, MAX_BUTTONS)
  const pairs = similarPairs(page)
  const state: Record<string, unknown> = { page: { address: page.address, controls: page.controls, lines: page.lines, title: page.title, ...(page.dialog ? { dialog_open: page.dialog } : {}) }, person: PERSON }
  if (facts) state.facts_now = facts
  if (pairs.length) state.similar_controls = pairs.map(([a, b]) => ({ a: page.controls[a], b: page.controls[b] }))
  const questions: Record<string, Question> = {
    states_problem: {
      criteria: {
        false: { examples: ["Steam is connected.", "Everything is up to date", "No apps yet"], what: "The page only shows things as they are, or an empty list, with no problem" },
        true: { examples: ["Couldn't complete this. Try again.", "The search index needs attention.", "Venmo needs a new sign-in", "Needs installing again"], what: "The page says something failed, is broken, is missing, or needs the person's attention" },
      },
      instructions: { inspect: "`page`", question: "Does `page` tell the person that something is wrong, failed, or needs their attention?" },
      type: "noul",
    },
    says_cause: {
      criteria: {
        false: { examples: ["Couldn't complete this. Try again.", "The search index needs attention.", "Something went wrong"], what: "Only says that something failed or needs attention, without a reason a person can understand; or no problem is stated" },
        true: { examples: ["Venmo ended the session, so it needs a new sign-in.", "The catalogue could not be reached because this computer is offline."], what: "Gives the reason for the problem in words a person understands" },
      },
      instructions: { inspect: "`page`", question: "Does `page` say WHY the problem it states happened?" },
      type: "noul",
    },
    says_next: {
      criteria: {
        false: { what: "Gives no way forward, or no problem is stated" },
        true: { examples: ["Sign in again", "Turn on downloads in Settings, then restart", "Install again", "Try again"], what: "Tells the person what to do about the problem, or offers a control that does it" },
      },
      instructions: { inspect: "`page`", question: "Does `page` tell the person what they can do about the problem it states?" },
      type: "noul",
    },
    next_step: {
      criteria: [
        { what: "No step: the page states a problem and gives no way forward" },
        { examples: ["Try again", "Restart DataConnect"], what: "Only a general step: try again, restart, or a hint that does not name what to change" },
        { examples: ["Allow downloads of the search model in Settings, Storage"], what: "Names the specific thing to do, but the page has no control that does it" },
        { examples: ["[Sign in again]", "[Install again]"], what: "Offers a control on this page that does the specific thing" },
      ],
      instructions: { focus: "Judge only the way forward for the problem the page states. If no problem is stated, choose the first level.", inspect: "`page`", question: "How specific is the way forward `page` gives for the problem it states?" },
      type: "score",
    },
  }
  // Which line states the problem: the page-level answer says whether there is one; this says where,
  // so a finding names the element a person sees, not the page title.
  for (const { index } of lines)
    questions[`problem_${index}`] = {
      criteria: {
        false: { what: "A heading, a label, a name, or a line that says things are fine" },
        true: { examples: ["Couldn't complete this. Try again.", "Needs installing again", "The search index needs attention."], what: "The line itself says something failed, is missing, or needs the person's attention" },
      },
      instructions: `Does \`page.lines[${index}]\` itself say that something is wrong, failed, or needs the person's attention?`,
      type: "noul",
    }
  // A technical page may use technical words (GRAMMAR.md section 7): its lines are not asked about them.
  const technical = TECHNICAL.test(page.address.split("?")[0] ?? page.address)
  for (const { index } of technical ? [] : lines)
    questions[`jargon_${index}`] = {
      criteria: {
        false: { examples: ["Your Venmo transactions", "Sign in again", "Data source updates", "Remote access", "0.2.27"], what: "Everyday words, names of services or apps, version numbers, or the app's plain labels" },
        true: { examples: ["connector_protocol_violation", "Staged stream state was not committed", "OAuth client", "checkpoint", "cursor", "RS /v1/owner"], what: "A code, an internal term, or a technical word a person who is not an engineer would not know" },
      },
      instructions: `Does \`page.lines[${index}]\` contain a word, code or term that a person who is not an engineer would not know?`,
      type: "noul",
    }
  if (facts)
    for (const { index } of lines)
      questions[`untrue_${index}`] = {
        criteria: {
          false: { what: "The facts agree with the line, or say nothing about it. Facts that are silent do not make a line untrue." },
          // Examples are made up for this question; none comes from a labelled page or the owner's key.
          true: { examples: ["The line says no apps are connected, but a fact says 2 apps are connected", "The line says syncing every day, but a fact says the schedule is off"], what: "A fact says the opposite of what the line says" },
        },
        instructions: { compare: [`\`page.lines[${index}]\``, ...factsFor(page.lines[index]!, facts)], question: `Do the facts compared here show that \`page.lines[${index}]\` is not true?` },
        type: "noul",
      }
  if (facts)
    for (const { index } of buttons)
      questions[`doomed_${index}`] = {
        criteria: {
          false: { what: "Nothing in the facts stops it, or the facts do not say" },
          true: { examples: ["[Update] while the connector catalogue cannot be reached", "[Sync now] for a data source whose connector is not installed"], what: "A fact says what this control needs cannot work right now" },
        },
        instructions: { compare: [`\`page.controls[${index}]\``, ...factsFor(`${page.controls[index]!.says} ${page.controls[index]!.where.under ?? ""} ${page.lines.find(line => line.includes(`[${page.controls[index]!.says}`)) ?? ""}`, facts)], question: `If the person presses \`page.controls[${index}]\` now, do the facts compared here say it cannot succeed?` },
        type: "noul",
      }
  pairs.forEach((_, k) => {
    questions[`alike_${k}`] = {
      criteria: {
        false: { what: "Their names make clear they do different things" },
        true: { what: "A person could think they do the same thing, or not know which one to press" },
      },
      instructions: { compare: [`\`similar_controls[${k}].a\``, `\`similar_controls[${k}].b\``], question: `Could the person confuse \`similar_controls[${k}].a\` with \`similar_controls[${k}].b\`?` },
      type: "noul",
    }
  })
  const index: BatteryIndex = { buttons: buttons.map(item => item.index), lines: lines.map(item => item.index), pairs, withFacts: !!facts }
  return { index, questions, state }
}

export type Property = "no-cause" | "no-next-step" | "jargon" | "contradicts-facts" | "offers-doomed-action" | "confusable-controls"

/** One threshold per property, on the property's score (0..1). */
export type Thresholds = Readonly<Record<Property, number>>

/**
 * Starting points from the docs' 0.7 yes (a page property is two answers multiplied, so 0.5);
 * `scenes jev calibrate` measures them on labelled pages.
 */
export const DEFAULT_THRESHOLDS: Thresholds = { "confusable-controls": 0.7, "contradicts-facts": 0.7, jargon: 0.7, "no-cause": 0.5, "no-next-step": 0.5, "offers-doomed-action": 0.7 }

export interface Scored {
  readonly property: Property
  readonly element: string
  readonly quote: string
  readonly score: number
  /** The probabilities that made it, for the ledger's evidence. */
  readonly evidence: Readonly<Record<string, number>>
}

type Raw = Readonly<Record<string, { noul?: number; score?: number; confidence?: number }>>

/** Every property's score on this page, composed in code from the atomic answers. */
export function propertyScores(page: PageState, index: BatteryIndex, answers: Raw): Scored[] {
  const noul = (id: string) => answers[id]?.noul ?? 0
  const out: Scored[] = []
  const problem = noul("states_problem")
  // The line most likely to state the problem (per-line answers), else the first line that reads like one.
  const ranked = index.lines.map(i => ({ i, p: noul(`problem_${i}`) })).sort((a, b) => b.p - a.p)
  const problemLine =
    (ranked[0] && ranked[0].p >= 0.5 ? page.lines[ranked[0].i] : undefined) ??
    page.lines.find(line => /fail|could ?n.t|can.t|needs|error|wrong|stopped|missing|(not|n't) (be )?(available|installed|running)|attention/i.test(line)) ??
    page.title ??
    page.address
  // A problem with no cause: it states a problem AND does not say why (two answers, multiplied).
  // The element is the line that states the problem, so a different problem on the same page is a different entry.
  out.push({ element: problemLine.slice(0, 80), evidence: { says_cause: noul("says_cause"), states_problem: problem }, property: "no-cause", quote: problemLine, score: problem * (1 - noul("says_cause")) })
  const next = answers.next_step?.score ?? 0
  out.push({ element: problemLine.slice(0, 80), evidence: { next_step: next, says_next: noul("says_next"), states_problem: problem }, property: "no-next-step", quote: problemLine, score: problem * (1 - Math.min(next, 2) / 2) })
  for (const i of index.lines) {
    if (answers[`jargon_${i}`]) out.push({ element: page.lines[i]!.slice(0, 80), evidence: { [`jargon_${i}`]: noul(`jargon_${i}`) }, property: "jargon", quote: page.lines[i]!, score: noul(`jargon_${i}`) })
    if (index.withFacts) out.push({ element: page.lines[i]!.slice(0, 80), evidence: { [`untrue_${i}`]: noul(`untrue_${i}`) }, property: "contradicts-facts", quote: page.lines[i]!, score: noul(`untrue_${i}`) })
  }
  if (index.withFacts) for (const i of index.buttons) out.push({ element: page.controls[i]!.says, evidence: { [`doomed_${i}`]: noul(`doomed_${i}`) }, property: "offers-doomed-action", quote: page.controls[i]!.says, score: noul(`doomed_${i}`) })
  index.pairs.forEach(([a, b], k) => {
    out.push({ element: `${page.controls[a]!.says} / ${page.controls[b]!.says}`, evidence: { [`alike_${k}`]: noul(`alike_${k}`) }, property: "confusable-controls", quote: page.controls[a]!.says, score: noul(`alike_${k}`) })
  })
  return out
}

/** Candidate findings: the scores at or over their property's threshold. */
export const compose = (page: PageState, index: BatteryIndex, answers: Raw, t: Thresholds = DEFAULT_THRESHOLDS) => propertyScores(page, index, answers).filter(item => item.score >= t[item.property])
