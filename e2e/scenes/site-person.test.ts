// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sam's scene owns the arithmetic of the site's one question. These tests fail when the stated total
 * or any part stops matching the records it names, when a twin is counted twice, when a record leaves
 * the scene's dates, or when a record no longer fits the shipped manifest it claims to come from.
 * Run: node --import tsx --test e2e/scenes/site-person.test.ts
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { test } from "node:test"
import {
  AMAZON_ORDER_CENTS,
  AMAZON_ORDER_ID,
  checkQuotedAnswer,
  SAM_FROM,
  SAM_SOURCES,
  SAM_TO,
  SAM_TRUTH,
  SAM_TWINS,
  type SamRecord,
  sitePerson,
} from "./scenes/site-person.ts"

const repo = resolve(import.meta.dirname, "../..")

interface Located extends SamRecord {
  readonly connector: string
  readonly stream: string
}
const all: Located[] = SAM_SOURCES.flatMap(source => source.streams.flatMap(s => s.records.map(r => ({ ...r, connector: source.connector, stream: s.stream }))))

/** The money a record moves, in cents, as its own stream states it. */
function moneyOf(record: Located): number | undefined {
  const data = record.data as Record<string, number>
  if (record.connector === "chase" && record.stream === "transactions") return Math.abs(data.amount!)
  if (record.connector === "amazon" && record.stream === "orders") return data.order_total_cents
  if (record.connector === "venmo" && record.stream === "transactions") return data.amount_cents
  if (record.connector === "uber" && record.stream === "trips") return data.fare_total_cents
  return undefined
}

/** Which field says when a record happened. A stream with no such field is listed in `UNDATED`. */
const DATE_FIELD: Record<string, string> = {
  "amazon/order_items": "order_date",
  "amazon/orders": "order_date",
  "chase/accounts": "balance_as_of",
  "chase/transactions": "date",
  "chatgpt/conversations": "update_time",
  "chatgpt/messages": "create_time",
  "spotify/playlist_items": "added_at",
  "spotify/saved_tracks": "added_at",
  "uber/trips": "requested_at",
  "venmo/transactions": "date_created",
}
/** Streams whose records carry no date of their own (profiles, friend lists, playlists). */
const UNDATED = new Set(["amazon/profile", "spotify/playlists", "spotify/profile", "venmo/friends", "venmo/profile"])

const byId = new Map<string, Located>()
for (const record of all) {
  assert.equal(byId.has(record.key), false, `Two records share the id ${record.key}`)
  byId.set(record.key, record)
}
const named = (id: string): Located => {
  const found = byId.get(id)
  assert.ok(found, `No record has the id ${id}`)
  return found
}

test("every part equals the sum of the records it names", () => {
  for (const part of SAM_TRUTH.parts) {
    const sum = part.ids.reduce((total, id) => total + (moneyOf(named(id)) ?? assert.fail(`${id} (${part.name}) carries no money`)), 0)
    assert.equal(sum, part.cents, `${part.name}: records add to ${sum}, the part says ${part.cents}`)
  }
})

test("the parts add up to the total", () => {
  assert.equal(SAM_TRUTH.parts.reduce((total, part) => total + part.cents, 0), SAM_TRUTH.totalCents)
})

test("no record is counted twice, and no twin pair is counted both ways", () => {
  const ids = SAM_TRUTH.parts.flatMap(part => part.ids)
  assert.deepEqual(ids.filter((id, index) => ids.indexOf(id) !== index), [], "A record id is counted more than once")
  const counted = new Set(ids)
  for (const twin of SAM_TWINS) {
    assert.equal(counted.has(twin.counted) && counted.has(twin.mirror), false, `Both halves of a twin are counted: ${twin.counted} and ${twin.mirror}`)
    assert.equal(counted.has(twin.mirror), false, `The mirror row is counted (only the shop's own record counts): ${twin.mirror}`)
  }
})

test("every twin is the same money on a nearby date, and every counted shop record that has a mirror names it", () => {
  const day = (record: Located): number => Date.parse(String((record.data.date ?? record.data.order_date ?? record.data.requested_at ?? record.data.date_created)).slice(0, 10))
  for (const twin of SAM_TWINS) {
    const shop = named(twin.counted)
    const mirror = named(twin.mirror)
    assert.equal(moneyOf(mirror), moneyOf(shop), `${twin.how}: amounts differ for ${twin.counted}`)
    const gap = (day(mirror) - day(shop)) / 86_400_000
    assert.ok(gap >= 0 && gap <= 2, `${twin.how}: the card or checking row is ${gap} days after ${twin.counted}`)
  }
  assert.equal(new Set(SAM_TWINS.map(twin => twin.mirror)).size, SAM_TWINS.length, "A mirror row is the twin of two records")
  const counted = new Set(SAM_TRUTH.parts.flatMap(part => part.ids))
  for (const [tag, id] of Object.entries(AMAZON_ORDER_ID)) {
    if (counted.has(id)) assert.equal(AMAZON_ORDER_CENTS[tag], moneyOf(named(id)))
  }
})

