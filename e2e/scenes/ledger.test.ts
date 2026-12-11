// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { findingsFrom } from "./judge/run.ts"
import { controlsNeeding, silentFaults } from "./judge/silent.ts"
import { collectGrounding, groundCases } from "./ledger/grounding.ts"
import { addFindings, applyRecheck, groundEntry, identityOf, type Ledger, ledgerReport, routeOf } from "./ledger/ledger.ts"

const finding = (overrides: Record<string, string> = {}) => ({
  dials: "catalogue=down",
  element: "Update",
  kind: "says nothing when catalogue is down",
  layer: "silent-faults",
  page: "/sources/cin_abc123",
  quote: "Update",
  title: "t",
  world: "packages-mixed",
  ...overrides,
})

test("the same fault found twice, by two layers or two runs, is one entry", () => {
  const ledger: Ledger = { entries: [], version: 1 }
  assert.deepEqual(addFindings(ledger, [finding()], "head1"), { added: 1, reopened: 0, seenAgain: 0 })
  // Another run: a different connection id on the same route, a different layer, other words in the element's case.
  assert.deepEqual(addFindings(ledger, [finding({ element: "update", layer: "truth", page: "/sources/cin_zzz999" })], "head2"), { added: 0, reopened: 0, seenAgain: 1 })
  assert.equal(ledger.entries.length, 1)
  assert.deepEqual(ledger.entries[0]!.layers, ["silent-faults", "truth"])
  assert.equal(ledger.entries[0]!.lastSeen, "head2")
  // A different world state is a different entry.
  addFindings(ledger, [finding({ dials: "catalogue=slow" })], "head2")
  assert.equal(ledger.entries.length, 2)
  assert.equal(routeOf("/syncs/run_9d01-ab/technical"), "/syncs/[id]/technical")
  assert.notEqual(identityOf(finding()).id, identityOf(finding({ kind: "contradicts-facts" })).id)
})

test("verify flips an entry fixed when a re-run shows it gone, and back to open when it returns", () => {
  const ledger: Ledger = { entries: [], version: 1 }
  addFindings(ledger, [finding()], "h1")
  const entry = ledger.entries[0]!
  assert.equal(applyRecheck(entry, { how: "re-judged gone", kind: "gone" }, "run-a", "h2"), "fixed")
  assert.equal(entry.status, "fixed")
  assert.equal(entry.fixedBy?.run, "run-a")
  assert.equal(applyRecheck(entry, { how: "re-judged present", kind: "present" }, "run-b", "h3"), "reopened")
  assert.equal(entry.status, "open")
  assert.match(ledgerReport(ledger), /1 open/)
})

test("a judge's answer is read from a fenced block, bare JSON, or JSON inside prose", () => {
  assert.deepEqual(findingsFrom('Here:\n```json\n{"findings": []}\n```'), { findings: [] })
  assert.deepEqual(findingsFrom('{"findings":[{"page":"/"}]}'), { findings: [{ page: "/" }] })
  assert.deepEqual(findingsFrom('Sure. {"findings": []} Done.'), { findings: [] })
  assert.equal(findingsFrom("no json"), null)
})

