// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { readConnectionSyncs, readSyncHistory } from "../lib/sync-history.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Write = (sql: string, values: unknown[]) => Promise<unknown>;
const sqliteWrite: Write = (sql, values) => Promise.resolve(getDb().prepare(sql).run(...values));

async function seedHistoryConnections(write: Write, connections: readonly (readonly [id: string, owner: string])[]) {
  await write(`INSERT INTO connectors(connector_id, manifest, created_at) VALUES ('mail', '{}', '2026-11-01T00:00:00.000Z')`, []);
  for (const [id, owner] of connections) {
    await write(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
      VALUES (?, ?, 'mail', 'Mail', 'account', ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`, [id, owner, id]);
  }
}

async function fixture(write: Write) {
  // Two people: the install owner holds the mail connections, person_b holds one with a finished run on the same day.
  await seedHistoryConnections(write, [
    ["mail_account", "owner_local"], ["other_account", "owner_local"], ["stranger_account", "person_b"],
  ]);
  await write(`INSERT INTO run_history(run_id,connector_instance_id,connector_id,source_json,status,records_emitted,started_at,completed_at)
    VALUES ('stranger_run','stranger_account','mail','{}','succeeded',99,'2026-11-25T01:30:00.000Z','2026-11-25T01:30:00.000Z')`,[]);
  await write(`INSERT INTO run_history(run_id,connector_instance_id,connector_id,source_json,status,started_at)
    VALUES ('now','other_account','mail','{}','running','2026-11-25T03:00:00.000Z')`,[]);
  for (const [id, status, time, trigger, records] of [
    ["one", "succeeded", "2026-11-24T23:30:00.000Z", "manual", 14],
    ["two", "failed", "2026-11-25T01:00:00.000Z", "scheduled", 2],
    ["three", "skipped", "2026-11-25T02:00:00.000Z", null, 0],
    ["four", "surface_failed", "2026-11-25T02:30:00.000Z", null, 0],
    ["five", "cancelled", "2026-11-23T23:00:00.000Z", null, 3],
    ["six", "abandoned", "2026-11-23T22:00:00.000Z", null, 1],
  ]) {
    await write(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status,
      records_emitted, started_at, completed_at, trigger_kind, failure_reason) VALUES (?, 'mail_account', 'mail', '{}', ?, ?, ?, ?, ?, ?)`,
    [id, status, records, time, time, trigger, status === "failed" ? "auth_failed" : null]);
  }
}
async function check(backend: "sqlite" | "postgres") {
  const write: Write = backend === "sqlite" ? sqliteWrite : async (sql,values) => { let i=0; return postgresQuery(sql.replaceAll("?",()=>`$${++i}`), values); };
  await write("UPDATE run_history SET connector_error_json=? WHERE run_id='two'", [JSON.stringify({ code: "session_expired", message: "The authenticated session is no longer active." })]);
  await write("UPDATE run_history SET known_gaps_json=? WHERE run_id='one'", [JSON.stringify([{kind:"coverage",reason:"unavailable",stream:"messages",recovery_hint:{retryable:true}},{kind:"informational",reason:"empty",stream:"empty"}])]);
  const input = { first: "2026-11-25", last: "2026-11-25", offset: 120, scope: personScopeFromCheckedSubject("owner_local", "owner_session") };
  await assert.rejects(()=>readSyncHistory({...input,days:0},backend),RangeError);
  const east = await readSyncHistory(input, backend);
  assert.equal(east.mode, "days");
  if (east.mode !== "days") throw new Error("wrong response");
  assert.equal(east.data.length, 1);
  assert.deepEqual({...east.data[0], evidence: undefined, missing: undefined}, {
    evidence: undefined, missing: undefined,
    day: "2026-11-25", connection_id: "mail_account", connector_id: "mail", ran: 2,
    finished: 1, failed: 1, stopped: 0, interrupted: 0, could_not_start: 2, records: 16,
    last_at: "2026-11-25T01:00:00.000Z", last_outcome: "failed", last_run_id: "two", last_trigger: "scheduled", manual: 1, cause: "auth_failed",
  });
  assert.deepEqual(east.data[0]?.missing, [{stream:"messages",retryable:true}]);
  assert.equal((east.data[0]?.evidence?.connector_error as {code?:string} | undefined)?.code, "session_expired");
  const single = await readSyncHistory({ ...input, run_id: "one" }, backend);
  assert.equal(single.mode, "syncs"); assert.equal(single.data.length, 1);
  assert.deepEqual(single.data[0]?.missing,[{stream:"messages",retryable:true}]);
  const dates = await readSyncHistory({...input,first:"1970-01-01",days:1},backend);
  assert.equal(dates.first_day,"2026-11-24");
  assert.equal(dates.before_day,"2026-11-25");
  const earlier = await readSyncHistory({...input,first:"1970-01-01",days:1,before:dates.before_day ?? undefined},backend);
  if(earlier.mode!=="days")throw Error("wrong mode");
  assert.equal(earlier.data[0]?.day,"2026-11-24");
  assert.equal(earlier.has_more,false);
  assert.equal((await readSyncHistory({...input,first:"1970-01-01",days:1,before:"2026-11-24"},backend)).data.length,0);
  const west = await readSyncHistory({ ...input, first: "2026-11-24", last: "2026-11-24", offset: -360 }, backend);
  assert.equal(west.mode, "days");
  if (west.mode !== "days") throw new Error("wrong response");
  assert.equal(west.data[0]?.ran, 2);
  assert.equal(west.data[0]?.day, "2026-11-24");
  const detail = await readSyncHistory({ ...input, day: input.first, connection_id: "mail_account", limit: 2 }, backend);
  assert.equal(detail.mode, "syncs");
  assert.equal(detail.has_more, true);
  if (detail.mode !== "syncs") throw new Error("wrong response");
  assert.deepEqual(detail.data.map((row) => row.outcome), ["could_not_start", "could_not_start"]);
  assert.ok(detail.data.every((row) => row.viewer_is_run_owner === true), "the owner's own syncs are marked as theirs");
  const next = await readSyncHistory({ ...input, day: input.first, connection_id: "mail_account", limit: 2, ...(detail.next_cursor ? { cursor: detail.next_cursor } : {}) }, backend);
  assert.equal(next.mode, "syncs");
  if (next.mode !== "syncs") throw new Error("wrong response");
  assert.deepEqual(next.data.map((row) => row.id), ["two", "one"]);
  assert.equal(next.has_more, false);
  assert.equal((await readSyncHistory({ ...input, connection_id: "absent" }, backend)).data.length, 0);
  // The whole history of one connection, sync by sync, without naming a day; a page boundary neither skips nor repeats one.
  const mail = { connection_id: "mail_account", scope: input.scope };
  const every = await readConnectionSyncs(mail, backend);
  assert.deepEqual(every.data.map((row) => row.id), ["four", "three", "two", "one", "five", "six"]);
  assert.equal(every.has_more, false);
  assert.deepEqual(every.data.map((row) => Number(row.records)), [0, 0, 2, 14, 3, 1]);
  const paged: (string | null)[] = [];
  for (let cursor: string | null | undefined; cursor !== null; ) {
    const page = await readConnectionSyncs({ ...mail, limit: 4, ...(cursor ? { cursor } : {}) }, backend);
    paged.push(...page.data.map((row) => row.id));
    cursor = page.next_cursor;
  }
  assert.deepEqual(paged, every.data.map((row) => row.id));
  assert.deepEqual((await readConnectionSyncs({ ...mail, run_id: "two" }, backend)).data.map((row) => row.id), ["two"]);
  assert.deepEqual((await readConnectionSyncs({ ...mail, connection_id: "other_account" }, backend)).data.map((row) => row.outcome), ["syncing"], "a running sync is in the list");
  assert.equal((await readConnectionSyncs({ ...mail, connection_id: "stranger_account" }, backend)).data.length, 0);
  await assert.rejects(() => readConnectionSyncs({ ...mail, limit: 101 }, backend), RangeError);
  // Each person reads only the runs of connections they own.
  const stranger = await readSyncHistory({ ...input, scope: personScopeFromCheckedSubject("person_b", "owner_session") }, backend);
  if (stranger.mode !== "days") throw new Error("wrong response");
  assert.deepEqual(stranger.data.map((row) => [row.connection_id, row.records]), [["stranger_account", 99]]);
  assert.equal((await readSyncHistory({ ...input, run_id: "stranger_run" }, backend)).data.length, 0, "a run id from another person's connection finds nothing");
  assert.equal((await readSyncHistory({ ...input, scope: personScopeFromCheckedSubject("person_b", "owner_session"), run_id: "one" }, backend)).data.length, 0);
  assert.equal((await readSyncHistory({ ...input, connection_id: "stranger_account", day: input.first }, backend)).data.length, 0, "another person's connection has no syncs for this person");
  assert.equal((await readSyncHistory({ ...input, first: "1970-01-01", days: 1, scope: personScopeFromCheckedSubject("nobody", "owner_session") }, backend)).data.length, 0);
  const problems = await readSyncHistory({ ...input, only_problems: true }, backend);
  assert.equal(problems.data.length, 1);
}
test("SQLite sync days use the person's UTC distance and keep attempts separate", async () => {
  initDb();
  try {
    await fixture(sqliteWrite);
    await check("sqlite");
  } finally { closeDb(); }
});
test("Postgres sync days and paging match the SQLite fixture", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_hist_test_${randomUUID().replaceAll("-", "")}`,
    closeConnections: closePostgresStorage,
  }, async (databaseUrl) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    await fixture(async (sql, values) => { let n = 0; return postgresQuery(sql.replaceAll("?", () => `$${++n}`), values); });
    await check("postgres");
  });
});
const ownerDay = { first: "2026-11-25", last: "2026-11-25", offset: 0, scope: personScopeFromCheckedSubject("owner_local", "owner_session") };

test("a day's newest stopped or interrupted sync carries its recorded reason, so the day line can word it", async () => {
  initDb();
  try {
    await seedHistoryConnections(sqliteWrite, [
      ["stopped_account", ownerDay.scope.personId], ["cut_account", ownerDay.scope.personId],
    ]);
    for (const [id, status, time, reason] of [
      ["stop", "cancelled", "2026-11-25T01:00:00.000Z", "owner_cancelled"],
      ["cut", "abandoned", "2026-11-25T02:00:00.000Z", "controller_terminated_before_run_finished"],
    ]) {
      const connection = id === "stop" ? "stopped_account" : "cut_account";
      getDb()
        .prepare(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted, started_at, completed_at, terminal_reason) VALUES (?, ?, 'mail', '{}', ?, 0, ?, ?, ?)`)
        .run(id, connection, status, time, time, reason);
    }
    const days = await readSyncHistory(ownerDay, "sqlite");
    if (days.mode !== "days") throw new Error("wrong response");
    const byConnection = new Map(days.data.map((row) => [row.connection_id, row]));
    assert.equal(byConnection.get("stopped_account")?.last_outcome, "stopped");
    assert.equal(byConnection.get("stopped_account")?.cause, "owner_cancelled");
    assert.equal(byConnection.get("stopped_account")?.evidence?.reason, "owner_cancelled");
    assert.equal(byConnection.get("cut_account")?.last_outcome, "interrupted");
    assert.equal(byConnection.get("cut_account")?.cause, "controller_terminated_before_run_finished");
  } finally { closeDb(); }
});

