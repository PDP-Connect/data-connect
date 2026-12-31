// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Database } from "./helpers/sqlite-driver.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { personScopeFromOwnerSession, systemScope } from "../server/person-scope.ts";
import { test } from "node:test";
import pg from "pg";
import type { RelationKeyIndexSession } from "../server/postgres-relation-key-indexes.ts";
import { projectTimelineChildLines } from "../server/explore-child-lines.ts";
import { jsonPathForTopLevelField } from "../server/record-filters.ts";
import {
  postgresChildKeyIndexDdl,
  postgresChildKeyReady,
  scopedChildKeyRowsSql,
} from "../server/records-child-key-index.ts";

const owner = personScopeFromOwnerSession({}, "owner");

function declaredChild(connector: string, name: string) {
  const manifest = JSON.parse(readFileSync(new URL(
    `./fixtures/shipped-manifests/connectors/${connector}/manifest.json`,
    import.meta.url,
  ), "utf8")) as {
    streams: Array<{
      name: string;
      relationships?: Array<{ stream: string; cardinality: string }>;
      schema: { properties: Record<string, { x_pdpp_role?: string }> };
    }>;
  };
  const parent = manifest.streams.find((stream) => stream.name === "messages");
  const child = manifest.streams.find((stream) => stream.name === name);
  assert.ok(child);
  assert.ok(parent?.relationships?.some((rel) => rel.stream === name && rel.cardinality === "has_many"));
  const title = Object.entries(child.schema.properties).find(([, spec]) => spec.x_pdpp_role === "primary-title")?.[0];
  assert.ok(title);
  return { stream: name, title };
}