test("silent faults: identical text under a failing dependency, with a control known to need it", () => {
  const dir = mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-silent-"))
  try {
    mkdirSync(join(dir, "shots"))
    writeFileSync(join(dir, "shots", "a.txt"), "Steam | 0.1.25\nUpdate\n")
    writeFileSync(join(dir, "shots", "b.txt"), "Steam | 0.1.25\nUpdate\n")
    writeFileSync(join(dir, "shots", "c.txt"), "Couldn't check for new services.\nSteam | 0.1.25\nUpdate\n")
    const shot = (scene: string, text: string) => ({ loading: false, page: "/settings/packages", scene, text: `shots/${text}`, theme: "light", url: "u" })
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ shots: [shot("p", "a.txt"), shot("p~catalogue-down~x", "b.txt"), shot("p~catalogue-slow~x", "c.txt")] }))
    writeFileSync(
      join(dir, "trace.jsonl"),
      `${JSON.stringify({ before: 'page /x\n\ncontrols\n4 button "Update"\n', calls: [{ dependency: "catalogue", operation: "download-artifact" }], change: "the page changed", command: "act press 4", route: "http://h/settings/packages" })}\n${JSON.stringify({ before: 'page /x\n\ncontrols\n5 link "Data sources"\n', calls: [{ dependency: "catalogue", operation: "catalog" }], change: "navigated to /sources", command: "act press 5", route: "http://h/settings/packages" })}\n`
    )
    const needs = controlsNeeding([join(dir, "trace.jsonl")])
    assert.deepEqual([...(needs.get("catalogue\n/settings/packages") ?? [])], ["Update"])
    const found = silentFaults(join(dir, "manifest.json"), needs)
    assert.equal(found.length, 1, "down is silent; slow said something")
    assert.equal(found[0]!.dial, "down")
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("a judge's finding is a candidate until a strong check grounds it; a measurement is open at once", () => {
  const ledger: Ledger = { entries: [], version: 1 }
  addFindings(ledger, [finding({ element: "headline", kind: "contradicts-facts", layer: "truth", quote: "Nothing needs you" }), finding()], "h1")
  const [judged, measured] = ledger.entries
  assert.equal(judged!.status, "candidate")
  assert.equal(measured!.status, "open")
  assert.match(ledgerReport(ledger), /1 open, 1 candidates/)
  assert.throws(() => groundEntry(judged!, { by: "x", fact: null, quote: null, verdict: "confirmed", why: "y" }, "h2"), /quote/)
  assert.equal(groundEntry(judged!, { by: "x", fact: null, quote: null, verdict: "cannot tell", why: "y" }, "h2"), "candidate")
  assert.equal(groundEntry(judged!, { by: "x", fact: "sources[0].lastRun.status", quote: "Nothing needs you", verdict: "confirmed", why: "y" }, "h2"), "open")
})

test("ground-collect opens a candidate only when its quote is in the evidence and both answers are yes", () => {
  const dir = mkdtempSync(join(homedir(), ".tmp", "ground-test-"))
  try {
    const caseDir = join(dir, "case")
    mkdirSync(caseDir, { recursive: true })
    writeFileSync(join(caseDir, "screen.txt"), "# Storage\nThe search index needs attention.\n")
    const ledger: Ledger = { entries: [], version: 1 }
    addFindings(ledger, [finding({ element: "search warning", evidence: join(caseDir, "screen.txt"), kind: "no-cause", layer: "truth", quote: "The search index needs attention." }), finding({ element: "other", evidence: join(caseDir, "screen.txt"), kind: "no-cause", layer: "look" })], "h1")
    const out = join(dir, "ground")
    const written = groundCases(ledger, out, { layers: null, only: null })
    assert.equal(written.length, 2)
    const [first, second] = ledger.entries
    const inputsOf = (id: string) => JSON.parse(readFileSync(join(out, id, "entry.json"), "utf8")).inputs
    writeFileSync(join(out, first!.id, "grounding.json"), JSON.stringify({ by: "test", fact: null, inputs: inputsOf(first!.id), quote: "the search index needs  attention.", seen: true, verdict: "confirmed", why: "no cause", wrong: true }))
    writeFileSync(join(out, second!.id, "grounding.json"), JSON.stringify({ by: "test", fact: null, inputs: inputsOf(second!.id), quote: "Words not on the page", seen: true, verdict: "confirmed", why: "x", wrong: true }))
    const result = collectGrounding(ledger, out, "h2")
    assert.deepEqual(result.applied.map(item => item.status), ["open"])
    assert.equal(result.refused[0]!.why, "the quote is not in any evidence file")
    assert.equal(second!.status, "candidate")
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})