test("a legacy row with only raw error text keeps it out of the typed reason, in the day and per-run views", async () => {
  initDb();
  try {
    await seedHistoryConnections(sqliteWrite, [
      ["legacy_a", ownerDay.scope.personId], ["legacy_b", ownerDay.scope.personId], ["structured_a", ownerDay.scope.personId],
    ]);
    // No failure_reason or terminal_reason: only free text that happens to name typed codes.
    for (const [id, connection, text] of [
      ["legacy_auth", "legacy_a", "upstream said authentication_error"],
      ["legacy_stop", "legacy_b", "owner_cancelled"],
    ]) {
      getDb()
        .prepare(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted, started_at, completed_at, error) VALUES (?, ?, 'mail', '{}', 'failed', 0, '2026-11-25T01:00:00.000Z', '2026-11-25T01:00:00.000Z', ?)`)
        .run(id, connection, text);
    }
    getDb()
      .prepare(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted, started_at, completed_at, failure_reason, error) VALUES ('structured', 'structured_a', 'mail', '{}', 'failed', 0, '2026-11-25T01:00:00.000Z', '2026-11-25T01:00:00.000Z', 'authentication_error', 'text')`)
      .run();
    const days = await readSyncHistory(ownerDay, "sqlite");
    if (days.mode !== "days") throw new Error("wrong response");
    const day = new Map(days.data.map((row) => [row.connection_id, row]));
    assert.equal(day.get("legacy_a")?.evidence?.reason ?? null, null, "raw text is not a typed reason");
    assert.equal(day.get("legacy_a")?.evidence?.error, "upstream said authentication_error", "the text is kept as text");
    assert.equal(day.get("legacy_b")?.evidence?.reason ?? null, null);
    assert.equal(day.get("structured_a")?.evidence?.reason, "authentication_error", "a structured reason stays typed");
    for (const [run, reason] of [["legacy_auth", null], ["legacy_stop", null], ["structured", "authentication_error"]] as const) {
      const one = await readSyncHistory({ ...ownerDay, run_id: run, connection_id: run === "legacy_auth" ? "legacy_a" : run === "legacy_stop" ? "legacy_b" : "structured_a" }, "sqlite");
      if (one.mode !== "syncs") throw new Error("wrong response");
      assert.equal(one.data[0]?.id, run, "the owner's run is present");
      assert.equal(one.data[0]?.evidence?.reason ?? null, reason, run);
    }
  } finally { closeDb(); }
});

