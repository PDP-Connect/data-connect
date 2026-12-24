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
  type SamMoment,
  type SamRecord,
  type SamSliceMoment,
  CONNECTED_DAYS_BEFORE,
  ownTime,
  sitePerson,
} from "./scenes/site-person.ts"
import { addDays, at, localDay, MAYA_BIRTHDAY, SCENE_DAY, weekOf, YEAR_FROM, YEAR_WEEKS } from "./scenes/site-person-life.ts"

const repo = resolve(import.meta.dirname, "../..")

interface Located extends SamRecord {
  readonly connector: string
  readonly stream: string
}
const all: Located[] = SAM_SOURCES.flatMap(source => source.streams.flatMap(s => s.records.map(r => ({ ...r, connector: source.connector, stream: s.stream }))))

/** The money a record moves, in cents, as its own stream states it. */
function moneyOf(record: Located): number | undefined {
  const data = record.data as Record<string, number>
  if (record.connector === "ynab" && record.stream === "transactions") return Math.abs(data.amount!) / 10
  if (record.connector === "amazon" && record.stream === "orders") return data.order_total_cents
  return undefined
}

/** Which field says when a record happened. A stream with no such field is listed in `UNDATED`. */
const DATE_FIELD: Record<string, string> = {
  "amazon/order_items": "order_date",
  "amazon/orders": "order_date",
  "chatgpt/conversations": "create_time",
  "chatgpt/messages": "create_time",
  "gmail/messages": "received_at",
  "groupme/group_messages": "created_at",
  "jellyfin/items": "last_played_date",
  "reddit/saved": "created_utc",
  "steam/owned_games": "last_played_at",
  "ynab/budgets": "last_modified_on",
  "ynab/transactions": "date",
}
/** Streams whose records carry no date of their own (profiles, lists of what is owned or kept). */
const UNDATED = new Set([
  "amazon/profile", "apple_contacts/address_books", "apple_contacts/contacts", "groupme/groups", "jellyfin/libraries", "steam/profile",
  "ynab/accounts",
])
/** The records of a whole year (chats, group messages, films, games, saved threads): they may fall anywhere from Jan 1 to the scene day. */
const YEAR_LONG = new Set(["chatgpt/conversations", "chatgpt/messages", "groupme/group_messages", "jellyfin/items", "reddit/saved", "steam/owned_games"])

/** Two records are dated before the scene's window on purpose (the June chat and the June lease email: a moment). */
const JUNE_CHAT = /^c0a80101-5a4e-4b1d-8f10-aa0000000004(?::|$)/
const isLeaseEmail = (record: SamRecord): boolean => record.data.subject === "Your lease for Riverbend"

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
    const value = record.data[field]
    // A film that was not played this year has an older last play, or none.
    if (id === "jellyfin/items" && (value === null || String(value) < YEAR_FROM)) continue
    // A game that was never played has no last play.
    if (id === "steam/owned_games" && value === null) continue
    assert.ok(value !== undefined && value !== null, `${record.key} has no ${field}`)
    const day = typeof value === "string" && value.length === 10
      ? value
      : new Date(value as string | number).toLocaleDateString("sv-SE", { timeZone: sitePerson.timezoneId })
    if (record.connector === "chatgpt" && JUNE_CHAT.test(String(record.data.id))) continue
    if (isLeaseEmail(record)) continue
    const from = YEAR_LONG.has(id) ? YEAR_FROM : SAM_FROM
    assert.ok(day >= from && day <= SAM_TO, `${record.key} (${id}) is dated ${day}, outside ${from}..${SAM_TO}`)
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
        assert.deepEqual(Object.keys(r.data).filter(field => !(field in declared.schema.properties)), [], `${source.connector}/${s.stream}/${r.key} has undeclared fields`)
        assert.equal(r.key, declared.primary_key.map(field => String(r.data[field])).join(","), `${s.stream}: key is not the primary key`)
      }
    }
  }
})

test("Sam's account is exactly the nine data sources a new person can add today", () => {
  assert.deepEqual(SAM_SOURCES.map(source => source.connector).sort(), ["amazon", "apple_contacts", "chatgpt", "gmail", "groupme", "jellyfin", "reddit", "steam", "ynab"])
})

