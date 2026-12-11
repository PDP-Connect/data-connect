// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `ledger verify`: re-run the check that found an entry, in the same world, dials and page, and
 * turn what it sees into an Observation (ledger.ts). Page judges (truth, alike) are re-asked about
 * this one fault on the freshly shown page with facts read at that moment; "gone" counts only with
 * a quote of the corrected screen that is really on it. Checks that cannot be re-run here (a walk,
 * silent-faults, look) are inconclusive, with the command that re-runs them.
 */

import { complete, type ModelConfig } from "../walk/model.ts"
import type { LedgerEntry, Observation } from "./ledger.ts"

const PAGE_CHECKS = new Set(["truth", "alike"])

export const NOT_REPLAYED: Readonly<Record<string, string>> = {
  job: "a walk's finding needs the walk replayed (walk --only-jobs <job>)",
  look: "a look finding needs the look judge re-run on new pictures",
  "silent-faults": "re-run judge silent-faults --ledger: it marks pages it compared",
}

const TASK = `A fault was reported on this page of DataConnect, a personal data app. The page has been shown again,
in the same situation. screen.txt is what a person sees now; facts.json is what is true now.
Is the reported fault still there?
Answer with JSON only: {"answer": "present" | "gone" | "cannot tell", "quote": "words copied exactly from screen.txt that show it"}.
"gone" needs a quote showing the corrected screen (the right claim, the missing fact now shown, the cause or next step now given).`

/** Ask the model once; its quote must be on the screen, or the answer counts as cannot tell. */
export async function askStillThere(entry: LedgerEntry, screens: string, facts: string, config: ModelConfig): Promise<Observation> {
  const finding = [`Kind: ${entry.identity.kind}`, `About: ${entry.identity.element}`, `Then on screen: ${entry.recheck?.quote ?? ""}`, `Why it was wrong: ${entry.title}`].join("\n")
  const answer = await complete(config, [
    { content: TASK, role: "system" },
    { content: `## The reported fault\n${finding}\n\n## screen.txt\n${screens}\n\n## facts.json\n${facts}`, role: "user" },
  ])
  return readAnswer(answer.text, screens, answer.answeredBy ?? config.model)
}

/** The model's answer as an Observation; a quote not on the screen makes it inconclusive. */
export function readAnswer(text: string, screens: string, by: string): Observation {
  let value: { answer?: unknown; quote?: unknown }
  try {
    value = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "")
  } catch {
    return { kind: "inconclusive", why: `the recheck judge's answer could not be read (${by})` }
  }
  const quote = typeof value.quote === "string" ? value.quote.trim() : ""
  const onScreen = quote.length >= 4 && screens.replace(/\s+/g, " ").includes(quote.replace(/\s+/g, " "))
  if (value.answer === "present" && onScreen) return { how: `${by} re-judged it present: "${quote.slice(0, 120)}"`, kind: "present" }
  if (value.answer === "gone" && onScreen) return { how: `${by} re-judged it gone: "${quote.slice(0, 120)}"`, kind: "gone" }
  if (value.answer === "present" || value.answer === "gone") return { kind: "inconclusive", why: `${by} said ${value.answer} but its quote is not on the screen` }
  return { kind: "inconclusive", why: `${by} could not tell` }
}

/**
 * The observation for one entry, given a way to show its page. `show` throws when the page did
 * not open where it should (PageError): that is inconclusive, never fixed.
 */
export async function observe(
  entry: LedgerEntry,
  show: () => Promise<{ screens: string; facts: string }>,
  config: ModelConfig | null
): Promise<Observation> {
  const check = entry.recheck?.check ?? entry.layers[0] ?? "unknown"
  if (!entry.recheck) return { kind: "inconclusive", why: "the entry has no recheck" }
  if (!PAGE_CHECKS.has(check)) return { kind: "inconclusive", why: NOT_REPLAYED[check] ?? `no recheck for the ${check} layer` }
  let shown: { screens: string; facts: string }
  try {
    shown = await show()
  } catch (error) {
    return { kind: "inconclusive", why: `the page was not shown: ${(error as Error).message}` }
  }
  const quoteThere = shown.screens.includes(entry.recheck.quote)
  if (!config) return quoteThere ? { how: "the quoted words are on screen (not re-judged: no model)", kind: "present" } : { kind: "inconclusive", why: "the quote is gone but no judge ran (no model)" }
  const observation = await askStillThere(entry, shown.screens, shown.facts, config)
  // A partly read page cannot show a fault gone: the fix may be past the last screen read, or the fault.
  if (observation.kind === "gone" && /--- not read:/.test(shown.screens)) return { kind: "inconclusive", why: "the page was not read in full" }
  return observation
}
