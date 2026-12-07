// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parentFactsJson, parentFactsQuery, projectParentFacts } from "../server/explore-parent-facts.ts";
import { personScopeFromOwnerSession, postgresPersonConnectionFilter, sqlitePersonConnectionFilter } from "../server/person-scope.ts";

const owner = personScopeFromOwnerSession({ ownerSession: { sub: "owner-a" } }, null);
const snapshot = 20;
const relation = (foreign_key: string) => ({ cardinality: "has_one", stream: "topics", foreign_key });
const manifest = JSON.stringify({ streams: [
  { name: "topics", schema: { properties: { caption: { x_pdpp_role: "primary-title" } } } },
  { name: "remarks", relationships: [relation("topic_ref"), relation("also_ref")] },
  { name: "comments", relationships: [relation("owner_topic")] },
  { name: "messages" },
] });
const inputs = [
  ["a", "remarks", "r", { topic_ref: "t", also_ref: "t" }],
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
  const facts = { record_key: "t", stream: "topics", title: "Owned topic", child_count: 2 };
  assert.deepEqual(projectParentFacts(entries, rows), [
    { ...entries[0], parent_facts: facts },
    { ...entries[1], parent_facts: facts },
    ...entries.slice(2),
  ]);
}

test("the PostgreSQL projection binds entries, snapshot and owner in that order", () => {
  const filter = postgresPersonConnectionFilter(owner, 3, "p.connector_instance_id");
  assert.deepEqual([...new Set(parentFactsQuery("postgres", filter.sql).match(/\$\d+/gu))], ["$1", "$2", "$3"]);
});

test("SQLite counts distinct children across declared relationships without mixing connections", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE connectors (connector_id TEXT, manifest TEXT); CREATE TABLE records (id INTEGER, connector_instance_id TEXT, stream TEXT, record_key TEXT, record_json TEXT, deleted INTEGER); CREATE TABLE connector_instances (connector_instance_id TEXT, owner_subject_id TEXT)");
    db.exec("INSERT INTO connector_instances VALUES ('a','owner-a'),('b','owner-b'),('c','owner-a')");
    db.prepare("INSERT INTO connectors VALUES (?,?)").run("fixture", manifest);
    const insert = db.prepare("INSERT INTO records VALUES (?,?,?,?,?,?)");
    for (const [id, connection, stream, key, data, deleted] of stored) {
      insert.run(id, connection, stream, key, JSON.stringify(data), Number(deleted));
    }
    const filter = sqlitePersonConnectionFilter(owner, "p.connector_instance_id");
    assertProjection(db.prepare(parentFactsQuery("sqlite", filter.sql)).all(parentFactsJson(entries), snapshot, ...filter.binds));
  } finally {
    db.close();
  }
});

const testUrl = process.env.PDPP_TEST_POSTGRES_URL
  ? (await import("./helpers/postgres-test-urls.ts")).configuredPostgresTestUrl
  : undefined;
test("PostgreSQL honors the snapshot and isolates owners and connections while counting all children", {
  skip: testUrl ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
}, async () => {
  assert.ok(testUrl);
  const { Client } = await import("pg");
  const client = new Client({ connectionString: testUrl });
  await client.connect();
  try {
    await client.query("CREATE TEMP TABLE connectors (connector_id TEXT, manifest JSONB); CREATE TEMP TABLE records (id BIGINT, connector_instance_id TEXT, stream TEXT, record_key TEXT, record_json JSONB, deleted BOOLEAN); CREATE TEMP TABLE connector_instances (connector_instance_id TEXT, owner_subject_id TEXT)");
    await client.query("SET search_path TO pg_temp");
    await client.query("INSERT INTO connector_instances VALUES ('a','owner-a'),('b','owner-b'),('c','owner-a')");
    await client.query("INSERT INTO connectors VALUES ($1,$2)", ["fixture", manifest]);
    for (const [id, connection, stream, key, data, deleted] of stored) {
      // biome-ignore lint/performance/noAwaitInLoops: one connection owns the temporary tables.
      await client.query("INSERT INTO records VALUES ($1,$2,$3,$4,$5,$6)", [id, connection, stream, key, JSON.stringify(data), deleted]);
    }
    const filter = postgresPersonConnectionFilter(owner, 3, "p.connector_instance_id");
    const result = await client.query(parentFactsQuery("postgres", filter.sql), [parentFactsJson(entries), snapshot, filter.param]);
    assertProjection(result.rows);
  } finally {
    await client.end();
  }
});
