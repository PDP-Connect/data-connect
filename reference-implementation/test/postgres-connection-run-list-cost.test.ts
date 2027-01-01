// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Opening a source's messages took 13-16 s on a server with a long history. Before it shows a page of records the
 * server asks when that source last succeeded, failed, was cancelled and was abandoned. For a status the source
 * rarely or never had, that read summarized its newest 2,000 runs, 200 at a time, and every page after the first
 * decided the owner again on each of the source's events.
 *
 * On PostgreSQL, for one connection:
 *   - a status it never had is answered by the first page;
 *   - an old run is found however many newer runs ended another way (it was given up as unknown after 2,020);
 *   - each status lists exactly the runs the unfiltered list shows with it, whatever their ends look like;
 *   - a page after a cursor decides the owner once, and another person still gets nothing from it;
 *   - no read goes through the list of ended runs again for each event, however long that list is;
 *   - whether a run ended another way is checked once per run, not on each of its events;
 *   - a run closed unfinished ("abandoned") counts as ended, so many of them do not fill the pages of another status;
 *   - runs whose browser never came up do not fill the pages of another status either;
 *   - an answer about several streams reads each page of a connection's runs once, and two pages at a time at most;
 *   - the newest-first scan is not compiled (PostgreSQL's JIT), which cost half a second per read;
 *   - a read that takes too long is stopped, and its answer is "unknown": no error, and no older time in its place.
 */

import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { postgresOwnerFreshnessRuns } from "../lib/postgres-spine.ts";
import { listSpineCorrelations, type SpineCorrelationPage } from "../lib/spine.ts";
import {
  getLatestConnectorRunSummaryBefore,
  RUN_PAGE_READS_AT_ONCE,
  type RunPageReader,
  sharedRunPages,
} from "../server/connector-run-evidence.ts";
import { buildConnectorAwareFreshness, getConnectorFreshnessEvidence } from "../server/connector-schema-builder.ts";
import { closeDb, initDb } from "../server/db.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  initPostgresStorage,
  postgresQuery,
  runPostgresRunHistoryIndexMaintenance,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import { readRsFreshness } from "../server/rs-freshness.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { learnRunHistoryMissing } from "../server/stores/run-history-freshness-ready.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const OWNER = "owner_local";
const OTHER_PERSON = "person_other";
const CONNECTOR = "run-list-cost";
const BUSY = "cin_run_list_busy";
const MIXED = "cin_run_list_mixed";
const ABANDONED = "cin_run_list_abandoned";
const NO_BROWSER = "cin_run_list_no_browser";
const STREAM = "messages";
const NOW = "2026-10-01T00:00:00.000Z";
/** More successes than the 2,020 runs the freshness read looks at before it gives up, and too many to hash in 64 kB. */
const NEWER_SUCCESSES = 6000;

/** The runs of the mixed connection, newest first: the end events each one has, oldest first. */
const MIXED_ENDS: readonly (readonly [type: string, status: string][])[] = [
  ...Array.from({ length: 12 }, () => [["run.completed", "succeeded"]] as [string, string][]),
  [["run.failed", "failed"], ["run.completed", "succeeded"]],
  [["run.completed", "succeeded"], ["run.failed", "failed"]],
  [["run.completed", "succeeded"], ["run.abandoned", "abandoned"]],
  [["run.completed", "unknown"]],
  [["run.failed", "failed"], ["run.completed", "unknown"]],
  [["run.failed", "failed"], ["run.browser_surface_failed", "surface_failed"]],
  [],
  [["run.abandoned", "abandoned"]],
  [["run.cancelled", "cancelled"]],
  ...Array.from({ length: 12 }, () => [["run.failed", "failed"]] as [string, string][]),
  [["run.completed", "succeeded"]],
  [["run.cancelled", "cancelled"]],
];

const at = (minutes: string) =>
  `to_char(timestamp '2026-01-01' + (${minutes}) * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

async function insertEvents(select: string, params: unknown[]): Promise<void> {
  await postgresQuery(
    `INSERT INTO spine_events(event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
       subject_type, subject_id, object_type, object_id, status, run_id, source_kind, source_id, connector_instance_id,
       data_json, version)
     SELECT run || '_' || step, type, ${at("minute")}, ${at("minute")}, 'scn', run, 'runtime', 'runtime',
            'subject', '${OWNER}', 'run', run, status, run, 'connector', '${CONNECTOR}', connection,
            CASE WHEN type = 'run.started'
                 THEN jsonb_build_object('connector_instance_id', connection, 'scope', '{"streams":[{"name":"${STREAM}"}]}'::jsonb)
                 ELSE jsonb_build_object('connector_instance_id', connection) END, 'reference.spine.v1'
       FROM (${select}) AS e(connection, run, step, type, status, minute)`,
    params
  );
}

async function seed(): Promise<void> {
  await createPeopleStore().adoptInstallOwner(OWNER);
  await postgresQuery("INSERT INTO people(person_id, subject_id, name, created_at) VALUES ($1, $1, 'Other', 1)", [OTHER_PERSON]);
  await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, '{}'::jsonb, $2)", [CONNECTOR, NOW]);
  await postgresQuery(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
       source_binding_key, source_binding_json, created_at, updated_at)
     SELECT id, $2, $3, id, 'active', 'account', id, '{}'::jsonb, $4, $4 FROM unnest($1::text[]) AS id`,
    [[BUSY, MIXED, ABANDONED, NO_BROWSER], OWNER, CONNECTOR, NOW]
  );
  // The busy connection: one failure, then only successes.
  await insertEvents(
    `SELECT '${BUSY}', 'busy_' || lpad(run::text, 5, '0'), step,
            CASE WHEN step = 1 THEN 'run.started' WHEN run = 0 THEN 'run.failed' ELSE 'run.completed' END,
            CASE WHEN step = 1 THEN 'started' WHEN run = 0 THEN 'failed' ELSE 'succeeded' END, run * 10 + step
       FROM generate_series(0, $1::int) run CROSS JOIN generate_series(1, 2) step`,
    [NEWER_SUCCESSES]
  );
  const rows = MIXED_ENDS.flatMap((ends, index) => {
    const run = `mixed_${String(index).padStart(3, "0")}`;
    const minute = (MIXED_ENDS.length - index) * 10;
    return [["run.started", "started"] as const, ...ends].map(([type, status], step) => ({ minute: minute + step, run, status, step, type }));
  });
  await insertEvents(
    `SELECT '${MIXED}', run, step, type, status, minute
       FROM jsonb_to_recordset($1::jsonb) AS r(run text, step int, type text, status text, minute int)`,
    [JSON.stringify(rows)]
  );
  // More runs than one page of 5 looks at (20), all closed unfinished.
  await insertEvents(
    `SELECT '${ABANDONED}', 'abandoned_' || run, step, CASE step WHEN 1 THEN 'run.started' ELSE 'run.abandoned' END,
            CASE step WHEN 1 THEN 'started' ELSE 'abandoned' END, run * 10 + step
       FROM generate_series(1, 30) run CROSS JOIN generate_series(1, 2) step`,
    []
  );
  // One success, then 30 runs whose browser never came up: they never started, and this is their only end. The newest
  // two also have an end of their own, which decides their status.
  await insertEvents(
    `SELECT '${NO_BROWSER}', 'no_browser_' || lpad(run::text, 2, '0'), step,
            CASE WHEN run = 0 THEN (ARRAY['run.started', 'run.completed'])[step]
                 WHEN step = 1 THEN 'run.browser_surface_requested' WHEN step = 2 THEN 'run.browser_surface_failed'
                 WHEN run = 31 THEN 'run.failed' ELSE 'run.cancelled' END,
            CASE WHEN run = 0 THEN (ARRAY['started', 'succeeded'])[step]
                 WHEN step = 1 THEN 'starting_surface' WHEN step = 2 THEN 'surface_failed'
                 WHEN run = 31 THEN 'failed' ELSE 'cancelled' END, run * 10 + step
       FROM generate_series(0, 32) run CROSS JOIN generate_series(1, 3) step WHERE step < 3 OR run > 30`,
    []
  );
  await postgresQuery("ANALYZE spine_events");
}

