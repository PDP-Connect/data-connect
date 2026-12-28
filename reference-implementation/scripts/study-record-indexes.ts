// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which query needs which index: runs the server's statements with an index and, in a transaction that is rolled
 * back, without it, and prints what PostgreSQL reads each time.
 *
 *   PDPP_TEST_POSTGRES_URL=<a scratch database that measure-record-disk-cost.ts has filled> \
 *     node --import tsx scripts/study-record-indexes.ts [--only <part of an index name>] [--plans]
 *
 * It adds invented events, so that the event log is large enough for a plan to matter. Scratch databases only.
 */

import { parseArgs } from "node:util";
import { Client } from "pg";
import { assertTestDatabaseMarker } from "../server/postgres-test-database-guard.ts";
import { SERVED_COMBINATION_KEY_COLUMNS } from "../server/postgres-storage.ts";
import { configuredPostgresTestUrl } from "../test/helpers/postgres-test-urls.ts";

const { values: args } = parseArgs({
  options: { only: { default: "", type: "string" }, plans: { default: false, type: "boolean" } },
});
if (!configuredPostgresTestUrl) throw new Error("Set PDPP_TEST_POSTGRES_URL to the scratch database.");

const CI = "'cin_disk_cost_0'";
const HERE = `connector_instance_id = ${CI} AND stream = 'messages'`;
const KEY = "(SELECT record_key FROM records WHERE id = 1)";
const TERMINAL4 = "'run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled'";
const HISTORY_TYPES =
  "'disclosure.served','query.rejected','consent.approved','consent.denied','grant.issued','grant.revoked','grant_package.issued','grant_package.revoked','client.deleted'";
const PLACED = "COALESCE(NULLIF(semantic_time, ''), first_copied_at)";
const SAVED = "COALESCE(NULLIF(semantic_time, ''), emitted_at)";

