// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** What Activity answers in the cases where a faster search could go wrong, on both stores, and that SQLite's search stays in its index. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { personDayWindow } from "@pdpp/display/date-words";
import { type AppHistoryInput, readAppHistory } from "../lib/app-history.ts";
import { closeDb, getDb, initDb, SQLITE_APP_HISTORY_INDEX } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { rememberedHistoryDay } from "../server/sqlite-functions.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Backend = "sqlite" | "postgres";
type Write = (sql: string, values: unknown[]) => Promise<unknown>;
interface Event { app?: string; at: string; connection?: string; error?: string; grant?: string; shape?: string; trace?: string; type?: string }

const EVENTS: Event[] = [
  // Two apps read at one instant, which is November 29 in Kiritimati and November 27 in Pago Pago.
  { app: "same-a", at: "2026-11-28T10:30:00.000Z", connection: "mail" },
  { app: "same-b", at: "2026-11-28T10:30:00.000Z", connection: "mail" },
  // An app that was only refused, and one that only asked what it can read.
  { app: "refused", at: "2026-11-20T12:00:00.000Z", error: "grant_revoked", type: "query.rejected" },
  { app: "looked", at: "2026-11-18T12:00:00.000Z", shape: "schema" },
  // A bad request is not a refusal: this app does not appear at all.
  { app: "mistaken", at: "2026-11-19T12:00:00.000Z", error: "invalid_request", type: "query.rejected" },
  // The clocks in Chicago go back on November 1: that day has 25 hours, and both of these are in it.
  { app: "same-a", at: "2026-11-01T05:00:00.000Z" },
  { app: "same-a", at: "2026-11-02T05:59:59.999Z" },
  // An old event names its approval and not its app.
  { at: "2026-10-05T12:00:00.000Z", grant: "old-grant" },
  // Times that were stored with a distance to UTC. As text the first is the later one; in truth it is a day earlier.
  { app: "odd", at: "2026-09-12T00:30:00+14:00" },
  { app: "odd", at: "2026-09-11T23:59:00-12:00" },
  // One decision that was written twice counts on the day of its newest event.
  { app: "same-b", at: "2026-08-01T12:00:00.000Z", trace: "decision", type: "consent.approved" },
  { app: "same-b", at: "2026-08-03T12:00:00.000Z", trace: "decision", type: "grant.issued" },
];

async function fill(write: Write): Promise<void> {
  await write("INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at) VALUES (?, 'owner', 'old-app', '{}', 'continuous', '2026-01-01T00:00:00.000Z')", ["old-grant"]);
  for (const [index, event] of EVENTS.entries()) {
    const data = { ...(event.shape ? { query_shape: event.shape } : { query_shape: "record_list", record_count: 2 }), ...(event.error ? { error: { code: event.error } } : {}) };
    // biome-ignore lint/performance/noAwaitInLoops: each event is stored after the one before it.
    await write(`INSERT INTO spine_events(event_id, event_seq, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type,
      actor_id, subject_id, object_type, object_id, status, client_id, grant_id, connector_instance_id, data_json, version)
      VALUES (?, ?, ?, ?, ?, 'test', ?, 'client', 'app', ?, 'query', 'q', 'succeeded', ?, ?, ?, ?, '1')`,
    [`event-${index}`, index + 1, event.type ?? "disclosure.served", event.at, event.at, event.trace ?? `trace-${index}`,
      event.grant ? null : "owner", event.app ?? null, event.grant ?? null, event.connection ?? null, JSON.stringify(data)]);
  }
}

const ALL = { first: "1970-01-01", last: "2026-12-01", offset: 0 };
async function days(backend: Backend, input: Partial<AppHistoryInput>) {
  const page = await readAppHistory("owner", { ...ALL, days: 366, ...input }, backend);
  if (page.mode !== "days") throw new Error("wrong mode");
  return { ...page, read: page.data.map(row => `${row.day} ${row.client_id} ${row.reads}/${row.permission_refusals}`) };
}

