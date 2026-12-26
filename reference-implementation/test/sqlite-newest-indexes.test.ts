// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The index that gives an app the newest entries of a very long list at once, on SQLite (server/sqlite-newest-indexes.ts). */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { __setSqlitePrepareObserverForTest, closeDb, getDb, initDb } from "../server/db.ts";
import { systemScope } from "../server/person-scope.ts";
import { queryRecords } from "../server/records.ts";
import { sortInstant } from "../server/sort-instant.ts";
import { SORT_INSTANT_FUNCTION } from "../server/sqlite-functions.ts";
import {
  createNewestIndexSql,
  dropNewestIndexesOfConnection,
  findNewestIndex,
  type NewestIndexDatabase,
  settleNewestIndexes,
} from "../server/sqlite-newest-indexes.ts";
import Database from "./helpers/sqlite-driver.ts";

const CONNECTOR = "newest.connector";
const LISTS = [
  { connectorInstanceId: "cin_newest", field: "at", stream: "messages" },
  { connectorInstanceId: "cin_o'neil", field: `a"t.o'clock`, stream: `it's "a.list"` },
] as const;
const PLAIN = LISTS[0];
const db = () => getDb() as unknown as NewestIndexDatabase;

function streamOf(field: string, name: string) {
  return {
    consent_time_field: field,
    cursor_field: field,
    name,
    primary_key: ["id"],
    query: { range_filters: { size: ["gte"] } },
    schema: {
      properties: { [field]: { format: "date-time", type: ["string", "null"] }, id: { type: "string" }, size: { type: "integer" } },
      required: ["id"],
      type: "object",
    },
  };
}
const manifest = (streams = LISTS.map(({ field, stream }) => streamOf(field, stream))) => ({ connector_id: CONNECTOR, streams });

function setManifest(value: unknown): void {
  getDb().prepare("INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO UPDATE SET manifest = excluded.manifest")
    .run(CONNECTOR, JSON.stringify(value));
}

