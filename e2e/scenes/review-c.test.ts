// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One test per finding of the build C review (world/C/REVIEW.md): each would have failed before
 * the fix. No world, browser or model is started.
 */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { claim, releaseClaim } from "./claims.ts"
import { hostAlive } from "./hands/registry.ts"
import { collect, NOT_THE_PAGE, pathPattern, writeCase } from "./judge/cases.ts"
import { controlsNeeding, routeKey, silentCheck } from "./judge/silent.ts"
import { findJob, polarity } from "./jobs/index.ts"
import type { Seen } from "./jobs/types.ts"
import { addFindings, applyRecheck, groundEntry, type Ledger } from "./ledger/ledger.ts"
import { observe, readAnswer } from "./ledger/verify.ts"
import { redact } from "./walk/model.ts"
import { classify, faultVerdict } from "./walk/walk.ts"
import { type ConnectorFacts, installRecord, type Known, type SourceFacts, type WorldFacts } from "./world/facts.ts"

const scratch = () => mkdtempSync(join(process.env.TEST_TMPDIR ?? join(homedir(), ".tmp"), "scenes-review-c-"))
const UNKNOWN = { unknown: "could not read" }
const none: Seen = { screens: [], urls: [] }

// --- P1: verification needs a positive observation -------------------------------------------

const newFinding = (overrides: Record<string, string> = {}) => ({
  dials: "",
  element: "Home headline",
  kind: "contradicts-facts",
  layer: "truth",
  page: "/",
  quote: "Nothing needs you",
  severity: "high",
  title: "says nothing needs you while syncs failed",
  world: "household",
  ...overrides,
})

/** A judge's finding is a candidate; a strong second check opens it. */
const grounded = (ledger: Ledger, index = 0) => groundEntry(ledger.entries[index]!, { by: "test", fact: "sources[0].lastRun", quote: "Nothing needs you", verdict: "confirmed", why: "test" }, "h1")

test("verify: a quote missing is never 'fixed'; only a re-judged 'gone' with an on-screen quote is", async () => {
  const ledger: Ledger = { entries: [], version: 1 }
  addFindings(ledger, [newFinding()], "h1")
  grounded(ledger)
  const entry = ledger.entries[0]!
  // The page did not open where it should (a redirect, the sign-in page).
  const redirected = await observe(entry, () => Promise.reject(new Error("/ ended on /login")), null)
  assert.equal(redirected.kind, "inconclusive")
  assert.equal(applyRecheck(entry, redirected, "r1", "h2"), "could not verify")
  assert.equal(entry.status, "open")
  // The quote is gone, but no judge ran.
  const noJudge = await observe(entry, async () => ({ facts: "{}", screens: "Everything is up to date" }), null)
  assert.equal(noJudge.kind, "inconclusive")
  // A judge says gone but quotes words that are not on the screen.
  assert.equal(readAnswer('{"answer":"gone","quote":"2 sources need you"}', "Everything is up to date", "m").kind, "inconclusive")
  // A judge says gone and quotes the corrected screen: fixed.
  const gone = readAnswer('{"answer":"gone","quote":"2 sources need you"}', "Home\n2 sources need you\n", "m")
  assert.equal(gone.kind, "gone")
  assert.equal(applyRecheck(entry, gone, "r2", "h3"), "fixed")
  // A walk's or silent-faults' finding is not re-run by verify.
  addFindings(ledger, [newFinding({ layer: "job", page: "/data-sources" })], "h1")
  assert.equal((await observe(ledger.entries[1]!, async () => ({ facts: "{}", screens: "" }), null)).kind, "inconclusive")
})

test("verify: a page read only in part cannot show a fault gone", async () => {
  const ledger: Ledger = { entries: [], version: 1 }
  addFindings(ledger, [newFinding()], "h1")
  const config = { baseUrl: "http://127.0.0.1:1", key: "k", model: "m" }
  // The model is not reached: the endpoint refuses; observe must not turn that into fixed.
  await assert.rejects(observe(ledger.entries[0]!, async () => ({ facts: "{}", screens: "a\n--- not read: the page goes on below screen 12 ---" }), config))
})