/** index, the place in the code that asks, the statement (shortened to what decides the plan). */
const CASES: readonly (readonly [string, string, string])[] = [
  // records
  ["records_connector_instance_id_stream_record_key_key", "server/postgres-records.ts:2835 (state of a batch)", `SELECT version FROM records WHERE ${HERE} AND record_key = ${KEY} FOR UPDATE`],
  ["idx_pg_records_lookup", "server/postgres-records.ts:2835 (state of a batch)", `SELECT version FROM records WHERE ${HERE} AND record_key = ${KEY} FOR UPDATE`],
  ["idx_pg_records_lookup", "server/postgres-search.ts:678 (live keys)", `SELECT record_key FROM records WHERE ${HERE} AND deleted = FALSE AND record_key = ANY(ARRAY(SELECT record_key FROM records ORDER BY id LIMIT 200))`],
  ["idx_pg_records_lookup", "server/postgres-search.ts:404 (prune of words)", `SELECT l.field FROM lexical_search_index l JOIN records r USING (connector_instance_id, stream, record_key) WHERE l.connector_instance_id = ${CI} AND l.stream = 'messages' AND l.record_key = ${KEY}`],
  ["idx_pg_records_key_order", "server/postgres-records.ts:3838 (first changes session)", `SELECT record_key, version FROM records WHERE ${HERE} AND version > 0 AND record_key COLLATE "C" > '5' ORDER BY record_key COLLATE "C" LIMIT 200`],
  ["idx_pg_records_stream_version", "server/postgres-records.ts:2009 (next version, every write)", `SELECT MAX(version) FROM records WHERE ${HERE}`],
  ["idx_pg_records_stream_version", "server/postgres-search.ts:709 (words since a version)", `SELECT id, record_key FROM records WHERE ${HERE} AND version >= 100 ORDER BY version, record_key LIMIT 500`],
  ["idx_pg_records_stream_cursor", "server/postgres-records.ts:3300 (list of a stream with a cursor field)", `SELECT record_key FROM records WHERE ${HERE} AND deleted = FALSE AND cursor_value IS NULL ORDER BY cursor_value DESC, primary_key_text DESC LIMIT 50`],
  ["idx_pg_records_list_order", "server/postgres-records.ts:3300 (list of a stream without one)", `SELECT record_key FROM records WHERE ${HERE} AND deleted = FALSE ORDER BY emitted_at DESC, primary_key_text DESC LIMIT 50`],
  ["idx_pg_records_placement_time", "server/explore-timeline-substrate.ts:1255 (timeline page)", `SELECT record_key FROM records WHERE ${HERE} AND deleted = FALSE AND id <= 100000000 AND ${PLACED} IS NOT NULL ORDER BY ${PLACED} DESC, record_key DESC LIMIT 51`],
  ["idx_pg_records_semantic_time", "server/explore-timeline-substrate.ts:91 (only until placement_time is valid)", `SELECT record_key FROM records WHERE ${HERE} AND deleted = FALSE AND id <= 100000000 AND ${SAVED} IS NOT NULL ORDER BY ${SAVED} DESC, record_key DESC LIMIT 51`],
  ["idx_pg_records_semantic_time", "server/explore-timeline-substrate.ts:1255 (the same page once it is)", `SELECT record_key FROM records WHERE ${HERE} AND deleted = FALSE AND id <= 100000000 AND ${PLACED} IS NOT NULL ORDER BY ${PLACED} DESC, record_key DESC LIMIT 51`],
  ["idx_pg_records_placement_missing", "server/explore-timeline-substrate.ts (undated count)", `SELECT 1 FROM records WHERE ${HERE} AND deleted = FALSE AND ${PLACED} IS NULL LIMIT 1001`],
  ["idx_pg_records_canonical_count", "server/record-version-stats.ts:233 (live count, newest)", `SELECT stream, COUNT(*), MAX(emitted_at) FROM records WHERE ${HERE} AND deleted = FALSE GROUP BY stream`],
  ["idx_pg_records_canonical_count", "server/retained-size-read-model.ts:2904 (live count of a stream)", `SELECT COUNT(*) FROM records WHERE ${HERE} AND deleted = FALSE`],
  ["idx_pg_records_canonical_count", "server/connector-summary-evidence-engine.ts (streams of a connection)", `SELECT stream, COUNT(*)::int, MAX(emitted_at) FROM records WHERE connector_instance_id = ${CI} AND deleted = FALSE GROUP BY stream`],
  ["idx_pg_records_instance_deleted_id", "server/connector-summary-evidence-engine.ts:2914 (count, page by page)", `SELECT id, stream, emitted_at FROM records WHERE connector_instance_id = ${CI} AND deleted = FALSE AND id > 50000 ORDER BY id LIMIT 2000`],
  ["idx_pg_records_instance_stream_id", "server/postgres-search.ts:758 (words page), 1615 (meaning page)", `SELECT id, record_key FROM records WHERE ${HERE} AND deleted = FALSE AND id > 50000 ORDER BY connector_instance_id, stream, deleted, id LIMIT 500`],
  ["idx_pg_records_connector_stream_deleted", "server/ref-control.ts:10760 (pairs of a connector)", "SELECT DISTINCT connector_id, stream FROM records WHERE deleted = FALSE AND connector_id = 'disk-cost-fixture' LIMIT 1024"],
  ["idx_pg_records_connector_stream_deleted", "server/records.ts:7348 (reset: count of a connector)", "SELECT COUNT(*) FROM records WHERE connector_id = 'none' AND deleted = FALSE"],
  // record_changes
  ["record_changes_pkey", "server/postgres-records.ts:2006 (next version, every write)", `SELECT MAX(version) FROM record_changes WHERE ${HERE}`],
  ["idx_pg_record_changes_record", "server/postgres-records.ts:1487 (state at a version)", `SELECT version FROM record_changes WHERE ${HERE} AND record_key = ${KEY} AND version <= 100000000 ORDER BY version DESC LIMIT 1`],
  ["idx_pg_record_changes_emitted", "server/record-version-stats.ts:218 (history counts)", `SELECT connector_instance_id, connector_id, stream, COUNT(*), COUNT(DISTINCT record_key), MAX(emitted_at) FROM record_changes WHERE ${HERE} GROUP BY 1, 2, 3`],
  ["idx_pg_record_changes_emitted", "server/retained-size-read-model.ts:2906 (history count of a stream)", `SELECT COUNT(*) FROM record_changes WHERE ${HERE}`],
  // words
  ["lexical_search_index_pkey", "server/postgres-search.ts:236 (present words of a record)", `SELECT field, value FROM lexical_search_index WHERE ${HERE} AND record_key = ${KEY}`],
  ["idx_pg_lexical_search_document", "server/postgres-search.ts:877 (word search, rare word)", `SELECT record_key FROM lexical_search_index WHERE ${HERE} AND field = ANY(ARRAY['text']) AND document @@ (SELECT quote_literal(split_part(value, ' ', 5))::tsquery FROM lexical_search_index WHERE field = 'text' LIMIT 1) LIMIT 200`],
  ["idx_pg_lexical_search_document", "server/postgres-search.ts:877 (word search, a label)", `SELECT record_key FROM lexical_search_index WHERE ${HERE} AND document @@ '''assistant'''::tsquery LIMIT 200`],
  ["idx_pg_lexical_search_document", "server/postgres-search.ts:799 (texts with missing words)", `SELECT 1 FROM lexical_search_index WHERE ${HERE} AND '["text"]'::jsonb ? field AND document @@ '''#cut'''::tsquery LIMIT 1`],
  ["idx_pg_lexical_search_scope_document", "server/postgres-search.ts:877 (word search, a label)", `SELECT record_key FROM lexical_search_index WHERE ${HERE} AND document @@ '''assistant''&''user'''::tsquery LIMIT 200`],
  // events
  ["spine_events_pkey", "server/stores/terminal-run-commit-store.ts:313", "SELECT data_json FROM spine_events WHERE event_id = 'study_5'"],
  ["spine_events_event_seq_key", "server/stores/history-token-upgrade-store.ts:182", "SELECT object_id FROM spine_events WHERE event_seq > 1000 ORDER BY event_seq LIMIT 1000"],
  ["idx_pg_spine_events_trace", "lib/postgres-spine.ts:1787 (one trace)", "SELECT * FROM spine_events WHERE trace_id = 'study_trace_7' AND event_seq > 0 ORDER BY event_seq LIMIT 51"],
  ["idx_pg_spine_events_run", "lib/postgres-spine.ts:1787 (one run)", "SELECT * FROM spine_events WHERE run_id = 'study_run_77' AND event_seq > 0 ORDER BY event_seq LIMIT 51"],
  ["idx_pg_spine_events_grant", "lib/postgres-spine.ts:1787 (one grant)", "SELECT * FROM spine_events WHERE grant_id = 'study_grant_7' AND event_seq > 0 ORDER BY event_seq LIMIT 51"],
  ...(["trace", "run", "grant"] as const).map(
    (kind) => [`idx_pg_spine_events_${kind}_recent`, "lib/postgres-spine.ts:1434 (newest first)", `SELECT ${kind}_id AS id, occurred_at FROM spine_events WHERE ${kind}_id IS NOT NULL ORDER BY occurred_at DESC, event_seq DESC LIMIT 400`] as const
  ),
  ["idx_pg_spine_events_source", "lib/postgres-spine.ts:1992 (runs of a source)", "SELECT run_id AS id, MIN(occurred_at), MAX(occurred_at) AS last_at, COUNT(*) FROM spine_events WHERE run_id IS NOT NULL AND source_kind = 'connector' AND source_id = 'source_7' GROUP BY run_id ORDER BY last_at DESC, id LIMIT 51"],
  ["idx_pg_spine_events_source", "lib/postgres-spine.ts:1992 (traces of a source)", "SELECT trace_id AS id, MIN(occurred_at), MAX(occurred_at) AS last_at, COUNT(*) FROM spine_events WHERE trace_id IS NOT NULL AND source_kind = 'connector' AND source_id = 'source_7' GROUP BY trace_id ORDER BY last_at DESC, id LIMIT 51"],
  ["idx_pg_spine_events_source", "lib/postgres-spine.ts:1992 (grants of a source)", "SELECT grant_id AS id, MIN(occurred_at), MAX(occurred_at) AS last_at, COUNT(*) FROM spine_events WHERE grant_id IS NOT NULL AND source_kind = 'connector' AND source_id = 'source_7' GROUP BY grant_id ORDER BY last_at DESC, id LIMIT 51"],
  ["idx_pg_spine_events_source_run_summary", "lib/postgres-spine.ts:2140 (runs of several sources)", "SELECT source_id, run_id, MIN(occurred_at), MAX(occurred_at), COUNT(*) FROM spine_events WHERE run_id IS NOT NULL AND source_kind = 'connector' AND source_id = ANY(ARRAY['source_7','source_8']) GROUP BY 1, 2"],
  ["idx_pg_spine_events_run_terminal", "lib/postgres-spine.ts:764 (end of a run)", `SELECT status FROM spine_events WHERE run_id = 'study_run_77' AND event_type = ANY(ARRAY[${TERMINAL4}, 'run.abandoned']) ORDER BY event_seq DESC LIMIT 1`],
  ["idx_pg_spine_events_run_terminal", "lib/postgres-spine.ts:1624 (runs that ended otherwise)", "SELECT 1 FROM spine_events WHERE run_id = 'study_run_77' AND event_type = ANY (ARRAY['run.completed', 'run.failed', 'run.cancelled', 'run.abandoned']) AND status NOT IN ('', 'unknown')"],
  ["idx_pg_spine_events_run_actor_terminal", "server/stores/run-history-actor-backfill.ts:219", `SELECT actor_type, event_seq FROM spine_events WHERE run_id = 'study_run_77' AND event_type IN (${TERMINAL4}, 'run.abandoned') ORDER BY event_seq LIMIT 1`],
  ["idx_pg_spine_events_terminal_seq", "server/connector-summary-read-model.ts:1586 (all connections)", `SELECT event_seq, run_id FROM spine_events WHERE event_type IN (${TERMINAL4}) AND event_seq > 100 AND event_seq <= 100000000 ORDER BY event_seq LIMIT 500`],
  ["idx_pg_spine_events_terminal_instance_seq", "server/connector-summary-read-model.ts:1560 (some connections)", `SELECT connector_instance_id, MAX(event_seq) FROM spine_events WHERE event_type IN (${TERMINAL4}) AND connector_instance_id IS NOT NULL AND connector_instance_id = ANY(ARRAY['study_ci_3']) GROUP BY 1`],
  ["idx_pg_spine_events_instance_seq", "server/connector-summary-evidence-engine.ts:1384", "SELECT MAX(event_seq) FROM spine_events WHERE connector_instance_id = 'study_ci_3'"],
  ["idx_pg_spine_events_instance_run_newest", "lib/postgres-spine.ts:1434 (newest runs of a connection)", "SELECT run_id AS id, occurred_at FROM spine_events WHERE run_id IS NOT NULL AND connector_instance_id = 'study_ci_3' ORDER BY occurred_at DESC, event_seq DESC LIMIT 400"],
  ["idx_pg_spine_events_client_read_time", "lib/app-history.ts:283 (newest read of an app)", "SELECT occurred_at FROM spine_events WHERE event_type = 'disclosure.served' AND client_id = 'client_3' ORDER BY occurred_at DESC LIMIT 1"],
  ["idx_pg_spine_events_app_history_time", "lib/app-history.ts:80 (history of the apps)", `SELECT event_id FROM spine_events WHERE event_type IN (${HISTORY_TYPES}) ORDER BY occurred_at DESC LIMIT 50`],
  ["idx_pg_spine_events_served_combination", "lib/app-history.ts:265 (first step of the skip scan)", `SELECT occurred_at FROM spine_events WHERE event_type = 'disclosure.served' ORDER BY ${SERVED_COMBINATION_KEY_COLUMNS.join(", ")}, occurred_at DESC LIMIT 1`],
  ["idx_pg_spine_events_served_time", "lib/postgres-spine.ts:63 (reads in seven days)", "SELECT grant_id, connector_instance_id, COUNT(*) FROM spine_events WHERE event_type = 'disclosure.served' AND occurred_at >= '2026-03-01' AND occurred_at <= '2026-03-08' GROUP BY 1, 2"],
  ["idx_pg_spine_events_revoked_grant", "lib/postgres-spine.ts:67", "SELECT grant_id FROM spine_events WHERE event_type = 'grant.revoked' AND grant_id = 'study_grant_7'"],
  ["idx_pg_spine_events_run_started", "lib/controller-boot.ts:483 (each start)", "SELECT event_id FROM spine_events WHERE event_type = 'run.started' ORDER BY event_seq DESC LIMIT 500"],
  ["idx_pg_spine_events_booted", "lib/controller-boot.ts:199 (each start)", "SELECT event_id FROM spine_events WHERE event_type = 'controller.booted' ORDER BY event_seq DESC LIMIT 1"],
];