test("the only-problems list keeps a day whose only problem is missing data", async () => {
  initDb();
  try {
    await seedHistoryConnections(sqliteWrite, [["gap_account", ownerDay.scope.personId]]);
    getDb()
      .prepare(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted, started_at, completed_at, known_gaps_json) VALUES ('gap', 'gap_account', 'mail', '{}', 'succeeded', 4, '2026-11-25T01:00:00.000Z', '2026-11-25T01:00:00.000Z', ?)`)
      .run(JSON.stringify([{ kind: "coverage", reason: "unavailable", stream: "messages", recovery_hint: { retryable: true } }]));
    const problems = await readSyncHistory({ ...ownerDay, only_problems: true }, "sqlite");
    if (problems.mode !== "days") throw new Error("wrong response");
    assert.equal(problems.data.length, 1, "a day with missing data is a problem day");
    assert.deepEqual(problems.data[0]?.missing, [{ stream: "messages", retryable: true }]);
  } finally { closeDb(); }
});

test("a sync finishing exactly at midnight belongs to the new day only", async () => {
  initDb();
  try {
    await seedHistoryConnections(sqliteWrite, [["midnight_account", ownerDay.scope.personId]]);
    getDb()
      .prepare(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted, started_at, completed_at) VALUES ('midnight', 'midnight_account', 'mail', '{}', 'succeeded', 1, '2026-11-25T23:59:00.000Z', '2026-11-26T00:00:00.000Z')`)
      .run();
    const before = await readSyncHistory(ownerDay, "sqlite");
    if (before.mode !== "days") throw new Error("wrong response");
    assert.equal(before.data.length, 0, "the midnight sync is not in the day before");
    const after = await readSyncHistory({ ...ownerDay, first: "2026-11-26", last: "2026-11-26" }, "sqlite");
    if (after.mode !== "days") throw new Error("wrong response");
    assert.deepEqual(after.data.map((row) => [row.day, row.finished]), [["2026-11-26", 1]]);
  } finally { closeDb(); }
});