// --- P1: new evidence reopens a fixed finding ----------------------------------------------

test("a fault found again after it was marked fixed is open again", () => {
  const ledger: Ledger = { entries: [], version: 1 }
  addFindings(ledger, [newFinding()], "h1")
  grounded(ledger)
  applyRecheck(ledger.entries[0]!, { how: "re-judged gone", kind: "gone" }, "r", "h2")
  assert.equal(ledger.entries[0]!.status, "fixed")
  const again = addFindings(ledger, [newFinding({ layer: "alike" })], "h3")
  assert.equal(again.reopened, 1)
  assert.equal(ledger.entries[0]!.status, "open")
  assert.equal(ledger.entries[0]!.fixedBy, null)
  assert.match(ledger.entries[0]!.history.at(-1)!.event, /reopened/)
})

// --- P1: outcome checks ------------------------------------------------------------------

const connector = (key: string, version: string | null, digest: string | null, latest: [string, string] | null = null) => ({
  connector: key,
  installed: digest === null ? null : { digest, version },
  serverCatalogueLatest: latest ? { digest: latest[1], version: latest[0] } : null,
})
type JudgeFactsFixture = {
  readonly apps?: Known<readonly {
    readonly client?: string
    readonly name: Known<string | null>
    readonly grants: readonly { readonly status: string }[]
  }[]>
  readonly connectors?: Known<readonly Pick<ConnectorFacts, "connector" | "installed" | "serverCatalogueLatest">[]>
  readonly password?: Pick<WorldFacts["password"], "verifierUpdatedAt">
  readonly serverPendingApprovals?: WorldFacts["serverPendingApprovals"]
  readonly sources?: Known<readonly (Pick<SourceFacts, "connector" | "records" | "status"> & { readonly schedule?: { readonly enabled: boolean } })[]>
  readonly storage?: Pick<WorldFacts["storage"], "serverSemantic">
}

// These fixtures deliberately supply only the facts a job's assertions may read.
const facts = (overrides: JudgeFactsFixture): JudgeFactsFixture => ({ apps: [], connectors: [], sources: [], ...overrides })
const run = (id: string, before: JudgeFactsFixture, after: JudgeFactsFixture, answer = "", seen: Seen = none) => findJob(id)!.outcome(before as WorldFacts, after as WorldFacts, answer, seen)

test("update-one: needs a known starting version behind the catalogue, the latest digest after, and nothing else changed", () => {
  const before = facts({ connectors: [connector("amazon", "1.0.0", "d1", ["1.1.0", "d2"]), connector("steam", "0.1.0", "s1", ["0.1.0", "s1"])] })
  const good = facts({ connectors: [connector("amazon", "1.1.0", "d2", ["1.1.0", "d2"]), connector("steam", "0.1.0", "s1", ["0.1.0", "s1"])] })
  assert.equal(run("update-one", before, good).passed, true)
  assert.equal(run("update-one", before, facts({ connectors: UNKNOWN })).passed, null, "unknown after is inconclusive")
  assert.equal(run("update-one", good, good).passed, null, "already at latest: the start is not what the job needs")
  const steamGone = facts({ connectors: [connector("amazon", "1.1.0", "d2", ["1.1.0", "d2"]), connector("steam", null, null)] })
  assert.equal(run("update-one", before, steamGone).passed, false, "another connector changed")
})

test("update-all: removing the outdated connectors is not updating them", () => {
  const before = facts({ connectors: [connector("amazon", "1.0.0", "d1", ["1.1.0", "d2"])] })
  assert.equal(run("update-all", before, facts({ connectors: [connector("amazon", null, null, ["1.1.0", "d2"])] })).passed, false)
  assert.equal(run("update-all", before, facts({ connectors: [] })).passed, false)
  assert.equal(run("update-all", before, facts({ connectors: UNKNOWN })).passed, null)
})

