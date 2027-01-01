// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reads of a whole stream work in short turns: other requests get in between, saves too, an app that leaves ends its
 * read, and the answer is the one a read without turns gives. Each test ends a turn after every row, so that every
 * row is at a border. On PostgreSQL the streams also end at, before and after the border of a page. The records of a
 * filtered list are compared with the list without the filter.
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import test, { type TestContext } from "node:test";
import { Client } from "pg";
import { markResourceAppRead, withResourceRequest } from "../server/app-read-scope.ts";
import { __setSqlitePrepareObserverForTest, closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { __setReadTurnMsForTest } from "../server/read-turns.ts";
import { systemScope } from "../server/person-scope.ts";
import { aggregateRecords, queryRecords } from "../server/records.ts";
import { type NewestIndexDatabase, settleNewestIndexes } from "../server/sqlite-newest-indexes.ts";
import { CLIENT_A, CLIENT_TOKEN, INTERNAL_A, makeFixture } from "./helpers/pairwise-rs-read-fixture.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CONNECTOR = "turns.connector";
const INSTANCE = "cin_turns";
const TARGET = { connector_id: CONNECTOR, connector_instance_id: INSTANCE };
const PAGE = 500;

interface Entry {
  amount: number | null;
  id: string;
  kind: string;
}

const MANIFEST = {
  connector_id: CONNECTOR,
  streams: [{
    name: "entries",
    primary_key: ["id"],
    query: {
      aggregations: { count: true, count_distinct: ["kind"], group_by: ["kind"], max: ["amount"], min: ["amount"], sum: ["amount"] },
      range_filters: { amount: ["gte", "lt"] },
    },
    schema: {
      properties: { amount: { type: ["integer", "null"] }, id: { type: "string" }, kind: { type: "string" } },
      required: ["id"],
      type: "object",
    },
  }],
};
const GRANT = { streams: [{ name: "entries" }] };

const count = (params: Record<string, unknown> = {}) =>
  aggregateRecords(TARGET, "entries", GRANT, { metric: "count", ...params }, MANIFEST as never);

/** Every seventh record is deleted, and the last one of a page too. */
function entries(records: number): (Entry & { deleted: boolean })[] {
  return Array.from({ length: records }, (_, n) => ({
    amount: n % 5 === 0 ? null : n % 13,
    deleted: n % 7 === 3 || n % PAGE === PAGE - 1,
    id: `r${String(n).padStart(6, "0")}`,
    kind: n === records - 2 ? "rare" : `k${n % 3}`,
  }));
}

const SQLITE_INSERT = `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, deleted)
  VALUES(?, ?, 'entries', ?, ?, '2026-01-01T00:00:00Z', ?)`;

const sqlite = {
  name: "SQLite",
  async with(run: () => Promise<void>): Promise<void> {
    initDb(":memory:");
    try {
      await run();
    } finally {
      closeDb();
    }
  },
  async fill(rows: ReturnType<typeof entries>): Promise<void> {
    getDb().prepare("DELETE FROM records").run();
    const insert = getDb().prepare(SQLITE_INSERT);
    for (const { deleted, ...data } of rows) {
      insert.run(CONNECTOR, INSTANCE, data.id, JSON.stringify(data), deleted ? 1 : 0);
    }
  },
};

const postgres = {
  name: "PostgreSQL",
  async with(run: () => Promise<void>): Promise<void> {
    assert.ok(configuredPostgresTestUrl);
    await withTemporaryPostgresDatabase({
      closeConnections: closePostgresStorage,
      connectionString: configuredPostgresTestUrl,
      databaseName: `pdpp_test_read_turns_${process.pid}_${++databases}`,
    }, async (databaseUrl) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      await run();
    });
  },
  async fill(rows: ReturnType<typeof entries>): Promise<void> {
    await postgresQuery("DELETE FROM records");
    await postgresQuery(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, deleted, primary_key_text, version)
       SELECT $1, $2, 'entries', row->>'id', row - 'deleted', '2026-01-01T00:00:00Z', (row->>'deleted')::boolean, row->>'id', 1
         FROM jsonb_array_elements($3::jsonb) AS row`,
      [CONNECTOR, INSTANCE, JSON.stringify(rows)]
    );
  },
};
let databases = 0;

function turnsOf(t: TestContext, ms: number): void {
  __setReadTurnMsForTest(ms);
  t.after(() => __setReadTurnMsForTest(null));
}

/** Counts how often the server gets to other work while `read` runs, and does `once` the first time. */
async function turnsDuring<T>(read: () => Promise<T>, once: () => void = () => undefined): Promise<{ result: T; turns: number }> {
  let turns = 0;
  let done = false;
  const other = () => {
    if (done) return;
    turns += 1;
    if (turns === 1) once();
    setImmediate(other);
  };
  setImmediate(other);
  try {
    return { result: await read(), turns };
  } finally {
    done = true;
  }
}

for (const backend of [sqlite, postgres]) {
  const options = { skip: backend === postgres && !configuredPostgresTestUrl ? "PDPP_TEST_POSTGRES_URL unset" : false };

  test(`${backend.name}: counts, sums and groups are right at every border`, options, async (t) => {
    turnsOf(t, 0);
    await backend.with(async () => {
      for (const size of [0, 1, PAGE - 1, PAGE, PAGE + 1, 2 * PAGE]) {
        const rows = entries(size);
        // biome-ignore lint/performance/noAwaitInLoops: One stream after the other.
        await backend.fill(rows);
        const live = rows.filter((row) => !row.deleted);
        const amounts = live.flatMap(({ amount }) => (amount === null ? [] : [amount]));
        const sizeOf = (kind: string) => live.filter((row) => row.kind === kind).length;
        assert.equal((await count()).value, live.length, `count of ${size}`);
        assert.equal((await count({ filter: { kind: "rare" } })).value, sizeOf("rare"), `a filter that few match, of ${size}`);
        assert.equal((await count({ filter: { kind: "none" } })).value, 0);
        assert.equal((await count({ filter: { amount: { gte: "4", lt: "9" } } })).value, amounts.filter((n) => n >= 4 && n < 9).length);
        assert.equal((await count({ field: "amount", metric: "sum" })).value, amounts.reduce((sum, n) => sum + n, 0));
        assert.equal((await count({ field: "amount", metric: "max" })).value, amounts.length ? Math.max(...amounts) : null);
        assert.equal((await count({ field: "kind", metric: "count_distinct" })).value, new Set(live.map(({ kind }) => kind)).size);
        const grouped = await count({ group_by: "kind" });
        assert.deepEqual(
          new Map(grouped.groups?.map((group) => [group.key, group.count])),
          new Map([...new Set(live.map(({ kind }) => kind))].map((kind) => [kind, sizeOf(kind)]))
        );
      }
    });
  });

  test(`${backend.name}: an app that leaves ends its count`, options, async (t) => {
    turnsOf(t, 0);
    await backend.with(async () => {
      await backend.fill(entries(3 * PAGE));
      const caller = new AbortController();
      let visited = 0;
      const parse = JSON.parse;
      t.mock.method(JSON, "parse", (...args: Parameters<typeof JSON.parse>) => {
        visited += 1;
        if (visited === 10) caller.abort();
        return parse(...args);
      });
      await assert.rejects(withResourceRequest(caller.signal, true, () => {
        markResourceAppRead();
        return count();
      }), { name: "AbortError" });
      assert.ok(visited < PAGE, `the read went on for ${visited} rows`);
    });
  });
}

test("SQLite: other work and saves get in during a count", async (t) => {
  turnsOf(t, 0);
  await sqlite.with(async () => {
    await sqlite.fill(entries(400));
    const before = await count();
    const { result, turns } = await turnsDuring(count, () => {
      getDb().prepare(SQLITE_INSERT).run(CONNECTOR, INSTANCE, "a-first", JSON.stringify({ id: "a-first", kind: "k0" }), 0);
      // The row the count stands on goes away.
      getDb().prepare("DELETE FROM records WHERE record_key = 'r000000'").run();
    });
    assert.ok(turns > 300, `other work got in ${turns} times`);
    assert.equal(result.value, before.value, "every record that stayed is counted once");
  });
});

test("SQLite: a turn of the normal length ends by time", async () => {
  await sqlite.with(async () => {
    await sqlite.fill(entries(400));
    const { turns } = await turnsDuring(count);
    assert.ok(turns < 50, "a short count is not cut into single rows");
  });
});

test("PostgreSQL: a count reads pages of one snapshot", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await postgres.with(async () => {
    await postgres.fill(entries(3 * PAGE));
    const before = (await count()).value;
    const pages: number[] = [];
    const original = Client.prototype.query;
    (Client.prototype as { query: unknown }).query = function (this: Client, ...args: unknown[]) {
      const answer = Reflect.apply(original, this, args);
      if (typeof args[0] !== "string" || !args[0].includes("record_json::text AS record_json")) return answer;
      return (answer as Promise<{ rows: unknown[] }>).then(async (page) => {
        pages.push(page.rows.length);
        if (pages.length === 1) {
          await postgresQuery("UPDATE records SET deleted = NOT deleted");
        }
        return page;
      });
    };
    try {
      assert.equal((await count()).value, before, "a save during the count does not change it");
    } finally {
      Client.prototype.query = original;
    }
    assert.ok(pages.length >= 3);
    assert.ok(Math.max(...pages) <= PAGE, `a page had ${Math.max(...pages)} rows`);
  });
});

test("PostgreSQL: a list stops between its statements when the app leaves, and gives its connection back", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async (t) => {
  const grant = { fields: ["id", "amount", "kind"], filter_fields: { amount: { range: ["gte"], type: "integer" } } };
  const few = { amount: { gte: "99" } };
  // `after` is the statement during which the app leaves, counted among those that read the records.
  const cases = {
    "a filter that few match, on its way to a full page": { after: 1, params: { filter: few } },
    "a filtered count": { after: 2, params: { count: "exact", filter: { amount: { gte: "0" } }, limit: 1 } },
    "a count after the page": { after: 1, params: { count: "exact", window: "exact" } },
    "a window after the page": { after: 1, params: { window: "exact" } },
  };
  await postgres.with(async () => {
    await postgres.fill(entries(4 * PAGE));
    for (const [what, { after, params }] of Object.entries(cases)) {
      // biome-ignore lint/performance/noAwaitInLoops: One read after the other.
      await t.test(what, async () => {
        const caller = new AbortController();
        let reads = 0;
        const original = Client.prototype.query;
        (Client.prototype as { query: unknown }).query = function (this: Client, ...args: unknown[]) {
          if (typeof args[0] === "string" && /FROM records\b/u.test(args[0])) {
            reads += 1;
            if (reads === after) caller.abort();
          }
          return Reflect.apply(original, this, args);
        };
        try {
          await withResourceRequest(caller.signal, true, async () => {
            markResourceAppRead();
            const pool = getPostgresPool();
            await assert.rejects(
              queryRecords(TARGET, "entries", { streams: [{ name: "entries", ...grant }] } as never, params as never, MANIFEST as never),
              { name: "AbortError" }
            );
            assert.equal(pool.idleCount, pool.totalCount, "its connection is free again");
          });
        } finally {
          Client.prototype.query = original;
        }
        assert.equal(reads, after, "no statement follows the one that was running");
      });
    }
  });
});

test("over HTTP: a count ends when the app closes its request", async (t) => {
  const fixture = await makeFixture(t);
  const records = 3000;
  const path = `/v1/streams/top_artists/aggregate?metric=count&instance_id=${CLIENT_A}`;
  const before = Number((await fixture.client(path)).body.value);
  if (fixture.backend === "sqlite") {
    getDb().prepare(`INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      SELECT connector_id, connector_instance_id, stream, 'many' || i, json_object('id', 'many' || i), emitted_at
        FROM n, (SELECT * FROM records WHERE connector_instance_id = ? AND stream = 'top_artists' LIMIT 1)`).run(records, INTERNAL_A);
  } else {
    await postgresQuery(`INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text, version)
      SELECT connector_id, connector_instance_id, stream, 'many' || i, jsonb_build_object('id', 'many' || i), emitted_at, 'many' || i, 1
        FROM generate_series(1, $1) AS i, (SELECT * FROM records WHERE connector_instance_id = $2 AND stream = 'top_artists' LIMIT 1) AS r`, [records, INTERNAL_A]);
  }
  assert.equal((await fixture.client(path)).body.value, before + records);

  turnsOf(t, 0);
  const parse = JSON.parse;
  let visited = 0;
  const outgoing = request(`${fixture.rsUrl}${path}`, { agent: false, headers: { Authorization: `Bearer ${CLIENT_TOKEN}` } });
  outgoing.on("error", () => undefined);
  t.mock.method(JSON, "parse", (...args: Parameters<typeof JSON.parse>) => {
    if (String(args[0]).includes('"many')) {
      visited += 1;
      if (visited === 10) outgoing.destroy();
    }
    return parse(...args);
  });
  const closed = new Promise<void>((resolve) => {
    fixture.rsServer.once("request", (_incoming: unknown, response: NodeJS.EventEmitter) => void once(response, "close").then(() => resolve()));
  });
  outgoing.end();
  await closed;
  const atClose = visited;
  // Other work gets its turns, so a read that went on would be seen here.
  for (let turn = 0; turn < 200; turn += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Each pass is one turn of the event loop.
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(visited >= 10 && visited < records / 2, `the read went on for ${visited} records`);
  assert.ok(visited <= atClose + 2, "no record is read after the app has gone");
});

// ─── Lists on SQLite ────────────────────────────────────────────────────────

const LIST_RECORDS = 60;
const LISTS = {
  dated: { cursor_field: "at", primary_key: ["id"] },
  keyed: { primary_key: ["part", "id"] },
  numbered: { cursor_field: "amount", primary_key: ["id"] },
  worded: { cursor_field: "kind", primary_key: ["id"] },
};
type ListName = keyof typeof LISTS;

const LIST_MANIFEST = {
  connector_id: CONNECTOR,
  streams: Object.entries(LISTS).map(([name, order]) => ({
    ...order,
    consent_time_field: "at",
    name,
    query: { range_filters: { amount: ["gte"] } },
    schema: {
      properties: {
        amount: { type: ["integer", "null"] },
        at: { format: "date-time", type: ["string", "null"] },
        id: { type: "string" },
        kind: { type: "string" },
        part: { type: "integer" },
      },
      required: ["id"],
      type: "object",
    },
  })),
};

/** Equal, missing and unreadable dates and numbers, keys whose text and number orders differ, deleted records. */
function fillLists(): void {
  getDb().prepare("INSERT INTO connectors(connector_id, manifest) VALUES(?, ?)").run(CONNECTOR, JSON.stringify(LIST_MANIFEST));
  getDb().prepare(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind,
    source_binding_key, created_at, updated_at) VALUES(?, 'person', ?, 'Source', 'account', 'a', '2026-01-01', '2026-01-01')`).run(INSTANCE, CONNECTOR);
  const insert = getDb().prepare(`INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, deleted)
    VALUES(?, ?, ?, ?, ?, '2026-01-01T00:00:00Z', ?)`);
  for (const [name, { primary_key }] of Object.entries(LISTS)) {
    for (let n = 0; n < LIST_RECORDS; n += 1) {
      const day = new Date(Date.UTC(2026, 0, 1 + ((n * 37) % 11))).toISOString();
      const data = {
        amount: n % 7 === 0 ? null : (n * 31) % 9,
        at: [day, day, day.replace(".000Z", "+05:30"), day.slice(0, 10), null, "soon"][n % 6],
        id: `${n % 2 ? "é" : "k"}${n}`,
        kind: ["b", "B", "a", "ä", ""][n % 5],
        part: n % 12,
      };
      const key = primary_key.length > 1 ? JSON.stringify([data.part, data.id]) : data.id;
      insert.run(CONNECTOR, INSTANCE, name, key, JSON.stringify(data), n % 10 === 7 ? 1 : 0);
    }
  }
}

