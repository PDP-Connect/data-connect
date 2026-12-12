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
  SAM_CHOICE,
  SAM_FROM,
  SAM_MOMENTS,
  SAM_SOURCES,
  SAM_TO,
  SAM_TRUTH,
  SAM_TWINS,
  SAM_WEEK,
  type SamMoment,
  type SamRecord,
  type SamSliceMoment,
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
  "claude_code/sessions": "started_at",
  "doordash/orders": "order_date",
  "github/pull_requests": "created_at",
  "google_calendar/events": "start",
  "netflix_export/viewing_activity": "watched_at",
  "oura/sleep": "day",
  "spotify/recently_played_contexts": "last_played_time",
  "spotify/saved_tracks": "added_at",
  "strava/activities": "start_date_local",
  "uber/trips": "requested_at",
  "venmo/transactions": "date_created",
  "whatsapp/chats": "last_message_date",
  "whatsapp/messages": "sent_at",
}
/** Streams whose records carry no date of their own (profiles, friend lists, playlists). */
const UNDATED = new Set([
  "amazon/profile", "doordash/order_items", "google_calendar/calendars", "spotify/playlists", "venmo/friends", "venmo/profile",
])

/** The June chat about two Portland apartments is dated before the scene's window on purpose (a moment). */
const JUNE_CHAT = /^c0a80101-5a4e-4b1d-8f10-aa0000000004(?::|$)/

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
    const value = record.data[field] ?? assert.fail(`${record.key} has no ${field}`)
    const day = typeof value === "string" && value.length === 10
      ? value
      : new Date(value as string | number).toLocaleDateString("sv-SE", { timeZone: sitePerson.timezoneId })
    if (record.connector === "chatgpt" && JUNE_CHAT.test(String(record.data.id))) continue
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
      const declared = (manifest.streams as { name: string; primary_key: string[]; schema: { properties: Record<string, unknown> } }[]).find(candidate => candidate.name === s.stream)
      assert.ok(declared, `${source.connector} has no stream ${s.stream}`)
      const validate = ajv.compile(declared.schema)
      for (const r of s.records) {
        assert.ok(validate(r.data), `${source.connector}/${s.stream}/${r.key}: ${ajv.errorsText(validate.errors)}`)
        if (source.connector !== "venmo") {
          assert.deepEqual(Object.keys(r.data).filter(field => !(field in declared.schema.properties)), [], `${source.connector}/${s.stream}/${r.key} has undeclared fields`)
        }
        assert.equal(r.key, declared.primary_key.map(field => String(r.data[field])).join(","), `${s.stream}: key is not the primary key`)
      }
    }
  }
})

test("there are 25 to 45 card rows and 10 to 40 records in each of the nine new sources", () => {
  const cardRows = all.filter(record => record.connector === "chase" && record.stream === "transactions" && record.data.account_id === "chase-acct-card")
  assert.ok(cardRows.length >= 25 && cardRows.length <= 45, `${cardRows.length} card rows`)
  for (const source of SAM_SOURCES) assert.ok(source.streams.some(s => s.records.length >= 3), `${source.connector} has too few records`)
  for (const source of SAM_SOURCES.slice(5)) {
    const count = source.streams.reduce((total, stream) => total + stream.records.length, 0)
    assert.ok(count >= 10 && count <= 40, `${source.connector} has ${count} records`)
  }
})

test("no chat message holds a dollar figure, so a quoted figure can only come from the money records", () => {
  for (const record of all.filter(r => r.connector === "chatgpt")) assert.doesNotMatch(JSON.stringify(record.data), /\$\s?\d/)
})