await assertTestDatabaseMarker(configuredPostgresTestUrl);
const client = new Client({ connectionString: configuredPostgresTestUrl });
await client.connect();

const present = await client.query("SELECT 1 FROM spine_events WHERE event_id = 'study_1'");
if (present.rowCount === 0) {
  // 400,000 events: runs of six events, reads by apps, a few grants, over a year and forty sources.
  await client.query(`INSERT INTO spine_events
      (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id, object_type, object_id,
       status, grant_id, run_id, source_kind, source_id, client_id, connector_instance_id, data_json, version)
    SELECT 'study_' || n, kind, at, at, 's', 'study_trace_' || n / 6, 'runtime', 'a', 'run', 'o',
           CASE WHEN kind LIKE 'run.%' THEN 'succeeded' ELSE 'ok' END,
           CASE WHEN kind LIKE 'run.%' THEN NULL ELSE 'study_grant_' || n % 300 END,
           CASE WHEN kind LIKE 'run.%' THEN 'study_run_' || n / 6 END,
           'connector', 'source_' || (n / 6) % 40, CASE WHEN kind LIKE 'run.%' THEN NULL ELSE 'client_' || n % 9 END,
           'study_ci_' || (n / 6) % 80, jsonb_build_object('n', n, 'note', repeat('x', 200)), '1'
      FROM (SELECT n, to_char(timestamp '2026-01-01' + n * interval '75 seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,
                   CASE WHEN (n / 6) % 4 = 0 THEN (CASE WHEN n % 5000 = 0 THEN 'grant.revoked' ELSE 'disclosure.served' END)
                        ELSE (ARRAY['run.started','run.progress','run.progress','run.progress','run.progress','run.completed'])[1 + n % 6] END AS kind
              FROM generate_series(1, 400000) AS n) AS made`);
}
for (const table of ["records", "record_changes", "lexical_search_index", "spine_events"]) {
  // biome-ignore lint/performance/noAwaitInLoops: one table at a time.
  await client.query(`VACUUM (ANALYZE) ${table}`);
}

