// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Looked at what it can read": a call that asked what an app can read (the schema, stream list, connector list or
 * stream metadata) is stored as a served event, like a record read. The Apps list and Activity read it back as one
 * fact per approval, the newest such call, kept apart from the last record read. Only the signed-in person's own
 * approvals count.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readAppHistory, readAppLastReads } from "../lib/app-history.ts";
import { HistoryInputError } from "../lib/history-query.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { CONSOLE_OWNER_CLIENT_ID } from "../server/reference-local-defaults.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Write = (sql: string, values: unknown[]) => Promise<unknown>;
type Backend = "sqlite" | "postgres";

const RANGE = { first: "1970-01-01", last: "2026-11-30", offset: 0 };
let seq = 0;

async function event(
  write: Write,
  spec: { type?: string; shape: string; at: string; subject: string; client: string; grant: string | null; source?: string | null }
) {
  seq++;
  await write(
    `INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,actor_type,actor_id,
      subject_id,object_type,object_id,status,grant_id,client_id,source_kind,source_id,data_json,version)
     VALUES (?, ?, ?, ?, ?, 'test', ?, 'client', 'x', ?, 'query', 'q', 'succeeded', ?, ?, ?, ?, ?, '1')`,
    [
      `looked_${seq}`,
      7000 + seq,
      spec.type ?? "disclosure.served",
      spec.at,
      spec.at,
      `looked_trace_${seq}`,
      spec.subject,
      spec.grant,
      spec.client,
      spec.source ? "connector" : null,
      spec.source ?? null,
      JSON.stringify({ query_shape: spec.shape }),
    ]
  );
}

async function fixture(write: Write) {
  for (const [grant, subject, client] of [
    ["g_own_1", "owner", "app_one"],
    ["g_own_2", "owner", "app_one"],
    ["g_own_other_app", "owner", "app_two"],
    ["g_other_1", "other", "app_one"],
    ["g_other_only", "other", "app_three"],
  ] as const) {
    await write(
      `INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at)
       VALUES (?, ?, ?, '{}', 'continuous', '2026-01-01T00:00:00.000Z')`,
      [grant, subject, client]
    );
  }
  // app_one, owner's first approval: looked twice (the newest on 11-20) and read records earlier, on 11-10.
  await event(write, { shape: "record_list", at: "2026-11-10T09:00:00.000Z", subject: "owner", client: "app_one", grant: "g_own_1", source: "mail" });
  await event(write, { shape: "schema", at: "2026-11-15T09:00:00.000Z", subject: "owner", client: "app_one", grant: "g_own_1" });
  await event(write, { shape: "stream_list", at: "2026-11-20T09:00:00.000Z", subject: "owner", client: "app_one", grant: "g_own_1", source: "mail" });
  // app_one, owner's second approval: one look, newer than the first approval's, and no records read at all.
  await event(write, { shape: "connector_list", at: "2026-11-25T09:00:00.000Z", subject: "owner", client: "app_one", grant: "g_own_2" });
  // app_two, owner's approval: only a record read, never a look.
  await event(write, { shape: "record_list", at: "2026-11-22T09:00:00.000Z", subject: "owner", client: "app_two", grant: "g_own_other_app", source: "mail" });
  // The other person approved app_one too, and looked far more recently than the owner did; and app_three, which the
  // owner never approved, looked at what it can read. None of it is the owner's.
  await event(write, { shape: "schema", at: "2026-11-28T09:00:00.000Z", subject: "other", client: "app_one", grant: "g_other_1" });
  await event(write, { shape: "stream_metadata", at: "2026-11-28T10:00:00.000Z", subject: "other", client: "app_three", grant: "g_other_only" });
  // Not looks: the person's own console and a refused call.
  await event(write, { shape: "schema", at: "2026-11-29T09:00:00.000Z", subject: "owner", client: CONSOLE_OWNER_CLIENT_ID, grant: null });
  await event(write, { type: "query.rejected", shape: "schema", at: "2026-11-29T10:00:00.000Z", subject: "owner", client: "app_two", grant: "g_own_other_app" });
}