async function check(backend: Backend): Promise<void> {
  const utc = await days(backend, { time_zone: "UTC" });
  assert.deepEqual(utc.read, ["2026-11-28 same-a 1/0", "2026-11-28 same-b 1/0", "2026-11-20 refused 0/1", "2026-11-02 same-a 1/0",
    "2026-11-01 same-a 1/0", "2026-10-05 old-app 1/0", "2026-09-12 odd 1/0", "2026-09-11 odd 1/0"]);
  assert.deepEqual(utc.changes.map(row => [row.day, row.change, row.client_id]), [["2026-08-03", "allowed", "same-b"]]);
  assert.deepEqual(utc.looks.map(row => [row.day, row.client_id]), [["2026-11-18", "looked"]]);
  assert.deepEqual([...utc.identities.map(row => row.client_id)].sort(), ["looked", "odd", "old-app", "refused", "same-a", "same-b"]);
  assert.equal(utc.first_day, "2026-08-03");

  const far = async (time_zone: string) => (await days(backend, { days: 1, time_zone })).read;
  assert.deepEqual(await far("Pacific/Kiritimati"), ["2026-11-29 same-a 1/0", "2026-11-29 same-b 1/0"]);
  assert.deepEqual(await far("Pacific/Pago_Pago"), ["2026-11-27 same-a 1/0", "2026-11-27 same-b 1/0"]);

  const longDay = await days(backend, { before: "2026-11-02", days: 1, time_zone: "America/Chicago" });
  assert.deepEqual(longDay.read, ["2026-11-01 same-a 2/0"]);
  assert.equal(longDay.before_day, "2026-11-01");
  const single = await readAppHistory("owner", { ...ALL, client_ids: ["same-a"], day: "2026-11-01", first: "2026-11-01", last: "2026-11-01", time_zone: "America/Chicago" }, backend);
  assert.deepEqual(single.mode === "reads" && single.data.map(row => row.at), ["2026-11-02T05:59:59.999Z", "2026-11-01T05:00:00.000Z"]);

  const mail = await days(backend, { connection_id: "mail", time_zone: "UTC" });
  assert.deepEqual(mail.read, ["2026-11-28 same-a 1/0", "2026-11-28 same-b 1/0"]);
  const none = await days(backend, { connection_id: "never-read", time_zone: "UTC" });
  assert.deepEqual([none.data, none.changes, none.identities, none.first_day], [[], [], [], null]);
}

test("SQLite: Activity's days for equal, far, odd and refused times", async () => {
  initDb();
  try {
    await fill(async (sql, values) => getDb().prepare(sql).run(...values));
    await check("sqlite");
  } finally { closeDb(); }
});

