// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parentFactsJson, parentFactsQuery, projectParentFacts } from "../server/explore-parent-facts.ts";
import { personScopeFromOwnerSession } from "../server/person-scope.ts";
import { configuredPostgresTestUrl as testUrl } from "./helpers/postgres-test-urls.ts";

const owner = personScopeFromOwnerSession({ ownerSession: { sub: "owner-a" } }, null);
const snapshot = 20;
const relation = (foreign_key: string) => ({ cardinality: "has_one", stream: "topics", foreign_key });
const manifest = JSON.stringify({ streams: [
  { name: "topics", schema: { properties: { caption: { x_pdpp_role: "primary-title" } } } },
  { name: "participants", schema: { properties: { name: { x_pdpp_role: "primary-title" } } } },
  {
    name: "remarks",
    schema: { properties: { actor_ref: { x_pdpp_role: "actor" } } },
    relationships: [relation("topic_ref"), relation("also_ref"), { ...relation("actor_ref"), stream: "participants" }],
  },
  { name: "comments", relationships: [relation("owner_topic")] },
  { name: "messages" },
] });
const inputs = [
  ["a", "remarks", "r", { topic_ref: "t", also_ref: "t", actor_ref: "xy" }],
  ["a", "comments", "c", { owner_topic: "t" }],
  ["a", "messages", "m", { topic_ref: "t" }],
  ["b", "remarks", "b-r", { topic_ref: "t" }],
  ["c", "remarks", "c-r", { topic_ref: "t" }],
] as const;
const entries = inputs.map(([connector_instance_id, stream, record_key, data]) => ({
  connector_id: "fixture", connector_instance_id, stream, record_key, data,
  object: "timeline_record" as const, emitted_at: "", semantic_time: "",
}));
const stored = [
  [8, "a", "participants", "xy", { name: "Sender is not the parent" }, false],
  [9, "a", "topics", "t", { caption: "Owned topic" }, false],
  [10, ...inputs[0], false],
  [11, ...inputs[1], false],
  [12, ...inputs[2], false],
  [13, "b", "topics", "t", { caption: "Other person's topic" }, false],
  [14, ...inputs[3], false],
  [15, ...inputs[4], false],
  [16, "a", "comments", "deleted", { owner_topic: "t" }, true],
  [21, "a", "remarks", "future", { topic_ref: "t" }, false],
] as const;

function assertProjection(rows: readonly unknown[]) {
  const facts = { record_key: "t", stream: "topics", title: "Owned topic" };
  assert.deepEqual(projectParentFacts(entries, rows), [
    { ...entries[0], parent_facts: facts },
    { ...entries[1], parent_facts: facts },
    ...entries.slice(2),
  ]);
}

test("the PostgreSQL projection binds entries, snapshot and owner in that order", () => {
  const input = parentFactsJson(entries);
  const query = parentFactsQuery("postgres", owner, input, snapshot);
  assert.deepEqual([...new Set(query.sql.match(/\$\d+/gu))], ["$1", "$2", "$3"]);
  assert.deepEqual(query.params, [input, snapshot, "owner-a"]);
});

test("SQLite names the declared parent without mixing connections", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE connectors (connector_id TEXT, manifest TEXT); CREATE TABLE records (id INTEGER, connector_instance_id TEXT, stream TEXT, record_key TEXT, record_json TEXT, deleted INTEGER); CREATE TABLE connector_instances (connector_instance_id TEXT, owner_subject_id TEXT); CREATE TABLE people (subject_id TEXT)");
    db.exec("INSERT INTO connector_instances VALUES ('a','owner-a'),('b','owner-b'),('c','owner-a')");
    // Two owners are two people: the person filter reads how many people the server has had.
    db.exec("INSERT INTO people VALUES ('owner-a'),('owner-b')");
    db.prepare("INSERT INTO connectors VALUES (?,?)").run("fixture", manifest);
    const insert = db.prepare("INSERT INTO records VALUES (?,?,?,?,?,?)");
    for (const [id, connection, stream, key, data, deleted] of stored) {
      insert.run(id, connection, stream, key, JSON.stringify(data), Number(deleted));
    }
    const query = parentFactsQuery("sqlite", owner, parentFactsJson(entries), snapshot);
    assertProjection(db.prepare(query.sql).all(...query.params));
  } finally {
    db.close();
  }
});

test("PostgreSQL honors the snapshot and isolates owners and connections", {
  skip: testUrl ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
}, async () => {
  assert.ok(testUrl);
  const { Client } = await import("pg");
  const client = new Client({ connectionString: testUrl });
  await client.connect();
  try {
    await client.query("CREATE TEMP TABLE connectors (connector_id TEXT, manifest JSONB); CREATE TEMP TABLE records (id BIGINT, connector_instance_id TEXT, stream TEXT, record_key TEXT, record_json JSONB, deleted BOOLEAN); CREATE TEMP TABLE connector_instances (connector_instance_id TEXT, owner_subject_id TEXT); CREATE TEMP TABLE people (subject_id TEXT)");
    await client.query("SET search_path TO pg_temp");
    await client.query("INSERT INTO connector_instances VALUES ('a','owner-a'),('b','owner-b'),('c','owner-a')");
    // Two owners are two people: the person filter reads how many people the server has had.
    await client.query("INSERT INTO people VALUES ('owner-a'),('owner-b')");
    await client.query("INSERT INTO connectors VALUES ($1,$2)", ["fixture", manifest]);
    for (const [id, connection, stream, key, data, deleted] of stored) {
      // biome-ignore lint/performance/noAwaitInLoops: one connection owns the temporary tables.
      await client.query("INSERT INTO records VALUES ($1,$2,$3,$4,$5,$6)", [id, connection, stream, key, JSON.stringify(data), deleted]);
    }
    const query = parentFactsQuery("postgres", owner, parentFactsJson(entries), snapshot);
    const result = await client.query(query.sql, query.params);
    assertProjection(result.rows);
  } finally {
    await client.end();
  }
});
