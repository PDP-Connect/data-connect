// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { executeExploreTimeline, type ExploreTimelineDependencies } from "../operations/rs-explore-timeline/index.ts";
import { BROWSE_TEXT_INTERNAL } from "../server/browse-content.ts";
import { queryRecords } from "../server/records.ts";
import { executeExploreRecordBuckets } from "../operations/rs-explore-record-buckets/index.ts";
import { bucketStartMsInZone, orderedBucketStarts } from "../operations/rs-explore-record-buckets/zone.ts";
import { buildPostgresExploreRecordBucketsDeps, buildPostgresExploreTimelineDeps, buildSqliteExploreRecordBucketsDeps, buildSqliteExploreTimelineDeps } from "../server/explore-timeline-substrate.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import Database from "./helpers/sqlite-driver.ts";

const sessionStreams = [
  { name: "sessions", primary_key: ["id"], schema: { properties: { id: { type: "string" }, title: { x_pdpp_role: "primary-title" } } } },
  { name: "items", primary_key: ["id"], schema: { properties: { id: { type: "string" }, text: { x_pdpp_role: "primary-title" }, session_id: { type: "string" } } },
    relationships: [{ name: "session", stream: "sessions", cardinality: "has_one", foreign_key: "session_id" }] },
];
const sessionRows = [
  ["sessions", "untitled", { id: "untitled", title: null }],
  ["sessions", "empty", { id: "empty", title: null }],
  ["items", "message", { id: "message", session_id: "untitled", text: "A message" }],
  ["items", "another", { id: "another", text: "Another" }],
  ["items", "deleted", { id: "deleted", text: "Removed" }],
  ["items", "blank", { id: "blank", session_id: "untitled", text: "  " }],
] as const;

async function assertChildDeclaredBrowsing(deps: ExploreTimelineDependencies) {
  await deps.listPartitions({});
  const anchor = await deps.fetchSnapshotAnchor();
  assert.ok(anchor);
  const rows = await deps.fetchPartitionPage({
    afterPosition: null, connectorId: "owner-connection", limit: 3, snapshotSeq: anchor.snapshotSeq, stream: "sessions",
  });
  assert.deepEqual(rows.rows.map(({ recordKey }) => recordKey).sort(), ["empty", "untitled"]);
  assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 0, streams: ["sessions"] }), 2);
  const page = { afterPosition: null, connectorId: "owner-connection", limit: 2, snapshotSeq: anchor.snapshotSeq, stream: "items" };
  const visible = await deps.fetchPartitionPage(page);
  assert.deepEqual(visible.rows.map(row => row.recordKey), ["message", "another"], "ties in key order, excluding blank and deleted records");
  assert.deepEqual(visible, await deps.fetchPartitionPage({ ...page, recordKeys: ["another", "message"] }));
  // Compare the page and its cursor with the former full buffer per stream.
  // Keep the real database reads and the same pinned time in both walks.
  const fixed = { ...deps, now: () => "2026-12-10T00:00:00.000Z" };
  delete fixed.saveCursorBlob;
  const input = { limit: 2, streams: ["items", "sessions"] };
  const previous = await executeExploreTimeline(input, {
    ...fixed, fetchPartitionPage: args => deps.fetchPartitionPage({ ...args, limit: 10 }),
  });
  const sizes: number[] = [];
  const current = await executeExploreTimeline(input, {
    ...fixed, fetchPartitionPage: args => {
      if (!args.afterPosition) sizes.push(args.limit);
      return deps.fetchPartitionPage(args);
    },
  });
  assert.deepEqual(current, previous);
  assert.deepEqual(sizes, [1, 1], "seed both streams without fetching a page of each");
  assert.ok(current.next_cursor);
  const next = await executeExploreTimeline({ ...input, cursor: current.next_cursor }, fixed);
  assert.deepEqual([...current.data, ...next.data].map(row => row.record_key), ["untitled", "message", "empty", "another"]);
  const wordCandidates = await deps.fetchPartitionPage({
    afterPosition: null, connectorId: "owner-connection", limit: 3, snapshotSeq: anchor.snapshotSeq, stream: "items",
    recordKeys: ["blank", "message"],
  });
  assert.deepEqual(wordCandidates.rows.map(({ recordKey }) => recordKey), ["message"]);

  const list = await queryRecords(
    { connector_id: "source", connector_instance_id: "owner-connection" },
    "sessions",
    { streams: [{ name: "sessions", fields: ["id", "title"] }] },
    { count: "exact", [BROWSE_TEXT_INTERNAL]: true },
    { streams: sessionStreams },
  );
  assert.deepEqual(list.data.map(({ id }) => id).sort(), ["empty", "untitled"]);
  assert.deepEqual(list.meta?.count, { kind: "exact", value: 2 });
}