async function check(backend: Backend) {
  const owner = await readAppLastReads("owner", RANGE, backend);
  const byId = new Map(owner.map((app) => [app.client_id, app]));
  // The newest look across the owner's approvals of the app, not the other person's newer one.
  assert.equal(byId.get("app_one")?.looked_at, "2026-11-25T09:00:00.000Z");
  // A look never moves the last record read.
  assert.equal(byId.get("app_one")?.last_at, "2026-11-10T09:00:00.000Z");
  // An app that only read records has made no look.
  assert.equal(byId.get("app_two")?.looked_at, null);
  assert.equal(byId.get("app_two")?.last_at, "2026-11-22T09:00:00.000Z");
  // The other person's app, the person's own console and a refused call add nothing.
  assert.ok(!byId.has("app_three"));
  assert.ok(![...byId.keys()].some((id) => id === CONSOLE_OWNER_CLIENT_ID));

  const other = new Map((await readAppLastReads("other", RANGE, backend)).map((app) => [app.client_id, app]));
  assert.equal(other.get("app_one")?.looked_at, "2026-11-28T09:00:00.000Z");
  assert.equal(other.get("app_one")?.last_at, null);
  assert.equal(other.get("app_three")?.looked_at, "2026-11-28T10:00:00.000Z");
  assert.ok(!other.has("app_two"));

  // A look does not depend on the data source filter: it is about the app, not a data source.
  const scoped = new Map((await readAppLastReads("owner", { ...RANGE, connection_id: "mail" }, backend)).map((app) => [app.client_id, app]));
  assert.equal(scoped.get("app_one")?.looked_at, "2026-11-25T09:00:00.000Z");
  // An app filter keeps only that app.
  const filtered = await readAppLastReads("owner", { ...RANGE, client_ids: ["app_two"] }, backend);
  assert.deepEqual(filtered.map((app) => app.client_id), ["app_two"]);
  // A look after the range ends is not read.
  const before = new Map((await readAppLastReads("owner", { ...RANGE, last: "2026-11-21" }, backend)).map((app) => [app.client_id, app]));
  assert.equal(before.get("app_one")?.looked_at, "2026-11-20T09:00:00.000Z");

  // Activity: one look per approval, on the day of its newest call, for this person only.
  const days = await readAppHistory("owner", { ...RANGE, days: 30 }, backend);
  assert.equal(days.mode, "days");
  if (days.mode !== "days") throw new Error("wrong mode");
  assert.deepEqual(
    days.looks.map((look) => [look.grant_id, look.client_id, look.day, look.at]),
    [
      ["g_own_2", "app_one", "2026-11-25", "2026-11-25T09:00:00.000Z"],
      ["g_own_1", "app_one", "2026-11-20", "2026-11-20T09:00:00.000Z"],
    ]
  );
  // A day that has only a look is a day with something to show.
  assert.ok(days.looks.every((look) => days.identities.some((identity) => identity.client_id === look.client_id)));
  const otherDays = await readAppHistory("other", { ...RANGE, days: 30 }, backend);
  if (otherDays.mode !== "days") throw new Error("wrong mode");
  assert.deepEqual(otherDays.looks.map((look) => look.grant_id), ["g_other_only", "g_other_1"]);
  // A page of days lists only the looks on its own days.
  const page = await readAppHistory("owner", { ...RANGE, days: 1 }, backend);
  if (page.mode !== "days") throw new Error("wrong mode");
  assert.deepEqual(page.looks.map((look) => look.grant_id), ["g_own_2"]);
  assert.equal(page.has_more, true);
  // The data source filter hides looks: they are not about one data source.
  const bySource = await readAppHistory("owner", { ...RANGE, days: 30, connection_id: "mail" }, backend);
  if (bySource.mode !== "days") throw new Error("wrong mode");
  assert.deepEqual(bySource.looks, []);
}

test("SQLite: an approval's newest look at what an app can read is kept apart from record reads, per person", async () => {
  initDb();
  try {
    await fixture(async (sql, values) => getDb().prepare(sql).run(...values));
    await check("sqlite");
  } finally {
    closeDb();
  }
});

test(
  "Postgres: an approval's newest look at what an app can read is kept apart from record reads, per person",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" },
  async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_looked_test_${randomUUID().replaceAll("-", "")}`,
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await fixture(async (sql, values) => {
          let n = 0;
          return postgresQuery(sql.replaceAll("?", () => `$${++n}`), values);
        });
        await check("postgres");
      }
    );
  }
);

/** Runs one scenario on SQLite and on PostgreSQL, each in its own empty database. */
function onBothStores(title: string, seed: (write: Write) => Promise<void>, verify: (backend: Backend) => Promise<void>) {
  test(`SQLite: ${title}`, async () => {
    initDb();
    try {
      await seed(async (sql, values) => getDb().prepare(sql).run(...values));
      await verify("sqlite");
    } finally {
      closeDb();
    }
  });
  test(`Postgres: ${title}`, { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
    await withTemporaryPostgresDatabase(
      {
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_looked_test_${randomUUID().replaceAll("-", "")}`,
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await seed(async (sql, values) => {
          let n = 0;
          return postgresQuery(sql.replaceAll("?", () => `$${++n}`), values);
        });
        await verify("postgres");
      }
    );
  });
}

const look = (client: string, shape: string, at: string) => ({ shape, at, subject: "owner", client, grant: null });
const allowed = (client: string, at: string) => ({ type: "consent.approved", shape: "", at, subject: "owner", client, grant: null, source: "mail" });

