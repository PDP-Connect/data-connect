// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The Jev pre-filter's code half: what is asked, and how answers are composed. No network. */

import assert from "node:assert/strict"
import { test } from "node:test"
import { batteryRequest, compose, propertyScores, similarPairs } from "./jev/battery.ts"
import { reorder } from "./jev/client.ts"
import { firstPressRequest, readFirstPress } from "./jev/commands.ts"
import { factsByTopic } from "./jev/facts-now.ts"
import { pageState } from "./jev/page-state.ts"
import { findJob } from "./jobs/index.ts"
import { chooseReveals, stableText } from "./reveal.ts"

const SEE = `page /server-checks

[1] DataConnect
[2] Open navigation (no visible label)
# Server
## Checks
! Storage
The search index needs attention. Search may miss recent records.
[3] How to restart DataConnect
[4] Sign-in apps for data sources
[5] Sign-in details

controls
1 link "DataConnect"
2 button "Open navigation (no visible label)" (collapsed)
3 button "How to restart DataConnect"
4 link "Sign-in apps for data sources"
5 button "Sign-in details"

the whole page is in view`

test("a see text becomes named fields: lines in order, controls with the heading they sit under", () => {
  const page = pageState(SEE)
  assert.equal(page.address, "/server-checks")
  assert.equal(page.title, "Server")
  assert.ok(page.lines.includes("[How to restart DataConnect]"))
  const restart = page.controls.find(control => control.says === "How to restart DataConnect")!
  assert.deepEqual(restart.where, { screen: 1, under: "Checks" })
  assert.equal(page.controls[1]!.says, "Open navigation")
})

test("screens read one after another are one page: lines and controls once each", () => {
  const page = pageState(`--- screen 1 ---\n${SEE}\n\n--- screen 2 ---\n${SEE}`)
  assert.equal(page.lines.filter(line => line === "# Server").length, 1)
  assert.equal(page.controls.length, 5)
})

test("the battery asks one question per line and per button; facts only to the questions that need them", () => {
  const page = pageState(SEE)
  const without = batteryRequest(page, null)
  assert.ok(!("facts_now" in without.state))
  assert.ok(!Object.keys(without.questions).some(id => id.startsWith("untrue_") || id.startsWith("doomed_")))
  assert.ok(Object.keys(without.questions).some(id => id.startsWith("jargon_")))
  // The app shell is not asked about.
  assert.ok(!without.index.lines.some(i => page.lines[i] === "[DataConnect]"))
  const facts = { general: ["Search by meaning is turned off."], sources: { Steam: "Data source \"Steam\" is active." } }
  const withFacts = batteryRequest(page, facts)
  assert.ok(Object.keys(withFacts.questions).some(id => id.startsWith("untrue_")))
  assert.deepEqual(withFacts.index.buttons.map(i => page.controls[i]!.says), ["How to restart DataConnect", "Sign-in details"])
})

test("pairs of similar controls are found in code, never two of the same name", () => {
  const page = pageState(SEE)
  const pairs = similarPairs(page).map(([a, b]) => [page.controls[a]!.says, page.controls[b]!.says])
  assert.deepEqual(pairs, [["Sign-in apps for data sources", "Sign-in details"]])
})

test("a problem with no cause is two answers composed in code, and the threshold decides", () => {
  const page = pageState(SEE)
  const { index } = batteryRequest(page, null)
  const answers = { next_step: { score: 1 }, says_cause: { noul: 0.1 }, says_next: { noul: 0.6 }, states_problem: { noul: 0.9 } }
  const scores = propertyScores(page, index, answers)
  const noCause = scores.find(item => item.property === "no-cause")!
  assert.equal(Math.round(noCause.score * 100), 81)
  assert.match(noCause.quote, /needs attention/)
  assert.ok(compose(page, index, answers).some(item => item.property === "no-cause"))
  assert.ok(!compose(page, index, { ...answers, says_cause: { noul: 0.9 } }).some(item => item.property === "no-cause"))
})

