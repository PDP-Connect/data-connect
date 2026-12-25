// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Opening a source's record list sorted every row of the stream to return one
 * page: on a live instance, 5.7 s for 1.3 million Slack messages. A stream with
 * no `cursor_field` lists by `emitted_at`, then `primary_key_text`, over rows
 * that are not deleted, and no index had that order.
 *
 * This test seeds one such stream next to a larger one, then proves against real
 * PostgreSQL:
 *   - without `idx_pg_records_list_order` the statement the list sends plans a Sort;
 *   - after the background build it plans an Index Scan with no Sort, for the
 *     first page and for a page after a cursor, newest first and oldest first;
 *   - every page, `has_more` and `next_cursor` is byte-identical before and
 *     after the index, and identical to the order the list statement had before
 *     this change (`ORDER BY emitted_at DESC NULLS LAST, primary_key_text DESC`
 *     with an OR-shaped seek), with many rows tied on `emitted_at`.
 *
 * A stream with a `cursor_field` had the same fault newest first: its nulls come
 * last, an order `idx_pg_records_stream_cursor` does not have. The last test
 * proves its pages read that index, and keep their order across the records
 * that have a cursor value and those that have none.
 *
 * It runs only where PostgreSQL is configured (PDPP_TEST_POSTGRES_URL).
 */