function indexTheDatedList(): void {
  const settled = settleNewestIndexes(getDb() as unknown as NewestIndexDatabase, systemScope("test: long lists"), {
    keepRecords: 10, log: () => undefined, minRecords: 10,
  });
  assert.equal(settled.built.length, 1, "the dated list has its index");
}

interface ListPage {
  data: { data: { amount: number | null; id: string } }[];
  has_more: boolean;
  meta?: { count?: { value: number }; window?: { total: number } };
  next_cursor?: string;
}

const list = async (name: ListName, grant: object, params: object) =>
  (await queryRecords(TARGET, name, { streams: [{ name, ...grant }] } as never, params as never, LIST_MANIFEST as never)) as unknown as ListPage;

async function wholeList(name: ListName, grant: object, params: object): Promise<ListPage["data"]> {
  const rows: ListPage["data"] = [];
  for (let cursor: string | undefined; ; ) {
    // biome-ignore lint/performance/noAwaitInLoops: Each page starts where the one before ended.
    const page = await list(name, grant, { limit: 4, ...params, ...(cursor && { cursor }) });
    rows.push(...page.data);
    assert.ok(rows.length <= LIST_RECORDS, "the pages come to an end");
    if (!page.has_more) return rows;
    assert.ok(page.next_cursor && page.data.length === 4, "a page that is not the last one is full");
    cursor = page.next_cursor;
  }
}

