// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sam's records, run through the console's own row code: the Explore assembler (manifest roles, kind,
 * time, child-borrowed names) and the row text (`exploreRecordRow`). A row needs a readable title, a date
 * of its own and, for money rows, an amount with a currency mark. The shapes below are what the console
 * shows today; `KNOWN_GAPS` is exactly the set of rows that fall short, so the test fails whenever the
 * console or the records change what a row shows, in either direction.
 *
 * The console imports the built workspace packages, so this needs them built (as the console's own tests
 * do). Run from the repo root:
 *   TSX_TSCONFIG_PATH=apps/console/tsconfig.json node --import tsx \
 *     --import ./reference-implementation/vendor/operator-ui/css-stub-register.ts \
 *     --test e2e/scenes/site-person-render.test.ts
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { exploreRecordRow } from "../../apps/console/src/app/(console)/explore/explore-presentation.ts"
import { manifestConnectorKey, presentTimelineRecords } from "../../reference-implementation/vendor/operator-ui/src/explore/explore-data-assembler.ts"
import { SAM_SOURCES } from "./scenes/site-person.ts"

const repo = resolve(import.meta.dirname, "../..")
const EMITTED_AT = "2026-11-20T10:00:00Z"
const NOW = Date.UTC(2026, 10, 20, 12)

/** Streams whose rows are about money, so each row must show an amount. */
const MONEY = new Set(["amazon/orders", "chase/transactions", "uber/trips", "venmo/transactions"])
/** Streams that carry no date of their own: profiles, friend lists, account lists, playlists. */
const UNDATED = new Set([
  "amazon/profile", "chase/accounts", "doordash/order_items", "google_calendar/calendars",
  "spotify/playlists", "venmo/friends", "venmo/profile",
])
/** What the console falls back to when a record has no name: "<Kind> from <date>". The console puts a no-break space (U+00A0) inside the date, so the date part matches any whitespace. */
const FALLBACK_TITLE = /^(Untitled record|.+ from (?:[A-Z][a-z]{2}\s\d{1,2}|.+ago|Today|Yesterday))$/
const CURRENCY_MARK = /^[-+]?[$€£]/

/** Render gaps by stream. Netflix, Oura and DoorDash expose event times without primary titles.
 * Spotify names play contexts by URI, which the console doesn't use as a readable title. */
const KNOWN_GAPS: Record<string, string[]> = {
  "amazon/orders": ["amount has no currency mark"],
  "doordash/orders": ["no readable title"],
  "netflix_export/viewing_activity": ["no readable title"],
  "oura/sleep": ["no readable title"],
  "spotify/recently_played_contexts": ["no readable title"],
  "uber/trips": ["no amount"],
  "venmo/transactions": ["no amount"],
}

test("every Sam record, run through the console's row code, has a readable title and a date; money rows show an amount", async () => {
  const manifests = SAM_SOURCES.map(source => JSON.parse(readFileSync(resolve(repo, "reference-implementation/test/fixtures/shipped-manifests/connectors", source.connector, "manifest.json"), "utf8")))
  const sources = SAM_SOURCES.map((source, index) => ({
    connection_id: source.as, connector_display_name: source.displayName,
    connector_id: manifestConnectorKey(manifests[index]), connector_instance_id: source.as,
  }))
  // The record store's one read the assembler uses to borrow a name from a child stream: the first child with this parent key.
  const queryRecords = async (connector: string, stream: string, options: { filter?: Record<string, string> }) => {
    const index = sources.findIndex(source => source.connector_id === connector)
    const found = SAM_SOURCES[index]?.streams.find(s => s.stream === stream)?.records ?? []
    const [[field, value] = []] = Object.entries(options.filter ?? {})
    return { data: found.filter(r => r.data[field as string] === value).slice(0, 1).map(r => ({ data: r.data })) }
  }
  const problems: Record<string, Set<string>> = {}
  const titles: Record<string, string> = {}
  for (const [index, source] of SAM_SOURCES.entries()) {
    const records = source.streams.flatMap(s => s.records.map(r => ({ connector_id: sources[index]!.connector_id, connector_instance_id: source.as, data: r.data, emitted_at: EMITTED_AT, object: "timeline_record" as const, record_key: r.key, stream: s.stream })))
    const entries = await presentTimelineRecords(records as never, sources as never, { listConnectorManifests: async () => manifests, queryRecords } as never)
    assert.equal(entries.length, records.length)
    for (const entry of entries) {
      const id = `${source.connector}/${entry.stream}`
      const found = (problem: string) => (problems[id] ??= new Set()).add(problem)
      const row = exploreRecordRow({ ...entry, connectionDisplayName: source.displayName }, NOW, "America/Los_Angeles" as never, "en-US")
      titles[`${id}/${entry.recordId}`] = row.title
      if (!row.title.trim() || FALLBACK_TITLE.test(row.title)) found("no readable title")
      if (!UNDATED.has(id) && entry.displayAt === EMITTED_AT) found("no date of its own")
      if (MONEY.has(id)) {
        if (!entry.preview?.amount) found("no amount")
        else if (!CURRENCY_MARK.test(entry.preview.amount)) found("amount has no currency mark")
      }
    }
  }
  assert.deepEqual(Object.fromEntries(Object.entries(problems).map(([id, set]) => [id, [...set].sort()])), KNOWN_GAPS)

  // Amazon first: an order row is named by what was bought (the console borrows the first item's name), never by "Order from <date>".
  const items: Record<string, string> = {}
  for (const r of SAM_SOURCES.find(source => source.connector === "amazon")!.streams.find(s => s.stream === "order_items")!.records) items[r.data.order_id as string] ??= r.data.name as string
  const orders = Object.entries(titles).filter(([key]) => key.startsWith("amazon/orders/"))
  assert.equal(orders.length, SAM_SOURCES.find(source => source.connector === "amazon")!.streams.find(s => s.stream === "orders")!.records.length)
  for (const [key, title] of orders) assert.equal(title, items[key.slice("amazon/orders/".length)], `${key} is titled "${title}", not by its first item`)
})