test("PostgreSQL: Activity's days for equal, far, odd and refused times", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  await withTemporaryPostgresDatabase({ closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_hist_answers_${randomUUID().replaceAll("-", "")}` }, async databaseUrl => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    await fill(async (sql, values) => { let index = 0; return postgresQuery(sql.replaceAll("?", () => `$${++index}`), values); });
    await check("postgres");
  });
});

test("a remembered day is the day the calendar gives, to the millisecond at both ends", () => {
  const zones = ["America/Chicago", "America/Goose_Bay", "America/Havana", "America/Sao_Paulo", "Asia/Kathmandu", "Africa/Monrovia", "Australia/Lord_Howe", "Pacific/Apia", "Pacific/Kiritimati", "UTC"];
  const remembered = rememberedHistoryDay();
  // Clock changes, the date Samoa skipped (2011-12-30), Liberia's zone of 44 minutes and 30 seconds, and a leap day.
  const around = ["1971-06-01", "2009-11-01", "2011-12-30", "2018-02-18", "2018-11-04", "2026-03-08", "2026-04-05", "2026-10-04", "2026-11-01", "2028-02-29"];
  for (const zone of zones) {
    for (const date of around) {
      const [start, end] = personDayWindow(`${date}T12:00:00.000Z`, zone)!.bounds();
      const instants = [start - 1, start, start + 1, end - 1, end, end + 1];
      for (let hour = -30; hour <= 54; hour++) instants.push(Date.parse(date) + hour * 3_600_000 + 1_799_999);
      for (const ms of [...instants, ...instants.toReversed()]) {
        const at = new Date(ms).toISOString();
        assert.equal(remembered(at, zone), personDayWindow(at, zone)?.day ?? null, `${at} ${zone}`);
      }
    }
  }
  // In Goose Bay the clocks went back at one minute past midnight, so October 31 came back for 59 minutes of November 1.
  assert.deepEqual(["03:00", "03:01", "03:59", "04:00"].map(time => remembered(`2009-11-01T${time}:00.000Z`, "America/Goose_Bay")),
    ["2009-11-01", "2009-10-31", "2009-10-31", "2009-11-01"]);
  // The same in St. John's, where the clocks went back two hours at one minute past midnight.
  assert.deepEqual(["01:30", "01:31", "03:29", "03:30"].map(time => remembered(`1988-10-30T${time}:00.000Z`, "America/St_Johns")),
    ["1988-10-30", "1988-10-29", "1988-10-29", "1988-10-30"]);
  // Two people in two zones ask about one moment, one right after the other.
  const at = "2026-11-28T10:30:00.000Z";
  assert.deepEqual(["Pacific/Kiritimati", "Pacific/Pago_Pago", "Pacific/Kiritimati"].map(zone => remembered(at, zone)), ["2026-11-29", "2026-11-27", "2026-11-29"]);
});

test("SQLite searches Activity's days and looks inside the index", async () => {
  initDb();
  try {
    await fill(async (sql, values) => getDb().prepare(sql).run(...values));
    const plans: string[] = [];
    const query = async (sql: string, values: unknown[]) => {
      const plan = getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[];
      plans.push(...plan.map(row => row.detail).filter(detail => /^(SCAN|SEARCH) e\b/.test(detail)));
      return { rows: getDb().prepare(sql).all(...values) };
    };
    await readAppHistory("owner", { ...ALL, days: 7, time_zone: "America/Chicago" }, "sqlite", query);
    const [looks, daySearch, page] = plans;
    assert.match(looks ?? "", new RegExp(`USING COVERING INDEX ${SQLITE_APP_HISTORY_INDEX}`));
    assert.match(daySearch ?? "", new RegExp(`USING COVERING INDEX ${SQLITE_APP_HISTORY_INDEX}`));
    assert.match(page ?? "", new RegExp(`USING INDEX ${SQLITE_APP_HISTORY_INDEX}`));
    plans.length = 0;
    await readAppHistory("owner", { ...ALL, client_ids: ["same-a"], day: "2026-11-28", first: "2026-11-28", last: "2026-11-28" }, "sqlite", query);
    assert.equal(plans.length, 2);
    for (const plan of plans) assert.match(plan, new RegExp(`USING INDEX ${SQLITE_APP_HISTORY_INDEX}`));
  } finally { closeDb(); }
});

test("an old event with broken data stops the index, not the server", async () => {
  const folder = mkdtempSync(join(tmpdir(), "app-history-"));
  const warn = mock.method(console, "warn", () => undefined);
  try {
    const path = join(folder, "server.db");
    initDb(path);
    await fill(async (sql, values) => getDb().prepare(sql).run(...values));
    getDb().exec(`DROP INDEX ${SQLITE_APP_HISTORY_INDEX}; UPDATE spine_events SET data_json = '{' WHERE event_id = 'event-0'`);
    closeDb();
    initDb(path);
    const built = () => getDb().prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(SQLITE_APP_HISTORY_INDEX) !== undefined;
    assert.equal(built(), false);
    assert.ok(warn.mock.calls.some(call => String(call.arguments[0]).includes(SQLITE_APP_HISTORY_INDEX)));
    getDb().exec("UPDATE spine_events SET data_json = '{}' WHERE event_id = 'event-0'");
    closeDb();
    initDb(path);
    assert.equal(built(), true, "a later start builds it");
  } finally { warn.mock.restore(); closeDb(); rmSync(folder, { force: true, recursive: true }); }
});