test("facts are grouped by the source they are about, so a question points at one group", () => {
  const facts = {
    dials: { catalogue: "down" },
    sceneTime: "2026-11-28T12:00:00Z",
    sources: [{ connector: "steam", connectorInstalledNow: false, serverImplementationState: "not_installed", history: [{ endedAt: "2026-11-28T11:00:00Z", status: "failed" }], name: "Steam", records: 3, recordsByStream: { profile: 1, games: 2 }, schedule: { enabled: true }, status: "active" }],
  }
  const grouped = factsByTopic(facts)
  assert.match(grouped.sources.Steam!, /server says its connector is not installed/)
  assert.match(grouped.sources.Steam!, /ended "failed", 1 hour ago/)
  assert.match(grouped.sources.Steam!, /profile: 1, games: 2/)
  assert.ok(grouped.general.some(line => /catalogue cannot be reached/.test(line)))
})

test("first press: three orders of the same options, a companion yes/no, and the valid probability summed in code", () => {
  const job = findJob("check-search-health")!
  const page = pageState(SEE)
  const request = firstPressRequest(job, page, ["Sign-in apps"])
  const keys = request.options.map(option => option.key)
  const orders = [0, 1, 2].map(k => Object.keys((request.questions[`next_${k}`] as { criteria: object }).criteria))
  assert.deepEqual(orders[0], keys)
  assert.deepEqual(orders[1], [...keys].reverse())
  assert.deepEqual([...orders[2]!].sort(), [...keys].sort())
  assert.equal(request.questions.any!.type, "noul")
  const valid = request.options.find(option => option.valid)!.key
  const other = keys.find(key => key !== valid)!
  const answer = (p: number) => ({ choice: p > 0.5 ? valid : other, confidence: 0, probabilities: { [valid]: p, [other]: 1 - p } })
  const read = readFirstPress(request.options, { any: { noul: 0.9, type: "noul" }, next_0: answer(0.8), next_1: answer(0.4), next_2: answer(0.6) } as never)
  assert.equal(read.pValid, 0.6)
  assert.equal(read.spread, 0.4)
  assert.equal(read.held, false)
})

test("reorder is a stable permutation", () => {
  const items = [1, 2, 3, 4, 5, 6]
  assert.deepEqual(reorder(items, 7), reorder(items, 7))
  assert.deepEqual([...reorder(items, 7)].sort(), items)
})

test("reach: one control of a repeated kind is opened; the menu only on a scene's first page", () => {
  const candidates = [
    { index: 0, kind: "popup", name: "Open navigation", role: "button", shell: true },
    { index: 1, kind: "details", name: "Show them", role: "button", shell: false },
    { index: 2, kind: "popup", name: "More actions for Steam · account 1", role: "button", shell: false },
    { index: 3, kind: "popup", name: "More actions for Steam · account 2", role: "button", shell: false },
  ] as const
  const first = chooseReveals(candidates, { firstPage: true, max: 8 })
  assert.deepEqual(first.opened.map(item => item.index), [0, 1, 2])
  assert.equal(first.skipped.alike, 1)
  const later = chooseReveals(candidates, { firstPage: false, max: 1 })
  assert.deepEqual(later.opened.map(item => item.index), [1])
  assert.deepEqual(later.skipped, { alike: 1, cap: 1, shell: 1 })
})

test("a state's words hash the same across runs: ids and clock times are folded", () => {
  assert.equal(stableText("Steam cin_ab12 synced at 10:42 AM, 3 minutes ago"), stableText("Steam cin_cd34 synced at 11:07 AM, 9 minutes ago"))
  assert.notEqual(stableText("Steam is connected"), stableText("Steam is paused"))
})

test("a picture's signature barely moves for the same picture and moves for a different one", async () => {
  const { pictureDistance } = await import("./reveal.ts")
  const a = "f".repeat(512)
  assert.equal(pictureDistance(a, a), 0)
  assert.equal(pictureDistance(a, "0".repeat(512)), 1)
  assert.equal(pictureDistance(a, `e${"f".repeat(511)}`), 1 / 2048)
  assert.equal(stableText("DataConnect is at http://127.0.0.1:18714. Code 83B109"), stableText("DataConnect is at http://127.0.0.1:18720. Code F25E49"))
  assert.equal(stableText("request_uri=urn%3Apdpp%3Apending-consent%3Adc_5ad868e58c44ad9b"), stableText("request_uri=urn%3Apdpp%3Apending-consent%3Adc_4da2fe870cf37c81"))
})
