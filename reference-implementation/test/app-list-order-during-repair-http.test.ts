// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An app's list keeps the order of its grant while the stored sort values are being rewritten. PostgreSQL stores one
 * sort value a record; after a source changes its sort field, a queued repair rewrites them page by page. Core "Stable
 * sort": "Client-token list reads use the grant's frozen `sort_field` when present".
 */

import assert from "node:assert/strict";
import test from "node:test";

import pg from "pg";

import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../server/postgres-storage.ts";
import { __setRecordDerivedRepairHookForTest, runRecordDerivedRepairRound } from "../server/record-derived-repair.ts";
import { connectionsWithOneSortField, markRecordDerivedRepairPendingPostgres } from "../server/stores/record-derived-repair-store.ts";
import {
  CLIENT_A,
  CLIENT_TOKEN,
  CONNECTOR_ID,
  INTERNAL_A,
  ingestRecord,
  makeFixture,
  OWNER_SUBJECT,
  type Reply,
  SOURCE_ID,
} from "./helpers/pairwise-rs-read-fixture.ts";

const LIST = "/v1/streams/events/records";
const DATE = { format: "date-time", type: "string" };
const SCOPE = systemScope("test record-derived repair");
// `when` gives e5..e1, `secret`, which the grant does not list, another order.
const SECRETS = [3, 1, 4, 2, 5];
const NEWEST_FIRST = ["e5", "e4", "e3", "e2", "e1"];

const mayBeMixed = async () => {
  const sorted = await connectionsWithOneSortField(personScopeFromCheckedSubject(OWNER_SUBJECT, "owner_token"), [INTERNAL_A], "events");
  return !sorted.has(INTERNAL_A);
};
const keys = (reply: Reply): string[] => {
  assert.equal(reply.status, 200, reply.text);
  return (reply.body.data as { id: string }[]).map((record) => record.id);
};

async function eventsFixture(t: Parameters<typeof makeFixture>[0]) {
  const fx = await makeFixture(t);
  t.after(() => __setRecordDerivedRepairHookForTest(null));
  const sortBy = (cursor_field: string, extra: Record<string, unknown> = {}) =>
    fx.redeclare(
      (streams) => {
        const others = streams.filter((stream) => stream.name !== "events");
        const properties = { id: { type: "string" }, kind: { type: "string" }, secret: DATE, when: DATE };
        streams.splice(0, streams.length, ...others, {
          cursor_field,
          name: "events",
          primary_key: ["id"],
          schema: { properties, required: ["id"], type: "object" },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
          ...extra,
        });
      },
      { repairLater: true }
    );
  await sortBy("when");
  for (const [index, secret] of SECRETS.entries()) {
    const id = `e${index + 1}`;
    await ingestRecord(
      { connector_id: CONNECTOR_ID, connector_instance_id: INTERNAL_A },
      {
        data: { id, secret: `2026-05-0${secret}T00:00:00Z`, when: `2026-03-0${index + 1}T00:00:00Z` },
        emitted_at: "2026-06-01T00:00:00Z",
        key: id,
        stream: "events",
      }
    );
  }
  const info = structuredClone(fx.introspection.get(CLIENT_TOKEN)) as {
    authorization_details: { streams: unknown[] }[];
    pdpp: Record<string, unknown>;
    pdpp_instance_bindings: unknown[];
  };
  info.pdpp.grant_version = "0.2.0";
  info.authorization_details[0]?.streams.push({
    fields: ["id", "kind", "when"],
    filter_fields: { kind: { range: [], type: "string" } },
    instance_ids: [CLIENT_A],
    name: "events",
    required_fields: ["id"],
    sort_field: "when",
  });
  info.pdpp_instance_bindings.push({ instance_id: CLIENT_A, rs_instance: INTERNAL_A, source_id: SOURCE_ID, stream: "events" });
  fx.introspection.set(CLIENT_TOKEN, info);
  const repair = () => runRecordDerivedRepairRound(SCOPE, { connectorId: CONNECTOR_ID });
  await repair();
  return { fx, repair, sortBy };
}

