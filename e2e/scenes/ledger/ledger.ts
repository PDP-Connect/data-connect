// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The ledger: one entry per fault, kept OUTSIDE the repository (`--ledger <path>`). An entry's
 * identity is the page route (ids folded), the world state that matters (world and failing dials),
 * the defect kind and the element, so the same fault found twice, by any layer, is one entry.
 * Statuses: candidate; open; fixed (re-proven by a recorded run); owner's call; not a fault.
 *
 * A finding from a judge is a candidate until it is grounded: a strong second check (never the model
 * that found it, never the local model) confirms from the evidence files that a person would see it
 * and that it is wrong (`groundEntry`). Only then is it open. A check that is itself a measurement on
 * the evidence (`GROUNDED_BY_CONSTRUCTION`: the mechanical checks, silent-faults) opens its entry
 * directly.
 *
 * "Fixed" needs a positive observation: the same world and page were shown (the route asserted,
 * the whole page read) and the check that found the fault ran again and says it is gone. A quote
 * merely missing is not enough: a redirect, an error page or new wording would look the same. Any
 * failed precondition is "could not verify" and changes nothing. New evidence of a fixed fault, from
 * any layer, reopens it.
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"

export type Status = "candidate" | "open" | "fixed" | "owner's call" | "not a fault"

/** Layers whose finding is a measurement on the evidence, not a judgment: their entries are open when found. */
export const GROUNDED_BY_CONSTRUCTION: ReadonlySet<string> = new Set(["silent-faults", "mechanical"])
export type Grounded = "yes" | "partly" | "no" | "not a fault" | "not checked"

export interface Recheck {
  /** Scene or generated world id. */
  readonly world: string
  readonly dials: readonly string[]
  readonly page: string
  /** Words that are on screen while the fault is there. */
  readonly quote: string
  /** The layer whose check found it (truth, alike, job, silent-faults, ...): verify re-runs that check. */
  readonly check?: string
}

/**
 * One re-run of an entry's check. `present`: the fault is there. `gone`: the page was shown in
 * full and the check positively says the fault is gone, with the evidence that shows it.
 * `inconclusive`: a precondition failed (the world, the route, the judge), nothing is concluded.
 */
export type Observation =
  | { readonly kind: "present"; readonly how: string }
  | { readonly kind: "gone"; readonly how: string }
  | { readonly kind: "inconclusive"; readonly why: string }

export interface LedgerEntry {
  readonly id: string
  readonly identity: { readonly route: string; readonly state: string; readonly kind: string; readonly element: string }
  title: string
  layers: string[]
  severity: string
  evidence: string[]
  groundedBy: Grounded
  status: Status
  fixedBy: { readonly run: string; readonly head: string; readonly at: string } | null
  firstSeen: string
  lastSeen: string
  seen: number
  recheck: Recheck | null
  /** Identities of entries merged into this one (the same fault, worded differently). */
  aliases?: string[]
  /** Every wording of this fault, from each finding that was merged in. */
  wordings?: string[]
  /** The second check against the product's code (`ledger ground`). */
  grounding?: { readonly verdict: "real" | "partly" | "not a fault" | "needs a stronger check"; readonly where: string | null; readonly why: string; readonly by: string; readonly tokens?: number }
  /** The strong second check that moved a candidate (`groundEntry`). */
  confirmation?: { readonly verdict: GroundVerdict; readonly by: string; readonly quote: string | null; readonly fact: string | null; readonly why: string }
  history: { readonly at: string; readonly head: string; readonly event: string }[]
}

export interface Ledger {
  readonly version: 1
  entries: LedgerEntry[]
}

export interface NewFinding {
  readonly page: string
  readonly world: string
  readonly dials?: string
  readonly kind: string
  readonly element: string
  readonly title: string
  readonly layer: string
  readonly severity?: string
  readonly evidence?: string
  readonly quote?: string
  readonly groundedBy?: Grounded
}

/** A route with ids folded, so /sources/cin_ab12 and /sources/cin_cd34 are one page. */
export function routeOf(page: string): string {
  return (
    page
      .split("?")[0]!
      .replace(/\/(cin|run|grt|appr|trc|cli|dc)_[\w-]+/g, "/[id]")
      .replace(/\/run_[\w-]+/g, "/[id]")
      .replace(/\{[^}]+\}/g, "[id]") || "/"
  )
}

/** The world state that matters: the world and its failing dials, sorted. */
export function stateOf(world: string, dials = ""): string {
  const failing = dials
    .split(/[,\s]+/)
    .filter(item => /=/.test(item) && !/=(ok|env|scene|real|absent|unconfigured|none)$/.test(item))
    .sort()
  return [world, ...failing].join(" ")
}