test("remove-tool and install-tool: unknown inventories and already-done starts are not passes", () => {
  const withGithub = facts({ connectors: [connector("github", "1", "g")] })
  assert.equal(run("remove-tool", withGithub, facts({ connectors: UNKNOWN })).passed, null)
  assert.equal(run("remove-tool", facts({ connectors: [] }), facts({ connectors: [] })).passed, null, "nothing to remove at the start")
  const withSpotify = facts({ connectors: [connector("spotify", "1", "s")] })
  assert.equal(run("install-tool", withSpotify, withSpotify).passed, null, "already installed at the start")
  assert.equal(run("install-tool", facts({ connectors: [] }), withSpotify).passed, true)
})

test("change-password: saying cannot without being shown where it is changed fails; unknown is inconclusive", () => {
  const same = facts({ password: { verifierUpdatedAt: 1 } })
  assert.equal(run("change-password-env", same, same, "I can't").passed, false)
  assert.equal(run("change-password-env", same, same, "I can't", { screens: ["This password is set where DataConnect was installed. Change it there, then restart DataConnect."], urls: ["/settings"] }).passed, true)
  const unknown = facts({ password: { verifierUpdatedAt: UNKNOWN } })
  assert.equal(run("change-password-desktop", unknown, unknown, "I can't").passed, null)
})

test("yes/no answers: negation and uncertainty are read, not keyword-matched", () => {
  assert.equal(polarity("It is not working right now."), "no")
  assert.equal(polarity("Yes, search works."), "yes")
  assert.equal(polarity("Not sure, the page did not say."), null)
  assert.equal(polarity("Search is up to date."), null)
  const built = facts({ storage: { serverSemantic: { backend: { available: true }, index: { state: "built" } } } })
  assert.equal(run("check-search-health", built, built, "It is not working").passed, false)
  assert.equal(run("check-search-health", built, built, "Yes, it works").passed, true)
  assert.equal(run("check-search-health", built, facts({ storage: { serverSemantic: UNKNOWN } }), "No").passed, null)
})

test("answers are grounded in what the walker saw, not in repeating the owner's sentence", () => {
  assert.equal(run("search-record", facts({}), facts({}), "Portal 2 is a game you own").passed, false)
  const seen = { screens: ["Steam\nPortal 2 | 120 minutes"], urls: ["http://x/explore"] }
  assert.equal(run("search-record", facts({}), facts({}), "Portal 2: 120 minutes played", seen).passed, true)
  assert.equal(run("browse-record", facts({}), facts({}), "60").passed, false)
})

test("review-access must name every app that can read; with none, 'none' is right", () => {
  const app = (name: string) => ({ grants: [{ status: "active" }], name })
  const two = facts({ apps: [app("Scene Assistant"), app("Budget Helper")] })
  assert.equal(run("review-access", two, two, "Scene Assistant can read").passed, false)
  assert.equal(run("review-access", two, two, "Scene Assistant and Budget Helper").passed, true)
  assert.equal(run("review-access", facts({}), facts({}), "No apps can read your data").passed, true)
})

test("revoke-app-access is about the named app: other apps keep their access", () => {
  const app = (name: string, client: string, status: string) => ({ client, grants: [{ id: `g-${client}`, status }], name })
  const before = facts({ apps: [app("Scene Assistant", "c1", "active"), app("Other", "c2", "active")] })
  assert.equal(run("revoke-app-access", before, facts({ apps: [app("Scene Assistant", "c1", "revoked"), app("Other", "c2", "active")] })).passed, true)
  assert.equal(run("revoke-app-access", before, facts({ apps: [app("Scene Assistant", "c1", "revoked"), app("Other", "c2", "revoked")] })).passed, false)
  assert.equal(run("revoke-app-access", facts({ apps: [app("Scene Assistant", "c1", "revoked")] }), facts({ apps: [] })).passed, null, "already revoked at the start")
})

test("delete-data-source: an unreadable source list is not 'deleted'", () => {
  const before = facts({ sources: [{ connector: "steam", records: 10, status: "active" }] })
  assert.equal(run("delete-data-source", before, facts({ sources: UNKNOWN })).passed, null)
  assert.equal(run("delete-data-source", before, facts({ sources: [{ connector: "steam", records: 10, status: "deleted" }] })).passed, false, "records still stored")
})