test("SQLite: a filtered list has the matching records of the whole list, in its order, on every page", async (t) => {
  turnsOf(t, 0);
  t.mock.method(console, "warn", () => undefined);
  const grants = {
    "a time range": { time_constraint: { field: "at", since: "2026-01-03T00:00:00Z", until: "2026-01-09T00:00:00Z" } },
    everything: {},
    "its own order": { instance_ids: [INSTANCE] },
    "some records": { resources: ["k2", "é3", "k4", "k8", "é9", "k10", "k20", '[8,"k20"]', '[3,"é3"]', '[4,"k4"]'] },
  };
  await sqlite.with(async () => {
    fillLists();
    for (const indexed of [false, true]) {
      if (indexed) indexTheDatedList();
      for (const name of Object.keys(LISTS) as ListName[]) {
        for (const [what, grant] of Object.entries(grants)) {
          for (const order of ["asc", "desc"]) {
            // biome-ignore lint/performance/noAwaitInLoops: One list after the other.
            const whole = await wholeList(name, grant, { order });
            assert.ok(whole.length > 2, `${name}, ${what}`);
            for (const gte of [0, 7, 99]) {
              const expected = whole.filter(({ data }) => data.amount !== null && data.amount >= gte).map(({ data }) => data.id);
              const filter = { amount: { gte: String(gte) } };
              const found = await wholeList(name, grant, { filter, order });
              assert.deepEqual(found.map(({ data }) => data.id), expected, `${name}, ${what}, ${order}, from ${gte}, index: ${indexed}`);
              const { meta } = await list(name, grant, { count: "exact", filter, limit: 1, order, window: "exact" });
              assert.equal(meta?.count?.value, expected.length);
              assert.equal(meta?.window?.total, expected.length);
            }
          }
        }
      }
    }
  });
});