const norm = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()

export function identityOf(finding: Pick<NewFinding, "page" | "world" | "dials" | "kind" | "element">) {
  const identity = { element: norm(finding.element), kind: norm(finding.kind), route: routeOf(finding.page), state: stateOf(finding.world, finding.dials) }
  const id = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 12)
  return { id, identity }
}

export function readLedger(path: string): Ledger {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Ledger) : { entries: [], version: 1 }
}

export function writeLedger(path: string, ledger: Ledger): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(ledger, null, 2)}\n`)
  renameSync(`${path}.tmp`, path)
}

/** Add findings; one already in the ledger is seen again, not added twice. Returns what happened. */
export function addFindings(ledger: Ledger, findings: readonly NewFinding[], head: string, at = new Date().toISOString()): { added: number; seenAgain: number; reopened: number } {
  let added = 0
  let seenAgain = 0
  let reopened = 0
  for (const finding of findings) {
    const { id, identity } = identityOf(finding)
    const existing = ledger.entries.find(entry => entry.id === id || entry.aliases?.includes(id))
    if (existing) {
      seenAgain++
      existing.seen++
      existing.lastSeen = head
      if (!existing.layers.includes(finding.layer)) existing.layers.push(finding.layer)
      if (finding.evidence && !existing.evidence.includes(finding.evidence)) existing.evidence.push(finding.evidence)
      if (existing.status === "fixed") {
        // Found again after it was marked fixed: it is back.
        existing.status = "open"
        existing.fixedBy = null
        existing.history.push({ at, event: `reopened: found again by ${finding.layer}`, head })
        reopened++
      } else existing.history.push({ at, event: `seen again by ${finding.layer}`, head })
      continue
    }
    added++
    ledger.entries.push({
      evidence: finding.evidence ? [finding.evidence] : [],
      firstSeen: head,
      fixedBy: null,
      groundedBy: finding.groundedBy ?? "not checked",
      history: [{ at, event: `found by ${finding.layer}`, head }],
      id,
      identity,
      lastSeen: head,
      layers: [finding.layer],
      recheck: finding.quote ? { check: finding.layer, dials: (finding.dials ?? "").split(/[,\s]+/).filter(item => /=/.test(item)), page: finding.page, quote: finding.quote, world: finding.world } : null,
      seen: 1,
      severity: finding.severity ?? "medium",
      status: GROUNDED_BY_CONSTRUCTION.has(finding.layer) ? "open" : "candidate",
      title: finding.title,
    })
  }
  return { added, reopened, seenAgain }
}

export type GroundVerdict = "confirmed" | "rejected" | "cannot tell"

/**
 * Apply a strong second check to a candidate. `confirmed` needs the words a person sees, quoted from
 * an evidence file (the caller checks the quote is really there); it opens the entry. `rejected`
 * makes it "not a fault"; `cannot tell` leaves it a candidate. Returns the new status.
 */
export function groundEntry(entry: LedgerEntry, check: { verdict: GroundVerdict; by: string; quote: string | null; fact: string | null; why: string }, head: string, at = new Date().toISOString()): Status {
  if (entry.status !== "candidate") return entry.status
  if (check.verdict === "confirmed" && !check.quote) throw new Error(`${entry.id}: a confirmation must quote what the person sees`)
  entry.confirmation = check
  if (check.verdict === "confirmed") {
    entry.status = "open"
    entry.groundedBy = "yes"
  } else if (check.verdict === "rejected") {
    entry.status = "not a fault"
    entry.groundedBy = "not a fault"
  }
  entry.history.push({ at, event: `grounding by ${check.by}: ${check.verdict}${check.fact ? ` (${check.fact})` : ""}`, head })
  return entry.status
}

/** Apply one re-run of an entry's check (see Observation). Only `gone` can mark it fixed. */
export function applyRecheck(entry: LedgerEntry, observation: Observation, run: string, head: string, at = new Date().toISOString()): string {
  if (observation.kind === "inconclusive") {
    entry.history.push({ at, event: `could not verify: ${observation.why} (run ${run})`, head })
    return "could not verify"
  }
  if (observation.kind === "present") {
    entry.lastSeen = head
    if (entry.status === "fixed") {
      entry.status = "open"
      entry.fixedBy = null
      entry.history.push({ at, event: `back: ${observation.how} (run ${run})`, head })
      return "reopened"
    }
    entry.history.push({ at, event: `still there: ${observation.how} (run ${run})`, head })
    return "still open"
  }
  if (entry.status === "open") {
    entry.status = "fixed"
    entry.fixedBy = { at, head, run }
    entry.history.push({ at, event: `fixed: ${observation.how} (run ${run})`, head })
    return "fixed"
  }
  entry.history.push({ at, event: `still fixed (run ${run})`, head })
  return "still fixed"
}

export function ledgerReport(ledger: Ledger): string {
  const open = ledger.entries.filter(entry => entry.status === "open")
  const candidates = ledger.entries.filter(entry => entry.status === "candidate")
  const lines = [`# Ledger: ${ledger.entries.length} entries, ${open.length} open, ${candidates.length} candidates (not grounded yet)`, ""]
  const bySeverity = ["high", "medium", "low"].map(severity => open.filter(entry => entry.severity === severity))
  lines.push("## Open by severity", "")
  ;["high", "medium", "low"].forEach((severity, index) => {
    lines.push(`### ${severity} (${bySeverity[index]!.length})`)
    for (const entry of bySeverity[index]!) lines.push(`- \`${entry.id}\` ${entry.identity.route} [${entry.identity.state}] ${entry.identity.kind}: ${entry.title} (layers: ${entry.layers.join(", ")}; grounded: ${entry.groundedBy}; seen ${entry.seen})`)
    lines.push("")
  })
  const layers = new Map<string, number>()
  for (const entry of open) for (const layer of entry.layers) layers.set(layer, (layers.get(layer) ?? 0) + 1)
  lines.push("## Open by layer", "", ...[...layers].map(([layer, count]) => `- ${layer}: ${count}`), "")
  // Candidates are kept apart: nothing has confirmed them yet, so they are not faults to fix.
  const candidateLayers = new Map<string, number>()
  for (const entry of candidates) for (const layer of entry.layers) candidateLayers.set(layer, (candidateLayers.get(layer) ?? 0) + 1)
  lines.push(`## Candidates, not grounded (${candidates.length})`, "", ...[...candidateLayers].map(([layer, count]) => `- ${layer}: ${count}`), "")
  for (const entry of candidates) lines.push(`- \`${entry.id}\` ${entry.identity.route} [${entry.identity.state}] ${entry.identity.kind}: ${entry.title.slice(0, 160)} (layers: ${entry.layers.join(", ")})`)
  lines.push("")
  // Trend: for each head that appears in any history, how many entries were open after it.
  const heads = [...new Set(ledger.entries.flatMap(entry => entry.history.map(event => event.head)))]
  lines.push("## Trend across heads (entries open after the last event at that head)", "")
  for (const head of heads) {
    const openAt = ledger.entries.filter(entry => {
      const events = entry.history.filter(event => heads.indexOf(event.head) <= heads.indexOf(head))
      const last = events[events.length - 1]
      return last && !/^fixed|still fixed/.test(last.event)
    }).length
    lines.push(`- ${head}: ${openAt} open`)
  }
  return lines.join("\n")
}