test("bounded binary range reads only the same parent, child stream and connection", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE connector_instances (connector_instance_id TEXT, owner_subject_id TEXT);
      INSERT INTO connector_instances VALUES ('slack', 'owner'), ('gmail', 'owner'), ('other', 'other-owner');
      CREATE TABLE records (connector_instance_id TEXT, stream TEXT, record_key TEXT, record_json TEXT,
        id INTEGER DEFAULT 1, deleted INTEGER DEFAULT 0);`);
    const insert = db.prepare("INSERT INTO records (connector_instance_id, stream, record_key, record_json) VALUES (?, ?, ?, ?)");
    const find = db.prepare<[string, string, string, string, number, string, string, string], { record_key: string }>(
      scopedChildKeyRowsSql("sqlite", owner),
    );
    for (const [connector, stream] of [["slack", "reactions"], ["gmail", "attachments"]] as const) {
      const child = declaredChild(connector, stream);
      for (let n = 0; n < 8; n++) {
        insert.run(connector, child.stream, `parent:${n}`, JSON.stringify({ [child.title]: `body ${n}`, message_id: "parent" }));
      }
      insert.run(connector, child.stream, "parent;0", "{}");
      insert.run(connector, child.stream, "parent0:0", "{}");
      insert.run("other", child.stream, "parent:0", "{}");
      insert.run(connector, "messages", "parent:0", "{}");
      const keys = find.all(connector, child.stream, "parent", "parent", 1, "$.message_id", "parent", owner.personId).map((row) => row.record_key);
      assert.deepEqual(keys, ["parent:0", "parent:1", "parent:2", "parent:3"]);
    }
  } finally {
    db.close();
  }
});

test("Postgres child-key readiness checks only the index catalog", async () => {
  let catalogCalls = 0;
  const query = async (sql: string) => {
    assert.match(sql, /pg_catalog\.pg_index/);
    catalogCalls++;
    return { rows: [], rowCount: 0 };
  };
  assert.equal(await postgresChildKeyReady({ query }), false);
  assert.equal(catalogCalls, 1);
});

const postgresPlanTest = "Postgres planner uses the child-key index and both range bounds";
if (!configuredPostgresTestUrl) {
  test(`${postgresPlanTest} (skipped: PDPP_TEST_POSTGRES_URL unset)`, { skip: true }, () => {});
} else test(postgresPlanTest, async () => {
  const client = new pg.Client({ connectionString: configuredPostgresTestUrl });
  await client.connect();
  try {
    await client.query(`CREATE TEMP TABLE connector_instances (
      connector_instance_id TEXT PRIMARY KEY, owner_subject_id TEXT NOT NULL
    );
    INSERT INTO connector_instances VALUES ('one', 'owner'), ('other', 'other-owner');
    CREATE TEMP TABLE records (
      id BIGINT NOT NULL, deleted BOOLEAN NOT NULL,
      connector_instance_id TEXT NOT NULL, stream TEXT NOT NULL, record_key TEXT NOT NULL, record_json JSONB NOT NULL
    )`);
    const child = declaredChild("gmail", "attachments");
    await client.query(
      `INSERT INTO records SELECT n, false, 'one', $1, 'noise:' || n, '{}'::jsonb FROM generate_series(1, 40000) n`,
      [child.stream],
    );
    await client.query(
      `INSERT INTO records VALUES
        (40001, false, 'one', $1, 'parent:1', $2),
        (40002, false, 'other', $1, 'parent:2', $2),
        (40003, true, 'one', $1, 'parent:3', $2),
        (40004, false, 'one', $1, 'parent:4', $2)`,
      [child.stream, JSON.stringify({ [child.title]: "attached.txt", message_id: "parent" })],
    );
    assert.equal(await postgresChildKeyReady(client as unknown as RelationKeyIndexSession), false);
    await client.query(postgresChildKeyIndexDdl(systemScope("building the temporary test child-key index")).replace(" CONCURRENTLY IF NOT EXISTS", ""));
    await client.query("ANALYZE records");
    assert.equal(await postgresChildKeyReady(client as unknown as RelationKeyIndexSession), true);
    const query = scopedChildKeyRowsSql("postgres", owner);
    const args = ["one", child.stream, "parent", 40003, "message_id", "owner"];
    const run = await client.query(`EXPLAIN (COSTS OFF) ${query}`, args);
    const plan = run.rows.map((row) => row["QUERY PLAN"]).join("\n");
    assert.match(plan, /(?:Bitmap Index Scan on|Index Scan using|Index Only Scan using) records_child_key_idx/);
    assert.match(plan, /Index Cond:.*connector_instance_id.*stream.*record_key.*>=.*record_key.*</);
    assert.doesNotMatch(plan, /Seq Scan on records/);
    assert.deepEqual((await client.query(query, args)).rows.map((r) => r.record_key), ["parent:1"]);
  } finally {
    await client.end();
  }
});

test("owner child line uses the declared edge, owner and snapshot; title is not repeated", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE connector_instances (connector_instance_id TEXT, owner_subject_id TEXT);
      INSERT INTO connector_instances VALUES ('gmail', 'owner'), ('foreign', 'other');
      CREATE TABLE records (id INTEGER, deleted INTEGER, connector_instance_id TEXT, stream TEXT, record_key TEXT, record_json TEXT);`);
    const insert = db.prepare("INSERT INTO records VALUES (?, ?, ?, 'attachments', ?, ?)");
    for (const [id, deleted, instance, key, message, name] of [
      [1, 0, "gmail", "parent:1", "another", "wrong edge"],
      [2, 1, "gmail", "parent:2", "parent", "deleted"],
      [9, 0, "gmail", "parent:3", "parent", "after snapshot"],
      [3, 0, "gmail", "parent:4", "parent", "Parent title"],
      [4, 0, "gmail", "parent:5", "parent", "attachment.txt"],
      [1, 0, "foreign", "parent:0", "parent", "another person"],
    ] as const) insert.run(id, deleted, instance, key, JSON.stringify({ message_id: message, filename: name }));
    const read = db.prepare(scopedChildKeyRowsSql("sqlite", owner));
    const manifest = JSON.parse(readFileSync(new URL(
      "./fixtures/shipped-manifests/connectors/gmail/manifest.json", import.meta.url,
    ), "utf8"));
    const parent = (instance: string) => ({
      connector_id: "gmail", connector_instance_id: instance, stream: "messages",
      semantic_time: "2026-01-01", emitted_at: "2026-01-01", record_key: "parent",
      data: { subject: "Parent title" }, object: "timeline_record" as const,
    });
    const [own, other] = await projectTimelineChildLines(
      [parent("gmail"), parent("foreign")],
      async () => manifest,
      async (entry, child) => read.all(
        entry.connector_instance_id, child.stream, entry.record_key, entry.record_key, 4,
        jsonPathForTopLevelField(child.foreignKey), entry.record_key, "owner",
      ) as Array<{ record_key: string; record_json: string }>,
    );
    assert.equal(own?.child_line, "attachment.txt");
    assert.equal(other?.child_line, undefined);

    const reverse = {
      streams: manifest.streams.map((stream: { name: string; relationships?: unknown[] }) => {
        if (stream.name === "messages") return { ...stream, relationships: [] };
        if (stream.name !== "attachments") return stream;
        return { ...stream, relationships: [{ name: "parent", stream: "messages", cardinality: "has_one", foreign_key: "message_id" }] };
      }),
    };
    const [reverseOwn, reverseOther] = await projectTimelineChildLines(
      [{ ...parent("gmail"), data: {} }, { ...parent("foreign"), data: {} }],
      async () => reverse,
      async (entry, child) => read.all(
        entry.connector_instance_id, child.stream, entry.record_key, entry.record_key, 4,
        jsonPathForTopLevelField(child.foreignKey), entry.record_key, "owner",
      ) as Array<{ record_key: string; record_json: string }>,
    );
    assert.equal(reverseOwn?.child_line, "Parent title");
    assert.equal(reverseOther?.child_line, undefined);
  } finally {
    db.close();
  }
});