import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import {
  closePostgresStorage,
  forgetPostgresReadIndexValidity,
  initPostgresStorage,
  isPostgresReadIndexValid,
  postgresQuery,
  RECORDS_LIST_ORDER_INDEX_NAME,
  runPostgresRunHistoryIndexMaintenance,
} from "../server/postgres-storage.ts";
import { buildPostgresChangeCandidatesSql } from "../server/postgres-records.ts";
import { queryRecords } from "../server/records.ts";
import { createPostgresConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { inBatches } from "./helpers/in-batches.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Json = Record<string, unknown>;
interface ListPage {
  data: Json[];
  has_more: boolean;
  next_cursor?: string | null;
}
type Order = "asc" | "desc";

const CONNECTOR_ID = "records-list-order-index";
const TARGET_ID = "cin_records_list_order_target";
const FILLER_ID = "cin_records_list_order_filler";
const STREAM = "events";
const NOW = "2026-10-01T00:00:00.000Z";
const TARGET_ROWS = 1500;
const FILLER_ROWS = 40_000;
const PAGE_SIZE = 7;
const SORT_NODE = /\bSort\b/u;
const INDEX_SCAN = new RegExp(`Index Scan( Backward)? using ${RECORDS_LIST_ORDER_INDEX_NAME}`, "u");

const manifest = withFixtureSourceDeclaration(
  {
    capabilities: { human_interaction: [] },
    connector_id: CONNECTOR_ID,
    display_name: "Records list order",
    manifest_uri: `https://sources.example/${CONNECTOR_ID}`,
    protocol_version: "0.1.0",
    streams: [
      {
        name: STREAM,
        primary_key: ["id"],
        schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
        selection: { fields: true, resources: true },
        semantics: "mutable_state",
      },
    ],
    version: "1.0.0",
  },
  { sourceId: `https://sources.example/${CONNECTOR_ID}` }
);

/** Rows tied on `emitted_at` (40 distinct values over 1500 rows), every 13th row deleted. */
async function seed(fillerRows = FILLER_ROWS): Promise<void> {
  await registerConnector(manifest);
  const store = createPostgresConnectorInstanceStore();
  for (const id of [TARGET_ID, FILLER_ID]) {
    // biome-ignore lint/performance/noAwaitInLoops: two upserts.
    await store.upsert({
      connectorId: CONNECTOR_ID,
      connectorInstanceId: id,
      createdAt: NOW,
      displayName: id,
      ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
      sourceBinding: { account: id },
      sourceBindingKey: id,
      sourceKind: "account",
      status: "active",
      updatedAt: NOW,
    } as never);
  }
  await postgresQuery(
    `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, primary_key_text)
     SELECT $1, $2, $3, 'e' || lpad(g::text, 6, '0'), jsonb_build_object('id', 'e' || lpad(g::text, 6, '0')),
            to_char(timestamp '2026-01-01' + ((g % 40) || ' hours')::interval, 'YYYY-MM-DD"T"HH24:MI:SS".000Z"'),
            1, (g % 13 = 0), 'e' || lpad(g::text, 6, '0')
       FROM generate_series(1, $4::int) g`,
    [CONNECTOR_ID, TARGET_ID, STREAM, TARGET_ROWS]
  );
  await inBatches(fillerRows, (first, last) =>
    postgresQuery(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, primary_key_text)
       SELECT $1, $2, $3, 'f' || g, '{}'::jsonb, '2026-02-01T00:00:00.000Z', 1, false, 'f' || g
         FROM generate_series($4::int, $5::int) g`,
      [CONNECTOR_ID, FILLER_ID, STREAM, first, last]
    )
  );
  await postgresQuery("ANALYZE records", []);
}

const binding = { connector_id: CONNECTOR_ID, connector_instance_id: TARGET_ID };
/** The owner's own read lists by collection time; an app's, whose grant names its connections, by record key. */
const ownerRead = { streams: [{ fields: ["id"], name: STREAM }] };
const appGrant = { streams: [{ fields: ["id"], instance_ids: [TARGET_ID], name: STREAM }] };
type Reader = typeof ownerRead | typeof appGrant;

function read(params: Json, grant: Reader): Promise<ListPage> {
  return queryRecords(
    binding,
    STREAM,
    grant as never,
    params as never,
    manifest as never
  ) as unknown as Promise<ListPage>;
}

/** Every page of one walk, as the bytes a client receives. */
async function walk(order: Order, grant: Reader = ownerRead): Promise<string[]> {
  const pages: string[] = [];
  let params: Json = { limit: PAGE_SIZE, order };
  for (let i = 0; i < 1000; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each page needs the previous cursor.
    const page = await read(params, grant);
    pages.push(JSON.stringify(page));
    if (!page.has_more) {
      return pages;
    }
    params = { cursor: page.next_cursor, limit: PAGE_SIZE, order };
  }
  throw new Error(`${order} walk did not end`);
}

/** The list as it was ordered before this change, read straight from the table. */
async function oracleIds(order: Order): Promise<string[]> {
  const dir = order === "asc" ? "ASC" : "DESC";
  const cmp = order === "asc" ? ">" : "<";
  const ids: string[] = [];
  let after: { cursor: string; pk: string } | null = null;
  for (let page = 0; page < 1000; page += 1) {
    const params: unknown[] = [TARGET_ID, STREAM];
    let seek = "";
    if (after) {
      params.push(after.cursor, after.pk);
      seek = ` AND ((emitted_at = $3 AND primary_key_text ${cmp} $4)
        OR (emitted_at IS NOT NULL AND emitted_at ${cmp} $3) OR emitted_at IS NULL)`;
    }
    params.push(PAGE_SIZE);
    // biome-ignore lint/performance/noAwaitInLoops: each page needs the previous position.
    const result = await postgresQuery<{ emitted_at: string; primary_key_text: string }>(
      `SELECT emitted_at, primary_key_text FROM records
        WHERE connector_instance_id = $1 AND stream = $2 AND deleted = FALSE${seek}
        ORDER BY emitted_at ${dir} NULLS LAST, primary_key_text ${dir}
        LIMIT $${params.length}`,
      params
    );
    ids.push(...result.rows.map((row) => row.primary_key_text));
    const last = result.rows.at(-1);
    if (!last || result.rows.length < PAGE_SIZE) {
      return ids;
    }
    after = { cursor: last.emitted_at, pk: last.primary_key_text };
  }
  throw new Error(`${order} oracle walk did not end`);
}

interface Sent {
  params: unknown[];
  text: string;
}

/** The record-list statements the server sends while `run` runs. */
async function captureListStatements(run: () => Promise<void>, orderedBy = "ORDER BY emitted_at"): Promise<Sent[]> {
  const sent: Sent[] = [];
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const original = proto.query;
  proto.query = function (this: unknown, ...args: unknown[]) {
    const [first, second] = args as [unknown, unknown];
    const text = typeof first === "string" ? first : ((first as { text?: string } | null)?.text ?? "");
    if (text.includes("FROM records") && text.includes(orderedBy) && text.includes("LIMIT")) {
      sent.push({ params: Array.isArray(second) ? second : [], text });
    }
    return original.apply(this, args);
  };
  try {
    await run();
  } finally {
    proto.query = original;
  }
  return sent;
}

function isSeek(sent: Sent): boolean {
  return sent.text.includes("(emitted_at, primary_key_text)");
}

async function plan(statement: Sent): Promise<string> {
  const result = await postgresQuery<{ "QUERY PLAN": string }>(`EXPLAIN ${statement.text}`, statement.params);
  return result.rows.map((row) => row["QUERY PLAN"]).join("\n");
}

if (configuredPostgresTestUrl) {
  test("the record list reads one page from an index in its own order, and returns the same pages as before", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `pdpp_test_list_order_${process.pid}_${Date.now().toString(36)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          await seed();
          forgetPostgresReadIndexValidity();

          // The pre-change order, read straight from the table, is the oracle for both directions.
          const oracle = { asc: await oracleIds("asc"), desc: await oracleIds("desc") };
          const live = TARGET_ROWS - Math.floor(TARGET_ROWS / 13);
          assert.equal(oracle.desc.length, live, "the oracle lists every row that is not deleted");

          // 1. No index yet: the statement sorts the stream.
          assert.equal(await isPostgresReadIndexValid(RECORDS_LIST_ORDER_INDEX_NAME), false);
          const beforeWalks: Record<Order, string[]> = { asc: [], desc: [] };
          const beforeSent = await captureListStatements(async () => {
            beforeWalks.desc = await walk("desc");
            beforeWalks.asc = await walk("asc");
          });
          const firstBefore = beforeSent.find((sent) => !isSeek(sent));
          assert.ok(firstBefore, "the first page's statement was captured");
          assert.match(await plan(firstBefore), SORT_NODE, "without the index the first page sorts the stream");

          // 2. Build it the way a start-up does: in the background, on its own connection.
          await runPostgresRunHistoryIndexMaintenance();
          forgetPostgresReadIndexValidity();
          assert.equal(await isPostgresReadIndexValid(RECORDS_LIST_ORDER_INDEX_NAME), true, "the index is valid");
          await postgresQuery("ANALYZE records", []);

          // 3. Every page is byte-identical to before, and its rows are the oracle's, in the oracle's order.
          const afterWalks: Record<Order, string[]> = { asc: [], desc: [] };
          const afterSent = await captureListStatements(async () => {
            afterWalks.desc = await walk("desc");
            afterWalks.asc = await walk("asc");
          });
          for (const order of ["desc", "asc"] as const) {
            assert.deepEqual(afterWalks[order], beforeWalks[order], `${order}: pages are byte-identical`);
            const ids = afterWalks[order].flatMap((page) =>
              (JSON.parse(page) as ListPage).data.map((record) => String(record.id))
            );
            assert.deepEqual(ids, oracle[order], `${order}: the rows and their order are the pre-change order`);
          }

          // 4. The statements the list sent read the index and do not sort: first page and a page after a cursor, both ways.
          const checked = new Set<string>();
          for (const sent of afterSent) {
            const label = `${sent.text.includes("DESC") ? "desc" : "asc"} ${isSeek(sent) ? "after cursor" : "first page"}`;
            if (checked.has(label)) {
              continue;
            }
            checked.add(label);
            // biome-ignore lint/performance/noAwaitInLoops: four plans.
            const text = await plan(sent);
            assert.match(text, INDEX_SCAN, `${label}: reads the index\n${text}`);
            assert.ok(!SORT_NODE.test(text), `${label}: does not sort\n${text}`);
          }
          assert.deepEqual(
            [...checked].sort(),
            ["asc after cursor", "asc first page", "desc after cursor", "desc first page"],
            "all four statement shapes were planned"
          );
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
  test("an app's record list reads one page from the record-key index, in key order", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `pdpp_test_key_list_${process.pid}_${Date.now().toString(36)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          await seed();
          await runPostgresRunHistoryIndexMaintenance();
          forgetPostgresReadIndexValidity();
          await postgresQuery("ANALYZE records", []);
          const live = Array.from({ length: TARGET_ROWS }, (_, i) => i + 1)
            .filter((g) => g % 13 !== 0)
            .map((g) => `e${String(g).padStart(6, "0")}`);
          for (const order of ["asc", "desc"] as const) {
            let pages: string[] = [];
            // biome-ignore lint/performance/noAwaitInLoops: one walk, then its plans, for each direction.
            const sent = await captureListStatements(async () => {
              pages = await walk(order, appGrant);
            }, "ORDER BY record_key");
            const ids = pages.flatMap((page) => (JSON.parse(page) as ListPage).data.map((record) => String(record.id)));
            assert.deepEqual(ids, order === "asc" ? live : live.toReversed(), `${order}: every live record once, by key`);
            for (const [label, statement] of [["first page", sent[0]], ["after cursor", sent[1]]] as const) {
              assert.ok(statement, `${order} ${label}: the statement was captured`);
              const text = await plan(statement);
              assert.match(text, /Index Scan(?: Backward)? using idx_pg_records_key_order\b/u, `${order} ${label}: reads the index\n${text}`);
              assert.ok(!SORT_NODE.test(text), `${order} ${label}: does not sort\n${text}`);
            }
          }
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
  test("a stream with a cursor field reads one page from its index, newest and oldest first, nulls last", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `pdpp_test_cursor_list_${process.pid}_${Date.now().toString(36)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          await seed(2000);
          // 40 distinct values, so many records tie; every 9th record has none.
          await postgresQuery(
            `UPDATE records SET cursor_value = CASE WHEN right(record_key, 6)::int % 9 = 0 THEN NULL ELSE emitted_at END
              WHERE connector_instance_id = $1`,
            [TARGET_ID]
          );
          await postgresQuery("ANALYZE records", []);
          const cursorManifest = structuredClone(manifest) as unknown as { streams: Json[] };
          Object.assign(cursorManifest.streams[0] as Json, { cursor_field: "at" });
          for (const order of ["desc", "asc"] as const) {
            const dir = order === "asc" ? "ASC" : "DESC";
            // biome-ignore lint/performance/noAwaitInLoops: one walk, then its plans, for each direction.
            const expected = await postgresQuery<{ record_key: string }>(
              `SELECT record_key FROM records WHERE connector_instance_id = $1 AND stream = $2 AND deleted = FALSE
                ORDER BY cursor_value ${dir} NULLS LAST, primary_key_text ${dir}`,
              [TARGET_ID, STREAM]
            );
            const ids: string[] = [];
            const sent = await captureListStatements(async () => {
              let params: Json = { limit: PAGE_SIZE, order };
              for (let page = 0; page < 1000; page += 1) {
                // biome-ignore lint/performance/noAwaitInLoops: each page needs the previous cursor.
                const result = (await queryRecords(
                  binding, STREAM, ownerRead as never, params as never, cursorManifest as never
                )) as unknown as ListPage;
                ids.push(...result.data.map((record) => String(record.id)));
                if (!result.has_more) return;
                params = { cursor: result.next_cursor, limit: PAGE_SIZE, order };
              }
              throw new Error(`${order} walk did not end`);
            }, "cursor_value AS cursor_value");
            assert.deepEqual(ids, expected.rows.map((row) => row.record_key), `${order}: every live record once, nulls last`);
            for (const [label, statement] of [["first page", sent[0]], ["after cursor", sent[1]], ["last page", sent.at(-1)]] as const) {
              assert.ok(statement, `${order} ${label}: the statement was captured`);
              const text = await plan(statement);
              assert.match(text, /Index Scan(?: Backward)? using idx_pg_records_stream_cursor\b/u, `${order} ${label}: reads the index\n${text}`);
              assert.ok(!SORT_NODE.test(text), `${order} ${label}: does not sort\n${text}`);
            }
          }
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
  test("wide change windows use the record-key index for first and cursor pages", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `pdpp_test_change_order_${process.pid}_${Date.now().toString(36)}`,
      },
      async (databaseUrl) => {
        initDb(":memory:");
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        try {
          await seed();
          await runPostgresRunHistoryIndexMaintenance();
          forgetPostgresReadIndexValidity();
          assert.equal(await isPostgresReadIndexValid("idx_pg_records_key_order"), true);
          await postgresQuery("ANALYZE records", []);
          // Fan-in walks one SQL window per account, not a global multi-account SQL sort.
          const keyIndex = /\bIndex (?:Only )?Scan(?: Backward)? using idx_pg_records_key_order\b/u;
          for (const ids of [[TARGET_ID], [TARGET_ID, FILLER_ID]]) {
            for (const id of ids) {
              for (const after of [null, id === TARGET_ID ? "e000007" : "f7"]) {
                const statement = buildPostgresChangeCandidatesSql(
                  id, STREAM, "asc", { epoch: "test", since: 0, max: 100_000, after }, 100_000, PAGE_SIZE
                );
                // biome-ignore lint/performance/noAwaitInLoops: independent bounded plan probes.
                const text = await plan({ text: statement.sql, params: statement.params });
                const label = `${ids.length} account(s), ${id}, ${after === null ? "first" : "cursor"}`;
                assert.match(text, keyIndex, `${label}: reads the key-order index\n${text}`);
                assert.ok(!/\bSeq Scan on records\b/u.test(text), `${label}: not a sequential records scan\n${text}`);
                assert.ok(!SORT_NODE.test(text), `${label}: no sort\n${text}`);
              }
            }
          }
        } finally {
          await closePostgresStorage();
          closeDb();
        }
      }
    );
  });
} else {
  test("the record list reads one page from an index in its own order, and returns the same pages as before", {
    skip: "PDPP_TEST_POSTGRES_URL is unset; run with PDPP_TEST_PROFILE=postgres to cover the PostgreSQL backend",
  }, () => {
    // skipped: no PostgreSQL test database in this profile
  });
}
