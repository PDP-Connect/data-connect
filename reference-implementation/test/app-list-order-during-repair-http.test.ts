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
import { ingestRecords } from "../server/records.ts";
import { issueRsCursor, resolveRsCursor } from "../server/rs-opaque-cursors.ts";
import { connectionsWithOneSortField, markRecordDerivedRepairPendingPostgres } from "../server/stores/record-derived-repair-store.ts";
import {
  CLIENT_A,
  CLIENT_ID,
  CLIENT_TOKEN,
  CONNECTOR_ID,
  GRANT_ID,
  INTERNAL_A,
  INTERNAL_B,
  ingestRecord,
  makeFixture,
  OWNER_SUBJECT,
  OWNER_A,
  type Reply,
  SOURCE_ID,
} from "./helpers/pairwise-rs-read-fixture.ts";

const LIST = "/v1/streams/events/records";
const DATE = { format: "date-time", type: "string" };
const SCOPE = systemScope("test record-derived repair");
const OWNER_PAGE_SIZE = 100;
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

// The context used by the server before versioning the PostgreSQL owner order.
const legacyOwnerContext = (order: "asc" | "desc" | null) => ({
  version: "0.1",
  authority: { token_kind: "owner", subject_id: OWNER_SUBJECT, client_id: null, grant_id: null },
  source: CONNECTOR_ID,
  bindings: [INTERNAL_A],
  stream: "events",
  ownerOrder: { cursor_field: "when", primary_key: ["id"] },
  granted: { name: "events" },
  view: null,
  filters: null,
  query: { order },
});

function legacyPostgresOwnerPage(lastId: string, value: string | null) {
  const context = legacyOwnerContext("asc");
  const cursor = Buffer.from(JSON.stringify({
    cursor_value: value,
    k: "pg:records",
    order: "asc",
    primary_key_text: lastId,
  })).toString("base64url");
  return issueRsCursor({
    context,
    internalCursor: JSON.stringify({ cursor, since: null }),
    kind: "page",
    positions: { connectorInstanceIds: context.bindings, stream: context.stream },
    scope: { authority: context.authority, stream: context.stream },
  });
}