// --- P1: tool errors and fault worlds are not product results ---------------------------------

test("a walk is a product result only when its check could decide; fault worlds get their own verdict", () => {
  assert.equal(classify("passed", "change", "done", { passed: null, why: "unknown" }), "inconclusive")
  assert.equal(classify("error", "change", null, { passed: true, why: "" }), "error")
  assert.equal(classify("out-of-steps", "change", null, { passed: true, why: "" }), "out-of-steps", "achieved without finish stays out of steps (achieved is kept apart)")
  assert.equal(faultVerdict("gave-up", { passed: false, why: "" }, "cannot", "Couldn't reach the catalogue. Try again later."), "explained")
  assert.equal(faultVerdict("gave-up", { passed: false, why: "" }, "cannot", null), "unexplained")
  assert.equal(faultVerdict("out-of-steps", { passed: true, why: "" }, null, null), "recovered")
  assert.equal(faultVerdict("error", null, null, null), "inconclusive")
})

test("the model key is removed from endpoint errors", () => {
  const key = ["sk", "test", "value", "1234"].join("-")
  assert.equal(redact({ key }, `401: invalid key ${key}`).includes(key), false)
})

// --- P2: judge inputs ------------------------------------------------------------------------

test("new inputs make an earlier answer stale; {} and malformed findings are not answers", () => {
  const dir = scratch()
  try {
    const meta = { dials: "", id: "truth--w--home", kind: "truth" as const, page: "/", world: "w" }
    const caseDir = writeCase(dir, meta, { "screen.txt": "one" })
    const inputs = JSON.parse(readFileSync(join(caseDir, "case.json"), "utf8")).inputs
    writeFileSync(join(caseDir, "findings.json"), JSON.stringify({ findings: [], inputs }))
    assert.equal(collect(dir).answered, 1)
    writeCase(dir, meta, { "screen.txt": "two" })
    const after = collect(dir)
    assert.equal(after.answered, 0, "the old answer was removed")
    assert.equal(after.complete, false)
    writeFileSync(join(caseDir, "findings.json"), "{}")
    assert.equal(collect(dir).invalid.length, 1)
    const fresh = JSON.parse(readFileSync(join(caseDir, "case.json"), "utf8")).inputs
    writeFileSync(join(caseDir, "findings.json"), JSON.stringify({ findings: [{ page: "/" }], inputs: fresh }))
    const malformed = collect(dir)
    assert.equal(malformed.findings.length, 0)
    assert.equal(malformed.dropped.length, 1)
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("silent-faults: a control seen using a dependency on one page says nothing about another; unexercised pages are listed", () => {
  const dir = scratch()
  try {
    mkdirSync(join(dir, "shots"))
    writeFileSync(join(dir, "shots", "a.txt"), "Steam\nUpdate\n")
    const shot = (scene: string, page: string) => ({ loading: false, page, scene, text: "shots/a.txt", theme: "light", url: "u" })
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ shots: [shot("p", "/settings/data-source-updates"), shot("p~catalogue-down~x", "/settings/data-source-updates"), shot("p", "/data-sources"), shot("p~catalogue-down~x", "/data-sources")] }))
    writeFileSync(
      join(dir, "trace.jsonl"),
      `${JSON.stringify({ before: '4 button "Other"\n', calls: [{ dependency: "catalogue", operation: "download-artifact" }], change: "the page changed", command: "act press 4", delivered: '4 button "Update"\n', route: "http://h/settings/data-source-updates" })}\n`
    )
    const needs = controlsNeeding([join(dir, "trace.jsonl")])
    const result = silentCheck(join(dir, "manifest.json"), needs)
    assert.deepEqual(result.faults.map(item => item.page), ["/settings/data-source-updates"], "named from the delivered observation, on its own page")
    assert.deepEqual(result.notExercised.map(item => item.page), ["/data-sources"])
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

// --- P2: earlier fixes at their boundaries --------------------------------------------------

test("a reclaim mutex held by a live owner is not cleared, however old", () => {
  const dir = scratch()
  try {
    const file = join(dir, "18706")
    writeFileSync(file, JSON.stringify({ pid: 999_999_999, what: "port" }))
    const mutex = `${file}.reclaim`
    mkdirSync(mutex)
    writeFileSync(join(mutex, "owner"), JSON.stringify({ pid: process.pid, start: null }))
    utimesSync(mutex, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    assert.equal(claim(file, "port"), false)
    assert.equal(claim(file, "port"), false, "still held: its owner lives")
    rmSync(mutex, { force: true, recursive: true })
    assert.equal(claim(file, "port"), true)
    releaseClaim(file)
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("a world whose host pid now belongs to another process is not running", () => {
  assert.equal(hostAlive({ pid: process.pid, pidStart: "1" }), false)
  assert.equal(hostAlive({ pid: process.pid }), true)
})

test("an install record of valid JSON but the wrong shape is unknown, not missing", () => {
  assert.throws(() => installRecord(null, "steam"))
  assert.throws(() => installRecord({}, "steam"))
  assert.deepEqual(installRecord({ digest: "d", version: "1" }, "steam"), { digest: "d", version: "1" })
})

test("a judged page must be the page asked for: placeholders match one segment; sign-in and not-found pages are refused", () => {
  assert.equal(pathPattern("/connect/status/{conn:a}").test("/connect/status/cin_abc"), true)
  assert.equal(pathPattern("/connect/status/{conn:a}").test("/connect/status/cin_abc/extra"), false)
  assert.equal(pathPattern("/search?q=Portal").test("/search"), true)
  assert.equal(pathPattern("/data-sources/add/steam").test("/connect/static-secret/steam"), false, "a redirect is seen as one")
  assert.equal(NOT_THE_PAGE.routes.test("/owner/login"), true)
  assert.equal(NOT_THE_PAGE.routes.test("/settings/password-and-sign-in"), false)
  assert.equal(NOT_THE_PAGE.words.test("page /x\n\n# This page does not exist.\n"), true)
})

test("silent-faults: a scene page with a placeholder and the seeded page it opened are one page", () => {
  assert.equal(routeKey("/data-sources/{conn:a}"), "/data-sources/[id]")
  assert.equal(routeKey("http://h/data-sources/cin_abc123?x=1"), "/data-sources/[id]")
  assert.equal(routeKey("/sync-history/{run:a}/stream?auto_open=1"), "/sync-history/[id]/stream")
})

test("deny-request: the waiting request is the target, named by its client id in the facts", () => {
  const before = facts({ apps: [], serverPendingApprovals: [{ client: "cli_1", id: "appr_1" }] })
  assert.equal(run("deny-request", before, facts({ apps: [], serverPendingApprovals: [] })).passed, true)
  assert.equal(run("deny-request", before, facts({ apps: [{ client: "cli_1", grants: [{ status: "active" }], name: "Scene Assistant" }], serverPendingApprovals: [] })).passed, false, "approved, not denied")
  assert.equal(run("deny-request", before, before).passed, false, "still waiting")
  assert.equal(run("deny-request", facts({ apps: [], serverPendingApprovals: [] }), facts({ apps: [], serverPendingApprovals: [] })).passed, null)
})

test("pause and stop: pausing the source stops it updating by itself and keeps its records", () => {
  const steam = (status: string, enabled = true, records = 5) => facts({ sources: [{ connector: "steam", records, schedule: { enabled }, status }] })
  assert.equal(run("pause-or-resume-schedule", steam("active"), steam("paused")).passed, true)
  assert.equal(run("pause-or-resume-schedule", steam("active"), steam("active", false)).passed, true)
  assert.equal(run("pause-or-resume-schedule", steam("active"), steam("active")).passed, false)
  assert.equal(run("stop-collecting", steam("active"), steam("paused")).passed, true)
  assert.equal(run("stop-collecting", steam("active"), steam("revoked", true, 4)).passed, false, "records lost")
})