/**
 * The identity rule for merging two entries a model says are the same fault: they must be on the
 * same route in the same world state, and share the defect kind or a word of the element. A model's
 * proposal can never merge across pages or world states.
 */
export function mayMerge(a: LedgerEntry, b: LedgerEntry): boolean {
  if (a.id === b.id || a.identity.route !== b.identity.route || a.identity.state !== b.identity.state) return false
  const words = (text: string) => new Set(text.split(" ").filter(word => word.length > 3))
  const shared = [...words(a.identity.element)].some(word => words(b.identity.element).has(word))
  return a.identity.kind === b.identity.kind || shared
}

/** Merge `b` into `a`: one entry, both wordings and all evidence kept. */
export function merge(ledger: Ledger, a: LedgerEntry, b: LedgerEntry, head: string, by: string, at = new Date().toISOString()): void {
  a.aliases = [...new Set([...(a.aliases ?? []), b.id, ...(b.aliases ?? [])])]
  a.wordings = [...new Set([...(a.wordings ?? [a.title]), b.title, ...(b.wordings ?? [])])]
  a.evidence = [...new Set([...a.evidence, ...b.evidence])]
  a.layers = [...new Set([...a.layers, ...b.layers])]
  a.seen += b.seen
  if (b.status === "open" && a.status === "candidate") a.status = "open"
  const rank = (severity: string) => ["low", "medium", "high"].indexOf(severity)
  if (rank(b.severity) > rank(a.severity)) a.severity = b.severity
  a.history.push({ at, event: `merged ${b.id} ("${b.title.slice(0, 80)}"), proposed by ${by}`, head })
  ledger.entries = ledger.entries.filter(entry => entry !== b)
}