test("a person's list keeps its order while a changed sort field is repaired", async (t) => {
  const fx = await makeFixture(t);
  const repair = (options: { limit?: number } = {}) => runRecordDerivedRepairRound(SCOPE, { connectorId: CONNECTOR_ID, ...options });
  t.after(() => __setRecordDerivedRepairHookForTest(null));
  const declare = (cursorField?: "when" | "secret") => fx.redeclare((streams) => {
    const properties = { id: { type: "string" }, secret: DATE, when: DATE };
    const events = {
      ...(cursorField && { cursor_field: cursorField }),
      name: "events",
      primary_key: ["id"],
      schema: { properties, required: ["id"], type: "object" },
      selection: { fields: true, resources: true },
      semantics: "mutable_state",
    };
    streams.splice(0, streams.length, ...streams.filter((stream) => stream.name !== "events"), events);
  }, { repairLater: true });
  const made = Array.from({ length: 1024 }, (_, index) => {
    const id = `m${String(index).padStart(4, "0")}`;
    return {
      connection: index % 2 === 0 ? INTERNAL_A : INTERNAL_B,
      id,
      secret: new Date(Date.UTC(2025, 0, 1) - index * 60_000).toISOString(),
      when: index % 23 === 0 ? undefined : new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
    };
  });
  const page = (order: string, fanIn: boolean, cursor?: unknown) => fx.owner(
    `${LIST}?connector_id=${CONNECTOR_ID}&limit=${OWNER_PAGE_SIZE}&order=${order}`
    + (fanIn ? "" : `&connection_id=${OWNER_A}`)
    + (cursor ? `&cursor=${encodeURIComponent(String(cursor))}` : "")
  );
  const firstPages = (fanIn: boolean) => Promise.all([page("asc", fanIn), page("desc", fanIn)]);
  const results: { label: string; once: number; repeated: number; missing: number; inOrder: boolean }[] = [];
  const continuePages = async (first: Reply, label: string, field: "when" | "secret", order: string, fanIn: boolean) => {
    const read = keys(first);
    let next = first.body.next_cursor;
    for (let step = 0; next && step < 15; step += 1) {
      const reply = await page(order, fanIn, next);
      read.push(...keys(reply));
      next = reply.body.next_cursor;
    }
    assert.equal(next, undefined, "pagination reaches the end");
    const expected = made.filter((row) => fanIn || row.connection === INTERNAL_A).sort((left, right) => {
      const a = left[field];
      const b = right[field];
      if (a === undefined && b !== undefined) return 1;
      if (a !== undefined && b === undefined) return -1;
      return (order === "asc" ? 1 : -1) * (a && b ? a.localeCompare(b) : left.id.localeCompare(right.id));
    }).map(({ id }) => id);
    const seen = new Map<string, number>();
    for (const id of read) seen.set(id, (seen.get(id) ?? 0) + 1);
    results.push({
      inOrder: read.length === expected.length && expected.every((id, index) => read[index] === id),
      label: `${label} ${order}`,
      missing: expected.filter((id) => !seen.has(id)).length,
      once: expected.filter((id) => seen.get(id) === 1).length,
      repeated: expected.filter((id) => (seen.get(id) ?? 0) > 1).length,
    });
  };
  const assertOldPageRefused = async (cursor: unknown, fanIn: boolean) => {
    assert.equal(typeof cursor, "string");
    const next = await page("asc", fanIn, cursor);
    assert.equal(next.status, 400, next.text);
    assert.match(next.text, /invalid_cursor/);
  };
  const whenPartlyRepaired = async (work: () => Promise<void>) => {
    let ran = false;
    let readFailure: Error | undefined;
    __setRecordDerivedRepairHookForTest(async (point, scope) => {
      if (point !== "after-page" || scope.stream !== "events" || ran) return;
      ran = true;
      await work().catch((cause: unknown) => {
        readFailure = new Error("reading while the repair is paused failed", { cause });
      });
    });
    const result = await repair();
    __setRecordDerivedRepairHookForTest(null);
    assert.ok(ran);
    assert.equal(result.failed, 0, JSON.stringify(result));
    if (readFailure) throw readFailure;
  };

  await declare();
  await repair();
  for (const connection of [INTERNAL_A, INTERNAL_B]) {
    const rows = made.filter((row) => row.connection === connection).map(({ id, when, secret }) => ({
      data: { id, secret, ...(when && { when }) },
      emitted_at: "2026-06-01T00:00:00Z",
      key: id,
      stream: "events",
    }));
    await ingestRecords({ connector_id: CONNECTOR_ID, connector_instance_id: connection }, rows);
  }

  const beforeAdd = await page("asc", false);
  await declare("when");
  await assertOldPageRefused(beforeAdd.body.next_cursor, false);
  if (isPostgresStorageBackend()) {
    // The old server's 100th row in the stored, undated order was m0198. Continuing used to return only
    // 18 more rows, because the seek passed the new dated group.
    const oldLast = made[198];
    assert.ok(oldLast);
    await assertOldPageRefused(await legacyPostgresOwnerPage(oldLast.id, null), false);
  }
  const countedPath = `${LIST}?connector_id=${CONNECTOR_ID}&connection_id=${OWNER_A}&limit=1&count=exact&window=exact`;
  const counted = await fx.owner(countedPath);
  assert.equal(keys(counted).length, 1);
  const metadata = counted.body.meta as { count?: { value?: number }; window?: { total?: number } } | undefined;
  assert.equal(metadata?.count?.value, 512, counted.text);
  assert.equal(metadata?.window?.total, 512, counted.text);
  const [firstAsc, firstDesc] = await firstPages(false);
  if (!isPostgresStorageBackend()) {
    await resolveRsCursor({ token: firstAsc.body.next_cursor, param: "cursor", context: legacyOwnerContext("asc"), accept: ["page"] });
  }
  await whenPartlyRepaired(async () => {
    await continuePages(firstAsc, "add field, one connection", "when", "asc", false);
    await continuePages(firstDesc, "add field, one connection", "when", "desc", false);
  });
  const repairedCount = await fx.owner(countedPath);
  assert.equal(repairedCount.status, 200, repairedCount.text);
  assert.deepEqual(counted.body.meta, repairedCount.body.meta);
  if (isPostgresStorageBackend()) {
    const oldLast = made[208];
    assert.ok(oldLast?.when);
    await assertOldPageRefused(await legacyPostgresOwnerPage(oldLast.id, oldLast.when), false);
    await continuePages(await page("asc", false), "restart after upgrade", "when", "asc", false);
  }

  const beforeChange = await page("asc", true);
  await declare("secret");
  await assertOldPageRefused(beforeChange.body.next_cursor, true);
  await repair({ limit: 1 });
  if (isPostgresStorageBackend()) {
    const indexed = await connectionsWithOneSortField(
      personScopeFromCheckedSubject(OWNER_SUBJECT, "owner_token"), [INTERNAL_A, INTERNAL_B], "events"
    );
    assert.equal(indexed.size, 1, "one connection still needs repair");
  }
  const [fanInAsc, fanInDesc] = await firstPages(true);
  let duringRepair: Reply | undefined;
  await whenPartlyRepaired(async () => {
    await continuePages(fanInAsc, "replace field, two connections", "secret", "asc", true);
    await continuePages(fanInDesc, "replace field, two connections", "secret", "desc", true);
    duringRepair = await page("desc", true);
  });
  assert.ok(duringRepair);
  await continuePages(duringRepair, "complete repair between pages", "secret", "desc", true);

  if (isPostgresStorageBackend()) {
    // Publish and finish another repair between the readiness check and the page's first record query.
    const send = pg.Client.prototype.query;
    let replaced = false;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const result = Reflect.apply(send, this, args);
      if (replaced || !String(args[0]).includes("FROM connector_instances AS connection")) return result;
      replaced = true;
      return Promise.resolve(result).then(async (ready) => {
        await declare("when");
        assert.equal((await repair()).failed, 0);
        const { rows } = await postgresQuery<{ cursor_value: string }>(
          "SELECT cursor_value FROM records WHERE connector_instance_id = $1 AND stream = 'events' AND record_key = $2",
          [INTERNAL_A, made[2]?.id]
        );
        assert.equal(rows[0]?.cursor_value, made[2]?.when, "the new sort values committed");
        return ready;
      });
    } as typeof send;
    let inFlight: Reply;
    try {
      inFlight = await page("asc", false);
    } finally {
      pg.Client.prototype.query = send;
    }
    assert.ok(replaced, "the field changed after checking readiness");
    const expected = made.filter((row) => row.connection === INTERNAL_A).reverse().slice(0, OWNER_PAGE_SIZE).map(({ id }) => id);
    assert.deepEqual(keys(inFlight), expected, "a page already in flight still follows the field it selected");
    await assertOldPageRefused(inFlight.body.next_cursor, false);
    const indexedForOldOrder = await withPostgresTransaction((client) =>
      connectionsWithOneSortField(personScopeFromCheckedSubject(OWNER_SUBJECT, "owner_token"), [INTERNAL_A], "events", {
        client, field: "secret",
      })
    );
    assert.equal(indexedForOldOrder.size, 0, "a completed repair for another field does not serve the old order");
  }
  t.diagnostic(JSON.stringify(results));
  assert.ok(results.every(({ inOrder, repeated, missing }) => inOrder && repeated === 0 && missing === 0), JSON.stringify(results));
});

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
  await resolveRsCursor({
    token: first.body.next_cursor, param: "cursor", accept: ["page"],
    context: {
      ...legacyOwnerContext("desc"),
      authority: { token_kind: "client", subject_id: OWNER_SUBJECT, client_id: CLIENT_ID, grant_id: GRANT_ID },
      source: SOURCE_ID,
      ownerOrder: null,
      granted: {
        name: "events", fields: ["id", "kind", "when"], required_fields: ["id"],
        instance_ids: [INTERNAL_A], filter_fields: { kind: { range: [], type: "string" } }, sort_field: "when",
      },
      filters: [],
      grantOrder: "when",
    },
  });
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