interface PlanNode {
  "Index Name"?: string;
  "Node Type": string;
  Plans?: PlanNode[];
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
}

const NODE_WORDS = /Scan|Sort/;

async function read(sql: string): Promise<{ how: string; ms: number; pages: number }> {
  // The second run is measured, so that both plans find the pages in memory.
  await client.query(sql);
  const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`);
  const [{ Plan: plan, "Execution Time": ms }] = rows[0]["QUERY PLAN"] as [{ "Execution Time": number; Plan: PlanNode }];
  const used: string[] = [];
  const visit = (node: PlanNode) => {
    if (node["Index Name"]) used.push(`${node["Node Type"]} ${node["Index Name"]}`);
    else if (NODE_WORDS.test(node["Node Type"]) && node["Node Type"] !== "Bitmap Heap Scan") used.push(node["Node Type"]);
    for (const child of node.Plans ?? []) visit(child);
  };
  visit(plan);
  return { how: [...new Set(used)].join(" + "), ms, pages: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"] };
}

for (const [index, place, sql] of CASES.filter(([name]) => name.includes(args.only))) {
  // biome-ignore lint/performance/noAwaitInLoops: each case is measured on its own.
  const before = await read(sql);
  const line = (value: typeof before) => `${String(value.pages).padStart(7)} pages ${value.ms.toFixed(2).padStart(9)} ms  ${value.how}`;
  const { rows: [found] } = await client.query("SELECT to_regclass($1) IS NOT NULL AS there", [index]);
  if (!found.there) {
    console.log(`${index} (not in this database)\n  ${place}\n  now     ${line(before)}`);
    continue;
  }
  await client.query("BEGIN");
  const owner = await client.query("SELECT conname, conrelid::regclass::text AS t FROM pg_constraint WHERE conindid = to_regclass($1)", [index]);
  const [constraint] = owner.rows;
  await client.query(constraint ? `ALTER TABLE ${constraint.t} DROP CONSTRAINT "${constraint.conname}"` : `DROP INDEX ${index}`);
  const after = await read(sql);
  await client.query("ROLLBACK");
  console.log(`${index}\n  ${place}\n  with    ${line(before)}\n  without ${line(after)}`);
  if (args.plans) console.log(sql);
}
await client.end();
process.exit(0);
