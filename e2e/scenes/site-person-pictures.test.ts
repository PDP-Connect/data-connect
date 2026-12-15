// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { SAM_SOURCES, SAM_TO, SAM_TRUTH, SAM_TWINS, sitePerson } from "./scenes/site-person.ts"

const records = (connector: string, stream: string) =>
  SAM_SOURCES.find(source => source.connector === connector)!.streams.find(candidate => candidate.stream === stream)!.records

test("Sam's records support the Friends and Work examples on the product site", () => {
  const dinner = records("gmail", "messages").find(row => row.data.subject === "Your table at Larch, 7:00 pm")
  assert.equal(dinner?.data.received_at, "2026-11-20T19:05:00Z") // 11:05 am on the scene day in Portland
  const marathon = records("groupme", "group_messages").find(row => row.data.text === "I DID IT. Signed up for the Portland Marathon!!")
  assert.equal(marathon?.data.name, "Maya Chen")
  assert.match(String(marathon?.data.created_at), /^2026-11-17T/)
  const invoice = records("gmail", "messages").find(row => row.data.subject === "Invoice 1042, Henderson & Co., $2,400")
  assert.match(String(invoice?.data.received_at), /^2026-10-14T/)
  assert.deepEqual(invoice?.data.labels, ["SENT"])
})

test("Sam seeds fresh life records on the photo day without adding moving costs", () => {
  const fresh = [
    { source: "ynab", stream: "transactions", title: "Juniper Street Coffee", date: "date", label: "payee_name" },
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
    assert.equal(new Set(rows.map(row => row.source_id)).size, 4) // YNAB, Gmail, Amazon, ChatGPT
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

test("Today shows no scripts or tools and names the one person: the two store steps change only the apps' stamp and the one person's name", () => {
  const step = (name: string) => {
    const found = sitePerson.steps.find(candidate => "store" in candidate && candidate.store === name)
    assert.ok(found && "sql" in found, name)
    return found.sql
  }
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(`CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, metadata_json TEXT);
      CREATE TABLE people (person_id TEXT PRIMARY KEY, name TEXT, name_source TEXT, removed_at TEXT, paused_at TEXT, purged_at TEXT);`)
    const insertClient = db.prepare("INSERT INTO oauth_clients VALUES (?, ?)")
    for (const name of ["Claude", "ChatGPT", "Codex", "Meal Planner"]) insertClient.run(name, JSON.stringify({ client_name: name, issuer_subject_id: "owner" }))
    db.prepare("INSERT INTO people VALUES ('p1', 'Account', 'default', NULL, NULL, NULL), ('p2', 'Gone', 'typed', '2026-01-01', NULL, NULL)").run()
    for (const sql of [...step("the apps' own registrations"), ...step("Sam's own name")]) db.exec(sql)
    const stamps = db.prepare("SELECT json_extract(metadata_json, '$.client_name') AS name, json_extract(metadata_json, '$.issuer_subject_id') AS stamp FROM oauth_clients ORDER BY name").all().map(row => ({ ...row }))
    assert.deepEqual(stamps, [{ name: "ChatGPT", stamp: null }, { name: "Claude", stamp: null }, { name: "Codex", stamp: null }, { name: "Meal Planner", stamp: "owner" }])
    assert.deepEqual(db.prepare("SELECT person_id, name, name_source FROM people ORDER BY person_id").all().map(row => ({ ...row })), [
      { person_id: "p1", name: "Sam Reyes", name_source: "typed" },
      { person_id: "p2", name: "Gone", name_source: "typed" },
    ])
  } finally {
    db.close()
  }
  const home = sitePerson.pages.find(page => page.name === "home")
  assert.ok(home?.absent?.includes("scripts or tools"))
  assert.ok(home?.also?.includes("Sam Reyes"))
})