test("the scene seeds Sam's fourteen sources, with its clock on 2026-11-20", () => {
  const steps = sitePerson.steps as readonly Record<string, unknown>[]
  assert.deepEqual(steps.filter(step => "connect" in step).map(step => step.connect), [
    "chase", "amazon", "venmo", "uber", "chatgpt", "whatsapp", "google_calendar", "netflix_export",
    "oura", "doordash", "strava", "spotify", "github", "claude_code",
  ])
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

// ---------------------------------------------------------------- The five moments

const usd = (cents: number): string => `$${(cents / 100).toFixed(2)}`
const monthDay = (day: string): string => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleString("en-US", { day: "numeric", month: "short", timeZone: "UTC" })
const moments = SAM_MOMENTS.filter((moment): moment is SamMoment => "message" in moment)
const moment = (key: string): SamMoment => moments.find(candidate => candidate.key === key) ?? assert.fail(`No moment ${key}`)
const recordsOf = (found: SamMoment): Located[] => found.recordIds.map(named)
const FIGURES = /\$\d[\d,]*\.\d\d/g
/** Every dollar figure in a message, in cents. */
const figuresIn = (text: string): number[] => (text.match(FIGURES) ?? []).map(figure => Math.round(Number(figure.slice(1).replaceAll(",", "")) * 100))
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0)
const stream = (connector: string, name: string): Located[] => all.filter(record => record.connector === connector && record.stream === name)

test("the move's truth is unchanged: total $2,793.61 and its six parts, rides $95.77 from four trips", () => {
  assert.equal(SAM_TRUTH.totalCents, 279361)
  assert.deepEqual(SAM_TRUTH.parts.map(part => [part.name, part.cents]), [
    ["movers", 47500], ["truck", 18943], ["apartment deposit", 135000], ["boxes and household items", 56341], ["paying friends back", 12000], ["rides", 9577],
  ])
  const rides = SAM_TRUTH.parts.find(part => part.name === "rides")!
  assert.equal(rides.ids.length, 4)
  assert.equal(sum(rides.ids.map(id => moneyOf(named(id))!)), 9577)
})

test("the moments are five, in order, with the agreed titles, each started by Sam or by a weekly check", () => {
  assert.deepEqual(SAM_MOMENTS.map(candidate => candidate.key), ["what-it-was", "who-owes", "weekly-note", "switch-assistants", "slice"])
  assert.deepEqual(SAM_MOMENTS.map(candidate => candidate.title), [
    "See what each charge really was", "Know who still owes you", "One weekly note across everything", "Switch assistants without starting over", "Share only the slice you mean to",
  ])
  assert.deepEqual(moments.map(candidate => candidate.startedBy), ["asked", "asked", "weekly-check", "asked"])
  for (const candidate of moments) {
    assert.ok(candidate.message.split(/\s+/).length <= 16, `${candidate.key} is ${candidate.message.split(/\s+/).length} words`)
    assert.ok(candidate.recordIds.length > 0 && new Set(candidate.recordIds).size === candidate.recordIds.length, `${candidate.key} record ids`)
    for (const id of candidate.recordIds) named(id)
  }
})

test("every source a moment names is a source that has records in the scene", () => {
  const displayNames = new Set(SAM_SOURCES.map(source => source.displayName))
  for (const candidate of moments) for (const source of candidate.sources) assert.ok(displayNames.has(source), `${candidate.key} names ${source}`)
  // A moment names every service its records come from, and no other.
  const connectorNames: Record<string, string> = Object.fromEntries(SAM_SOURCES.map(source => [source.connector, source.displayName]))
  for (const candidate of moments) {
    assert.deepEqual([...new Set(recordsOf(candidate).map(record => connectorNames[record.connector]))].sort(), [...candidate.sources].sort(), `${candidate.key} sources`)
  }
})

test("moment 1: each charge is a card row from AMZN and the Amazon order behind it names the things said", () => {
  const found = moment("what-it-was")
  const sentences = [...found.message.matchAll(/(\$\d[\d,]*\.\d\d)(?: from (AMZN Mktp))? on ([A-Z][a-z]{2} \d{1,2}) was ([^.]+)\./g)]
  assert.equal(sentences.length, 1, "one charge")
  const used = new Set<string>()
  for (const [, figure, shop, day, said] of sentences) {
    const cents = Math.round(Number(figure!.slice(1)) * 100)
    const row = recordsOf(found).find(record => record.connector === "chase" && Math.abs(record.data.amount as number) === cents && monthDay(String(record.data.date)) === day)
    assert.ok(row, `no card row for ${figure} on ${day}`)
    assert.match(String(row.data.name), /^AMZN Mktp/)
    if (shop) assert.equal(shop, "AMZN Mktp")
    const order = recordsOf(found).find(record => record.connector === "amazon" && record.stream === "orders" && record.data.order_total_cents === cents)
    assert.ok(order, `no Amazon order for ${figure}`)
    used.add(order.key)
    const gap = (Date.parse(String(row.data.date)) - Date.parse(String(order.data.order_date))) / 86_400_000
    assert.ok(gap >= 0 && gap <= 2, `card row is ${gap} days after the order`)
    const items = stream("amazon", "order_items").filter(item => item.data.order_id === order.key)
    const names = items.map(item => String(item.data.name).toLowerCase()).join(" | ")
    const things = said!.split(/, | and /).map(thing => thing.replace(/^a /, ""))
    assert.equal(things.length, items.length, `${said} names ${things.length} things, the order has ${items.length}`)
    for (const thing of things) for (const part of thing.split(" ")) assert.ok(names.includes(part), `"${part}" (${said}) is not in the order's items: ${names}`)
  }
  assert.equal(used.size, 1)
  assert.deepEqual(figuresIn(found.message), [41289])
  assert.equal(found.recordIds.length, 2)
  assert.equal(found.message.split(/\s+/).length <= 16, true)
})

test("moment 2: two friends paid Sam's concert ticket charge, one has not, and the amount is the pending charge", () => {
  const found = moment("who-owes")
  const charges = recordsOf(found)
  for (const charge of charges) {
    assert.equal(charge.connector + "/" + charge.stream, "venmo/transactions")
    assert.equal(charge.data.payment_type, "charge")
    assert.equal(charge.data.is_owner_actor, true)
    assert.match(String(charge.data.title), /: concert tickets/)
    assert.equal(charge.data.title, `${charge.data.counterparty_name}: ${charge.data.note}`)
  }
  const paid = charges.filter(charge => charge.data.status === "settled").map(charge => String((charge.data.target as { display_name: string }).display_name.split(" ")[0]))
  const owing = charges.filter(charge => charge.data.status === "pending")
  assert.equal(owing.length, 1)
  assert.equal(paid.length, 2)
  const owingFirst = String((owing[0]!.data.target as { display_name: string }).display_name.split(" ")[0])
  assert.equal(found.message, `${owingFirst} still owes you ${usd(owing[0]!.data.amount_cents as number)} for the concert tickets.`)
  assert.deepEqual(paid.sort(), ["Jordan", "Priya"])
  assert.deepEqual(figuresIn(found.message), [owing[0]!.data.amount_cents])
  assert.equal(owing[0]!.data.date_completed, null)
})

test("moment 3: the week's orders, rides and unpaid charge are every record in that week, and the figures are their sums", () => {
  const found = moment("weekly-note")
  const { from, to } = SAM_WEEK
  assert.ok(from > "2026-11-08", "the week starts after the move")
  assert.equal(new Date(`${from}T12:00:00Z`).getUTCDay(), 1, "starts on a Monday")
  assert.equal(new Date(`${to}T12:00:00Z`).getUTCDay(), 0, "ends on a Sunday")
  assert.ok(to <= SAM_TO)
  const orders = stream("amazon", "orders").filter(record => String(record.data.order_date) >= from && String(record.data.order_date) <= to)
  const trips = stream("uber", "trips").filter(record => String(record.data.requested_at).slice(0, 10) >= from && String(record.data.requested_at).slice(0, 10) <= to)
  const pending = stream("venmo", "transactions").filter(record => record.data.payment_type === "charge" && record.data.status === "pending")
  assert.equal(pending.length, 2)
  const climbing = pending.find(record => record.data.is_owner_actor === false)
  assert.equal(climbing?.data.counterparty_name, "Maya Chen")
  assert.equal(climbing?.data.note, "climbing")
  assert.equal(climbing?.data.amount_cents, 2400)
  assert.equal(climbing?.data.date_completed, null)
  const owing = pending.filter(record => record.data.is_owner_actor === true)
  assert.equal(orders.length, 3)
  assert.equal(trips.length, 2)
  assert.equal(owing.length, 1)
  assert.deepEqual([...found.recordIds].sort(), [...orders, ...trips, ...owing].map(record => record.key).sort())
  const orderSum = sum(orders.map(record => record.data.order_total_cents as number))
  const rideSum = sum(trips.map(record => record.data.fare_total_cents as number))
  assert.deepEqual(figuresIn(found.message), [orderSum, rideSum, owing[0]!.data.amount_cents])
  assert.equal(found.message, `This week: three Amazon orders (${usd(orderSum)}) and two rides (${usd(rideSum)}). ${String((owing[0]!.data.target as { display_name: string }).display_name.split(" ")[0])} still owes ${usd(owing[0]!.data.amount_cents as number)}.`)
  // Every order and ride in the week has its card row, so the digest could have been read from the card too.
  for (const twin of SAM_TWINS.filter(candidate => found.recordIds.includes(candidate.counted))) named(twin.mirror)
  // None of the week's records is a moving cost.
  const counted = new Set(SAM_TRUTH.parts.flatMap(part => part.ids))
  for (const id of found.recordIds) assert.equal(counted.has(id), false, `${id} is a moving cost`)
})

test("moment 4: the June chat compares two Portland apartments and ends with Riverbend for the reason said, matching the deposit", () => {
  const found = moment("switch-assistants")
  const [conversationId, finalId, depositId] = found.recordIds as [string, string, string]
  const conversation = named(conversationId)
  assert.equal(conversation.connector + "/" + conversation.stream, "chatgpt/conversations")
  assert.match(String(conversation.data.create_time), /^2026-06-/)
  assert.match(String(conversation.data.title), /two Portland apartments/)
  const turns = stream("chatgpt", "messages").filter(record => record.data.conversation_id === conversationId)
  const lastUser = turns.filter(record => record.data.role === "user").at(-1)!
  assert.equal(lastUser.key, finalId)
  assert.equal(turns.at(-1)!.data.children_ids instanceof Array && (turns.at(-1)!.data.children_ids as unknown[]).length, 0)
  assert.match(String(lastUser.data.content), new RegExp(`^${SAM_CHOICE.place} it is, for the ${SAM_CHOICE.reason}`))
  assert.equal(found.message, `In June you and ChatGPT picked ${SAM_CHOICE.place}, for the ${SAM_CHOICE.reason}.`)
  const deposit = named(depositId)
  assert.ok(String(deposit.data.name).toLowerCase().includes(SAM_CHOICE.place.toLowerCase()), "the deposit is paid to the chosen apartment")
  assert.equal(figuresIn(found.message).length, 0)
})

test("moment 5 is an approval, not a message: Claude, Amazon, since Jan 1, no figures", () => {
  const slice = SAM_MOMENTS.find((candidate): candidate is SamSliceMoment => candidate.key === "slice")!
  assert.deepEqual(slice, { app: "Claude", key: "slice", since: "2026-01-01", sources: ["amazon"], title: "Share only the slice you mean to" })
  assert.equal("message" in slice, false)
  assert.doesNotMatch(JSON.stringify(slice), /\$/, "no dollar figure")
  const connectors = new Set(SAM_SOURCES.map(source => source.connector))
  for (const source of slice.sources) assert.ok(connectors.has(source), `${source} is not a source`)
  assert.ok(stream("amazon", "orders").some(record => String(record.data.order_date) >= slice.since), "Amazon has orders since the date")
  assert.ok(stream("chase", "transactions").length > 0, "other sources hold records the slice leaves out")
})