test("a person's changes feed keeps its existing page and sync positions", async (t) => {
  const { fx } = await eventsFixture(t);
  const path = `${LIST}?connector_id=${CONNECTOR_ID}&connection_id=${OWNER_A}`;
  const first = await fx.owner(`${path}&changes_since=beginning&limit=2`);
  assert.equal(keys(first).length, 2);
  const position = first.body.next_cursor;
  await resolveRsCursor({ token: position, param: "cursor", context: legacyOwnerContext("desc"), accept: ["changes_page"] });
  const last = await fx.owner(`${path}&changes_since=beginning&limit=5&cursor=${String(position)}`);
  assert.equal(keys(last).length, 3);
  const checkpoint = last.body.next_changes_since;
  await resolveRsCursor({
    token: checkpoint, param: "changes_since", context: legacyOwnerContext(null), accept: ["changes_since"],
  });
  const next = await fx.owner(`${path}&changes_since=${String(checkpoint)}`);
  assert.deepEqual(keys(next), []);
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
    await client.query("LOCK TABLE record_derived_repair_pending IN ACCESS EXCLUSIVE MODE");
    const slow = await fetch(`${fx.rsUrl}${LIST}`, {
      headers: { Authorization: `Bearer ${CLIENT_TOKEN}` },
      signal: AbortSignal.timeout(2_000),
    });
    const message = await slow.text();
    assert.equal(slow.status, 503, message);
    assert.match(message, /record_list_timeout/);
  });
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