for (const indexed of [false, true]) {
  test(`SQLite: other work and saves get in while a list looks for matches${indexed ? " in its index" : ""}`, async (t) => {
    turnsOf(t, 0);
    await sqlite.with(async () => {
      fillLists();
      if (indexed) indexTheDatedList();
      const search = () => list("dated", {}, { filter: { amount: { gte: "99" } } });
      const { result, turns } = await turnsDuring(search, () => {
        getDb().prepare("UPDATE records SET emitted_at = '2026-01-02T00:00:00Z'").run();
      });
      assert.deepEqual(result.data, []);
      assert.ok(turns > LIST_RECORDS / 2, `other work got in ${turns} times`);

      const caller = new AbortController();
      await assert.rejects(turnsDuring(() => withResourceRequest(caller.signal, true, () => {
        markResourceAppRead();
        return search();
      }), () => caller.abort()), { name: "AbortError" });
    });
  });
}

function preparedStatements(t: TestContext): string[] {
  const seen: string[] = [];
  __setSqlitePrepareObserverForTest((sql) => seen.push(sql));
  t.after(() => __setSqlitePrepareObserverForTest(null));
  return seen;
}

test("SQLite: a filtered list shows no record when the mark for a grant's time range is missing", async (t) => {
  turnsOf(t, 0);
  const grant = { time_constraint: { field: "at", since: "2026-01-03T00:00:00Z", until: "2026-01-09T00:00:00Z" } };
  await sqlite.with(async () => {
    fillLists();
    indexTheDatedList();
    const search = () => list("dated", grant, { filter: { amount: { gte: "0" } } });
    const seen = preparedStatements(t);
    assert.ok((await search()).data.length > 0);
    const marked = seen.filter((sql) => sql.includes(" AS shown"));
    assert.ok(marked.length > 0, "the list asks for the mark");
    for (const sql of marked) {
      // The server keeps its statements, so the next search reads through this one.
      const statement = getDb().prepare(sql) as unknown as { iterate: (...values: unknown[]) => Iterable<object> };
      const iterate = statement.iterate.bind(statement);
      statement.iterate = function* (...values) {
        for (const row of iterate(...values)) yield { ...row, shown: undefined };
      };
    }
    assert.deepEqual((await search()).data, []);
  });
});