test("every record falls inside the scene's dates", () => {
  for (const record of all) {
    const id = `${record.connector}/${record.stream}`
    if (UNDATED.has(id)) continue
    const field = DATE_FIELD[id] ?? assert.fail(`${id} has no entry in DATE_FIELD or UNDATED`)
    const day = String(record.data[field] ?? assert.fail(`${record.key} has no ${field}`)).slice(0, 10)
    assert.ok(day >= SAM_FROM && day <= SAM_TO, `${record.key} (${id}) is dated ${day}, outside ${SAM_FROM}..${SAM_TO}`)
  }
})

test("a counted record may not fall outside the move's own months by mistake", () => {
  for (const id of SAM_TRUTH.parts.flatMap(part => part.ids)) {
    const record = named(id)
    const field = DATE_FIELD[`${record.connector}/${record.stream}`]!
    const day = String(record.data[field]).slice(0, 10)
    assert.ok(day >= "2026-10-12" && day <= "2026-11-08", `${id} is counted but dated ${day}`)
  }
})

test("every record fits the published manifest of its connector (required fields, types, enums, formats)", () => {
  // The server's own Ajv (v8), with the two string formats the manifests use.
  const Ajv = createRequire(resolve(repo, "reference-implementation/package.json"))("ajv").default ?? createRequire(resolve(repo, "reference-implementation/package.json"))("ajv")
  const ajv = new Ajv({
    allErrors: true,
    formats: { uri: true, date: /^\d{4}-\d{2}-\d{2}$/, "date-time": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/ },
    strict: false,
  })
  for (const source of SAM_SOURCES) {
    const manifest = JSON.parse(readFileSync(resolve(repo, "reference-implementation/test/fixtures/shipped-manifests/connectors", source.connector, "manifest.json"), "utf8"))
    assert.equal(manifest.connector_id, source.connectorId)
    for (const s of source.streams) {
      const declared = (manifest.streams as { name: string; primary_key: string[]; schema: object }[]).find(candidate => candidate.name === s.stream)
      assert.ok(declared, `${source.connector} has no stream ${s.stream}`)
      const validate = ajv.compile(declared.schema)
      for (const r of s.records) {
        assert.ok(validate(r.data), `${source.connector}/${s.stream}/${r.key}: ${ajv.errorsText(validate.errors)}`)
        assert.equal(r.key, declared.primary_key.map(field => String(r.data[field])).join(","), `${s.stream}: key is not the primary key`)
      }
    }
  }
})

test("there are 25 to 45 card rows and a few records in every other source", () => {
  const cardRows = all.filter(record => record.connector === "chase" && record.stream === "transactions" && record.data.account_id === "chase-acct-card")
  assert.ok(cardRows.length >= 25 && cardRows.length <= 45, `${cardRows.length} card rows`)
  for (const source of SAM_SOURCES) assert.ok(source.streams.some(s => s.records.length >= 3), `${source.connector} has too few records`)
})

test("no chat message holds a dollar figure, so a quoted figure can only come from the money records", () => {
  for (const record of all.filter(r => r.connector === "chatgpt")) assert.doesNotMatch(JSON.stringify(record.data), /\$\s?\d/)
})

test("the scene seeds all six sources, with its clock on 2026-11-20", () => {
  const steps = sitePerson.steps as readonly Record<string, unknown>[]
  assert.deepEqual(steps.filter(step => "connect" in step).map(step => step.connect), ["chase", "amazon", "venmo", "uber", "spotify", "chatgpt"])
  const clock = steps[0]?.clock as string
  assert.match(clock, /^[+-]\d+d$/)
  const days = Number(clock.slice(0, -1))
  const today = new Date()
  const sceneDay = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) + days * 86_400_000)
  assert.equal(sceneDay.toISOString().slice(0, 10), SAM_TO)
})

test("checkQuotedAnswer accepts a right answer and flags a wrong one", () => {
  const right = "Your move cost $2,793.61 all in. Movers: $475.00. Truck: $189.43. Apartment deposit: $1,350.00. Boxes and household items: $563.41. Paying friends back: $120.00. Rides: $95.77."
  const rightResult = checkQuotedAnswer(right)
  assert.equal(rightResult.totalAppears, true)
  assert.deepEqual(rightResult.unexplained, [])
  const wrong = "The move cost about $2,900.00. Movers: $475.00. Truck: $189.43. Deposit: $1,350.00. Mattress: $412.89. Friends: $120.00. Rides: $95.77."
  const wrongResult = checkQuotedAnswer(wrong)
  assert.equal(wrongResult.totalAppears, false)
  assert.deepEqual(wrongResult.unexplained, ["$2,900.00", "$412.89"])
  assert.deepEqual(wrongResult.unexplainedBeyondRows, ["$2,900.00"])
})
