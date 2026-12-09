// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";

/**
 * The Home reads (the app list's last reads and the grants' reading rows, and the apps' access counts) have two
 * ways to run on PostgreSQL: the statements that visit every served event, used until the combination index is
 * valid, and the skip scan over that index, used after. They must return the same rows. This builds a database
 * shaped like production's served events (no connection id on the event, a requested connection on about 1 in 100,
 * several apps, grants and people, legacy events with no app or no person), reads it both ways, and compares.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Client } from "pg";

import { type AppHistoryInput, readAppReadingProjection } from "../lib/app-history.ts";
import type { AppAccessEventRow } from "../lib/app-access.ts";
import {
  APP_ACCESS_EVENTS_SQL,
  APP_ACCESS_RECENT_EVENTS_SQL,
  mergeServedPairs,
  postgresListAppAccess,
} from "../lib/postgres-spine.ts";
import {
  __forgetReadPathIndexDefinitionsForTest,
  __readPathIndexProbeStateForTest,
  __setReadPathIndexProbeDeadlineMsForTest,
  __setReadPathIndexProbeHookForTest,
  closePostgresStorage,
  forgetPostgresReadIndexValidity,
  getPostgresPool,
  initPostgresStorage,
  isPostgresReadIndexValid,
  postgresQuery,
  REVOKED_GRANT_INDEX_NAME,
  runPostgresRunHistoryIndexMaintenance,
  SERVED_COMBINATION_INDEX_NAME,
  SERVED_TIME_INDEX_NAME,
  SPINE_HOME_READ_INDEXES,
} from "../server/postgres-storage.ts";
import { CONSOLE_OWNER_CLIENT_ID, LEGACY_POLYFILL_OWNER_CLIENT_ID } from "../server/reference-local-defaults.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-11-30T00:00:00.000Z";
const ALL_TIME: AppHistoryInput = { first: "0001-01-01", last: "9999-12-30", offset: 0 };
const SPINE_INDEXES = SPINE_HOME_READ_INDEXES.map((index) => index.name);
const SKIP_SCAN = /WITH RECURSIVE combos/;
const UNIQUE_BUILD_FAILURE = /could not create unique index|duplicate key/;

function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Three owners' worth of shapes in one install: `owner` (the person read for), `other` (another person with a grant on
// the same app), and events with no grant, app or person at all.
const SEED = `
INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at) VALUES
  ('g_o1', 'owner', 'app_a', '{}', 'continuous', '2026-01-01T00:00:00.000Z'),
  ('g_o2', 'owner', 'app_a', '{}', 'continuous', '2026-01-01T00:00:00.000Z'),
  ('g_o3', 'owner', 'app_b', '{}', 'continuous', '2026-01-01T00:00:00.000Z'),
  ('g_o4', 'owner', 'app_b', '{}', 'continuous', '2026-01-01T00:00:00.000Z'),
  ('g_o5', 'owner', 'app_c', '{}', 'continuous', '2026-01-01T00:00:00.000Z'),
  ('g_o6', 'owner', 'app_d', '{}', 'continuous', '2026-01-01T00:00:00.000Z'),
  ('g_x1', 'other', 'app_a', '{}', 'continuous', '2026-01-01T00:00:00.000Z'),
  ('g_x2', 'other', 'app_e', '{}', 'continuous', '2026-01-01T00:00:00.000Z');

INSERT INTO spine_events (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
    object_type, object_id, status, grant_id, client_id, subject_id, connector_instance_id, source_id, source_kind,
    data_json, version)
SELECT 'served_' || n, 'disclosure.served', t, t, 's', 'tr' || (n % 2000), 'client', 'x', 'query', 'q', 'succeeded',
    grant_id,
    -- A fifth of grant reads predate client attribution: the app comes from the grant.
    CASE WHEN grant_id IS NOT NULL THEN CASE WHEN n % 5 = 0 THEN NULL ELSE grant_client END
         ELSE (ARRAY['app_a', 'app_b', '${CONSOLE_OWNER_CLIENT_ID}', '${LEGACY_POLYFILL_OWNER_CLIENT_ID}', NULL])[1 + n % 5] END,
    CASE WHEN grant_id IS NOT NULL THEN CASE WHEN n % 7 = 0 THEN NULL ELSE grant_subject END
         ELSE (ARRAY['owner', 'other', 'owner', NULL])[1 + n % 4] END,
    CASE WHEN n % 97 = 0 THEN 'cin_' || (n % 3) ELSE NULL END,
    (ARRAY['mail', 'calendar', 'notes', NULL, 'files'])[1 + n % 5],
    CASE WHEN (ARRAY['mail', 'calendar', 'notes', NULL, 'files'])[1 + n % 5] IS NULL THEN NULL
         ELSE (ARRAY['connector', 'provider_native'])[1 + n % 2] END,
    CASE WHEN n % 13 = 0 THEN '{}'::jsonb
         ELSE jsonb_build_object('query_shape',
           (ARRAY['record_list', 'search', 'schema', 'stream_list', 'connector_list', 'stream_metadata', 'record_detail'])[1 + n % 7]) END
      || CASE WHEN n % 101 = 0 THEN jsonb_build_object('requested_connection_id', 'cin_req' || (n % 4)) ELSE '{}'::jsonb END,
    '1'
FROM (
  SELECT n,
    to_char(timestamp '2026-11-30 00:00:00' - interval '60 days' + ((CASE WHEN n % 50 = 0 THEN 1000 ELSE n * 7919 END) % 5184000) * interval '1 second',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t,
    (ARRAY['g_o1', 'g_o2', 'g_o3', 'g_o4', 'g_o5', 'g_o6', 'g_x1', 'g_x2', NULL, NULL])[1 + n % 10] AS grant_id,
    (ARRAY['app_a', 'app_a', 'app_b', 'app_b', 'app_c', 'app_d', 'app_a', 'app_e', NULL, NULL])[1 + n % 10] AS grant_client,
    (ARRAY['owner', 'owner', 'owner', 'owner', 'owner', 'owner', 'other', 'other', NULL, NULL])[1 + n % 10] AS grant_subject
  FROM generate_series(1, 6000) AS n
) s;

-- Events the reads must ignore, and the revocations the access read counts.
INSERT INTO spine_events (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
    object_type, object_id, status, grant_id, client_id, subject_id, connector_instance_id, data_json, version)
SELECT 'rejected_' || n, 'query.rejected', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z', 's', 'rj' || n, 'client', 'x',
    'query', 'q', 'failed', 'g_o1', 'app_a', 'owner', NULL, '{}'::jsonb, '1'
FROM generate_series(1, 50) AS n;
INSERT INTO spine_events (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
    object_type, object_id, status, grant_id, client_id, subject_id, connector_instance_id, data_json, version) VALUES
  ('revoked_1', 'grant.revoked', '2026-11-10T00:00:00.000Z', '2026-11-10T00:00:00.000Z', 's', 'rv1', 'owner', 'o', 'grant', 'g_o2', 'succeeded', 'g_o2', NULL, 'owner', NULL, '{}', '1'),
  ('revoked_2', 'grant.revoked', '2026-11-12T00:00:00.000Z', '2026-11-12T00:00:00.000Z', 's', 'rv2', 'owner', 'o', 'grant', 'g_o4', 'succeeded', 'g_o4', NULL, 'owner', 'cin_0', '{}', '1'),
  ('revoked_3', 'grant.revoked', '2026-11-12T00:00:00.000Z', '2026-11-12T00:00:00.000Z', 's', 'rv3', 'owner', 'o', 'grant', 'g_x1', 'succeeded', 'g_x1', NULL, 'other', NULL, '{}', '1'),
  ('revoked_4', 'grant.revoked', '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', 's', 'rv4', 'owner', 'o', 'grant', 'g_o2', 'succeeded', 'g_o2', NULL, 'owner', NULL, '{}', '1');
-- Served events dated after "now": the 7-day count stops at now, the reading rows do not.
INSERT INTO spine_events (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
    object_type, object_id, status, grant_id, client_id, subject_id, connector_instance_id, source_id, source_kind, data_json, version)
SELECT 'future_' || n, 'disclosure.served', '2027-01-0' || (1 + n % 9) || 'T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 's', 'fu' || n, 'client', 'x',
    'query', 'q', 'succeeded', 'g_o' || (1 + n % 6), 'app_a', 'owner', NULL, 'mail', 'connector', '{"query_shape":"record_list"}'::jsonb, '1'
FROM generate_series(1, 20) AS n;
-- Empty strings are values, not missing: an older statement kept them as they were, so these must come out the same.
INSERT INTO spine_events (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
    object_type, object_id, status, grant_id, client_id, subject_id, connector_instance_id, source_id, source_kind, data_json, version) VALUES
  ('empty_1', 'disclosure.served', '2026-11-25T01:00:00.000Z', '2026-11-25T01:00:00.000Z', 's', 'em1', 'client', 'x', 'query', 'q', 'succeeded', NULL, '', 'owner', NULL, 'mail', 'connector', '{"query_shape":"record_list"}', '1'),
  ('empty_2', 'disclosure.served', '2026-11-25T02:00:00.000Z', '2026-11-25T02:00:00.000Z', 's', 'em2', 'client', 'x', 'query', 'q', 'succeeded', NULL, 'app_a', 'owner', NULL, '', '', '{"query_shape":"record_list"}', '1'),
  ('empty_3', 'disclosure.served', '2026-11-25T03:00:00.000Z', '2026-11-25T03:00:00.000Z', 's', 'em3', 'client', 'x', 'query', 'q', 'succeeded', NULL, 'app_b', 'owner', NULL, 'files', 'provider_native', '{"query_shape":"record_list","requested_connection_id":""}', '1'),
  ('empty_4', 'disclosure.served', '2026-11-25T04:00:00.000Z', '2026-11-25T04:00:00.000Z', 's', 'em4', 'client', 'x', 'query', 'q', 'succeeded', NULL, 'app_a', 'owner', '', 'notes', 'provider_native', '{"query_shape":"record_list"}', '1'),
  ('empty_5', 'disclosure.served', '2026-11-25T05:00:00.000Z', '2026-11-25T05:00:00.000Z', 's', 'em5', 'client', 'x', 'query', 'q', 'succeeded', '', 'app_c', 'owner', NULL, 'mail', 'connector', '{"query_shape":"record_list"}', '1'),
  ('empty_6', 'disclosure.served', '2026-11-25T06:00:00.000Z', '2026-11-25T06:00:00.000Z', 's', 'em6', 'client', 'x', 'query', 'q', 'succeeded', 'g_o1', '', 'owner', NULL, 'calendar', 'connector', '{"query_shape":"record_list"}', '1'),
  ('empty_7', 'disclosure.served', '2026-11-25T07:00:00.000Z', '2026-11-25T07:00:00.000Z', 's', 'em7', 'client', 'x', 'query', 'q', 'succeeded', 'g_o3', 'app_b', 'owner', NULL, 'mail', 'connector', '{"requested_connection_id":"","query_shape":""}', '1');
ANALYZE spine_events;
`;

interface Rows {
  rows: unknown[];
}
const statements = () => {
  const log: string[] = [];
  const params: unknown[][] = [];
  const query = (sql: string, values: unknown[]): Promise<Rows> => {
    log.push(sql);
    params.push(values);
    return postgresQuery(sql, values);
  };
  return { log, params, query };
};
const byJson = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();

/** Both read results in a shape that does not depend on the order the database returned rows in. */
async function readBothWays(subject: string, input: AppHistoryInput) {
  const { log, params, query } = statements();
  const reading = await readAppReadingProjection(personScopeFromCheckedSubject(subject, "owner_session"), input, "postgres", query);
  return {
    params,
    apps: byJson(reading.apps.map((app) => ({ ...app, sources: byJson(app.sources) }))),
    grants: byJson(reading.grants),
    sql: log,
  };
}