test("an app's list keeps the order of its grant while the repair of the sort values waits", async (t) => {
  const { fx, repair, sortBy } = await eventsFixture(t);
  const page = (cursor?: unknown) => fx.client(`${LIST}?limit=2${cursor ? `&cursor=${encodeURIComponent(String(cursor))}` : ""}`);
  const inOrder = async (label: string) => {
    assert.deepEqual(keys(await fx.client(LIST)), NEWEST_FIRST, label);
    const paged: string[] = [];
    let next: unknown;
    do {
      const reply = await page(next);
      paged.push(...keys(reply));
      next = reply.body.next_cursor;
    } while (next && paged.length < 10);
    assert.deepEqual(paged, NEWEST_FIRST, `${label}, page by page`);
  };
  /** Whether lists must read the value from the record. SQLite always does. */
  const mixed = async (expected: boolean, label: string) => {
    if (isPostgresStorageBackend()) assert.equal(await mayBeMixed(), expected, label);
  };
  await mixed(false, "at first");

  // The field changes and is repaired, then changes back: every stored value is of the other field.
  await sortBy("secret");
  await repair();
  await mixed(false, "repaired for the other field");
  await sortBy("when");
  await mixed(true, "the first field again");
  await inOrder("the first field again, its repair waiting");

  // A later publication that changes no sort field queues the stream anew and must not hide that.
  await sortBy("when", { consent_time_field: "when" });
  await mixed(true, "queued again for another reason");
  await inOrder("queued again for another reason");

  // The repair runs between two pages of one list.
  const first = await page();
  await repair();
  await mixed(false, "repaired");
  assert.deepEqual([...keys(first), ...keys(await page(first.body.next_cursor))], NEWEST_FIRST.slice(0, 4));
  await inOrder("repaired");

  // The field changes twice before any repair, and the job at work is replaced by a newer one after its page.
  await sortBy("secret");
  let changes = 0;
  __setRecordDerivedRepairHookForTest(async (point, scope) => {
    if (point !== "after-page" || scope.stream !== "events" || changes > 0) return;
    changes += 1;
    await sortBy("when");
  });
  await repair();
  if (isPostgresStorageBackend()) {
    assert.equal(changes, 1);
    const { rows } = await postgresQuery("SELECT DISTINCT left(cursor_value, 7) AS month FROM records WHERE stream = 'events'");
    assert.deepEqual(rows, [{ month: "2026-05" }], "the older job wrote the other field");
  }
  await mixed(changes > 0, "the older job is over, the newer one waits");
  __setRecordDerivedRepairHookForTest(null);
  await sortBy("when");
  await inOrder("the older job is over, the newer one waits");
  await repair();
  await mixed(false, "the newer job is done");
  await inOrder("the newer job is done");

  // The stream leaves the declaration and comes back with the first field.
  await sortBy("secret");
  await repair();
  await fx.redeclare((streams) => void streams.splice(streams.findIndex((stream) => stream.name === "events"), 1), { repairLater: true });
  await repair();
  await sortBy("when");
  await mixed(true, "the stream is back");
  await inOrder("the stream is back");
});

test("PostgreSQL: a queued stream keeps its index unless its sort values may be mixed", async (t) => {
  const { fx, repair, sortBy } = await eventsFixture(t);
  if (!isPostgresStorageBackend()) return t.skip("SQLite stores no sort values");
  const scope = { connectorId: CONNECTOR_ID, connectorInstanceId: INTERNAL_A, stream: "events" };
  const mark = (options?: { sortFieldChanged: boolean }) =>
    withPostgresTransaction((client) => markRecordDerivedRepairPendingPostgres(client, scope, new Date().toISOString(), options));

  await mark();
  await mark();
  assert.equal(await mayBeMixed(), false, "queued twice with no change of the field");
  await sortBy("when", { consent_time_field: "when" });
  assert.equal(await mayBeMixed(), false, "another part of the declaration changed");
  await mark({ sortFieldChanged: true });
  assert.equal(await mayBeMixed(), true);
  await mark();
  assert.equal(await mayBeMixed(), true, "a later mark does not wipe it");
  await repair();
  assert.equal(await mayBeMixed(), false);

  // A server from before the column queues without it, or gives a row that has it a new job.
  const older = `INSERT INTO record_derived_repair_pending(connector_instance_id, connector_id, stream, job_id, marked_at)
    VALUES ($1, $2, 'events', $3, '2026-01-01T00:00:00Z')
    ON CONFLICT (connector_instance_id, stream) DO UPDATE SET job_id = EXCLUDED.job_id`;
  await postgresQuery(older, [INTERNAL_A, CONNECTOR_ID, "older-1"]);
  assert.equal(await mayBeMixed(), true, "a row that does not say is not trusted");
  await mark();
  assert.equal(await mayBeMixed(), true, "nor after a later mark");
  await repair();
  await mark();
  assert.equal(await mayBeMixed(), false);
  await postgresQuery(older, [INTERNAL_A, CONNECTOR_ID, "older-2"]);
  assert.equal(await mayBeMixed(), true, "a new job from an older server");

  // Such a list reads every record, so it has a time limit. A lock on the records stands for a slow read.
  process.env.PDPP_UNINDEXED_LIST_TIMEOUT_MS = "40";
  t.after(() => delete process.env.PDPP_UNINDEXED_LIST_TIMEOUT_MS);
  await withPostgresTransaction(async (client) => {
    await client.query("LOCK TABLE records IN ACCESS EXCLUSIVE MODE");
    const slow = await fx.client(LIST);
    assert.equal(slow.status, 503, slow.text);
    assert.match(slow.headers, /retry-after/i);
  });
  delete process.env.PDPP_UNINDEXED_LIST_TIMEOUT_MS;
  assert.deepEqual(keys(await fx.client(LIST)), NEWEST_FIRST);
});

