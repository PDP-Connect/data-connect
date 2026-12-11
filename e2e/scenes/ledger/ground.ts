// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Grounding: a second check of a ledger entry against the product's code. The tool finds where the
 * quoted words come from (a literal search of the console and server sources) and hands the model
 * the entry and those lines; the model answers real, partly, not a fault, or needs a stronger check,
 * with file:line. With no source line for the words, the entry needs a stronger check: the tool
 * does not guess.
 */

import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { complete, type ModelConfig } from "../walk/model.ts"
import type { LedgerEntry } from "./ledger.ts"

const ROOTS = ["apps/console/src", "reference-implementation/server"]

/** Literal pieces of a quote worth searching for: runs of words without numbers, ids or control marks. */
export function fragments(quote: string): string[] {
  return quote
    .replace(/\[\d+\]/g, "\n")
    .split(/[\n|·→"]|(?<=[.!?])\s/)
    .map(part => part.trim())
    .filter(part => part.length >= 14 && !/\d{3,}|cin_|run_|grt_|sha256/.test(part))
    .sort((a, b) => b.length - a.length)
    .slice(0, 4)
}

/** Source lines that produce the words: file:line and 18 lines of context, at most `limit` places. */
export function sourcesFor(codeRoot: string, quote: string, limit = 2): { where: string; text: string }[] {
  const found: { where: string; text: string }[] = []
  for (const fragment of fragments(quote)) {
    for (const length of [fragment.length, 40, 24]) {
      const needle = fragment.slice(0, length)
      if (needle.length < 14) continue
      const result = spawnSync("rg", ["-n", "-F", "--no-heading", "-g", "!*.test.*", "-g", "!*.md", needle, ...ROOTS.map(root => join(codeRoot, root))], { encoding: "utf8" })
      const hit = result.stdout.split("\n").find(Boolean)
      if (!hit) continue
      const [file, line] = hit.split(":") as [string, string]
      const at = `${relative(codeRoot, file)}:${line}`
      if (found.some(item => item.where === at)) break
      const lines = readFileSync(file, "utf8").split("\n")
      const n = Number(line)
      found.push({ text: lines.slice(Math.max(0, n - 9), n + 9).map((text, index) => `${Math.max(1, n - 8) + index}: ${text}`).join("\n"), where: at })
      break
    }
    if (found.length >= limit) break
  }
  return found
}

const TASK = `You check one reported fault in DataConnect, a personal data app, against the product's source code.
You get the finding (what a person saw on a page and why it was judged wrong) and the source lines that print those words.
Decide:
- "real": the code shows the page says or does what the finding describes, and that is wrong for the person;
- "partly": part of it holds (say which);
- "not a fault": the code shows the finding misread the page or the behaviour is right;
- "needs a stronger check": these lines are not enough to tell.
Answer with JSON only: {"verdict": "...", "where": "file:line", "why": "one or two sentences"}.`

export async function ground(entry: LedgerEntry, codeRoot: string, config: ModelConfig): Promise<NonNullable<LedgerEntry["grounding"]>> {
  const quote = entry.recheck?.quote ?? entry.identity.element
  const sources = sourcesFor(codeRoot, quote)
  if (!sources.length) return { by: "tool", verdict: "needs a stronger check", where: null, why: "No source line prints the quoted words (dynamic text or a paraphrase)." }
  const finding = [`Page: ${entry.identity.route} (world: ${entry.identity.state})`, `Kind: ${entry.identity.kind}`, `Element: ${entry.identity.element}`, `On screen: ${quote}`, `Judged wrong because: ${entry.title}`, ...(entry.wordings ?? []).slice(1).map(text => `Also worded: ${text}`)].join("\n")
  const code = sources.map(source => `### ${source.where}\n${source.text}`).join("\n\n")
  const answer = await complete(config, [
    { content: TASK, role: "system" },
    { content: `## Finding\n${finding}\n\n## Source\n${code}`, role: "user" },
  ])
  const match = /\{[\s\S]*\}/.exec(answer.text)
  try {
    const value = JSON.parse(match?.[0] ?? "")
    const verdict = ["real", "partly", "not a fault", "needs a stronger check"].includes(value.verdict) ? value.verdict : "needs a stronger check"
    return { by: answer.answeredBy ?? config.model, tokens: answer.usage.prompt + answer.usage.completion, verdict, where: typeof value.where === "string" ? value.where : sources[0]!.where, why: String(value.why ?? "").slice(0, 400) }
  } catch {
    return { by: answer.answeredBy ?? config.model, tokens: answer.usage.prompt + answer.usage.completion, verdict: "needs a stronger check", where: sources[0]!.where, why: `The model's answer could not be read: ${answer.text.slice(0, 200)}` }
  }
}

const MERGE_TASK = `These findings were reported on the same page of DataConnect in the same situation.
Which of them describe the same fault in different words? Answer with JSON only:
{"pairs": [[1, 3], [2, 5]]} (numbers from the list; [] when none are the same fault).`

/** Tokens spent by proposePairs in this process (for the run's cost). */
export const mergeUsage = { calls: 0, tokens: 0 }

/** A cheap model's proposals of same-fault pairs within one page and world state (indexes into `entries`). */
export async function proposePairs(entries: readonly LedgerEntry[], config: ModelConfig): Promise<[number, number][]> {
  const list = entries.map((entry, index) => `${index + 1}. [${entry.identity.kind}] ${entry.identity.element} — ${entry.title.slice(0, 220)}`).join("\n")
  const answer = await complete(config, [
    { content: MERGE_TASK, role: "system" },
    { content: list, role: "user" },
  ])
  mergeUsage.calls++
  mergeUsage.tokens += answer.usage.prompt + answer.usage.completion
  try {
    const value = JSON.parse(/\{[\s\S]*\}/.exec(answer.text)?.[0] ?? "")
    return (Array.isArray(value.pairs) ? value.pairs : [])
      .filter((pair: unknown) => Array.isArray(pair) && pair.length === 2)
      .map((pair: number[]) => [pair[0]! - 1, pair[1]! - 1] as [number, number])
      .filter(([a, b]: [number, number]) => a >= 0 && b >= 0 && a < entries.length && b < entries.length && a !== b)
  } catch {
    return []
  }
}
