// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Grounding as task folders: one folder per candidate entry, holding the entry, copies of its
 * evidence files and `TASK.md` (judge/prompts/ground.md). Any agent answers by writing
 * `grounding.json`; it must be a strong check, and never the model that found the entry nor the
 * local model. `collectGrounding` applies the answers to the ledger, refusing a confirmation whose
 * quote is not, word for word, in one of the evidence files (a person cannot see what is not there).
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { inputsHash } from "../judge/cases.ts"
import { type GroundVerdict, groundEntry, type Ledger, type LedgerEntry, type Status } from "./ledger.ts"

const TASK = readFileSync(join(import.meta.dirname, "../judge/prompts/ground.md"), "utf8")
const EVIDENCE_NAMES = ["screen.txt", "facts.json", "shot.txt", "picture.png", "walk.md", "see.txt", "battery.json"]

/** The evidence files of an entry: each named file, and the inputs beside it in its case folder. */
export function evidenceFiles(entry: LedgerEntry): string[] {
  const files = new Set<string>()
  for (const raw of entry.evidence) {
    // A judge may write prose after the path ("…/facts.json: sources[3] is …"): take the path itself.
    const path = [raw.replace(/ \(identical to .*\)$/, ""), /(\/[^\s:]+\.(?:json|txt|md|png))/.exec(raw)?.[1] ?? ""].find(candidate => candidate && existsSync(candidate))
    if (!path) continue
    const dir = statSync(path).isDirectory() ? path : dirname(path)
    if (!statSync(path).isDirectory()) files.add(path)
    for (const name of EVIDENCE_NAMES) if (existsSync(join(dir, name))) files.add(join(dir, name))
    // A judge's record that names its inputs (a battery state: `see`, `picture`, `factsFile`) brings them along.
    if (path.endsWith(".json") && !statSync(path).isDirectory()) {
      try {
        const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
        for (const key of ["see", "picture", "factsFile"]) if (typeof record[key] === "string" && existsSync(record[key] as string)) files.add(record[key] as string)
      } catch {
        // Not a record; the file itself is the evidence.
      }
    }
  }
  return [...files]
}

export function groundCases(ledger: Ledger, out: string, options: { readonly only: readonly string[] | null; readonly layers: readonly string[] | null }): string[] {
  const written: string[] = []
  for (const entry of ledger.entries) {
    if (entry.status !== "candidate") continue
    if (options.only && !options.only.includes(entry.id)) continue
    if (options.layers && !entry.layers.some(layer => options.layers!.includes(layer))) continue
    const dir = join(out, entry.id)
    mkdirSync(join(dir, "evidence"), { recursive: true })
    const copied: Record<string, string> = {}
    for (const [index, file] of evidenceFiles(entry).entries()) {
      const name = `${String(index + 1).padStart(2, "0")}-${basename(file)}`
      copyFileSync(file, join(dir, "evidence", name))
      copied[name] = file
    }
    const shown = {
      dials: entry.recheck?.dials ?? [],
      evidence: copied,
      found: { by: entry.layers, kind: entry.identity.kind, element: entry.identity.element, severity: entry.severity, title: entry.title, quote: entry.recheck?.quote ?? null },
      id: entry.id,
      page: entry.recheck?.page ?? entry.identity.route,
      world: entry.recheck?.world ?? entry.identity.state,
    }
    const inputs = inputsHash(Object.fromEntries(Object.keys(copied).map(name => [name, readFileSync(join(dir, "evidence", name))])), TASK + JSON.stringify(shown.found))
    writeFileSync(join(dir, "entry.json"), `${JSON.stringify({ ...shown, inputs }, null, 2)}\n`)
    writeFileSync(join(dir, "TASK.md"), TASK)
    written.push(dir)
  }
  return written
}

interface Answer {
  readonly inputs?: string
  readonly by?: string
  readonly seen?: boolean | null
  readonly wrong?: boolean | null
  readonly verdict?: GroundVerdict
  readonly quote?: string | null
  readonly fact?: string | null
  readonly why?: string
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase()

export function collectGrounding(ledger: Ledger, out: string, head: string) {
  const applied: { id: string; verdict: GroundVerdict; status: Status; by: string }[] = []
  const refused: { id: string; why: string }[] = []
  let unanswered = 0
  if (!existsSync(out)) return { applied, refused, unanswered }
  for (const id of readdirSync(out)) {
    const dir = join(out, id)
    if (!existsSync(join(dir, "entry.json"))) continue
    if (!existsSync(join(dir, "grounding.json"))) {
      unanswered++
      continue
    }
    const entry = ledger.entries.find(item => item.id === id)
    if (!entry) {
      refused.push({ id, why: "no such entry in the ledger" })
      continue
    }
    const meta = JSON.parse(readFileSync(join(dir, "entry.json"), "utf8")) as { inputs: string }
    let answer: Answer
    try {
      answer = JSON.parse(readFileSync(join(dir, "grounding.json"), "utf8")) as Answer
    } catch {
      refused.push({ id, why: "grounding.json is not JSON" })
      continue
    }
    if (answer.inputs !== meta.inputs) {
      refused.push({ id, why: "answered for other inputs (the evidence changed)" })
      continue
    }
    if (!answer.by || !["confirmed", "rejected", "cannot tell"].includes(String(answer.verdict)) || !answer.why) {
      refused.push({ id, why: "needs by, verdict (confirmed | rejected | cannot tell) and why" })
      continue
    }
    if (answer.verdict === "confirmed") {
      // A person cannot see words that are not in the evidence: the quote must be there.
      const texts = readdirSync(join(dir, "evidence"))
        .filter(name => !name.endsWith(".png"))
        .map(name => squash(readFileSync(join(dir, "evidence", name), "utf8")))
      if (!answer.quote || !texts.some(text => text.includes(squash(answer.quote!)))) {
        refused.push({ id, why: "the quote is not in any evidence file" })
        continue
      }
      if (answer.seen !== true || answer.wrong !== true) {
        refused.push({ id, why: "confirmed needs seen: true and wrong: true" })
        continue
      }
    }
    const status = groundEntry(entry, { by: answer.by, fact: answer.fact ?? null, quote: answer.quote ?? null, verdict: answer.verdict!, why: answer.why }, head)
    applied.push({ by: answer.by, id, status, verdict: answer.verdict! })
  }
  return { applied, refused, unanswered }
}