if (configuredPostgresTestUrl) {
  test("the Home reads return the same rows from the combination index as from the statements that visit every served event", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_home_idx_${randomUUID().replaceAll("-", "")}`,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery(SEED);
        forgetPostgresReadIndexValidity();

        // Inputs that change what the statement must filter: every day, a window (with a time zone shift), two apps, one
        // connection (a source id, and a requested connection), another person, and a person with nothing.
        const inputs: [string, string, AppHistoryInput][] = [
          ["owner", "all time", ALL_TIME],
          ["owner", "a window", { first: "2026-10-20", last: "2026-11-05", offset: 120 }],
          ["owner", "the last week", { first: "2026-11-23", last: "2026-11-30", offset: 0 }],
          ["owner", "two apps", { ...ALL_TIME, client_ids: ["app_a", "app_c"] }],
          ["owner", "a source", { ...ALL_TIME, connection_id: "mail" }],
          ["owner", "a requested connection", { ...ALL_TIME, connection_id: "cin_req1" }],
          ["owner", "an app and a source", { ...ALL_TIME, client_ids: ["app_b"], connection_id: "files" }],
          ["other", "another person", ALL_TIME],
          ["nobody", "a person with no data", ALL_TIME],
        ];

        // 1. Before the index exists, every read uses the statements that visit every served event.
        assert.equal(await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME), false);
        const before = new Map<string, Awaited<ReturnType<typeof readBothWays>>>();
        for (const [subject, name, input] of inputs) {
          // biome-ignore lint/performance/noAwaitInLoops: the reads run one at a time so each statement log is its own.
          const read = await readBothWays(subject, input);
          assert.ok(
            !read.sql.some((sql) => sql.includes("combos")),
            `${name}: no index yet, so the older statements run`
          );
          before.set(name, read);
        }
        const accessBefore = await postgresListAppAccess(personScopeFromCheckedSubject("owner", "owner_session"), NOW);
        const otherAccessBefore = await postgresListAppAccess(personScopeFromCheckedSubject("other", "owner_session"), NOW);
        const ownerApps = await postgresQuery<{ n: number }>(
          `SELECT count(*)::int AS n FROM spine_events WHERE event_type = 'disclosure.served' AND subject_id = 'owner'
             AND client_id IN ('${CONSOLE_OWNER_CLIENT_ID}', '${LEGACY_POLYFILL_OWNER_CLIENT_ID}')`
        );
        assert.ok(
          (ownerApps.rows[0]?.n ?? 0) > 0,
          "the seed has the owner's own apps reading, which are not apps to list"
        );
        const listed = (before.get("all time")?.apps ?? []).map(
          (app) => (JSON.parse(app) as { client_id: string }).client_id
        );
        assert.ok(
          ![CONSOLE_OWNER_CLIENT_ID, LEGACY_POLYFILL_OWNER_CLIENT_ID].some((id) => listed.includes(id)),
          `and neither is listed (${listed.join(",")})`
        );
        assert.ok(before.get("all time")?.apps.length, "the seed has apps with reads");
        assert.ok(before.get("all time")?.grants.length, "the seed has grants with reads");
        assert.ok(accessBefore.length > 0, "the seed has app access");
        assert.ok(
          accessBefore.some((app) => app.reads_last_7_days > 0),
          "the seed has reads in the last 7 days"
        );

        // 2. Build the indexes the way a start-up does, in the background and without blocking writes.
        await runPostgresRunHistoryIndexMaintenance();
        forgetPostgresReadIndexValidity();
        for (const name of SPINE_INDEXES) {
          // biome-ignore lint/performance/noAwaitInLoops: three look-ups, in order.
          assert.equal(await isPostgresReadIndexValid(name), true, `${name} is valid after the build`);
        }

        // 3. After it, the same reads come from the index, one statement for the reading rows, and give the same rows.
        for (const [subject, name, input] of inputs) {
          // biome-ignore lint/performance/noAwaitInLoops: the reads run one at a time so each statement log is its own.
          const read = await readBothWays(subject, input);
          assert.equal(read.sql.length, 1, `${name}: one statement now`);
          assert.match(read.sql[0] ?? "", SKIP_SCAN, `${name}: it is the skip scan`);
          const was = before.get(name);
          assert.deepEqual(read.apps, was?.apps, `${name}: same apps and sources`);
          assert.deepEqual(read.grants, was?.grants, `${name}: same grants`);
          if (name === "all time") {
            // The key's expressions must be the index's, or the walk would scan the table instead of stepping through it.
            const plan = await postgresQuery<{ "QUERY PLAN": string }>(`EXPLAIN ${read.sql[0]}`, read.params[0]);
            assert.ok(
              plan.rows.some((row) => row["QUERY PLAN"].includes(SERVED_COMBINATION_INDEX_NAME)),
              "the skip scan reads the combination index"
            );
          }
        }
        const { log, query } = statements();
        const accessAfter = await postgresListAppAccess(personScopeFromCheckedSubject("owner", "owner_session"), NOW, query as typeof postgresQuery);
        assert.ok(
          log.some((sql) => sql.includes("COALESCE(SUM(p.reads), 0)")),
          "the access counts read the small indexes"
        );
        assert.ok(!log.some((sql) => sql.includes("COUNT(*) FILTER")), "and no longer visit every served event");
        assert.deepEqual(accessAfter, accessBefore, "same app access for the person");
        // The projection hides some of what the rows carry (a revocation on a grant that is still active, a connection with
        // no reads in 7 days), so the rows themselves are compared too, as the access read takes them.
        const rowKey = (row: AppAccessEventRow) =>
          JSON.stringify([
            row.grant_id,
            row.connector_instance_id,
            row.last_read_at,
            row.revoked_at,
            Number(row.reads_last_7_days),
          ]);
        const since = new Date(Date.parse(NOW) - 7 * 86_400_000).toISOString();
        const reading = await readAppReadingProjection(personScopeFromCheckedSubject("owner", "owner_session"), ALL_TIME, "postgres");
        const oldRows = (await postgresQuery<AppAccessEventRow>(APP_ACCESS_EVENTS_SQL, ["owner", since, NOW])).rows;
        const newRows = (await postgresQuery<AppAccessEventRow>(APP_ACCESS_RECENT_EVENTS_SQL, ["owner", since, NOW]))
          .rows;
        assert.ok(
          oldRows.some((row) => row.revoked_at),
          "the seed revokes grants"
        );
        assert.ok(
          oldRows.some((row) => Number(row.reads_last_7_days) === 0 && !row.revoked_at),
          "the seed has pairs with no recent read"
        );
        assert.ok(
          newRows.length < oldRows.length,
          "the recent-events statement alone omits the pairs only the reading rows know"
        );
        assert.deepEqual(
          mergeServedPairs(newRows, reading.grants).map(rowKey).sort(),
          oldRows.map(rowKey).sort(),
          "the same (grant, connection) rows with the same revocations and 7-day counts"
        );
        assert.deepEqual(
          await postgresListAppAccess(personScopeFromCheckedSubject("other", "owner_session"), NOW),
          otherAccessBefore,
          "same app access for another person"
        );

        // 4. Nothing of another person comes back: a person with no grants and no events of their own gets nothing, and
        //    what `owner` gets names no grant of `other`.
        assert.deepEqual((await readBothWays("nobody", ALL_TIME)).grants, []);
        const ownerGrants = (await readBothWays("owner", ALL_TIME)).grants.map((row) => JSON.parse(row).grant_id);
        assert.ok(ownerGrants.length > 0);
        assert.ok(!ownerGrants.some((id: string) => id.startsWith("g_x")), "no grant of another person in the rows");
      }
    );
  });

  test("the Home reads use the older statements while a Home read index is missing or invalid, and the next build repairs it", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_home_idx_${randomUUID().replaceAll("-", "")}`,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery(SEED);
        await runPostgresRunHistoryIndexMaintenance();
        forgetPostgresReadIndexValidity();
        const withIndex = await readBothWays("owner", ALL_TIME);
        assert.match(withIndex.sql[0] ?? "", SKIP_SCAN);

        // An interrupted CONCURRENTLY build leaves an INVALID index under the name (a unique build over duplicate keys
        // fails the same way): the reads must not use it, and the next build drops and rebuilds it.
        await postgresQuery(`DROP INDEX ${SERVED_COMBINATION_INDEX_NAME}`);
        await assert.rejects(
          postgresQuery(
            `CREATE UNIQUE INDEX CONCURRENTLY ${SERVED_COMBINATION_INDEX_NAME} ON spine_events (trace_id) WHERE event_type = 'disclosure.served'`
          ),
          UNIQUE_BUILD_FAILURE
        );
        forgetPostgresReadIndexValidity();
        assert.equal(
          await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME),
          false,
          "an invalid index is not valid"
        );
        const during = await readBothWays("owner", ALL_TIME);
        assert.ok(!during.sql.some((sql) => sql.includes("combos")), "the older statements run while it is invalid");
        assert.deepEqual(
          { apps: during.apps, grants: during.grants },
          { apps: withIndex.apps, grants: withIndex.grants }
        );
        assert.deepEqual(
          await postgresListAppAccess(personScopeFromCheckedSubject("owner", "owner_session"), NOW),
          await postgresListAppAccess(personScopeFromCheckedSubject("owner", "owner_session"), NOW, postgresQuery)
        );

        // A missing index of the three that the access counts need sends only the access read back to its older statement.
        await runPostgresRunHistoryIndexMaintenance();
        forgetPostgresReadIndexValidity();
        assert.equal(await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME), true, "the next build repaired it");
        await postgresQuery(`DROP INDEX ${REVOKED_GRANT_INDEX_NAME}`);
        forgetPostgresReadIndexValidity();
        const { log, query } = statements();
        await postgresListAppAccess(personScopeFromCheckedSubject("owner", "owner_session"), NOW, query as typeof postgresQuery);
        assert.ok(
          log.some((sql) => sql.includes("COUNT(*) FILTER")),
          "without the revocation index the access counts use the older statement"
        );
        assert.ok(
          log.some((sql) => sql.includes("combos")),
          "while the reading rows still use the skip scan"
        );
        assert.equal(await isPostgresReadIndexValid(SERVED_TIME_INDEX_NAME), true);
      }
    );
  });

  test("one read index failing to build does not stop the others, and each failure is logged", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_home_idx_${randomUUID().replaceAll("-", "")}`,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery(SEED);
        // Learn the expected definitions on this database before deliberately breaking its schema.
        await runPostgresRunHistoryIndexMaintenance();
        await postgresQuery(`DROP INDEX ${SPINE_INDEXES.join(", ")}`);
        // The two run-history indexes come first in the build order; both read this column, so both fail to build.
        await postgresQuery("ALTER TABLE run_history RENAME COLUMN connector_instance_id TO connector_instance_id_moved");
        const lines: string[] = [];
        await runPostgresRunHistoryIndexMaintenance({ log: (line: string) => lines.push(line) });
        forgetPostgresReadIndexValidity();
        for (const name of ["idx_pg_run_history_instance_latest", "idx_pg_run_history_instance_completed"]) {
          assert.ok(
            lines.some((line) => line.includes(name) && line.includes("failed (retryable)")),
            `${name}: the failure is logged by name`
          );
        }
        for (const name of SPINE_INDEXES) {
          // biome-ignore lint/performance/noAwaitInLoops: three look-ups, in order.
          assert.equal(await isPostgresReadIndexValid(name), true, `${name} is built although earlier indexes failed`);
        }
      }
    );
  });

  test("a read index under the right name with another definition is not used, and the next build replaces it", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_home_idx_${randomUUID().replaceAll("-", "")}`,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery(SEED);
        // What an earlier release (or a person) may have left: the combination index as the first version of the key built it
        // (an empty string for NULL), and the time index without its predicate.
        await postgresQuery(
          `CREATE INDEX ${SERVED_COMBINATION_INDEX_NAME} ON spine_events (
             (coalesce(grant_id, '')), (coalesce(client_id, '')), (coalesce(connector_instance_id, '')), (coalesce(source_id, '')),
             (coalesce(source_kind, '')), (coalesce(subject_id, '')), (coalesce(data_json->>'requested_connection_id', '')),
             (coalesce(data_json->>'query_shape', '')), occurred_at DESC) WHERE event_type = 'disclosure.served'`
        );
        await postgresQuery(`CREATE INDEX ${SERVED_TIME_INDEX_NAME} ON spine_events (occurred_at)`);
        forgetPostgresReadIndexValidity();
        for (const name of [SERVED_COMBINATION_INDEX_NAME, SERVED_TIME_INDEX_NAME]) {
          // biome-ignore lint/performance/noAwaitInLoops: two look-ups, in order.
          assert.equal(await isPostgresReadIndexValid(name), false, `${name}: valid, but not the index this code builds`);
        }
        const during = await readBothWays("owner", ALL_TIME);
        assert.ok(!during.sql.some((sql) => sql.includes("combos")), "reads stay on the older statements until it is replaced");

        const lines: string[] = [];
        await runPostgresRunHistoryIndexMaintenance({ log: (line: string) => lines.push(line) });
        forgetPostgresReadIndexValidity();
        for (const name of [SERVED_COMBINATION_INDEX_NAME, SERVED_TIME_INDEX_NAME]) {
          assert.ok(
            lines.some((line) => line.includes(name) && line.includes("differently defined")),
            `${name}: the build says it replaces it`
          );
          // biome-ignore lint/performance/noAwaitInLoops: two look-ups, in order.
          assert.equal(await isPostgresReadIndexValid(name), true, `${name} is replaced by the right index`);
        }
        const after = await readBothWays("owner", ALL_TIME);
        assert.match(after.sql[0] ?? "", SKIP_SCAN, "the reads now use the skip scan");
        assert.deepEqual({ apps: after.apps, grants: after.grants }, { apps: during.apps, grants: during.grants });

        // Built as written, an index is left alone: a second build neither drops nor rebuilds anything.
        const again: string[] = [];
        await runPostgresRunHistoryIndexMaintenance({ log: (line: string) => again.push(line) });
        assert.ok(!again.some((line) => line.includes("dropping") || line.includes("built ")), "nothing is rebuilt");
      }
    );
  });

  test("a Home read does not wait for the index definition probe, however slow it is, even with one free pool connection", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_home_idx_${randomUUID().replaceAll("-", "")}`,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery(SEED);
        await runPostgresRunHistoryIndexMaintenance();
        // A new process: the indexes are built and valid, but the definitions they must have are not known yet, and finding
        // them is made to stall (a lock, a slow server).
        __forgetReadPathIndexDefinitionsForTest();
        forgetPostgresReadIndexValidity();
        let release: () => void = () => undefined;
        let probeStarted = false;
        __setReadPathIndexProbeHookForTest(async () => {
          probeStarted = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        });
        // The pool has 8 connections; seven are busy, so Home reads have one slot. A probe that took a pooled connection
        // would hold that slot while stalled and the read would queue behind it.
        const busy = await Promise.all(Array.from({ length: 7 }, () => getPostgresPool().connect()));
        try {
          const stalled = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error("the read waited for the stalled probe")), 5000).unref();
          });
          const during = await Promise.race([readBothWays("owner", ALL_TIME), stalled]);
          assert.ok(
            !during.sql.some((sql) => sql.includes("combos")),
            "the read used the older statements: the definitions are not known"
          );
          assert.equal(probeStarted, true, "the read started the probe in the background");
          const access = await postgresListAppAccess(personScopeFromCheckedSubject("owner", "owner_session"), NOW);
          assert.ok(access.length > 0, "the access read also returned");

          // Once the probe finishes, the next read uses the index. The answer cache is not cleared while waiting, so an
          // answer remembered from the time the definitions were unknown would keep the reads on the older statements.
          release();
          const deadline = Date.now() + 20_000;
          let valid = false;
          while (!valid && Date.now() < deadline) {
            // biome-ignore lint/performance/noAwaitInLoops: poll until the background probe has finished.
            valid = await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME);
            if (!valid) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
          assert.equal(valid, true, "the index is used once its definition is known");
          const after = await readBothWays("owner", ALL_TIME);
          assert.match(after.sql[0] ?? "", SKIP_SCAN);
          assert.deepEqual({ apps: after.apps, grants: after.grants }, { apps: during.apps, grants: during.grants });
        } finally {
          for (const client of busy) {
            client.release();
          }
          release();
          __setReadPathIndexProbeHookForTest(null);
        }
      }
    );
  });

  test("a read and the background build that start cold share one definition probe", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_home_idx_${randomUUID().replaceAll("-", "")}`,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery(SEED);
        await runPostgresRunHistoryIndexMaintenance();
        __forgetReadPathIndexDefinitionsForTest();
        forgetPostgresReadIndexValidity();
        let probes = 0;
        let openGate: () => void = () => undefined;
        const newGate = () => new Promise<void>((resolve) => {
          openGate = resolve;
        });
        let gate = newGate();
        __setReadPathIndexProbeHookForTest(async () => {
          probes += 1;
          await gate;
        });
        try {
          // The read starts the probe and gets the older statements; the build starts while it is in flight.
          assert.equal(await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME), false);
          assert.equal(__readPathIndexProbeStateForTest().inFlight, true, "the read started a probe");
          const joined = runPostgresRunHistoryIndexMaintenance();
          // The build reaches the probe (and joins it) before the probe is allowed to finish.
          await new Promise((resolve) => setImmediate(resolve));
          openGate();
          await joined;
          assert.equal(probes, 1, "the build joined the probe the read started");
          assert.equal(__readPathIndexProbeStateForTest().known, true);
          assert.equal(await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME), true);

          // And the other way round: the build starts cold, a read arrives while it probes.
          __forgetReadPathIndexDefinitionsForTest();
          forgetPostgresReadIndexValidity();
          probes = 0;
          gate = newGate();
          const build = runPostgresRunHistoryIndexMaintenance();
          while (probes === 0) {
            // biome-ignore lint/performance/noAwaitInLoops: poll until the build's probe has started.
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.equal(await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME), false);
          openGate();
          await build;
          assert.equal(probes, 1, "the read joined the probe the build started");
        } finally {
          __setReadPathIndexProbeHookForTest(null);
        }
      }
    );
  });

  test("a probe from a closed storage session cannot publish after storage reopens", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_home_idx_${randomUUID().replaceAll("-", "")}`,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        __forgetReadPathIndexDefinitionsForTest();
        const started = deferredSignal();
        const resume = deferredSignal();
        const ended = deferredSignal();
        let probeStarted = false;
        __setReadPathIndexProbeHookForTest(async (client) => {
          (client as Client).once("end", ended.resolve);
          probeStarted = true;
          started.resolve();
          await resume.promise;
        });
        try {
          assert.equal(await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME), false);
          await started.promise;
          await closePostgresStorage();
          await initPostgresStorage({ backend: "postgres", databaseUrl });
          assert.equal(__readPathIndexProbeStateForTest().inFlight, false, "the new storage session does not join the old probe");
          resume.resolve();
          await ended.promise;
          await new Promise((resolve) => setImmediate(resolve));
          assert.equal(__readPathIndexProbeStateForTest().known, false, "the old probe did not publish definitions");
        } finally {
          __setReadPathIndexProbeHookForTest(null);
          resume.resolve();
          if (probeStarted) {
            await ended.promise;
          }
        }
      }
    );
  });

  test("a completed probe drops its database connection if graceful close stalls", async (context) => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_home_idx_${randomUUID().replaceAll("-", "")}`,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        __forgetReadPathIndexDefinitionsForTest();
        const closing = deferredSignal();
        let probeClient: Client | undefined;
        __setReadPathIndexProbeHookForTest((probe) => {
          const client = probe as Client;
          probeClient = client;
          context.mock.method(client, "end", () => {
            closing.resolve();
            return new Promise<void>(() => undefined);
          });
          return Promise.resolve();
        });
        try {
          assert.equal(await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME), false);
          await closing.promise;
          const until = Date.now() + 5000;
          while (__readPathIndexProbeStateForTest().inFlight && Date.now() < until) {
            // biome-ignore lint/performance/noAwaitInLoops: wait for the probe's close deadline.
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.equal(__readPathIndexProbeStateForTest().inFlight, false);
          const { applicationName } = __readPathIndexProbeStateForTest();
          const sessions = async () =>
            (
              await postgresQuery<{ n: number }>(
                "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database()",
                [applicationName]
              )
            ).rows[0]?.n;
          // biome-ignore lint/performance/noAwaitInLoops: give the server time to see the closed socket.
          while ((await sessions()) !== 0 && Date.now() < until) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.equal(await sessions(), 0, "the probe's connection is gone even though end never resolved");
        } finally {
          __setReadPathIndexProbeHookForTest(null);
          context.mock.restoreAll();
          await probeClient?.end();
        }
      }
    );
  });

  test("a probe whose reply never arrives is torn down by the client-side deadline, and a later probe can run", async () => {
    await withTemporaryPostgresDatabase(
      {
        closeConnections: closePostgresStorage,
        connectionString: configuredPostgresTestUrl as string,
        databaseName: `dc_home_idx_${randomUUID().replaceAll("-", "")}`,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        await postgresQuery(SEED);
        await runPostgresRunHistoryIndexMaintenance();
        __forgetReadPathIndexDefinitionsForTest();
        forgetPostgresReadIndexValidity();
        // The probe's own statement limit is 5 s; the client gives up after 300 ms, long before it.
        __setReadPathIndexProbeDeadlineMsForTest(300);
        __setReadPathIndexProbeHookForTest((client) => client.query("SELECT pg_sleep(60)").then(() => undefined));
        const { applicationName } = __readPathIndexProbeStateForTest();
        const sessions = async () =>
          Number(
            (
              await postgresQuery<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", [
                applicationName,
              ])
            ).rows[0]?.n
          );
        try {
          const started = Date.now();
          assert.equal(await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME), false, "the read does not wait");
          assert.equal(__readPathIndexProbeStateForTest().inFlight, true);
          while (__readPathIndexProbeStateForTest().inFlight && Date.now() - started < 4000) {
            // biome-ignore lint/performance/noAwaitInLoops: poll until the deadline has cleared the in-flight probe.
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.equal(__readPathIndexProbeStateForTest().inFlight, false, "the deadline cleared the in-flight probe");
          assert.ok(Date.now() - started < 4000, "the client deadline, not the 5 s statement limit, ended it");
          assert.equal(__readPathIndexProbeStateForTest().known, false);
          // The server notices the closed connection and ends the session (its pg_sleep is cancelled at the statement limit).
          const gone = Date.now() + 12_000;
          // biome-ignore lint/performance/noAwaitInLoops: poll until the server has dropped the probe's session.
          while ((await sessions()) > 0 && Date.now() < gone) {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          assert.equal(await sessions(), 0, "the probe's connection is gone");
        } finally {
          __setReadPathIndexProbeDeadlineMsForTest(null);
          __setReadPathIndexProbeHookForTest(null);
        }
        // A failed probe does not wedge the next one: the build starts its own at once.
        await runPostgresRunHistoryIndexMaintenance();
        assert.equal(__readPathIndexProbeStateForTest().known, true);
      }
    );
  });
}