test("SQLite: a filtered list has every old record of one date that has no value in its primary key", async (t) => {
  turnsOf(t, 0);
  await sqlite.with(async () => {
    fillLists();
    // A save refuses such a record today. Older versions stored it.
    const insert = getDb().prepare(SQLITE_INSERT.replace("'entries'", "'dated'"));
    for (const key of ["old1", "old2", "old3"]) {
      insert.run(CONNECTOR, INSTANCE, key, JSON.stringify({ amount: 50, at: "2026-01-05T00:00:00.000Z", id: null, kind: key }), 0);
    }
    indexTheDatedList();
    const seen = preparedStatements(t);
    for (const order of ["asc", "desc"]) {
      // biome-ignore lint/performance/noAwaitInLoops: One list after the other.
      const page = await list("dated", {}, { count: "exact", filter: { amount: { gte: "50" } }, limit: 10, order });
      const kinds = page.data.map(({ data }) => (data as unknown as { kind: string }).kind).sort();
      assert.deepEqual(kinds, ["old1", "old2", "old3"], order);
      assert.equal(page.meta?.count?.value, 3);
    }
    const dated = seen.filter((sql) => /INDEXED BY idx_records_newest_[^]*ORDER BY pdpp_sort_instant/u.test(sql));
    assert.ok(dated.length >= 4, "the first turn and the later ones, in both directions");
    for (const sql of dated) {
      const values = Array.from(sql.matchAll(/\?/gu), () => 1);
      const steps = getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[];
      const plan = steps.map((step) => step.detail).join("\n");
      assert.match(plan, /USING INDEX idx_records_newest_\w+ \(<expr>[<>]\?/u);
      assert.match(plan, /TEMP B-TREE FOR LAST (TERM|\d+ TERMS) OF ORDER BY/u, "only records of one instant are sorted");
    }
  });
});
