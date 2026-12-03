// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { readSyncHistory } from "../lib/sync-history.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

type Write = (sql: string, values: unknown[]) => Promise<unknown>;
async function fixture(write: Write) {
  await write(`INSERT INTO connectors(connector_id, manifest, created_at) VALUES ('mail', '{}', '2026-11-01T00:00:00.000Z')`, []);
  // Two people: the install owner holds the mail connections, person_b holds one with a finished run on the same day.
  for (const [id, owner] of [["mail_account", "owner_local"], ["other_account", "owner_local"], ["stranger_account", "person_b"]]) {
    await write(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
      VALUES (?, ?, 'mail', 'Mail', 'account', ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`, [id, owner, id]);
  }
  await write(`INSERT INTO run_history(run_id,connector_instance_id,connector_id,source_json,status,records_emitted,started_at,completed_at)
    VALUES ('stranger_run','stranger_account','mail','{}','succeeded',99,'2026-11-25T01:30:00.000Z','2026-11-25T01:30:00.000Z')`,[]);
  await write(`INSERT INTO run_history(run_id,connector_instance_id,connector_id,source_json,status,started_at)
    VALUES ('now','other_account','mail','{}','running','2026-11-25T03:00:00.000Z')`,[]);
  for (const [id, status, time, trigger, records] of [
    ["one", "succeeded", "2026-11-24T23:30:00.000Z", "manual", 14],
    ["two", "failed", "2026-11-25T01:00:00.000Z", null, 2],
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
  const write: Write = backend === "sqlite" ? async (sql, values) => getDb().prepare(sql).run(...values) : async (sql,values) => { let i=0; return postgresQuery(sql.replaceAll("?",()=>`$${++i}`), values); };
  await write("UPDATE run_history SET connector_error_json=? WHERE run_id='two'", [JSON.stringify({ code: "session_expired", message: "The authenticated session is no longer active." })]);
  await write("UPDATE run_history SET known_gaps_json=? WHERE run_id='one'", [JSON.stringify([{kind:"coverage",reason:"unavailable",stream:"messages",recovery_hint:{retryable:true}},{kind:"informational",reason:"empty",stream:"empty"}])]);
  const input = { first: "2026-11-25", last: "2026-11-25", offset: 120, subject_id: "owner_local" };
  await assert.rejects(()=>readSyncHistory({...input,days:0},backend),RangeError);
  const east = await readSyncHistory(input, backend);
  assert.equal(east.mode, "days");
  if (east.mode !== "days") throw new Error("wrong response");
  assert.equal(east.data.length, 1);
  assert.deepEqual({...east.data[0], evidence: undefined, missing: undefined}, {
    evidence: undefined, missing: undefined,
    day: "2026-11-25", connection_id: "mail_account", connector_id: "mail", ran: 2,
    finished: 1, failed: 1, stopped: 0, interrupted: 0, could_not_start: 2, records: 16,
    last_at: "2026-11-25T01:00:00.000Z", last_outcome: "failed", manual: 1, cause: "auth_failed",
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
  // Each person reads only the runs of connections they own.
  const stranger = await readSyncHistory({ ...input, subject_id: "person_b" }, backend);
  if (stranger.mode !== "days") throw new Error("wrong response");
  assert.deepEqual(stranger.data.map((row) => [row.connection_id, row.records]), [["stranger_account", 99]]);
  assert.equal((await readSyncHistory({ ...input, run_id: "stranger_run" }, backend)).data.length, 0, "a run id from another person's connection finds nothing");
  assert.equal((await readSyncHistory({ ...input, subject_id: "person_b", run_id: "one" }, backend)).data.length, 0);
  assert.equal((await readSyncHistory({ ...input, connection_id: "stranger_account", day: input.first }, backend)).data.length, 0, "another person's connection has no syncs for this person");
  assert.equal((await readSyncHistory({ ...input, first: "1970-01-01", days: 1, subject_id: "nobody" }, backend)).data.length, 0);
  const problems = await readSyncHistory({ ...input, only_problems: true }, backend);
  assert.equal(problems.data.length, 1);
}
test("SQLite sync days use the person's UTC distance and keep attempts separate", async () => {
  initDb();
  try {
    await fixture(async (sql, values) => getDb().prepare(sql).run(...values));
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
