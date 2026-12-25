// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A day of a mixed history shows what did not finish, then one row for the syncs that did.

import assert from "node:assert/strict"
import test from "node:test"
import { JSDOM } from "jsdom"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { syncDayPractice, historyPracticeSources } from "../history/practice.ts"
import type { SyncEntry } from "../lib/ref-client.ts"

Object.assign(globalThis, { React })

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/sync-history" })
Object.assign(globalThis, { window: dom.window, self: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true })

const { HistoryRuns } = await import("./history-runs.tsx")
const { render, fireEvent, cleanup, screen } = await import("@testing-library/react")

const history = syncDayPractice("three", 0)
if (history.mode !== "syncs") throw Error("mode")
const sample = history.data[0]!
const DAY = "2026-11-29"

function sync(index: number, over: Partial<SyncEntry> = {}): SyncEntry {
  return {
    ...sample, id: null, history_id: String(index), connection_id: index % 2 ? "one" : "two",
    at: `${DAY}T08:${String(index).padStart(2, "0")}:00Z`, outcome: "finished", records: 2, missing: [], ...over,
  }
}
const finished = (count: number) => Array.from({ length: count }, (_, i) => sync(i))
const props = (rows: SyncEntry[], more: { day: string; connection_id: string }[] = []) =>
  ({ language: "en-US", offset: 0, rows, sources: historyPracticeSources(), more })
const page = (rows: SyncEntry[], more?: { day: string; connection_id: string }[]) =>
  new JSDOM(renderToStaticMarkup(React.createElement(HistoryRuns, props(rows, more)))).window.document
const fold = (doc: Document) => doc.querySelector('[data-row="sync-fold"]')
const syncRows = (doc: Document) => doc.querySelectorAll('[data-row="sync"]').length

test("five finished syncs are rows; six are one closed row with what they copied", () => {
  assert.equal(fold(page(finished(5))), null)
  assert.equal(syncRows(page(finished(5))), 5)
  const six = page(finished(6))
  assert.equal(syncRows(six), 0)
  assert.equal(fold(six)?.querySelector(".rr-g-row__name")?.textContent, "6 syncs finished")
  assert.equal(fold(six)?.querySelector(".rr-g-row__second")?.textContent, "Copied 12 records")
  assert.equal(fold(six)?.getAttribute("aria-expanded"), "false")
})

test("a problem, a sync that could not start and uncopied records stay rows, above the fold", () => {
  const rows = [
    ...finished(6),
    sync(20, { outcome: "failed", records: 0 }),
    sync(21, { outcome: "could_not_start", records: 0 }),
    sync(22, { outcome: "stopped" }),
    sync(23, { missing: [{ stream: "orders", count: 1 }] as unknown as SyncEntry["missing"] }),
  ]
  const doc = page(rows)
  assert.equal(syncRows(doc), 3)
  assert.equal(doc.querySelectorAll('[data-row="sync-summary"]').length, 1)
  assert.equal(fold(doc)?.querySelector(".rr-g-row__name")?.textContent, "6 syncs finished")
  const last = [...doc.querySelectorAll(".rr-g-row")].at(-1)
  assert.equal(last, fold(doc), "the fold ends the day")
})

test("quiet checks go inside the fold and count one each", () => {
  const rows = [...finished(2), ...Array.from({ length: 4 }, (_, i) => sync(30 + i, { connection_id: "quiet", records: 0 }))]
  const doc = page(rows)
  assert.equal(fold(doc)?.querySelector(".rr-g-row__name")?.textContent, "6 syncs finished")
  assert.equal(doc.querySelector('[data-row="sync-summary"]'), null)
  const none = page(finished(6).map((row) => ({ ...row, records: 0 })))
  assert.equal(fold(none)?.querySelector(".rr-g-row__second")?.textContent, "Nothing new to copy")
})

test("one data source's list never folds, and a day with more than was loaded says Latest", () => {
  assert.equal(fold(page(finished(8).map((row) => ({ ...row, connection_id: "one" })))), null)
  const partial = page(finished(6), [{ day: DAY, connection_id: "one" }])
  assert.equal(fold(partial)?.querySelector(".rr-g-row__name")?.textContent, "Latest 6 syncs finished")
  assert.match(partial.body.textContent ?? "", /All .+ syncs/)
})

test("the fold opens in place to the day's rows", () => {
  render(React.createElement(HistoryRuns, props(finished(6))))
  fireEvent.click(screen.getByRole("button", { name: /6 syncs finished/ }))
  assert.equal(document.querySelectorAll('[data-row="sync"]').length, 6)
  fireEvent.click(screen.getByRole("button", { name: /6 syncs finished/ }))
  assert.equal(document.querySelectorAll('[data-row="sync"]').length, 0)
  cleanup()
})

test("a folded day that is not complete keeps the way to all of a source's syncs outside the fold", () => {
  const rows = [...finished(6), ...Array.from({ length: 2 }, (_, i) => sync(30 + i, { connection_id: "quiet", records: 0 }))]
  const doc = page(rows, [{ day: DAY, connection_id: "quiet" }])
  assert.equal(fold(doc)?.getAttribute("aria-expanded"), "false")
  assert.match(doc.body.textContent ?? "", /All .+ syncs/)
})