test("a day whose newest sync finished carries no failure reason from an earlier sync", async () => {
  initDb();
  try {
    await seedHistoryConnections(sqliteWrite, [["recovered_account", ownerDay.scope.personId]]);
    for (const [id, status, time, reason] of [
      ["early_fail", "failed", "2026-11-25T01:00:00.000Z", "auth_failed"],
      ["later_ok", "succeeded", "2026-11-25T02:00:00.000Z", null],
    ]) {
      getDb()
        .prepare(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted, started_at, completed_at, failure_reason) VALUES (?, 'recovered_account', 'mail', '{}', ?, 0, ?, ?, ?)`)
        .run(id, status, time, time, reason);
    }
    const days = await readSyncHistory(ownerDay, "sqlite");
    if (days.mode !== "days") throw new Error("wrong response");
    assert.equal(days.data[0]?.last_outcome, "finished");
    assert.equal(days.data[0]?.cause ?? null, null, "the day ended fine, so it names no failure reason");
  } finally { closeDb(); }
});

/** A small seeded generator, so a failure can be repeated. */
function seeded(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state % below;
  };
}

/** Risk: the Sync history page asked once for each day and connection. The one answer must hold exactly what those requests gave. */
async function checkDaysCarryTheirSyncs(backend: "sqlite" | "postgres", write: Write) {
  await seedHistoryConnections(write, [["a", "owner_local"], ["b", "owner_local"], ["theirs", "person_b"]]);
  const next = seeded(20261227);
  const statuses = ["succeeded", "failed", "cancelled", "abandoned", "skipped", "surface_failed", "running"];
  const add = (id: string, connection: string, status: string, at: string, reason: string | null = null) =>
    write(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, records_emitted, started_at, completed_at, trigger_kind, failure_reason, known_gaps_json)
      VALUES (?, ?, 'mail', '{}', ?, ?, ?, ?, 'scheduled', ?, ?)`, [id, connection, status, next(9), at, status === "running" ? null : at, reason,
      JSON.stringify(next(4) ? [] : [{ kind: "coverage", reason: "unavailable", stream: "messages" }])]);
  // Both clock changes of the year, for a zone west and one east of UTC, by the half hour.
  for (const [season, start] of [["spring", "2026-03-07T00:00:00.000Z"], ["summer", "2026-03-28T00:00:00.000Z"], ["autumn", "2026-10-24T00:00:00.000Z"], ["winter", "2026-10-31T00:00:00.000Z"]] as const) {
    for (let index = 0; index < 60; index += 1) {
      const at = new Date(Date.parse(start) + next(4 * 48) * 1_800_000).toISOString();
      const status = statuses[next(statuses.length)] ?? "failed";
      await add(`${season}-${index}`, ["a", "b", "theirs"][next(3)] ?? "a", status, at, status === "failed" ? "auth_failed" : null);
    }
  }
  for (const [connection, count] of [["a", 51], ["b", 50]] as const) {
    for (let index = 0; index < count; index += 1) await add(`full-${connection}-${index}`, connection, "succeeded", new Date(Date.parse("2026-06-10T00:00:00.000Z") + index * 60_000).toISOString());
  }
  // Ended in the same moment, and named against the order in which they were written.
  for (const id of ["tie-z", "tie-m", "tie-b"]) await add(id, "a", "succeeded", "2026-06-11T12:00:00.000Z");
  const scope = personScopeFromCheckedSubject("owner_local", "owner_session");
  const tied: (string | null)[] = [];
  for (let cursor: string | null | undefined; cursor !== null; ) {
    const page = await readSyncHistory({ day: "2026-06-11", first: "2026-06-11", last: "2026-06-11", offset: 0, connection_id: "a", limit: 1, scope, ...(cursor ? { cursor } : {}) }, backend);
    assert.ok(page.mode === "syncs");
    tied.push(...page.data.map((row) => row.id));
    cursor = page.next_cursor;
  }
  assert.deepEqual(tied, ["tie-b", "tie-m", "tie-z"], "page by page, every sync of one moment comes once");
  let compared = 0;
  for (const zone of [{ offset: 0 }, { offset: -330 }, { offset: 0, time_zone: "America/Chicago" }, { offset: 0, time_zone: "Europe/Berlin" }]) {
    for (const [first, last] of [["2026-03-05", "2026-03-13"], ["2026-03-26", "2026-04-02"], ["2026-10-22", "2026-10-29"], ["2026-10-30", "2026-11-05"], ["2026-06-09", "2026-06-11"]] as const) {
      for (const one of [{}, { connection_id: "a" }]) {
        const input = { ...zone, ...one, first, last, scope };
        const together = await readSyncHistory({ ...input, days: 7, with_syncs: true }, backend);
        const plain = await readSyncHistory({ ...input, days: 7 }, backend);
        assert.ok(together.mode === "days" && plain.mode === "days");
        assert.deepEqual(together.data.map((row) => { const bare = { ...row }; delete bare.syncs; delete bare.more_syncs; return bare; }), plain.data, "without its syncs the answer is the usual one");
        for (const row of together.data) {
          const alone = await readSyncHistory({ ...zone, day: row.day, first: row.day, last: row.day, connection_id: row.connection_id, limit: 50, scope }, backend);
          assert.deepEqual(row.syncs, alone.data);
          assert.equal(row.more_syncs, alone.has_more);
          assert.notEqual(row.connection_id, "theirs");
          compared += row.syncs?.length ?? 0;
        }
        if (first === "2026-06-09" && zone.offset === 0 && !zone.time_zone) assert.equal(together.data.find((row) => row.connection_id === "a" && row.day === "2026-06-10")?.more_syncs, true);
      }
    }
  }
  assert.ok(compared > 500, `compared ${compared} syncs`);
  for (const wrong of [{ day: "2026-06-10", connection_id: "a" }, { run_id: "full-a-1" }, { each_sync: true, connection_id: "a" }, { days: 32 }]) {
    await assert.rejects(() => readSyncHistory({ first: "2026-06-10", last: "2026-06-10", offset: 0, scope, days: 7, with_syncs: true, ...wrong }, backend), RangeError);
  }
  await assert.rejects(() => readSyncHistory({ first: "2026-06-10", last: "2026-06-10", offset: 0, scope, with_syncs: true }, backend), RangeError, "without a number of days");
}

test("SQLite: days that carry their syncs hold what one request for each day and connection gives", async () => {
  initDb(":memory:");
  try { await checkDaysCarryTheirSyncs("sqlite", sqliteWrite); } finally { closeDb(); }
});
test("Postgres: days that carry their syncs hold what one request for each day and connection gives", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  await withTemporaryPostgresDatabase({
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_hist_days_${randomUUID().replaceAll("-", "")}`,
    closeConnections: closePostgresStorage,
  }, async (databaseUrl) => {
    await initPostgresStorage({ backend: "postgres", databaseUrl });
    await checkDaysCarryTheirSyncs("postgres", async (sql, values) => { let n = 0; return postgresQuery(sql.replaceAll("?", () => `$${++n}`), values); });
  });
});
