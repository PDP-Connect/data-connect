// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { SAM_SOURCES, SAM_TO, SAM_TRUTH, SAM_TWINS, sitePerson } from "./scenes/site-person.ts"

const records = (connector: string, stream: string) =>
  SAM_SOURCES.find(source => source.connector === connector)!.streams.find(candidate => candidate.stream === stream)!.records

test("Sam's records support the Friends and Work examples on the product site", () => {
  const dinner = records("google_calendar", "events").find(row => row.data.summary === "Dinner with Maya")
  assert.equal(dinner?.data.start, "2026-11-21T03:00:00.000Z") // 7 pm Friday in Portland
  const marathon = records("whatsapp", "messages").find(row => row.data.content === "I DID IT. Portland Marathon, October!!")
  assert.equal(marathon?.data.author, "Maya Chen")
  assert.match(String(marathon?.data.sent_at), /^2026-11-17T/)
  assert.ok(records("netflix_export", "viewing_activity").every(row => !/severance/i.test(String(row.data.title))))
  const session = records("claude_code", "sessions").find(row => row.data.title === "Fix the importer's date parsing")
  assert.match(String(session?.data.started_at), /^2026-11-19T/)
  const pullRequest = records("github", "pull_requests").find(row => row.data.number === 42)
  assert.equal(pullRequest?.data.title, "Importer: handle ISO weeks")
  assert.equal(pullRequest?.data.state, "open")
})

test("the four late DoorDash orders fall on the four short Oura nights", () => {
  const sleep = records("oura", "sleep")
  assert.deepEqual(sleep.map(row => Number(row.data.total_sleep_duration) / 3600), [
    7.6, 7.9, 6.4, 7.4, 8.1, 6.7, 7.7, 7.5, 6.2, 7.8, 8, 6.6, 7.3, 7.9,
  ])
  const portland = new Intl.DateTimeFormat("sv-SE", {
    dateStyle: "short", timeStyle: "short", timeZone: sitePerson.timezoneId,
  })
  const localAt = (at: unknown) => portland.format(new Date(String(at)))
  const shortNights = sleep.filter(row => Number(row.data.total_sleep_duration) < 7 * 3600)
    .map(row => localAt(row.data.bedtime_start).slice(0, 10))
  const lateOrders = records("doordash", "orders").map(row => localAt(row.data.order_date))
    .filter(at => at.slice(-5) > "22:00").map(at => at.slice(0, 10))
  assert.deepEqual(lateOrders, shortNights)
})

test("Sam seeds fresh life records on the photo day without adding moving costs", () => {
  const fresh = [
    { source: "chase", stream: "transactions", title: "JUNIPER STREET COFFEE", date: "date", label: "name" },
    { source: "chatgpt", stream: "conversations", title: "What can grow on a shady balcony?", date: "update_time", label: "title" },
  ]
  const protectedIds = new Set([
    ...SAM_TRUTH.parts.flatMap(part => part.ids),
    ...SAM_TWINS.flatMap(twin => [twin.counted, twin.mirror]),
  ])
  for (const row of fresh) {
    const source = SAM_SOURCES.find(source => source.connector === row.source)
    const records = source?.streams.find(stream => stream.stream === row.stream)?.records
    const found = records?.find(record => record.data[row.label] === row.title)
    assert.ok(found, row.title)
    assert.equal(String(found.data[row.date]).slice(0, 10), SAM_TO)
    assert.ok(!protectedIds.has(found.key), row.title)
  }
})

test("the picture pages use three scoped app registrations and their own read history", () => {
  const grants = sitePerson.steps.flatMap(step => "grant" in step ? [step.grant] : [])
  assert.deepEqual(grants.filter(grant => !("sameClient" in grant)).map(grant => grant.client), ["Claude", "ChatGPT", "Codex"])
  assert.deepEqual(grants.find(grant => grant.client === "ChatGPT")?.streams, ["orders"])

  const aliases = new Map(SAM_SOURCES.map(source => [source.as, source.connector]))
  const grantFor = new Map(grants.map(grant => [`${grant.client}/${grant.source}`, grant]))
  for (const grant of grants) {
    const source = SAM_SOURCES.find(source => source.connector === grant.source)
    assert.ok(grant.allConnections && source?.streams.some(stream => grant.streams.some(name => name === stream.stream) && stream.records.length))
  }

  const history = sitePerson.steps.find(step => "store" in step && step.store === "Sam's app read history")
  assert.ok(history && "sql" in history)
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(`CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, metadata_json TEXT);
      CREATE TABLE grants (grant_id TEXT PRIMARY KEY, client_id TEXT, subject_id TEXT, grant_json TEXT, issued_at TEXT);
      CREATE TABLE spine_events (event_id TEXT PRIMARY KEY, event_type TEXT, occurred_at TEXT, recorded_at TEXT, scenario_id TEXT,
        trace_id TEXT, actor_type TEXT, actor_id TEXT, subject_type TEXT, subject_id TEXT, object_type TEXT, object_id TEXT, status TEXT,
        grant_id TEXT, client_id TEXT, source_kind TEXT, source_id TEXT, connector_instance_id TEXT, data_json TEXT, version TEXT);`)
    const insertClient = db.prepare("INSERT INTO oauth_clients VALUES (?, ?)")
    const insertGrant = db.prepare("INSERT INTO grants VALUES (?, ?, ?, ?, ?)")
    for (const name of ["Claude", "ChatGPT", "Codex", "Meal Planner"]) {
      insertClient.run(name, JSON.stringify({ client_name: name }))
    }
    const addGrant = (as: string, client: string, connector: string) =>
      insertGrant.run(as, client, "sam", JSON.stringify({ source: { id: `https://registry.pdpp.dev/sources/${connector}` } }), "2026-11-20T08:00:00.000Z")
    for (const grant of grants) addGrant(grant.as, grant.client, grant.source)
    addGrant("unrelated", "Meal Planner", "amazon")

    for (const sql of history.sql) db.exec(sql.replace(/\{conn:([\w-]+)\}/g, (_, name) => {
      assert.ok(aliases.has(name), "an Activity row needs a seeded connection")
      return name
    }))
    const rows = db.prepare("SELECT * FROM spine_events").all()
    assert.equal(rows.length, 9)
    assert.equal(new Set(rows.map(row => `${row.client_id}/${String(row.occurred_at).slice(0, 10)}`)).size, 9)
    assert.equal(new Set(rows.map(row => row.source_id)).size, 5)
    for (const row of rows) {
      const connector = aliases.get(String(row.connector_instance_id))
      const grant = grantFor.get(`${row.client_id}/${connector}`)
      assert.ok(grant, "each read belongs to an app that can read that source")
      assert.equal(row.grant_id, grant.as)
      assert.equal(row.status, "succeeded")
      const issued = db.prepare("SELECT issued_at FROM grants WHERE grant_id = ?").get(grant.as)?.issued_at
      assert.ok(String(issued) < String(row.occurred_at))
    }
    assert.equal(db.prepare("SELECT issued_at FROM grants WHERE grant_id = 'unrelated'").get()?.issued_at, "2026-11-20T08:00:00.000Z")
  } finally {
    db.close()
  }

  assert.deepEqual(sitePerson.pages.map(page => page.name), ["home", "sources", "explore", "apps", "activity"])
})