test("there are 45 to 60 YNAB transactions, all in one checking account of one budget, and every source has records", () => {
  const transactions = all.filter(record => record.connector === "ynab" && record.stream === "transactions")
  assert.ok(transactions.length >= 45 && transactions.length <= 60, `${transactions.length} YNAB transactions`)
  assert.equal(new Set(transactions.map(record => record.data.account_id)).size, 1)
  assert.equal(new Set(transactions.map(record => record.data.budget_id)).size, 1)
  assert.equal(new Set(transactions.map(record => record.data.account_type)).size, 1)
  for (const source of SAM_SOURCES) assert.ok(source.streams.some(s => s.records.length >= 3 || s.stream === "profile"), `${source.connector} has too few records`)
})

test("YNAB: Amazon rows say Amazon with the bank's original text; three deposits and no deposit from Henderson", () => {
  const transactions = stream("ynab", "transactions")
  const amazonRows = transactions.filter(record => record.data.payee_name === "Amazon")
  assert.equal(amazonRows.length, 10)
  for (const row of amazonRows) assert.match(String(row.data.import_payee_name_original), /^AMZN Mktp US\*/)
  const deposits = transactions.filter(record => (record.data.amount as number) > 0 && !/PAYROLL/.test(String(record.data.import_payee_name_original)))
  assert.deepEqual(deposits.map(record => [record.data.payee_name, record.data.amount, record.data.date]), [
    ["Brightline Studio", 1_800_000, "2026-10-22"], ["Okafor Design", 950_000, "2026-10-27"],
  ])
  assert.deepEqual(transactions.filter(record => /henderson/i.test(JSON.stringify(record.data))), [], "no YNAB transaction mentions Henderson")
  assert.equal(transactions.filter(record => (record.data.amount as number) > 0).length, 4 + 2, "four paychecks and two client deposits")
})

test("no chat message holds a dollar figure, so a quoted figure can only come from the money records", () => {
  for (const record of all.filter(r => r.connector === "chatgpt")) assert.doesNotMatch(JSON.stringify(record.data), /\$\s?\d/)
})

