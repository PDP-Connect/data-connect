// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { buildPostgresExploreTimelineDeps, buildSqliteExploreTimelineDeps, NEW_SINCE_SNAPSHOT_CAP } from "../server/explore-timeline-substrate.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import Database from "./helpers/sqlite-driver.ts";

const stamp = "2026-12-07T10:00:00.000Z";

function seedOwner(connections: readonly string[]) {
  initDb(":memory:");
  const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });
  const db = getDb();
  db.prepare("INSERT INTO connectors(connector_id,manifest) VALUES(?,?)").run("source", JSON.stringify({ streams: [{ name: "plain" }] }));
  for (const id of connections) {
    db.prepare(`INSERT INTO connector_instances(connector_instance_id,owner_subject_id,connector_id,display_name,
      source_kind,source_binding_key,created_at,updated_at) VALUES(?,?,'source','Source','account',?,?,?)`)
      .run(id, person.personId, id, stamp, stamp);
  }
  // first_copied_at as a copy made today writes it: these rows declare no event time.
  const insert = db.prepare(`INSERT INTO records(connector_id,connector_instance_id,stream,record_key,record_json,emitted_at,first_copied_at)
    SELECT 'source',?,'plain',?,'{"a":1}',copied.at,copied.at FROM (SELECT ? AS at) AS copied`);
  return { person, add(connection: string, count: number, from = 0) {
    db.exec("BEGIN");
    for (let i = 0; i < count; i++) insert.run(connection, `k${from + i}`, stamp);
    db.exec("COMMIT");
  } };
}

test("the new-records count is exact up to 1,000 and reads 1,001 past it, on SQLite", async () => {
  const { person, add } = seedOwner(["owner-connection"]);
  try {
    // A request that counted before a connection had records never counts it, so each count is its own request.
    const count = (snapshotSeq = 0) => buildSqliteExploreTimelineDeps(person, true).countNewSinceSnapshot({ snapshotSeq });
    assert.equal(NEW_SINCE_SNAPSHOT_CAP, 1000);
    assert.equal(await count(), 0);
    add("owner-connection", 1);
    assert.equal(await count(), 1);
    add("owner-connection", 999, 1);
    assert.equal(await count(), 1000, "exactly 1,000 is exact");
    add("owner-connection", 1, 1000);
    assert.equal(await count(), 1001, "1,001 stands for more than 1,000");
    add("owner-connection", 49_000, 1001);
    assert.equal(await count(), 1001, "50,000 new records still read 1,001");
    assert.equal(await count(40_000), 1001, "the cap holds for a snapshot inside the range too");
  } finally {
    closeDb();
  }
});

test("the new-records count stops early: one LIMIT past the cap, read through the id range", async () => {
  const { person, add } = seedOwner(["owner-connection"]);
  const prepare = Database.prototype.prepare;
  try {
    add("owner-connection", 3);
    const sql: string[] = [];
    Database.prototype.prepare = function observed(this: InstanceType<typeof Database>, ...args: Parameters<typeof prepare>): ReturnType<typeof prepare> {
      if (typeof args[0] === "string") sql.push(args[0]);
      return prepare.apply(this, args);
    } as typeof prepare;
    for (const browse of [false, true]) {
      sql.length = 0;
      await buildSqliteExploreTimelineDeps(person, browse).countNewSinceSnapshot({ snapshotSeq: 0 });
      const count = sql.filter((query) => /COUNT\(\*\) AS cnt/.test(query));
      assert.equal(count.length, 1);
      assert.match(count[0] ?? "", /FROM \(SELECT 1 FROM records[\s\S]*\bid > \?[\s\S]*LIMIT 1001\)\s*$/, "the count wraps a LIMITed read of the id range");
      const plan = getDb().prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM records WHERE deleted = 0 AND id > ? LIMIT 1001`).all(0) as { detail: string }[];
      assert.ok(plan.some((row) => /SEARCH records USING INTEGER PRIMARY KEY \(rowid>\?\)/.test(row.detail)), JSON.stringify(plan));
    }
  } finally {
    Database.prototype.prepare = prepare;
    closeDb();
  }
});

test("a page lookup that warmed one connection does not make the count skip the other connections", async () => {
  const { person, add } = seedOwner(["connection-a", "connection-b"]);
  try {
    add("connection-a", 1);
    add("connection-b", 1);
    const countFirst = buildSqliteExploreTimelineDeps(person, true);
    assert.equal(await countFirst.countNewSinceSnapshot({ snapshotSeq: 0 }), 2);
    const lookupFirst = buildSqliteExploreTimelineDeps(person, true);
    await lookupFirst.fetchPartitionPage({ afterPosition: null, connectorId: "connection-a", stream: "plain", limit: 5, snapshotSeq: 100 });
    assert.equal(await lookupFirst.countNewSinceSnapshot({ snapshotSeq: 0 }), 2, "both connections count, not only the warmed one");
  } finally {
    closeDb();
  }
});

const POSTGRES_URL = configuredPostgresTestUrl;

test("Postgres: the count is capped, and concurrent lookups of one connection share one statement", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  initDb(":memory:");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
  const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });
  const sent: string[] = [];
  const pool = getPostgresPool();
  const originalQuery = pool.query.bind(pool);
  try {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ('source', $1::jsonb)", [JSON.stringify({ streams: [{ name: "plain" }, { name: "sibling" }] })]);
    await postgresQuery(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
       VALUES ('owner-connection', $1, 'source', 'Source', 'account', 'owner', $2, $2)`, [person.personId, stamp]);
    await postgresQuery(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, first_copied_at, primary_key_text)
       SELECT 'source', 'owner-connection', 'plain', 'k' || n, '{"a":1}'::jsonb, $1, $1, 'k' || n FROM generate_series(1, 1001) AS n`, [stamp]);
    const deps = buildPostgresExploreTimelineDeps(person, true);
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 0 }), 1001);
    // Two sibling streams of one connection read their declaration at once: one statement, not two.
    const fresh = buildPostgresExploreTimelineDeps(person, true);
    assert.ok(fresh.fetchUpcoming, "the Postgres timeline reads upcoming records");
    (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
      if (typeof args[0] === "string") sent.push(args[0]);
      return (originalQuery as (...a: unknown[]) => unknown)(...args);
    };
    const upcoming = (stream: string) => fresh.fetchUpcoming?.({
      limit: 1, nowCeiling: stamp, snapshotSeq: 1_000_000,
      partitions: [{ connectorId: "owner-connection", connectorType: "source", stream }],
    } as never);
    await Promise.all([upcoming("plain"), upcoming("sibling")]);
    assert.equal(sent.filter((query) => /JOIN connectors AS registered/i.test(query) && !/FROM records/i.test(query)).length, 1, "one declaration read for the connection");
  } finally {
    (pool as unknown as { query: unknown }).query = originalQuery;
    await postgresQuery("DELETE FROM records WHERE connector_id = 'source'");
    await postgresQuery("DELETE FROM connector_instances WHERE connector_id = 'source'");
    await postgresQuery("DELETE FROM connectors WHERE connector_id = 'source'");
    await closePostgresStorage();
    closeDb();
  }
});