test("PostgreSQL: a filtered list without an index sorts the stream once and keeps to its time limit", async (t) => {
  const { fx } = await eventsFixture(t);
  if (!isPostgresStorageBackend()) return t.skip("SQLite stores no sort values");
  // More dated records than two batches hold, two of each date, and some without a date.
  const made = Array.from({ length: 1400 }, (_, index) => ({
    id: `r${String(index).padStart(4, "0")}`,
    kind: index % 230 === 0 ? "rare" : "common",
    ...(index % 10 === 0 && index > 700 ? {} : { when: new Date(Date.UTC(2020, 0, 1 + (index >> 1))).toISOString() }),
  }));
  await postgresQuery(
    `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, primary_key_text)
     SELECT $1, $2, 'events', made->>'id', made, '2026-06-01T00:00:00Z', 1000 + place, FALSE, made->>'id'
       FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS rows(made, place)`,
    [CONNECTOR_ID, INTERNAL_A, JSON.stringify(made)]
  );
  await withPostgresTransaction((client) =>
    markRecordDerivedRepairPendingPostgres(
      client,
      { connectorId: CONNECTOR_ID, connectorInstanceId: INTERNAL_A, stream: "events" },
      new Date().toISOString(),
      { sortFieldChanged: true }
    )
  );
  const newestFirst = (left: { id: string; when?: string }, right: { id: string; when?: string }) =>
    (right.when ?? "").localeCompare(left.when ?? "") || right.id.localeCompare(left.id);
  const rare = made.filter((record) => record.kind === "rare").sort(newestFirst).map((record) => record.id);
  assert.ok(rare.length > 2);

  // Every read that sorts the stream; one that names its records by id sorts only those.
  const sorts: string[] = [];
  const send = pg.Client.prototype.query;
  t.after(() => void (pg.Client.prototype.query = send));
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const sql = String(args[0]);
    if (/FROM records\b[\s\S]*ORDER BY/u.test(sql) && !sql.includes("id = ANY(")) sorts.push(sql);
    return Reflect.apply(send, this, args);
  } as typeof send;
  const none = await fx.client(`${LIST}?filter[kind]=absent`);
  assert.deepEqual(keys(none), []);
  assert.equal(none.body.has_more, false);
  assert.ok(sorts.length > 0);
  assert.deepEqual(sorts, [...new Set(sorts)], "no read of the whole stream comes twice");
  pg.Client.prototype.query = send;

  assert.deepEqual(keys(await fx.client(`${LIST}?filter[kind]=rare`)), rare);
  const paged: string[] = [];
  let next: unknown;
  do {
    const cursor = next ? `&cursor=${encodeURIComponent(String(next))}` : "";
    const reply = await fx.client(`${LIST}?filter[kind]=rare&limit=1${cursor}`);
    paged.push(...keys(reply));
    next = reply.body.next_cursor;
  } while (next && paged.length <= rare.length);
  assert.deepEqual(paged, rare, "page by page");

  process.env.PDPP_UNINDEXED_LIST_TIMEOUT_MS = "1";
  t.after(() => delete process.env.PDPP_UNINDEXED_LIST_TIMEOUT_MS);
  const ended = await fx.client(`${LIST}?filter[kind]=absent`);
  assert.equal(ended.status, 503, ended.text);
  assert.match(ended.headers, /retry-after/i);
  // The same list can end like this every time, so the answer must not say that waiting helps.
  assert.match(ended.text, /Without a filter it is faster.*PDPP_UNINDEXED_LIST_TIMEOUT_MS/);
  assert.doesNotMatch(ended.text, /try again/i);
});