test("the scene seeds Sam's nine sources, with its clock on 2026-11-20", () => {
  const steps = sitePerson.steps as readonly Record<string, unknown>[]
  assert.deepEqual(steps.filter(step => "connect" in step).map(step => step.connect), [
    "ynab", "amazon", "chatgpt", "gmail", "groupme", "apple_contacts", "steam", "reddit", "jellyfin",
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

// ---------------------------------------------------------------- The six moments

const usd = (cents: number): string => `$${(cents / 100).toFixed(2)}`
const monthDay = (day: string): string => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleString("en-US", { day: "numeric", month: "short", timeZone: "UTC" })
const weekday = (day: string): string => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleString("en-US", { timeZone: "UTC", weekday: "long" })
const moments = SAM_MOMENTS.filter((moment): moment is SamMoment => "message" in moment)
const moment = (key: string): SamMoment => moments.find(candidate => candidate.key === key) ?? assert.fail(`No moment ${key}`)
const recordsOf = (found: SamMoment): Located[] => found.recordIds.map(named)
const FIGURES = /\$\d[\d,]*\.\d\d/g
/** Every dollar figure in a message, in cents. */
const figuresIn = (text: string): number[] => (text.match(FIGURES) ?? []).map(figure => Math.round(Number(figure.slice(1).replaceAll(",", "")) * 100))
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0)
const stream = (connector: string, name: string): Located[] => all.filter(record => record.connector === connector && record.stream === name)
const only = (records: readonly Located[], what: string): Located => {
  assert.equal(records.length, 1, `expected one ${what}, found ${records.length}`)
  return records[0]!
}

test("the move's truth is unchanged: total $2,793.61 and its six parts, rides $95.77 from four trips", () => {
  assert.equal(SAM_TRUTH.question, "What did my move to Portland cost, all in?")
  assert.equal(SAM_TRUTH.totalCents, 279361)
  assert.deepEqual(SAM_TRUTH.parts.map(part => [part.name, part.cents]), [
    ["movers", 47500], ["truck", 18943], ["apartment deposit", 135000], ["boxes and household items", 56341], ["paying friends back", 12000], ["rides", 9577],
  ])
  const rides = SAM_TRUTH.parts.find(part => part.name === "rides")!
  assert.equal(rides.ids.length, 4)
  assert.equal(sum(rides.ids.map(id => moneyOf(named(id))!)), 9577)
  // The rides and the friends' payments are YNAB transactions now, to Uber and to Venmo.
  assert.deepEqual(rides.ids.map(id => named(id).data.payee_name), ["Uber", "Uber", "Uber", "Uber"])
  assert.deepEqual(SAM_TRUTH.parts.find(part => part.name === "paying friends back")!.ids.map(id => named(id).data.payee_name), ["Venmo", "Venmo"])
  // Twins remain only between Amazon orders and their YNAB transactions.
  assert.ok(SAM_TWINS.length > 0)
  for (const twin of SAM_TWINS) {
    assert.equal(named(twin.counted).connector + "/" + named(twin.counted).stream, "amazon/orders")
    assert.equal(named(twin.mirror).connector + "/" + named(twin.mirror).stream, "ynab/transactions")
    assert.equal(named(twin.mirror).data.payee_name, "Amazon")
  }
})

test("the moments are six, in order, with the agreed titles, each asked by Sam or started by the assistant an hour before dinner", () => {
  assert.deepEqual(SAM_MOMENTS.map(candidate => candidate.key), ["friends", "play", "what-it-was", "switch-assistants", "your-year", "paid", "slice"])
  assert.deepEqual(SAM_MOMENTS.map(candidate => candidate.title), [
    "Hear about it before dinner", "Pick up where your games left off", "See what each charge really was", "Switch assistants without starting over",
    "See your year in your own numbers", "Know who has paid you", "Share only the slice you mean to",
  ])
  assert.deepEqual(moments.map(candidate => candidate.startedBy), ["an-hour-before-dinner", "asked", "asked", "asked", "asked", "asked"])
  for (const candidate of moments) {
    const words = candidate.message.split(/\s+/).length
    assert.ok(words <= (["what-it-was", "switch-assistants"].includes(candidate.key) ? 16 : 30), `${candidate.key} is ${words} words`)
    assert.ok(candidate.recordIds.length > 0 && new Set(candidate.recordIds).size === candidate.recordIds.length, `${candidate.key} record ids`)
    for (const id of candidate.recordIds) named(id)
    // Rows the card shows are records the moment names.
    for (const id of candidate.show ?? []) assert.ok(candidate.recordIds.includes(id), `${candidate.key} shows ${id}, which it does not name`)
  }
  assert.deepEqual(moments.map(candidate => [candidate.key, candidate.show?.length]), [
    ["friends", 3], ["play", 3], ["what-it-was", 3], ["switch-assistants", 2], ["your-year", 0], ["paid", undefined],
  ])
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

test("Money: the YNAB transaction is to Amazon, the bank's text starts AMZN Mktp, and the order and its two items name the things said", () => {
  const found = moment("what-it-was")
  const match = /^The (\$[\d,]+\.\d\d) to (\w+) on ([A-Z][a-z]{2} \d{1,2}) was ([^.]+)\.$/.exec(found.message)
  assert.ok(match, found.message)
  const [, figure, payee, day, said] = match
  const cents = Math.round(Number(figure!.slice(1)) * 100)
  const row = recordsOf(found).find(record => record.connector === "ynab" && Math.abs(record.data.amount as number) === cents * 10 && monthDay(String(record.data.date)) === day)
  assert.ok(row, `no YNAB transaction for ${figure} on ${day}`)
  assert.equal(row.data.payee_name, payee)
  assert.match(String(row.data.import_payee_name_original), /^AMZN Mktp/)
  const order = only(recordsOf(found).filter(record => record.connector === "amazon" && record.stream === "orders"), "order")
  assert.equal(order.data.order_total_cents, cents)
  const gap = (Date.parse(String(row.data.date)) - Date.parse(String(order.data.order_date))) / 86_400_000
  assert.ok(gap >= 0 && gap <= 2, `the transaction is ${gap} days after the order`)
  const items = stream("amazon", "order_items").filter(item => item.data.order_id === order.key)
  assert.deepEqual(recordsOf(found).filter(record => record.stream === "order_items").map(record => record.key), items.map(item => item.key))
  const names = items.map(item => String(item.data.name).toLowerCase()).join(" | ")
  const things = said!.split(/, | and /).map(thing => thing.replace(/^a /, ""))
  assert.equal(things.length, items.length, `${said} names ${things.length} things, the order has ${items.length}`)
  for (const thing of things) for (const part of thing.split(" ")) assert.ok(names.includes(part), `"${part}" (${said}) is not in the order's items: ${names}`)
  // Each item's title fits a 390-wide phone (about 30 characters).
  for (const item of items) assert.ok(String(item.data.name).length <= 30, `${item.data.name} is too long for a phone`)
  assert.deepEqual(figuresIn(found.message), [cents])
  assert.equal(found.ask, `What was that ${usd(cents)} Amazon charge?`)
  assert.deepEqual(found.show, [row.key, ...items.map(item => item.key)])
  assert.equal(found.message, "The $412.89 to Amazon on Nov 4 was a queen mattress and a mattress protector.")
})

test("Memory: the June chat compares two Portland apartments and ends with Riverbend for the reason said, and the lease email is from Riverbend", () => {
  const found = moment("switch-assistants")
  const [conversationId, finalId, leaseId] = found.recordIds as [string, string, string]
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
  const lease = named(leaseId)
  assert.equal(lease.connector + "/" + lease.stream, "gmail/messages")
  assert.match(String(lease.data.subject), new RegExp(`${SAM_CHOICE.place}$`))
  assert.match(String(lease.data.from_name), new RegExp(SAM_CHOICE.place))
  assert.equal(localDay(String(lease.data.received_at)), "2026-06-18")
  assert.ok(localDay(String(lease.data.received_at)) > localDay(String(conversation.data.create_time)), "the lease follows the chat")
  assert.equal(figuresIn(found.message).length, 0)
  assert.deepEqual(found.show, [leaseId, conversationId])
})

test("Friends: the confirmation is for 7:00 pm on the scene day, Maya proposed that dinner, her marathon message is hers, and her birthday is the Saturday after", () => {
  const found = moment("friends")
  const [dinnerId, marathonId, proposalId, mayaId] = found.recordIds as [string, string, string, string]
  const dinner = named(dinnerId)
  assert.equal(dinner.connector + "/" + dinner.stream, "gmail/messages")
  assert.equal(dinner.data.subject, "Your table at Larch, 7:00 pm")
  assert.equal(localDay(String(dinner.data.received_at)), SAM_TO)
  assert.match(String(dinner.data.snippet), /Friday, November 20 at 7:00 pm/)
  assert.equal(weekday(SAM_TO), "Friday")
  const proposal = named(proposalId)
  assert.equal(proposal.data.name, "Maya Chen")
  assert.equal(proposal.data.text, "Larch at 7 on Friday? I booked it.")
  assert.equal(localDay(String(proposal.data.created_at)), "2026-11-18")
  assert.ok(String(proposal.data.created_at) < String(dinner.data.received_at) || localDay(String(proposal.data.created_at)) < SAM_TO, "Maya proposed it before the confirmation arrived")
  const marathon = named(marathonId)
  assert.equal(marathon.data.name, "Maya Chen")
  assert.equal(marathon.data.user_id, proposal.data.user_id, "both messages are from the same person")
  assert.equal(marathon.data.text, "I DID IT. Signed up for the Portland Marathon!!")
  assert.equal(weekday(localDay(String(marathon.data.created_at))), "Tuesday")
  assert.equal(localDay(String(marathon.data.created_at)), "2026-11-17")
  assert.equal(marathon.data.group_id, proposal.data.group_id)
  const group = stream("groupme", "groups").find(candidate => candidate.key === marathon.data.group_id)!
  assert.equal(group.data.name, "Climbing crew")
  const maya = named(mayaId)
  assert.equal(maya.connector + "/" + maya.stream, "apple_contacts/contacts")
  assert.equal(maya.data.display_name, "Maya Chen")
  assert.equal(maya.data.birthday, MAYA_BIRTHDAY)
  const birthday = `${SAM_TO.slice(0, 4)}${String(maya.data.birthday).slice(4)}`
  assert.equal(weekday(birthday), "Saturday")
  assert.equal(birthday, addDays(SAM_TO, 1), "her birthday is the day after the scene day")
  assert.equal(stream("apple_contacts", "contacts").filter(contact => String(contact.data.birthday).slice(4) === String(maya.data.birthday).slice(4)).length, 1)
  assert.equal(found.message, "Dinner with Maya at 7. She just signed up for her first marathon, and her birthday is Saturday.")
  assert.equal(found.startedBy, "an-hour-before-dinner")
  assert.deepEqual(found.show, [dinnerId, marathonId, mayaId])
})

test("Play: Hades has 140 hours, Hades II is owned with none, and exactly four saved Reddit threads are about Hades II", () => {
  const found = moment("play")
  const games = stream("steam", "owned_games")
  const hades = only(games.filter(game => game.data.name === "Hades"), "Hades")
  const hadesTwo = only(games.filter(game => game.data.name === "Hades II"), "Hades II")
  assert.equal(Number(hades.data.playtime_forever) / 60, 140)
  assert.equal(hadesTwo.data.playtime_forever, 0)
  assert.equal(hadesTwo.data.last_played_at, null, "never opened")
  const threads = stream("reddit", "saved").filter(item => String(item.data.title).includes("Hades II"))
  assert.equal(threads.length, 4)
  assert.ok(threads.every(item => item.data.is_post === true))
  assert.equal(stream("reddit", "saved").length, 12)
  assert.equal(games.length, 12)
  const basics = threads.find(item => item.data.title === "Hades II, what to know before you start")!
  assert.equal(localDay(String(basics.data.created_utc)), "2026-10-30")
  assert.deepEqual([...found.recordIds].sort(), [hades.key, hadesTwo.key, ...threads.map(item => item.key)].sort())
  assert.equal(found.message, "You put 140 hours into Hades and have never opened Hades II, which you already own. You saved four Reddit threads about it.")
  assert.deepEqual(found.show, [hades.key, hadesTwo.key, basics.key])
})

/** The Mondays of the weeks wholly inside 2026 and before the scene's week (Jan 5 to Nov 9). */
const wholeWeeks = (): string[] => {
  const mondays: string[] = []
  for (let monday = weekOf("2026-01-08"); addDays(monday, 6) <= "2026-11-15"; monday = addDays(monday, 7)) if (monday >= "2026-01-05") mondays.push(monday)
  return mondays
}

test("Your year: 412 chats, 73 films and 640 messages are counts of 2026 records, each counted once, and the figures say so", () => {
  const found = moment("your-year")
  const chats = stream("chatgpt", "conversations").filter(record => localDay(String(record.data.create_time)).startsWith("2026-"))
  const films = stream("jellyfin", "items").filter(record => record.data.last_played_date !== null && localDay(String(record.data.last_played_date)).startsWith("2026-"))
  const messages = stream("groupme", "group_messages").filter(record => record.data.user_id === "61120001" && localDay(String(record.data.created_at)).startsWith("2026-"))
  assert.deepEqual([chats.length, films.length, messages.length], [412, 73, 640])
  assert.equal(new Set(films.map(film => film.data.name)).size, 73, "each film once")
  assert.equal(stream("chatgpt", "conversations").length, 412, "every conversation was created in 2026")
  assert.ok(stream("jellyfin", "items").length > 73, "some films were not played this year")
  assert.ok(stream("jellyfin", "items").every(film => film.data.played === (film.data.last_played_date !== null)))
  assert.equal(stream("jellyfin", "libraries").length, 1)
  assert.equal(stream("jellyfin", "libraries")[0]!.data.name, "Films")
  assert.ok(stream("groupme", "group_messages").some(message => message.data.user_id !== "61120001"), "others wrote too")
  assert.ok(stream("groupme", "group_messages").filter(message => message.data.user_id !== "61120001").length > 640 / 2)
  assert.equal(stream("groupme", "groups").length, 3)
  assert.deepEqual(found.stats, [
    { connector: "chatgpt", figure: "412", unit: "chats with ChatGPT" },
    { connector: "jellyfin", figure: "73", unit: "films watched" },
    { connector: "groupme", figure: "640", unit: "messages to your group chats" },
  ])
  assert.deepEqual([...found.recordIds].sort(), [...chats, ...films, ...messages].map(record => record.key).sort())
  assert.equal(found.message, "The weeks you asked ChatGPT most were the weeks you watched least.")
  assert.deepEqual(figuresIn(found.message), [])
  assert.deepEqual(found.show, [])
  // No chat or message is dated after the scene day, and nothing is dated in another year.
  for (const record of [...stream("chatgpt", "conversations"), ...stream("groupme", "group_messages")]) {
    const day = localDay(String(record.data.create_time ?? record.data.created_at))
    assert.ok(day >= YEAR_FROM && day <= SAM_TO)
  }
})

test("Your year: the eight weeks with the most chats each have fewer films than every one of the eight weeks with the fewest chats", () => {
  const weeks = wholeWeeks()
  assert.equal(weeks.length, 45)
  const chatsIn = Object.fromEntries(weeks.map(monday => [monday, 0]))
  const filmsIn = Object.fromEntries(weeks.map(monday => [monday, 0]))
  for (const chat of stream("chatgpt", "conversations")) {
    const monday = weekOf(localDay(String(chat.data.create_time)))
    if (monday in chatsIn) chatsIn[monday]! += 1
  }
  for (const film of stream("jellyfin", "items")) {
    if (film.data.last_played_date === null) continue
    const monday = weekOf(localDay(String(film.data.last_played_date)))
    if (monday in filmsIn) filmsIn[monday]! += 1
  }
  const ranked = [...weeks].sort((a, b) => chatsIn[b]! - chatsIn[a]!)
  const most = ranked.slice(0, 8)
  const fewest = ranked.slice(-8)
  // The two groups are cleanly cut: no week outside them ties with the edge of either.
  assert.ok(chatsIn[ranked[7]!]! > chatsIn[ranked[8]!]!, "the eighth-busiest week is busier than the ninth")
  assert.ok(chatsIn[ranked.at(-8)!]! < chatsIn[ranked.at(-9)!]!, "the eighth-quietest week is quieter than the ninth")
  const mostFilms = Math.max(...most.map(monday => filmsIn[monday]!))
  const fewestFilms = Math.min(...fewest.map(monday => filmsIn[monday]!))
  assert.ok(mostFilms < fewestFilms, `the busiest chat weeks hold up to ${mostFilms} films, the quietest hold at least ${fewestFilms}`)
  assert.equal(mostFilms, 0)
  // The same weeks, from the plan the records were generated from.
  for (const monday of weeks) assert.equal(chatsIn[monday], YEAR_WEEKS.find(week => week.monday === monday)!.chats, `chats in the week of ${monday}`)
  // And across all 45 weeks the two counts move opposite ways.
  const mean = (values: number[]): number => sum(values) / values.length
  const xs = weeks.map(monday => chatsIn[monday]!)
  const ys = weeks.map(monday => filmsIn[monday]!)
  const [mx, my] = [mean(xs), mean(ys)]
  const correlation = sum(xs.map((x, index) => (x - mx) * (ys[index]! - my))) / Math.sqrt(sum(xs.map(x => (x - mx) ** 2)) * sum(ys.map(y => (y - my) ** 2)))
  assert.ok(correlation < -0.6, `chats and films per week correlate ${correlation.toFixed(2)}`)
})

test("Work: three October invoices were sent in Gmail; two have a YNAB deposit of the same amount from the same payer after the invoice, none from Henderson", () => {
  const found = moment("paid")
  const invoices = stream("gmail", "messages").filter(message => message.data.from_email === "sam.reyes@example.com" && /^Invoice \d+, /.test(String(message.data.subject)))
  assert.deepEqual(invoices.map(message => [message.data.subject, localDay(String(message.data.received_at)), message.data.labels]), [
    ["Invoice 1040, Brightline Studio, $1,800", "2026-10-06", ["SENT"]],
    ["Invoice 1041, Okafor Design, $950", "2026-10-09", ["SENT"]],
    ["Invoice 1042, Henderson & Co., $2,400", "2026-10-14", ["SENT"]],
  ])
  const deposits = stream("ynab", "transactions").filter(record => (record.data.amount as number) > 0 && invoices.some(invoice => String(invoice.data.subject).includes(String(record.data.payee_name))))
  const settled = invoices.filter(invoice => {
    const [, payer, amount] = /^Invoice \d+, (.+), \$([\d,]+)$/.exec(String(invoice.data.subject))!
    return deposits.some(deposit => deposit.data.payee_name === payer && deposit.data.amount === Number(amount!.replaceAll(",", "")) * 1000 && String(deposit.data.date) > localDay(String(invoice.data.received_at)))
  })
  assert.deepEqual(settled.map(invoice => String(invoice.data.subject).split(",")[1]), [" Brightline Studio", " Okafor Design"])
  assert.equal(deposits.some(deposit => /henderson/i.test(String(deposit.data.payee_name))), false)
  assert.ok(deposits.every(deposit => String(deposit.data.date) <= SAM_TO))
  assert.deepEqual([...found.recordIds].sort(), [...invoices, ...deposits].map(record => record.key).sort())
  assert.equal(found.message, "Two of October’s three invoices are paid. Henderson’s $2,400 has not arrived; you sent that invoice on the 14th.")
  // The amount Henderson owes is the invoice's own.
  assert.match(String(invoices[2]!.data.subject), /\$2,400$/)
  assert.equal(found.ask, "Has everyone paid me for October?")
})

test("Gmail also holds the lease email, the Larch confirmation and 20 to 30 ordinary emails from October and November", () => {
  const mail = stream("gmail", "messages")
  const special = (record: Located): boolean => /^Invoice \d+, /.test(String(record.data.subject)) || record.data.subject === "Your table at Larch, 7:00 pm" || isLeaseEmail(record)
  const ordinary = mail.filter(record => !special(record))
  assert.ok(ordinary.length >= 20 && ordinary.length <= 30, `${ordinary.length} ordinary emails`)
  for (const record of ordinary) assert.ok(localDay(String(record.data.received_at)) >= "2026-10-01" && localDay(String(record.data.received_at)) <= SAM_TO)
  assert.equal(mail.filter(isLeaseEmail).length, 1)
})

test("GroupMe: three groups, one named Climbing crew with Maya Chen in it; Apple Contacts: one address book of about fifteen contacts", () => {
  const groups = stream("groupme", "groups")
  assert.deepEqual(groups.map(group => group.data.name), ["Climbing crew", "Reyes family", "Oakland friends"])
  const crew = groups.find(group => group.data.name === "Climbing crew")!
  assert.ok(stream("groupme", "group_messages").some(message => message.data.group_id === crew.key && message.data.name === "Maya Chen"))
  for (const group of groups) assert.equal(group.data.messages_count, stream("groupme", "group_messages").filter(message => message.data.group_id === group.key).length)
  const books = stream("apple_contacts", "address_books")
  assert.equal(books.length, 1)
  const contacts = stream("apple_contacts", "contacts")
  assert.ok(contacts.length >= 12 && contacts.length <= 18, `${contacts.length} contacts`)
  assert.ok(contacts.every(contact => contact.data.addressbook_url === books[0]!.data.url))
})

test("an app that reads is one Sam allowed: Claude reads YNAB transactions and Gmail messages, ChatGPT Amazon orders, Codex ChatGPT conversations", () => {
  const grants = (sitePerson.steps as readonly Record<string, unknown>[]).flatMap(step => ("grant" in step ? [step.grant as { client: string; source: string; streams: string[] }] : []))
  assert.deepEqual(grants.map(grant => [grant.client, grant.source, grant.streams]), [
    ["Claude", "ynab", ["transactions"]], ["Claude", "gmail", ["messages"]], ["ChatGPT", "amazon", ["orders"]], ["Codex", "chatgpt", ["conversations"]],
  ])
})

test("the approval is not a message: Claude, Amazon, orders ticked, since Jan 1, no figures", () => {
  const slice = SAM_MOMENTS.find((candidate): candidate is SamSliceMoment => candidate.key === "slice")!
  assert.deepEqual(slice, { app: "Claude", key: "slice", since: "2026-01-01", sources: ["amazon"], title: "Share only the slice you mean to", types: ["orders"] })
  assert.equal("message" in slice, false)
  assert.doesNotMatch(JSON.stringify(slice), /\$/, "no dollar figure")
  const connectors = new Set(SAM_SOURCES.map(source => source.connector))
  for (const source of slice.sources) assert.ok(connectors.has(source), `${source} is not a source`)
  for (const source of slice.sources) for (const type of slice.types) assert.ok(stream(source, type).length > 0, `${source} holds no ${type} to tick`)
  assert.ok(stream("amazon", "orders").some(record => String(record.data.order_date) >= slice.since), "Amazon has orders since the date")
  assert.ok(stream("ynab", "transactions").length > 0, "other sources hold records the slice leaves out")
})

test("a record with no date of its own arrives when Sam added the source; only what happened today before 3:30 pm arrives on the scene day", () => {
  type Step = Record<string, unknown>
  const steps = sitePerson.steps as readonly Step[]
  const firstConnect = steps.findIndex(step => "connect" in step)
  const lastConnect = steps.findLastIndex(step => "connect" in step)
  const firstRun = steps.findIndex(step => "run" in step)
  const lastRun = steps.findLastIndex(step => "run" in step)
  assert.equal(steps[firstConnect - 1]?.clock, `-${CONNECTED_DAYS_BEFORE}d`, "the sources are added three weeks before the scene day")
  assert.ok(CONNECTED_DAYS_BEFORE >= 14 && CONNECTED_DAYS_BEFORE <= 28)
  const back = steps.findIndex((step, index) => index > lastConnect && step.clock === `+${CONNECTED_DAYS_BEFORE}d`)
  assert.ok(back > lastConnect && back < firstRun, "the clock returns to the scene day after the last source is added and before today's syncs")
  assert.equal(steps.filter(step => "run" in step).length, SAM_SOURCES.length, "every source syncs once today, so every one reads Synced just now")
  assert.ok(lastRun > firstRun)

  const cutoff = Date.parse(at(SCENE_DAY, "15:30"))
  const arrived = new Map<string, "added" | "today">()
  const today: Located[] = []
  for (const step of steps) {
    const when = "connect" in step ? "added" : "run" in step ? "today" : null
    if (!when) continue
    const source = SAM_SOURCES.find(candidate => candidate.as === (step.as ?? step.run))!
    const messages = ((step.first ?? step.script) as { messages: readonly { type: string; stream?: string; key?: string; data?: Record<string, unknown> }[] }).messages
    for (const message of messages.filter(candidate => candidate.type === "RECORD")) {
      const id = `${source.connector}/${message.stream}/${message.key}`
      assert.equal(arrived.has(id), false, `${id} arrives twice`)
      arrived.set(id, when)
      const own = ownTime(source.connector, message.stream!, message.data!)
      if (when === "today") {
        assert.ok(own, `${id} has no date of its own, so it cannot arrive today`)
        assert.equal(own.day, SCENE_DAY, `${id} arrives today but happened on ${own.day}`)
        assert.ok(own.instant === null || own.instant <= cutoff, `${id} is dated after 3:30 pm`)
        today.push({ connector: source.connector, data: message.data!, key: message.key!, stream: message.stream! })
      } else {
        assert.ok(own === null || own.day < SCENE_DAY, `${id} happened today but arrives with the first sync`)
      }
    }
  }
  assert.equal(arrived.size, all.length, "every record arrives exactly once")

  // The scene day holds a believable day: at least six records of their own, from at least five sources, none after 3:30 pm.
  assert.ok(today.length >= 6, `${today.length} records dated on the scene day`)
  assert.ok(new Set(today.map(record => record.connector)).size >= 5, `${[...new Set(today.map(record => record.connector))]} are the sources of the scene day`)
  // Last night's film sits under Yesterday, and a source with nothing new today still syncs.
  const lastNight = all.filter(record => record.connector === "jellyfin" && record.stream === "items" && localDay(String(record.data.last_played_date)) === addDays(SCENE_DAY, -1))
  assert.ok(lastNight.length >= 1, "a film was last played the evening before the scene day")
})