function runs(connectorInstanceId: string, filters: Record<string, unknown>, subjectId = OWNER): Promise<SpineCorrelationPage> {
  return listSpineCorrelations("run", { connectorInstanceId, sourceId: CONNECTOR, sourceKind: "connector", subjectId, ...filters });
}

async function everyRun(connectorInstanceId: string, status?: string | readonly string[]): Promise<{ id: string; status: string }[]> {
  const found: { id: string; status: string }[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page += 1) {
    const result: SpineCorrelationPage = await runs(connectorInstanceId, { cursor, limit: 3, ...(status ? { status } : {}) });
    found.push(...result.summaries.map((run) => ({ id: String(run.run_id), status: run.status })));
    if (!result.hasMore) {
      return found;
    }
    cursor = result.nextCursor;
  }
  throw new Error("the list did not end");
}

interface Sent {
  readonly jit: string;
  readonly params: unknown[];
  readonly text: string;
}

/** The statements that contain `marker`, each with the JIT setting in force on its connection when it ran. */
async function capture(marker: string, run: () => Promise<unknown>): Promise<Sent[]> {
  const sent: Sent[] = [];
  type Query = (this: unknown, ...args: unknown[]) => Promise<{ rows: { jit: string }[] }>;
  const proto = pg.Client.prototype as unknown as { query: Query };
  const original = proto.query;
  proto.query = function (this: unknown, ...args: unknown[]) {
    const [text, params] = args;
    if (typeof text === "string" && text.includes(marker)) {
      // Queued on the same connection just ahead of the statement, so it reads the setting the statement gets.
      original
        .call(this, "SHOW jit")
        .then((result) => sent.push({ jit: String(result.rows[0]?.jit), params: Array.isArray(params) ? params : [], text }));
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

/** Runs `run` with a short limit on the reads of one connection's runs; reads that `slow` picks out never finish in it. */
async function withSlowReads<T>(slow: (text: string, params: unknown[]) => boolean, run: () => Promise<T>): Promise<T> {
  type Query = (this: unknown, ...args: unknown[]) => unknown;
  const proto = pg.Client.prototype as unknown as { query: Query };
  const original = proto.query;
  const limit = process.env.PDPP_CONNECTION_RUN_READ_TIMEOUT_MS;
  process.env.PDPP_CONNECTION_RUN_READ_TIMEOUT_MS = "300";
  let stopped = 0;
  proto.query = function (this: unknown, ...args: unknown[]) {
    const [text, params] = args;
    if (typeof text === "string" && text.includes("FROM spine_events") && Array.isArray(params) && slow(text, params)) {
      stopped += 1;
      return original.call(this, "SELECT pg_sleep(20)");
    }
    return original.apply(this, args);
  };
  try {
    const result = await run();
    assert.ok(stopped > 0, "a read was made slow");
    return result;
  } finally {
    proto.query = original;
    if (limit === undefined) delete process.env.PDPP_CONNECTION_RUN_READ_TIMEOUT_MS;
    else process.env.PDPP_CONNECTION_RUN_READ_TIMEOUT_MS = limit;
  }
}

const skip = configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is unset; the PostgreSQL profile runs this file";

test("one connection's runs are found by status without reading its whole history", { skip }, async (t) => {
  await withTemporaryPostgresDatabase(
    {
      closeConnections: closePostgresStorage,
      connectionString: configuredPostgresTestUrl as string,
      databaseName: `pdpp_test_run_list_${process.pid}_${Date.now().toString(36)}`,
    },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      try {
        await seed();

        await t.test("PostgreSQL rejects a null event id and keeps the run intact", async () => {
          await assert.rejects(postgresQuery("UPDATE spine_events SET event_id = NULL WHERE event_id = 'busy_06000_2'"), {
            code: "23502",
            column: "event_id",
          });
          const page = await runs(BUSY, { limit: 1 });
          assert.equal(page.summaries[0]?.id, "busy_06000");
          assert.equal(page.summaries[0]?.event_count, 2);
        });

        await t.test("owner freshness selects first ended pair rather than a later event", async () => {
          const a="cin_freshness_a", b="cin_freshness_b";
          await postgresQuery(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
            source_binding_key, source_binding_json, created_at, updated_at)
            SELECT id, $2, $3, id, 'active','account',id,'{}'::jsonb,$4,$4 FROM unnest($1::text[]) AS id`, [[a,b],OWNER,CONNECTOR,NOW]);
          await insertEvents(`SELECT * FROM (VALUES
            ('${a}','fresh_old',1,'run.started','started',1),
            ('${a}','fresh_old',2,'run.completed','succeeded',2),
            ('${a}','fresh_old',3,'run.failed','failed',99),
            ('${a}','fresh_shared',1,'run.started','started',3),
            ('${a}','fresh_shared',2,'run.completed','succeeded',4),
            ('${b}','fresh_shared',10,'run.started','started',120),
            ('${b}','fresh_shared',11,'run.completed','succeeded',121),
            ('${a}','fresh_open',1,'run.started','started',150),
            ('${a}','fresh_fail',1,'run.started','started',6),
            ('${a}','fresh_fail',2,'run.cancelled','cancelled',7)
          ) AS e(connection,run,step,type,status,minute)`,[]);
          await postgresQuery(`INSERT INTO run_history(run_id,connector_instance_id,connector_id,source_json,status,started_at,completed_at,actor_type)
           SELECT run,instance,$3,'{}'::jsonb,status,${at("started")},CASE WHEN ended IS NULL THEN NULL ELSE ${at("ended")} END,'local_device'
           FROM (VALUES ('fresh_old',$1,'succeeded',1,2),('fresh_shared',$1,'succeeded',3,4),
             ('fresh_shared',$2,'succeeded',120,121),('fresh_open',$1,'running',150,NULL),
             ('fresh_fail',$1,'cancelled',6,7),('fresh_skip',$1,'skipped',10,11),
             (NULL,$1,'succeeded',30,31)) AS h(run,instance,status,started,ended)`,[a,b,CONNECTOR]);
          const scope=personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER } });
          const filters={connectorInstanceId:a,sourceKind:"connector",sourceId:CONNECTOR,status:"succeeded"};
          const success=await postgresOwnerFreshnessRuns(scope,filters,5);
          assert.deepEqual(success?.map(row=>[row.run_id,row.status,row.last_at]),[
            ["fresh_shared","succeeded","2026-01-01T00:04:00.000Z"],
            ["fresh_old","succeeded","2026-01-01T01:39:00.000Z"],
          ]);
          assert.deepEqual((await postgresOwnerFreshnessRuns(scope,{...filters,status:["failed","cancelled","abandoned"]},5))?.map(row=>row.run_id),["fresh_fail"]);
          assert.deepEqual(await postgresOwnerFreshnessRuns(scope,{...filters,status:"abandoned"},5),[]);

          // A run closed after a restart: the closing event names no source, so neither its time nor its place in the
          // event log is the run's own. The place decides whether a run that ended later can be missing here.
          await insertEvents(`SELECT * FROM (VALUES
            ('${a}','fresh_closed',1,'run.started','started',200),
            ('${a}','fresh_closed',2,'run.abandoned','abandoned',300)
          ) AS e(connection,run,step,type,status,minute)`,[]);
          await postgresQuery("UPDATE spine_events SET source_kind = NULL, source_id = NULL WHERE event_id = 'fresh_closed_2'");
          await postgresQuery(`INSERT INTO run_history(run_id,connector_instance_id,connector_id,source_json,status,started_at,completed_at,actor_type)
            VALUES ('fresh_closed',$1,$2,'{}'::jsonb,'abandoned',${at("200")},${at("300")},'runtime')`,[a,CONNECTOR]);
          const own=await postgresQuery("SELECT event_seq FROM spine_events WHERE event_id = 'fresh_closed_1'");
          assert.deepEqual((await postgresOwnerFreshnessRuns(scope,{...filters,status:"abandoned"},5))?.map(row=>[row.last_at,row.last_seq]),
            [["2026-01-01T03:20:00.000Z",Number(own.rows[0]?.event_seq)]]);
        });

        await t.test("stream freshness reads the events of a page once for its times and scope", async (pageTest) => {
          await postgresQuery(`INSERT INTO run_history(run_id, connector_instance_id, connector_id, source_json, status, started_at, completed_at, actor_type)
            SELECT run_id, connector_instance_id, source_id, '{}'::jsonb, status, occurred_at, occurred_at, 'runtime'
            FROM spine_events WHERE connector_instance_id = $1 AND event_type = 'run.completed'`, [BUSY]);
          await runPostgresRunHistoryIndexMaintenance();
          await postgresQuery("ANALYZE run_history");
          await assertPageReads(50);
          // Instance and connector go together. With several connectors the planner can
          // underestimate the matches and probe every run before sorting the first page.
          await postgresQuery(`UPDATE run_history SET connector_id = 'other_' || (id % 12),
            connector_instance_id = 'other_instance_' || (id % 12)
            WHERE connector_instance_id = $1 AND run_id < 'busy_04501'`, [BUSY]);
          pageTest.after(async () => {
            await postgresQuery(`UPDATE run_history SET connector_instance_id = $1, connector_id = $2
              WHERE run_id LIKE 'busy_%' AND connector_instance_id LIKE 'other_instance_%'`, [BUSY, CONNECTOR]);
            await postgresQuery("ANALYZE run_history");
          });
          await postgresQuery("ANALYZE run_history");
          await assertPageReads(500);
        });

        async function assertPageReads(limit: number) {
          const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER } });
          const filters = { connectorInstanceId: BUSY, sourceId: CONNECTOR, sourceKind: "connector", status: "succeeded" };
          const reference = await postgresQuery(`SELECT run_id FROM run_history
            WHERE connector_instance_id = $1 AND connector_id = $2 AND status = 'succeeded' AND completed_at IS NOT NULL
            ORDER BY COALESCE(completed_at, started_at) DESC, id DESC LIMIT $3`, [BUSY, CONNECTOR, limit]);
          const [read] = await capture("FROM run_history", async () => {
            const page = await postgresOwnerFreshnessRuns(person, filters, limit);
            assert.equal(page?.length, limit);
            assert.deepEqual(page.map(row => row.run_id), reference.rows.map(row => row.run_id));
            assert.equal(page[0]?.run_id, "busy_06000");
            assert.deepEqual(page[0]?.run_scope, [{ name: STREAM }]);
          });
          assert.ok(read);
          interface Plan {
            "Relation Name"?: string;
            "Actual Rows": number;
            "Actual Loops": number;
            "Rows Removed by Filter"?: number;
            Plans?: Plan[];
          }
          const plan = await withPostgresTransaction(async (client) => {
            await client.query("SET LOCAL jit = off");
            const result = await client.query<{ "QUERY PLAN": { Plan: Plan }[] }>(
              `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${read.text}`, read.params
            );
            return result.rows[0]?.["QUERY PLAN"][0]?.Plan;
          });
          assert.ok(plan);
          function rowsRead(node: Plan, table: string): number {
            const rows = node["Relation Name"] === table ? (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"] : 0;
            return rows + (node.Plans ?? []).reduce((n, child) => n + rowsRead(child, table), 0);
          }
          assert.equal(rowsRead(plan, "run_history"), limit);
          assert.match(JSON.stringify(plan), /idx_pg_run_history_instance_completed/);
          const visited = rowsRead(plan, "spine_events");
          // One existence check plus the start and end per run. Separate scans for each timestamp read seven.
          assert.ok(visited >= 2 * limit && visited <= 3 * limit, `read ${visited} event rows for ${limit} runs`);
        }

        await t.test("a status the connection never had is answered by the first page", async () => {
          const page = await runs(BUSY, { limit: 5, status: "cancelled" });
          assert.deepEqual(page.summaries, []);
          assert.equal(page.hasMore, false, "every run ended another way, so there is nothing to page through");
        });

        await t.test("a failure older than 2,020 newer successes is found", async () => {
          const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER } });
          const found = await getLatestConnectorRunSummaryBefore(CONNECTOR, person, "failed", BUSY, Number.POSITIVE_INFINITY, {
            name: STREAM,
          });
          assert.deepEqual(found, { last_at: "2026-01-01T00:02:00.000Z", status: "failed" });
        });

        await t.test("each status lists exactly the runs shown with it", async () => {
          const all = await everyRun(MIXED);
          assert.equal(all.length, MIXED_ENDS.length);
          assert.deepEqual(new Set(all.map((run) => run.status)), new Set(["succeeded", "failed", "abandoned", "cancelled"]));
          // "surface_failed" is no status of these runs: a run with another end shows that one.
          for (const status of ["succeeded", "failed", "abandoned", "cancelled", "surface_failed"]) {
            assert.deepEqual(await everyRun(MIXED, status), all.filter((run) => run.status === status), status);
          }
          for (const statuses of [["failed", "cancelled", "abandoned"], ["succeeded", "surface_failed"]]) {
            assert.deepEqual(await everyRun(MIXED, statuses), all.filter((run) => statuses.includes(run.status)), statuses.join());
          }
        });

        await t.test("one lease read answers for every run of a page without an end", async () => {
          const sent = await capture("controller_active_runs", async () => {
            const page = await runs(MIXED, { limit: 50 });
            assert.equal(page.summaries.length, MIXED_ENDS.length);
          });
          assert.equal(sent.length, 1);
          assert.ok(sent[0]);
          assert.deepEqual([...(sent[0].params[0] as string[])].sort(), ["mixed_015", "mixed_018"]);
        });

        await t.test("a page after a cursor decides the owner once, and only the owner gets it", async () => {
          const first = await runs(BUSY, { limit: 5 });
          assert.ok(first.nextCursor);
          const [statement] = await capture("HAVING", async () => {
            const second = await runs(BUSY, { cursor: first.nextCursor, limit: 5 });
            assert.deepEqual(
              second.summaries.map((run) => run.run_id),
              [5, 6, 7, 8, 9].map((back) => `busy_${String(NEWER_SUCCESSES - back).padStart(5, "0")}`)
            );
          });
          assert.ok(statement, "the statement of the second page was captured");
          const plan = await postgresQuery<{ "QUERY PLAN": string }>(`EXPLAIN ${statement.text}`, statement.params);
          const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
          assert.ok(!text.includes("connector_instances"), `the owner is not looked up for the rows\n${text}`);
          const other = await runs(BUSY, { cursor: first.nextCursor, limit: 5 }, OTHER_PERSON);
          assert.deepEqual(other.summaries, []);
        });

        await t.test("no read goes through the ended runs again for each event", async () => {
          const first = await runs(BUSY, { limit: 5 });
          const sent = await capture("FROM spine_events", async () => {
            for (const status of ["succeeded", "failed", "abandoned", "cancelled"]) {
              await runs(BUSY, { limit: 5, status });
              await runs(BUSY, { cursor: first.nextCursor, limit: 5, status });
            }
          });
          const reads = sent.filter((statement) => statement.text.includes("spine_events ended"));
          assert.ok(reads.length >= 8, `each status is read with and without a cursor (${reads.length} reads)`);
          for (const { params, text } of reads) {
            // A list too long for this memory cannot be hashed: 6,000 runs here stand for the 150,000 of a real server.
            const plan = await withPostgresTransaction(async (client) => {
              await client.query("SET LOCAL work_mem = '64kB'");
              await client.query("SET LOCAL hash_mem_multiplier = 1");
              const explained = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${text}`, params);
              return explained.rows.map((row) => row["QUERY PLAN"]).join("\n");
            });
            // In an expression a subplan reads "(hashed SubPlan 1)" when it is built once, "(SubPlan 1)" when it is not.
            assert.doesNotMatch(plan, /(?<!hashed )SubPlan \d+\)/u, `${text}\n${plan}`);
          }
        });

        await t.test("whether a run ended another way is checked once per run, not once per event", async () => {
          const first = await runs(BUSY, { limit: 5 });
          const sent = await capture("spine_events ended", async () => {
            await runs(BUSY, { limit: 5, status: "cancelled" });
            await runs(BUSY, { cursor: first.nextCursor, limit: 5, status: "cancelled" });
          });
          assert.ok(sent.length >= 2, "the first page and a page after a cursor were read");
          const checks: number[] = [];
          for (const { params, text } of sent) {
            const plan = await withPostgresTransaction(async (client) => {
              // Index lookups only, so the plan counts the checks: one loop is one check.
              await client.query("SET LOCAL enable_hashjoin = off");
              await client.query("SET LOCAL enable_mergejoin = off");
              const explained = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, TIMING OFF) ${text}`, params);
              return explained.rows.map((row) => row["QUERY PLAN"]).join("\n");
            });
            const loops = [...plan.matchAll(/on spine_events ended .*loops=(\d+)/gu)].map((found) => Number(found[1]));
            assert.ok(loops.length > 0, `the plan reads the ended runs\n${plan}`);
            checks.push(...loops);
          }
          // Each run has two events, so a check per event would make about 12,000.
          assert.ok(Math.max(...checks) > 1, "at least one read checks more than one run");
          assert.ok(Math.max(...checks) <= NEWER_SUCCESSES + 1, `checks per read: ${checks.join(", ")}`);
        });

        await t.test("runs closed unfinished do not fill the pages of another status", async () => {
          const page = await runs(ABANDONED, { limit: 5, status: "failed" });
          assert.deepEqual(page.summaries, []);
          assert.equal(page.hasMore, false, "every run is known to have ended another way");
          assert.equal((await everyRun(ABANDONED, "abandoned")).length, 30);
        });

        await t.test("runs whose browser never came up do not fill the pages of another status", async () => {
          const all = await everyRun(NO_BROWSER);
          assert.equal(all.length, 33);
          for (const status of ["succeeded", "failed", "cancelled", "abandoned", "surface_failed"]) {
            assert.deepEqual(await everyRun(NO_BROWSER, status), all.filter((run) => run.status === status), status);
          }
          const page = await runs(NO_BROWSER, { limit: 5, status: "abandoned" });
          assert.equal(page.hasMore, false, "every run is known to have ended another way");
        });

        await t.test("streams that share an answer share its reads, and the answers stay the same", async () => {
          const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER } });
          const instanceIds = [BUSY, MIXED, ABANDONED, NO_BROWSER];
          const freshness = (name: string, runs?: RunPageReader) =>
            readRsFreshness({ audience: "owner", connectorId: CONNECTOR, instanceIds, person, ...(runs ? { runs } : {}), stream: { name } });
          const names = [STREAM, "never collected"];
          const alone = [await freshness(STREAM), await freshness("never collected")];
          assert.ok(alone[0]?.some((entry) => entry.last_success_at && entry.last_failure_at));
          const keys: string[] = [];
          let atOnce = 0;
          let most = 0;
          const pages = sharedRunPages(async (kind, filters) => {
            keys.push(JSON.stringify(filters));
            atOnce += 1;
            most = Math.max(most, atOnce);
            try {
              return await listSpineCorrelations(kind, filters);
            } finally {
              atOnce -= 1;
            }
          });
          assert.deepEqual(await Promise.all(names.map((name) => freshness(name, pages))), alone);
          assert.equal(new Set(keys).size, keys.length, "no page is read twice");
          assert.equal(most, RUN_PAGE_READS_AT_ONCE);
        });

        await t.test("a failure time is unknown, not an older one, when its read is stopped", async () => {
          const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER } });
          const freshness = () =>
            readRsFreshness({ audience: "owner", connectorId: CONNECTOR, instanceIds: [MIXED], person, stream: { name: STREAM } });
          const [whole] = await freshness();
          assert.ok(whole?.last_success_at && whole.last_failure_at);
          const asksFor = (status: string) => (_text: string, params: unknown[]) => params.some((param) => Array.isArray(param) && param.includes(status));
          const [stopped] = await withSlowReads(asksFor("failed"), freshness);
          assert.deepEqual(stopped, { ...whole, last_failure_at: null });
          const [noSuccess] = await withSlowReads(asksFor("succeeded"), freshness);
          assert.deepEqual(noSuccess, { ...whole, last_success_at: null });
        });

        await t.test("the schema says unknown when a run read is stopped, in the scan or in the totals", async () => {
          const evidence = () =>
            getConnectorFreshnessEvidence({
              connectionIds: [MIXED],
              manifest: { capabilities: { refresh_policy: { maximum_staleness_seconds: 60 } } },
              ownerSubjectId: OWNER,
              storageBinding: { connector_id: CONNECTOR },
            });
          assert.notEqual(buildConnectorAwareFreshness(await evidence(), NOW).status, "unknown");
          for (const statement of ["WITH batch AS", "AS event_count"]) {
            const stopped = await withSlowReads((text) => text.includes(statement), evidence);
            assert.deepEqual(buildConnectorAwareFreshness(stopped, NOW), { status: "unknown" }, statement);
          }
        });

        await t.test("the newest-first scan runs with JIT off, for one connection and for the whole list", async () => {
          const sent = await capture("WITH batch AS", async () => {
            await runs(BUSY, { limit: 5 });
            await listSpineCorrelations("trace", { limit: 6, subjectId: OWNER });
          });
          assert.deepEqual(sent.map((statement) => statement.jit), ["off", "off"]);
        });

        await t.test("a failure time is unknown when the newest unsuccessful run does not say which streams it had", async () => {
          const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER } });
          // The newest unsuccessful run of this connection failed; the next one was abandoned.
          await postgresQuery("UPDATE spine_events SET data_json = data_json - 'scope' WHERE run_id = 'mixed_013'");
          const [entry] = await readRsFreshness({ audience: "owner", connectorId: CONNECTOR, instanceIds: [MIXED], person, stream: { name: STREAM } });
          assert.ok(entry?.last_success_at);
          assert.equal(entry.last_failure_at, null);
        });

        // Last, because what is learned here holds for the rest of the process.
        await t.test("the table of finished syncs gives the owner and an app the answers of the event log", async () => {
          const source = "cin_freshness_gap";
          await postgresQuery(`INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind,
            source_binding_key, source_binding_json, created_at, updated_at)
            VALUES ($1, $2, $3, $1, 'active', 'account', $1, '{}'::jsonb, $4, $4)`, [source, OWNER, CONNECTOR, NOW]);
          // The first sync has no row. The last one ended in the hour that is still open at `now`.
          await insertEvents(`SELECT * FROM (VALUES
            ('${source}','gap_missing',1,'run.started','started',10), ('${source}','gap_missing',2,'run.completed','succeeded',11),
            ('${source}','gap_done',1,'run.started','started',20), ('${source}','gap_done',2,'run.completed','succeeded',21),
            ('${source}','gap_failed',1,'run.started','started',30), ('${source}','gap_failed',2,'run.progress_reported','in_progress',31),
            ('${source}','gap_failed',3,'run.abandoned','abandoned',50),
            ('${source}','gap_lost_browser',1,'run.started','started',52), ('${source}','gap_lost_browser',2,'run.browser_surface_failed','surface_failed',55),
            ('${source}','gap_unnamed_end',1,'run.started','started',56), ('${source}','gap_unnamed_end',2,'run.completed','unknown',57),
            ('${source}','gap_no_browser',1,'run.browser_surface_requested','starting_surface',60),
            ('${source}','gap_no_browser',2,'run.browser_surface_failed','surface_failed',61),
            ('${source}','gap_open',1,'run.started','started',70), ('${source}','gap_open',2,'run.completed','succeeded',71)
          ) AS e(connection, run, step, type, status, minute)`, []);
          // The server closed this one after a restart: that event names no source.
          await postgresQuery("UPDATE spine_events SET source_kind = NULL, source_id = NULL WHERE run_id = 'gap_failed' AND event_type = 'run.abandoned'");
          await postgresQuery(`INSERT INTO run_history(run_id,connector_instance_id,connector_id,source_json,status,started_at,completed_at,actor_type)
            SELECT run, $1, $2, '{}'::jsonb, status, ${at("ended - 1")}, ${at("ended")}, 'runtime'
            FROM (VALUES ('gap_done','succeeded',21), ('gap_failed','abandoned',50), ('gap_lost_browser','surface_failed',55),
              ('gap_unnamed_end','unknown',57), ('gap_no_browser','surface_failed',61), ('gap_open','succeeded',71)) AS h(run, status, ended)`, [source, CONNECTOR]);
          const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER } });
          const read = (audience: "client" | "owner", name: string) =>
            readRsFreshness({ audience, connectorId: CONNECTOR, instanceIds: [source], now: Date.parse("2026-01-01T01:30:00.000Z"), person, stream: { name } });
          const answers = async () => [await read("owner", STREAM), await read("client", STREAM), await read("owner", "never_synced"), await read("client", "never_synced")];
          const fromLog = await answers();
          assert.deepEqual(fromLog.slice(0, 2), [
            [{ instance_id: source, last_failure_at: "2026-01-01T00:57:00.000Z", last_success_at: "2026-01-01T01:11:00.000Z" }],
            [{ instance_id: source, last_success_at: "2026-01-01T00:00:00.000Z" }],
          ]);

          const missing = await postgresQuery<{ seq: string }>("SELECT MAX(event_seq)::text AS seq FROM spine_events WHERE run_id = 'gap_missing'");
          await learnRunHistoryMissing(() => Promise.resolve(new Map([[source, Number(missing.rows[0]?.seq)]])));
          assert.deepEqual(await answers(), fromLog);
          assert.deepEqual(
            await capture("WITH batch AS", async () => [await read("owner", STREAM), await read("client", STREAM)]),
            [],
            "the event log is not searched for these"
          );
          assert.ok((await capture("WITH batch AS", () => read("client", "never_synced"))).length > 0, "a missing sync could be the answer here");
          const failed = { connectorInstanceId: source, sourceKind: "connector", sourceId: CONNECTOR, status: ["failed", "cancelled", "abandoned"] };
          assert.deepEqual((await postgresOwnerFreshnessRuns(person, failed, 5))?.map((run) => [run.run_id, run.status, run.last_at]), [
            ["gap_unnamed_end", "failed", "2026-01-01T00:57:00.000Z"],
            ["gap_lost_browser", "failed", "2026-01-01T00:55:00.000Z"],
            ["gap_failed", "abandoned", "2026-01-01T00:31:00.000Z"],
          ]);
        });
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});