/** Records with every kind of date: written in UTC and with an offset, to the nanosecond, a day, equal, missing and wrong. */
function fill(count: number, path = ":memory:"): void {
  initDb(path);
  setManifest(manifest());
  for (const { connectorInstanceId, field, stream } of LISTS) {
    getDb().prepare(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind,
      source_binding_key, created_at, updated_at) VALUES(?, 'person', ?, 'Source', 'account', ?, '2026-01-01', '2026-01-01')`)
      .run(connectorInstanceId, CONNECTOR, connectorInstanceId);
    const insert = getDb().prepare(`INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, deleted)
      VALUES(?, ?, ?, ?, ?, '2026-01-01T00:00:00Z', ?)`);
    getDb().exec("BEGIN");
    for (let n = 0; n < count; n += 1) {
      const utc = new Date(Date.UTC(2024, 0, 1) + ((n * 7919) % 97) * 3_600_000 * 7).toISOString();
      const at = [utc, utc.replace(".000Z", "+05:30"), utc.replace("000Z", `${String(n % 1000).padStart(9, "0")}Z`), utc.slice(0, 10), null, "soon"][n % 6];
      insert.run(CONNECTOR, connectorInstanceId, stream, `k${n}`, JSON.stringify({ [field]: at, id: `k${n}`, size: n % 5 }), n % 11 === 0 ? 1 : 0);
    }
    getDb().exec("COMMIT");
  }
}

const settle = (minRecords: number, keepRecords = minRecords) =>
  settleNewestIndexes(db(), systemScope("test: long lists"), { keepRecords, log: () => undefined, minRecords });

async function allPages(list: (typeof LISTS)[number], params: Record<string, unknown>, grantStream: Record<string, unknown> = {}): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    // biome-ignore lint/performance/noAwaitInLoops: Each page starts where the one before ended.
    const page = await queryRecords(
      { connector_id: CONNECTOR, connector_instance_id: list.connectorInstanceId },
      list.stream,
      { streams: [{ name: list.stream, ...grantStream }] },
      { limit: 7, ...params, ...(cursor ? { cursor } : {}) },
      manifest() as never
    );
    keys.push(...page.data.map((record) => String((record as { id: unknown }).id)));
    cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
    assert.ok(keys.length <= 1000, "the pages come to an end");
  } while (cursor);
  return keys;
}

function observe(t: TestContext): string[] {
  const seen: string[] = [];
  __setSqlitePrepareObserverForTest((sql) => seen.push(sql));
  t.after(() => __setSqlitePrepareObserverForTest(null));
  return seen;
}

test("every page is the same with and without the index, in both directions, also with odd names", async (t) => {
  fill(200);
  t.after(closeDb);
  const seen = observe(t);
  const cases = [
    {},
    { filter: { size: { gte: "3" } } },
  ].flatMap((params) => ["asc", "desc"].map((order) => ({ ...params, order })));
  const grantsFor = (field: string) => [
    {},
    { resources: ["k1", "k4", "k5", "k8", "k13"] },
    { time_constraint: { field, since: "2024-01-05T00:00:00Z", until: "2024-01-20T00:00:00Z" } },
  ];
  const read = async () => {
    const pages: string[][] = [];
    for (const list of LISTS) for (const params of cases) for (const grant of grantsFor(list.field)) {
      // biome-ignore lint/performance/noAwaitInLoops: One list after the other.
      pages.push(await allPages(list, params, grant));
    }
    return pages;
  };
  const before = await read();
  assert.equal(before[0]?.length, 200 - 19, "every live record is on one of the pages");
  assert.equal(before[1]?.length, 5);
  assert.ok((before[2]?.length ?? 0) > 20 && (before[2]?.length ?? 0) < 150, "the grant's time range holds a part of the list");
  assert.ok(!seen.some((sql) => /INDEXED BY/u.test(sql)));

  assert.equal(settle(100).built.length, 2);
  assert.deepEqual(await read(), before);
  const used = seen.filter((sql) => /INDEXED BY idx_records_newest_/u.test(sql));
  assert.ok(used.length > 0, "the pages were read through the index");
  const first = used.find((sql) => / > ''/u.test(sql) && !/<=|>=|IN \(|pdpp_instant_key/u.test(sql)) ?? "";
  const plan = (getDb().prepare(`EXPLAIN QUERY PLAN ${first}`).all(8) as { detail: string }[]).map((step) => step.detail).join("\n");
  assert.match(plan, /USING INDEX idx_records_newest_\w+ \(<expr>>\?\)/u);
  assert.match(plan, /TEMP B-TREE FOR LAST TERM OF ORDER BY/u, "only records of one instant are sorted");
});

test("an index that cannot be used never fails a page", async (t) => {
  fill(60);
  t.after(closeDb);
  const before = await allPages(PLAIN, { order: "desc" });
  settle(20);
  const name = findNewestIndex(db(), PLAIN);
  // Another definition under the same name: SQLite answers "no query solution".
  getDb().exec(`DROP INDEX ${name}; CREATE INDEX ${name} ON records (record_key) WHERE stream = 'another'`);
  t.mock.method(console, "warn", () => undefined);
  assert.deepEqual(await allPages(PLAIN, { order: "desc" }), before);
});

test("only a long list has an index; it goes when the list is short, its field changes or its connection is deleted", (t) => {
  fill(110);
  t.after(closeDb);
  assert.deepEqual(settle(101), { built: [], dropped: [] }, "100 live records are not enough");
  assert.equal(settle(100).built.length, 2);
  assert.deepEqual(settle(100), { built: [], dropped: [] }, "a second start has nothing to do");
  assert.deepEqual(settle(500, 50), { built: [], dropped: [] }, "a list between the two lines keeps it");
  assert.equal(settle(500, 200).dropped.length, 2);

  settle(100);
  const streams = LISTS.map(({ field, stream }) => streamOf(field, stream));
  setManifest(manifest([{ ...streamOf("sent", "messages") }, streams[1] as (typeof streams)[number]]));
  const changed = settle(100);
  assert.equal(changed.built.length, 1);
  assert.equal(changed.dropped.length, 1);
  assert.equal(findNewestIndex(db(), PLAIN), null);

  dropNewestIndexesOfConnection(db(), LISTS[1].connectorInstanceId);
  assert.equal(findNewestIndex(db(), LISTS[1]), null);
  assert.ok(findNewestIndex(db(), { ...PLAIN, field: "sent" }), "another connection keeps its own");
});

test("a list with a damaged record gets no index, and the lists after it still get theirs", (t) => {
  fill(40);
  t.after(closeDb);
  getDb().prepare("UPDATE records SET record_json = '{' WHERE connector_instance_id = ? AND record_key = 'k1'").run(PLAIN.connectorInstanceId);
  const messages: string[] = [];
  const outcome = settleNewestIndexes(db(), systemScope("test: long lists"), { keepRecords: 10, log: (message) => messages.push(message), minRecords: 10 });
  assert.equal(findNewestIndex(db(), PLAIN), null);
  assert.deepEqual(outcome.built, [findNewestIndex(db(), LISTS[1])]);
  assert.equal(messages.filter((message) => message.includes("could not build")).length, 1);
});

test("a database with such an index can get its key later, and stays writable", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "newest-index-"));
  t.after(() => {
    closeDb();
    rmSync(directory, { force: true, recursive: true });
  });
  const path = join(directory, "records.sqlite");
  fill(40, path);
  settle(10);
  closeDb();
  initDb(path, { encryptionKey: "5e".repeat(32) });
  assert.ok(findNewestIndex(db(), PLAIN));
  getDb().prepare("UPDATE records SET record_json = json_set(record_json, '$.at', '2030-01-01T00:00:00Z') WHERE connector_instance_id = ? AND record_key = 'k1'")
    .run(PLAIN.connectorInstanceId);
  assert.deepEqual(getDb().prepare("PRAGMA integrity_check").all(), [{ integrity_check: "ok" }]);
});

test("a connection that does not know the function cannot write, so every opener registers it", () => {
  const raw = new Database(":memory:");
  raw.exec("CREATE TABLE records(connector_instance_id TEXT, stream TEXT, record_json TEXT, deleted INTEGER)");
  try {
    assert.throws(() => raw.exec(createNewestIndexSql(PLAIN)), /no such function: pdpp_sort_instant/u);
  } finally {
    raw.close();
  }
});

/**
 * These results are stored in people's files. If this test goes red, do not change the expected values: give the new
 * rules a new SORT_INSTANT_FUNCTION name, so that new indexes are built and an older version cannot write into them.
 */
test("the sort position of a date never changes under its present name", () => {
  assert.equal(SORT_INSTANT_FUNCTION, "pdpp_sort_instant");
  const stored: [unknown, string | undefined][] = [
    ["1970-01-01", "100000000000000000000"],
    ["1970-01-01T00:00:00Z", "100000000000000000000"],
    ["1970-01-01T01:00:00.5+01:00", "100000000000500000000"],
    ["1969-12-31T23:59:59.123456789123z", "099999999999123456789"],
    ["2024-02-29T23:59:60Z", "101709251200000000000"],
    ["0001-01-01", "037864403200000000000"],
    ["2023-02-29", undefined],
    ["2024-01-01 00:00:00", undefined],
    ["2024-01-01T00:00:00", undefined],
    ["", undefined],
    [1_700_000_000, undefined],
    [null, undefined],
  ];
  assert.deepEqual(stored.map(([value]) => [value, sortInstant(value)]), stored);
});