// Friday 11-20 and Monday 11-23: an app is allowed. Saturday 11-21 and Tuesday 11-24: other apps only look.
async function pagingFixture(write: Write) {
  await event(write, allowed("app_a", "2026-11-20T10:00:00.000Z"));
  await event(write, look("app_c", "schema", "2026-11-21T10:00:00.000Z"));
  await event(write, allowed("app_a", "2026-11-23T10:00:00.000Z"));
  await event(write, look("app_b", "stream_list", "2026-11-24T10:00:00.000Z"));
}

onBothStores(
  "a day on which an app only looked never takes a page from an older access change, and no look is listed twice",
  pagingFixture,
  async (backend) => {
    const range = { ...RANGE, days: 1 };
    const first = await readAppHistory("owner", range, backend);
    if (first.mode !== "days") throw new Error("wrong mode");
    // Tuesday has only a look, so the one-day page is Monday's change; the look rides on it.
    assert.deepEqual(first.changes.map((change) => [change.day, change.client_id]), [["2026-11-23", "app_a"]]);
    assert.deepEqual(first.looks.map((entry) => [entry.day, entry.client_id]), [["2026-11-24", "app_b"]]);
    assert.equal(first.has_more, true);
    assert.equal(first.before_day, "2026-11-23");
    const second = await readAppHistory("owner", { ...range, before: "2026-11-23" }, backend);
    if (second.mode !== "days") throw new Error("wrong mode");
    assert.deepEqual(second.changes.map((change) => [change.day, change.client_id]), [["2026-11-20", "app_a"]]);
    // Saturday's look falls between the two days, so the last page lists it, once.
    assert.deepEqual(second.looks.map((entry) => [entry.day, entry.client_id]), [["2026-11-21", "app_c"]]);
    assert.equal(second.has_more, false);
    // The page of one app is not taken by another app's looks.
    const appA = await readAppHistory("owner", { ...range, client_ids: ["app_a"] }, backend);
    if (appA.mode !== "days") throw new Error("wrong mode");
    assert.deepEqual(appA.changes.map((change) => change.day), ["2026-11-23"]);
    assert.deepEqual(appA.looks, []);
    // Another person's page holds nothing of the owner's.
    const other = await readAppHistory("other", range, backend);
    if (other.mode !== "days") throw new Error("wrong mode");
    assert.deepEqual([other.changes, other.looks], [[], []]);
  }
);

// One approval looks twice on 11-25, at 09:00 and at 18:00, and another app reads records at 18:30.
async function sameDayFixture(write: Write) {
  await event(write, look("app_x", "schema", "2026-11-25T09:00:00.000Z"));
  await event(write, look("app_x", "stream_list", "2026-11-25T18:00:00.000Z"));
  await event(write, { shape: "record_list", at: "2026-11-25T18:30:00.000Z", subject: "owner", client: "app_y", grant: null, source: "mail" });
}

onBothStores("a call after the as-of instant on the same day is neither chosen nor allowed to hide an earlier one", sameDayFixture, async (backend) => {
  const day = { first: "1970-01-01", last: "2026-11-25", offset: 0 };
  const noon = { ...day, as_of: "2026-11-25T12:00:00.000Z" };
  const byId = (rows: Awaited<ReturnType<typeof readAppLastReads>>) => new Map(rows.map((app) => [app.client_id, app]));
  // Without an as-of instant the day runs to its end: the newest call of the day is read.
  assert.equal(byId(await readAppLastReads("owner", day, backend)).get("app_x")?.looked_at, "2026-11-25T18:00:00.000Z");
  // At noon the 18:00 call has not happened yet; the 09:00 call is the fact, and the 18:30 read is not a read.
  const atNoon = byId(await readAppLastReads("owner", noon, backend));
  assert.equal(atNoon.get("app_x")?.looked_at, "2026-11-25T09:00:00.000Z");
  assert.equal(atNoon.has("app_y"), false);
  // A call at exactly the instant counts; one millisecond before it does not.
  assert.equal(byId(await readAppLastReads("owner", { ...day, as_of: "2026-11-25T09:00:00.000Z" }, backend)).get("app_x")?.looked_at, "2026-11-25T09:00:00.000Z");
  assert.equal(byId(await readAppLastReads("owner", { ...day, as_of: "2026-11-25T08:59:59.999Z" }, backend)).has("app_x"), false);
  // Activity reads the same instant.
  const days = await readAppHistory("owner", { ...noon, days: 7 }, backend);
  if (days.mode !== "days") throw new Error("wrong mode");
  assert.deepEqual(days.looks.map((entry) => entry.at), ["2026-11-25T09:00:00.000Z"]);
  assert.deepEqual(days.data, []);
  // A bad instant is bad input, not a server failure.
  await assert.rejects(readAppLastReads("owner", { ...day, as_of: "tomorrow" }, backend), HistoryInputError);
  await assert.rejects(readAppLastReads("owner", { ...day, as_of: "2026-11-25T12:00:00+02:00" }, backend), HistoryInputError);
});