test("browse badge batches declarations and counts once across many partitions", async () => {
  initDb(":memory:");
  const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });
  const stamp = "2026-12-07T10:00:00.000Z";
  const prepare = Database.prototype.prepare;
  try {
    const makeManifest = (streams: unknown[]) => JSON.stringify({ streams });
    const amount = { schema: { properties: { total: { x_pdpp_role: "amount" } } } };
    const streams = [
      ...Array.from({ length: 96 }, (_, i) => ({ name: `bucket_${i}`, ...amount })),
      { name: "part", display: { feed_role: "part" }, ...amount },
      { name: "undeclared" },
    ];
    const db = getDb();
    db.prepare("INSERT INTO connectors(connector_id,manifest) VALUES(?,?)").run("source", makeManifest(streams));
    db.prepare(`INSERT INTO connector_instances(connector_instance_id,owner_subject_id,connector_id,display_name,
      source_kind,source_binding_key,created_at,updated_at) VALUES(?,?,'source','Source','account',?,?,?)`)
      .run("owner-connection", person.personId, "owner", stamp, stamp);
    db.prepare(`INSERT INTO connector_instances(connector_instance_id,owner_subject_id,connector_id,display_name,
      source_kind,source_binding_key,created_at,updated_at) VALUES(?,?,'source','Source','account',?,?,?)`)
      .run("other-connection", "unrelated-person", "other", stamp, stamp);
    // first_copied_at as a copy made today writes it: these rows declare no event time.
    const insert = db.prepare(`INSERT INTO records(connector_id,connector_instance_id,stream,record_key,record_json,emitted_at,first_copied_at)
      SELECT 'source',?,?,?,?,copied.at,copied.at FROM (SELECT ? AS at) AS copied`);
    for (const stream of streams) {
      insert.run("owner-connection", stream.name, "valid", '{"total":0}', stamp);
      insert.run("owner-connection", stream.name, "blank", '{"total":null}', stamp);
    }
    insert.run("other-connection", "bucket_0", "other-person", '{"total":7}', stamp);
    const deps = buildSqliteExploreTimelineDeps(person, true);
    const sql: string[] = [];
    Database.prototype.prepare = function observed(
      this: InstanceType<typeof Database>,
      ...args: Parameters<typeof prepare>
    ): ReturnType<typeof prepare> {
      if (typeof args[0] === "string") sql.push(args[0]);
      return prepare.apply(this, args);
    } as typeof prepare;
    // Listing the partitions returns each connection's declaration in the same statement; the count adds none.
    const partitions = await deps.listPartitions({});
    assert.equal(partitions.length, 98, "the manifest rows do not appear as partitions");
    assert.equal(sql.length, 1, "listing partitions is one statement, as without browse");
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 0 }), 98,
      "96 amounts, 2 undeclared rows, no structural parts or unrelated person");
    assert.equal(sql.filter((query) => /SELECT COUNT\(\*\) AS cnt/.test(query)).length, 1, "one count, not one per partition");
    assert.equal(sql.filter((query) => /WITH recent AS/.test(query)).length, 0, "no declaration batch before the count");
    assert.equal(sql.length, 2, "a request is the listing plus the count");
    const count = sql[1] ?? "";
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${count}`).all(...Array.from(count.matchAll(/\?/gu), () => "[]")) as { detail: string }[])
      .map((step) => step.detail);
    sql.length = 2;
    assert.ok(plan.some((step) => /^SEARCH records USING INTEGER PRIMARY KEY \(rowid>\?\)$/u.test(step)),
      `the count reads only what is newer than the snapshot:\n${plan.join("\n")}`);
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 0, streams: ["part"] }), 1,
      "selecting the part stream explicitly keeps its nonblank record");
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 9999 }), 0);
    // A connection whose first record arrives after the listing is in neither the pages nor the count.
    db.prepare(`INSERT INTO connector_instances(connector_instance_id,owner_subject_id,connector_id,display_name,
      source_kind,source_binding_key,created_at,updated_at) VALUES('late-connection',?,'source','Source','account','late',?,?)`)
      .run(person.personId, stamp, stamp);
    insert.run("late-connection", "bucket_0", "first", '{"total":null}', stamp);
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 0 }), 98, "the late connection's blank first record is not counted");
    // Without a listing the count falls back to one declaration batch.
    const unlisted = buildSqliteExploreTimelineDeps(person, true);
    sql.length = 0;
    await unlisted.countNewSinceSnapshot({ snapshotSeq: 0 });
    assert.equal(sql.filter((query) => /WITH recent AS/.test(query)).length, 1);

    db.prepare("UPDATE connectors SET manifest = ? WHERE connector_id = 'source'")
      .run(makeManifest([...streams, ...sessionStreams]));
    for (const [stream, key, data] of sessionRows) insert.run("owner-connection", stream, key, JSON.stringify(data), stamp);
    db.prepare("UPDATE records SET deleted = 1 WHERE record_key = 'deleted'").run();
    await assertChildDeclaredBrowsing(buildSqliteExploreTimelineDeps(person, true));
  } finally {
    Database.prototype.prepare = prepare;
    closeDb();
  }
});

const POSTGRES_URL = configuredPostgresTestUrl;

test("Postgres: listing partitions returns the declarations in one statement and the count ignores a connection listed later", { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  initDb(":memory:");
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL as string });
  const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });
  const stamp = "2026-12-07T10:00:00.000Z";
  const amount = { schema: { properties: { total: { x_pdpp_role: "amount" } } } };
  const manifest = JSON.stringify({ streams: [{ name: "bucket", ...amount }, { name: "undeclared" }] });
  const sent: string[] = [];
  const pool = getPostgresPool();
  const originalQuery = pool.query.bind(pool);
  try {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ('source', $1::jsonb)", [manifest]);
    const instance = (id: string, binding: string) => postgresQuery(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
       VALUES ($1, $2, 'source', 'Source', 'account', $3, $4, $4)`, [id, person.personId, binding, stamp]);
    const record = (id: string, stream: string, key: string, data: string) => postgresQuery(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, first_copied_at, primary_key_text)
       VALUES ('source', $1, $2, $3, $4::jsonb, $5, $5, $3)`, [id, stream, key, data, stamp]);
    await instance("owner-connection", "owner");
    await record("owner-connection", "bucket", "valid", '{"total":0}');
    await record("owner-connection", "bucket", "blank", '{"total":null}');
    await record("owner-connection", "undeclared", "any", "{}");
    const deps = buildPostgresExploreTimelineDeps(person, true);
    (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
      if (typeof args[0] === "string") sent.push(args[0]);
      return (originalQuery as (...a: unknown[]) => unknown)(...args);
    };
    const partitions = await deps.listPartitions({});
    assert.deepEqual(partitions.map((p) => p.stream).sort(), ["bucket", "undeclared"], "the manifest rows are not partitions");
    assert.equal(sent.length, 1, "one statement lists partitions and returns the declarations");
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 0 }), 2, "the zero amount and the undeclared record; the blank one is hidden");
    assert.equal(sent.length, 2, "listing plus one count");
    assert.ok(!sent.some((query) => /WITH recent AS/.test(query)));
    const chart = buildPostgresExploreRecordBucketsDeps(person);
    const request = { streams: ["bucket"], timeZone: "America/Chicago", granularity: "day", until: "2026-12-08" };
    const bars = await executeExploreRecordBuckets(request, chart);
    assert.equal(bars.extent.count, 2);
    const sql = sent.find(text => text.includes("AS semantic_ts"));
    assert.ok(sql);
    assert.doesNotMatch(sql, /pg_input_is_valid| ~ /, "ordinary instants need only one timestamp cast");
    // A damaged time in the same scope must not hide the other bars.
    await postgresQuery("UPDATE records SET first_copied_at = '2026-badZ', emitted_at = '2026-badZ' WHERE connector_instance_id = 'owner-connection' AND record_key = 'blank'");
    const damaged = await executeExploreRecordBuckets({ ...request, until: "2027-01-01" }, chart);
    assert.equal(damaged.extent.count, 2);
    assert.deepEqual(damaged.buckets.map(bar => bar.count), [1]);
    // The same holds for a zone name PostgreSQL does not know; it reports that as another kind of error.
    await postgresQuery("UPDATE records SET first_copied_at = '2026-03-08 12:00:00 GMT-0500x', emitted_at = '2026-03-08 12:00:00 GMT-0500x' WHERE connector_instance_id = 'owner-connection' AND record_key = 'blank'");
    const unknownZone = await executeExploreRecordBuckets({ ...request, until: "2027-01-01" }, chart);
    assert.deepEqual(unknownZone.buckets.map(bar => bar.count), [1]);
    await postgresQuery("UPDATE records SET first_copied_at = '2026-03-08 12:00:00 GMT-0500', emitted_at = '2026-03-08 12:00:00 GMT-0500' WHERE connector_instance_id = 'owner-connection' AND record_key = 'blank'");
    const oddZone = await executeExploreRecordBuckets({ ...request, until: "2027-01-01" }, chart);
    assert.ok(oddZone.buckets.length >= 1);
    await instance("late-connection", "late");
    await record("late-connection", "bucket", "first", '{"total":null}');
    assert.equal(await deps.countNewSinceSnapshot({ snapshotSeq: 0 }), 2, "a connection first seen after the listing is not counted");
    await postgresQuery("UPDATE connectors SET manifest = $1::jsonb WHERE connector_id = 'source'",
      [JSON.stringify({ streams: [...JSON.parse(manifest).streams, ...sessionStreams] })]);
    for (const [stream, key, data] of sessionRows) await record("owner-connection", stream, key, JSON.stringify(data));
    await postgresQuery("UPDATE records SET deleted = TRUE WHERE record_key = 'deleted'");
    await assertChildDeclaredBrowsing(buildPostgresExploreTimelineDeps(person, true));
  } finally {
    (pool as unknown as { query: unknown }).query = originalQuery;
    await postgresQuery("DELETE FROM records WHERE connector_id = 'source'");
    await postgresQuery("DELETE FROM connector_instances WHERE connector_id = 'source'");
    await postgresQuery("DELETE FROM connectors WHERE connector_id = 'source'");
    await closePostgresStorage();
    closeDb();
  }
});

test("SQLite groups minutes before asking for zone boundaries and respects owner and kind visibility", async () => {
  initDb(":memory:");
  try {
    const db = getDb();
    const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });
    const chart = buildSqliteExploreRecordBucketsDeps(person);
    const scope = {
      connectionIds: ["local", "other"], streams: ["visible", "removed"],
      timeZone: "America/Chicago", since: "2026-03-07", until: "2026-03-09", granularity: "day",
    };
    // Register the database functions, then count calls through the real query.
    await executeExploreRecordBuckets(scope, chart);
    let calls = 0;
    let calculations = 0;
    const bucket = orderedBucketStarts((ms, unit, zone) => {
      calculations += 1;
      return bucketStartMsInZone(ms, unit, zone);
    });
    db.function("pdpp_zone_bucket", { deterministic: true }, (ms, unit, zone) => {
      calls += 1;
      assert.equal(unit, "day");
      assert.equal(zone, scope.timeZone);
      return bucket(Number(ms), "day", scope.timeZone);
    });
    db.prepare("INSERT INTO connectors(connector_id,manifest) VALUES('source',?)")
      .run(JSON.stringify({ streams: [{ name: "visible" }] }));
    const start = "2026-03-07T06:00:00.000Z";
    const connect = db.prepare(`INSERT INTO connector_instances(connector_instance_id,owner_subject_id,connector_id,
      display_name,source_kind,source_binding_key,created_at,updated_at) VALUES(?,?,'source','Source','local_device',?,?,?)`);
    connect.run("local", person.personId, "one", start, start);
    connect.run("other", "another-person", "two", start, start);
    // A row each minute across two ordinary days and the short day, plus two that must stay hidden.
    db.prepare(`WITH RECURSIVE minutes(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM minutes WHERE i+1 < 71*60),
      times AS (SELECT i, strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || i || ' minutes') AS at FROM minutes)
      INSERT INTO records(connector_id,connector_instance_id,stream,record_key,record_json,emitted_at,first_copied_at)
      SELECT 'source','local','visible',i,'{}',at,at FROM times
      UNION ALL SELECT 'source','local','removed','hidden','{}',?,?
      UNION ALL SELECT 'source','other','visible','private','{}',?,?`).run(start, start, start, start, start);
    const result = await executeExploreRecordBuckets(scope, chart);
    assert.deepEqual(result.buckets.map(bar => bar.count), [1440, 1380, 1440]);
    assert.ok(calls <= 2 * 71 * 4, `expected at most two lookups per quarter hour, saw ${calls}`);
    assert.equal(calculations, 3);
  } finally {
    closeDb();
  }
});
