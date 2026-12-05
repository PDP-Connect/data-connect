// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the spine-source startup-backfill hardening.
 *
 * Proves that normal Postgres startup performs only bounded schema DDL: it
 * creates the source columns + index on a fresh DB, and on a subsequent boot
 * it does NOT backfill source values into existing NULL rows (the unbounded
 * per-row backfill is gone from the boot path). Also covers store-parity of
 * the summary index DDL and source derivation in unfiltered summaries.
 *
 * Postgres-backed; gated on PDPP_TEST_POSTGRES_URL. Each test creates and
 * drops its own temporary database so the live proof DB is never mutated.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// biome-ignore lint/correctness/noUnresolvedImports: localized test assertion preserves its explicit contract.
import type pg from "pg";
import { mergeEventRows, postgresListSpineCorrelations } from "../lib/postgres-spine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = configuredPostgresTestUrl;
type SpineEventRow = Parameters<typeof mergeEventRows>[0][number];

function spineEventRow(eventId: string, eventSeq: number | null, status: string): SpineEventRow {
  return {
    actor_id: "test-actor",
    actor_type: "runtime",
    client_id: null,
    connector_instance_id: null,
    data_json: null,
    event_id: eventId,
    event_seq: eventSeq,
    event_type: "test.event",
    grant_id: null,
    interaction_id: null,
    object_id: "test-object",
    object_type: "test",
    occurred_at: "2026-07-28T00:00:00.000Z",
    recorded_at: "2026-07-28T00:00:00.000Z",
    request_id: null,
    run_id: null,
    scenario_id: "test-scenario",
    source_id: null,
    source_kind: null,
    status,
    stream_id: null,
    subject_id: null,
    subject_type: null,
    token_id: null,
    trace_id: "test-trace",
    version: "1",
  };
}

// A deterministic temp DB name per file run. Date.now/Math.random are fine in
// test code (unlike workflow scripts).
let tempCounter = 0;
function tempDbName() {
  tempCounter += 1;
  return `pdpp_spine_boot_${process.pid}_${tempCounter}`;
}

async function withTempDb(fn: (url: string) => Promise<void>): Promise<void> {
  // withTempDb is only ever invoked from inside the `if (POSTGRES_URL)` gate
  // below, but that guard lives in a different function scope than this one,
  // so TS cannot narrow the module-level `POSTGRES_URL` here on its own.
  assert.ok(POSTGRES_URL, "withTempDb requires PDPP_TEST_POSTGRES_URL");
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: POSTGRES_URL, databaseName: tempDbName() },
    fn
  );
}

// Insert a minimal spine_events row with NULL source columns. `actorType`
// 'runtime' + actorId makes the row resolvable (deriveSpineSource → connector);
// any other actor_type with an empty payload is genuinely sourceless.
async function insertEvent(
  pool: pg.Pool,
  {
    eventId,
    actorType,
    actorId,
    dataJson,
    runId = null,
  }: {
    eventId: string;
    actorType: string;
    actorId: string;
    dataJson?: unknown;
    runId?: string | null;
  }
): Promise<void> {
  await pool.query(
    `INSERT INTO spine_events (
       event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id,
       actor_type, actor_id, object_type, object_id, status, run_id, data_json, version
     ) VALUES ($1,'test.event','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',
       'scn','trace-1',$2,$3,'obj','obj-1','ok',$4,$5::jsonb,'v1')`,
    [eventId, actorType, actorId, runId, JSON.stringify(dataJson ?? {})]
  );
}

async function columnExists(pool: pg.Pool, table: string, column: string): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
    [table, column]
  );
  return (r.rowCount ?? 0) > 0;
}

async function indexExists(pool: pg.Pool, name: string): Promise<boolean> {
  const r = await pool.query("SELECT 1 FROM pg_indexes WHERE indexname = $1", [name]);
  return (r.rowCount ?? 0) > 0;
}

test("SQLite boot creates source/run summary index for spine aggregation", () => {
  closeDb();
  try {
    initDb(":memory:");

    const row = getDb()
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`)
      .get<{ sql: string }>("idx_spine_events_source_run_summary");

    assert.ok(row, "idx_spine_events_source_run_summary exists");
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(row.sql, /ON spine_events\(source_kind, source_id, run_id, occurred_at DESC\)/);
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    assert.match(row.sql, /WHERE run_id IS NOT NULL/);
  } finally {
    closeDb();
  }
});

test("spine_events source/run summary index DDL is store-parity", () => {
  const sqliteDdl = readFileSync(new URL("../server/db.ts", import.meta.url), "utf8");
  const postgresDdl = readFileSync(new URL("../server/postgres-storage.ts", import.meta.url), "utf8");

  assert.match(
    sqliteDdl,
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    /CREATE INDEX IF NOT EXISTS idx_spine_events_source_run_summary\s+ON spine_events\(source_kind, source_id, run_id, occurred_at DESC\)\s+WHERE run_id IS NOT NULL/
  );
  assert.match(
    postgresDdl,
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    /CREATE INDEX IF NOT EXISTS idx_pg_spine_events_source_run_summary\s+ON spine_events\(source_kind, source_id, run_id, occurred_at DESC\)\s+WHERE run_id IS NOT NULL/
  );
});

test("mergeEventRows keeps distinct rows that share a null/duplicate event_seq, deduping by event_id instead", () => {
  // Postgres's spine_events.event_seq is BIGSERIAL UNIQUE, so a live Postgres
  // row can never actually have a null or duplicate event_seq — this
  // exercises mergeEventRows directly as a defensive-correctness unit test,
  // not a live-data reproduction, since the schema itself prevents the
  // triggering condition on this backend today.
  //
  // Bug: the old dedup key was `Number.isFinite(Number(event_seq)) ? Number(event_seq) : event_id`.
  // `Number(null) === 0`, and `Number.isFinite(0)` is true, so the fallback
  // to event_id never triggered for a JS `null` (as opposed to `undefined`)
  // event_seq — every row sharing a null event_seq silently collapsed onto
  // the same map key, and only the last one survived.
  const rows = [
    spineEventRow("evt-a", null, "in_progress"),
    spineEventRow("evt-b", null, "failed"),
    spineEventRow("evt-c", 5, "succeeded"),
  ];
  const merged = mergeEventRows(rows);
  assert.equal(merged.length, 3, "expected all three distinct events to survive the merge");
  const ids = merged.map((row) => row.event_id);
  assert.ok(ids.includes("evt-a"), "evt-a must not be collapsed by evt-b sharing a null event_seq");
  assert.ok(ids.includes("evt-b"), "evt-b must not be collapsed by evt-a sharing a null event_seq");
  assert.ok(ids.includes("evt-c"));
});

test("mergeEventRows deterministically orders rows that share a null/duplicate event_seq by event_id", () => {
  const merged = mergeEventRows([spineEventRow("evt-z", null, "a"), spineEventRow("evt-a", null, "b")]);
  assert.deepEqual(
    merged.map((row) => row.event_id),
    ["evt-a", "evt-z"]
  );
});

test("mergeEventRows sorts null-event_seq rows after every real numbered row, regardless of event_id", () => {
  // Bug this guards: the old comparator coerced event_seq with
  // `Number(event_seq) || 0`, so `Number(null) === 0` placed null-seq rows
  // BEFORE any row whose real event_seq is >= 1 — including a row whose
  // event_id would otherwise sort after it. `evt-aaa`'s event_id sorts
  // before `evt-real`'s alphabetically, so a naive event_id-only check on
  // two nulls (as in the test above) cannot catch this: it requires mixing
  // a null row with a low-but-nonzero real event_seq to expose the bug.
  const merged = mergeEventRows([spineEventRow("evt-aaa-null", null, "a"), spineEventRow("evt-real", 1, "b")]);
  assert.deepEqual(
    merged.map((row) => row.event_id),
    ["evt-real", "evt-aaa-null"],
    'the real numbered row (event_seq=1) must sort before the null-event_seq row, even though "evt-aaa-null" < "evt-real" alphabetically'
  );
});

if (POSTGRES_URL) {
  test("boot creates source columns + index on a fresh database", async () => {
    await withTempDb(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      const pool = getPostgresPool();
      assert.equal(await columnExists(pool, "spine_events", "source_kind"), true);
      assert.equal(await columnExists(pool, "spine_events", "source_id"), true);
      assert.equal(await indexExists(pool, "idx_pg_spine_events_source"), true);
      assert.equal(await indexExists(pool, "idx_pg_spine_events_trace_recent"), true);
      assert.equal(await indexExists(pool, "idx_pg_spine_events_run_recent"), true);
      assert.equal(await indexExists(pool, "idx_pg_spine_events_grant_recent"), true);
      assert.equal(await indexExists(pool, "idx_pg_spine_events_source_run_summary"), true);
    });
  });

  test("reboot does NOT backfill source values into existing NULL rows", async () => {
    await withTempDb(async (url) => {
      // First boot installs schema.
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      let pool = getPostgresPool();

      // Seed a RESOLVABLE NULL-source row (runtime actor → connector source).
      // If boot still backfilled, this row's columns would become non-NULL.
      await insertEvent(pool, {
        actorId: "gmail",
        actorType: "runtime",
        dataJson: {},
        eventId: "ev-resolvable",
      });
      // Sanity: it is NULL right after insert.
      const before = await pool.query(
        `SELECT source_kind, source_id FROM spine_events WHERE event_id = 'ev-resolvable'`
      );
      assert.equal(before.rows[0].source_kind, null);
      assert.equal(before.rows[0].source_id, null);

      // Second boot (simulated restart). It must NOT touch row values.
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      pool = getPostgresPool();
      const after = await pool.query(
        `SELECT source_kind, source_id FROM spine_events WHERE event_id = 'ev-resolvable'`
      );
      assert.equal(after.rows[0].source_kind, null, "boot must not backfill source_kind");
      assert.equal(after.rows[0].source_id, null, "boot must not backfill source_id");
    });
  });

  test("unfiltered Postgres summaries derive source for legacy NULL-source rows", async () => {
    await withTempDb(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      const pool = getPostgresPool();

      await insertEvent(pool, {
        actorId: "pdpp_reference",
        actorType: "system",
        dataJson: { source: { id: "gmail", kind: "connector" } },
        eventId: "legacy-json-source",
        runId: "run_json_source",
      });
      await insertEvent(pool, {
        actorId: "slack",
        actorType: "runtime",
        dataJson: {},
        eventId: "legacy-runtime-source",
        runId: "run_runtime_source",
      });

      const page = await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 10 });
      const byRun = new Map(page.summaries.map((summary) => [summary.run_id, summary]));

      assert.deepEqual(byRun.get("run_json_source")?.source, {
        id: "gmail",
        kind: "connector",
      });
      assert.equal(byRun.get("run_json_source")?.connector_id, "gmail");
      assert.deepEqual(byRun.get("run_runtime_source")?.source, {
        id: "slack",
        kind: "connector",
      });
      assert.equal(byRun.get("run_runtime_source")?.connector_id, "slack");
    });
  });

  test("unfiltered Postgres summary first pages return recent distinct correlations", async () => {
    await withTempDb(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      const pool = getPostgresPool();

      for (let i = 0; i < 120; i += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: localized test assertion preserves its explicit contract.
        await insertEvent(pool, {
          actorId: "app-a",
          actorType: "client",
          dataJson: {},
          eventId: `trace-a-${i}`,
        });
        await pool.query(
          `UPDATE spine_events
             SET trace_id = 'trace_a',
                 occurred_at = $1,
                 recorded_at = $1
           WHERE event_id = $2`,
          [`2026-06-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`, `trace-a-${i}`]
        );
      }
      await insertEvent(pool, {
        actorId: "app-b",
        actorType: "client",
        dataJson: {},
        eventId: "trace-b",
      });
      await pool.query(
        `UPDATE spine_events
           SET trace_id = 'trace_b',
               occurred_at = '2026-05-31T23:59:59.000Z',
               recorded_at = '2026-05-31T23:59:59.000Z'
         WHERE event_id = 'trace-b'`
      );
      await insertEvent(pool, {
        actorId: "app-c",
        actorType: "client",
        dataJson: {},
        eventId: "trace-c",
      });
      await pool.query(
        `UPDATE spine_events
           SET trace_id = 'trace_c',
               occurred_at = '2026-05-31T23:59:58.000Z',
               recorded_at = '2026-05-31T23:59:58.000Z'
         WHERE event_id = 'trace-c'`
      );

      const page = await postgresListSpineCorrelations("trace", { subjectId: "owner_local", limit: 2 });
      assert.deepEqual(
        page.summaries.map((summary) => summary.trace_id),
        ["trace_a", "trace_b"]
      );
      assert.equal(page.hasMore, true);
      const [firstSummary] = page.summaries;
      assert.ok(firstSummary, "the page must contain its first trace summary");
      assert.equal(firstSummary.event_count, 120);
    });
  });

  test("batched summary hydration orders each correlation by event_seq, not insertion/return order", async () => {
    // postgresListSpineCorrelations batches every page row's event window into
    // one query using ROW_NUMBER() OVER (PARTITION BY ...). The window
    // function's ORDER BY only decides partition MEMBERSHIP (which rows have
    // rn <= N) — it makes no promise about the order the outer query returns
    // rows in. summarizeRows derives status/source/browser-surface state from
    // array position (first/last event, reverse scans), so a batched fetch
    // that forgot an explicit outer ORDER BY could silently pick an earlier
    // event as "last" if the planner ever returns rows out of event_seq order.
    //
    // Interleaving inserts across two correlations (instead of writing each
    // correlation's events consecutively) means physical/heap insertion order
    // does NOT already coincide with per-correlation event_seq order, so this
    // does not rely on the planner happening to preserve insertion order.
    await withTempDb(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      const pool = getPostgresPool();

      async function insertOrderedEvent({
        eventId,
        traceId,
        eventType,
        status,
        occurredAt,
      }: {
        eventId: string;
        traceId: string;
        eventType: string;
        status: string;
        occurredAt: string;
      }): Promise<void> {
        await pool.query(
          `INSERT INTO spine_events (
             event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id,
             actor_type, actor_id, object_type, object_id, status, data_json, version
           ) VALUES ($1,$2,$3,$3,'scn',$4,'system','tester','obj','obj-1',$5,'{}'::jsonb,'v1')`,
          [eventId, eventType, occurredAt, traceId, status]
        );
      }

      // Interleaved: trace-order-a's events are inserted between trace-order-b's,
      // so event_seq for A and B alternates rather than running in two blocks.
      for (let i = 0; i < 3; i += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: localized test assertion preserves its explicit contract.
        await insertOrderedEvent({
          eventId: `order-a-${i}`,
          eventType: "run.progress",
          occurredAt: `2026-04-01T00:00:0${i}Z`,
          status: i === 2 ? "succeeded" : "in_progress",
          traceId: "trace_order_a",
        });
        await insertOrderedEvent({
          eventId: `order-b-${i}`,
          eventType: "run.progress",
          occurredAt: `2026-04-02T00:00:0${i}Z`,
          status: i === 2 ? "failed" : "in_progress",
          traceId: "trace_order_b",
        });
      }

      const page = await postgresListSpineCorrelations("trace", { subjectId: "owner_local", limit: 10, q: "trace_order_" });
      const byId = new Map(page.summaries.map((summary) => [summary.trace_id, summary]));
      assert.equal(byId.get("trace_order_a")?.status, "succeeded");
      assert.equal(byId.get("trace_order_b")?.status, "failed");
    });
  });

  test("batched head/tail/terminal queries pin an explicit outer ORDER BY in their SQL text", async () => {
    // The prior test proves correct output for datasets where neither local
    // Postgres nor SQLite's planner happens to violate the window function's
    // (undocumented) tendency to return rows already sorted by partition +
    // event_seq — so it cannot fail if the ORDER BY clause were ever removed
    // from the query text. This test pins the actual SQL string instead: it
    // fails immediately if a future edit drops the outer ORDER BY, regardless
    // of whether the current planner's behavior happens to mask the bug.
    await withTempDb(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      const pool = getPostgresPool();

      const capturedSql: string[] = [];
      const originalQuery = pool.query;
      pool.query = new Proxy(originalQuery, {
        apply(target, thisArg, args) {
          const [sql] = args;
          if (typeof sql === "string" && sql.includes("spine_events")) {
            capturedSql.push(sql);
          }
          return Reflect.apply(target, thisArg, args);
        },
      });

      try {
        await insertEvent(pool, {
          actorId: "tester",
          actorType: "system",
          dataJson: {},
          eventId: "order-by-pin-e1",
          runId: "run_order_by_pin",
        });

        await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 10, q: "run_order_by_pin" });
      } finally {
        pool.query = originalQuery;
      }

      // Every batched query that assigns ROW_NUMBER() then filters on rn must
      // also carry an outer ORDER BY on the correlation column + event_seq —
      // the window function's own ORDER BY only decides partition
      // membership, not the order the outer SELECT returns rows in. It must
      // also carry an event_id tie-break: event_seq alone is not a total
      // order (legacy rows can share or null it). Both the outer ORDER BY
      // and the window function's own partition-ordering ORDER BY must pin
      // an explicit null-last policy via `(event_seq IS NULL)` rather than
      // relying on Postgres's or SQLite's differing NULL-default ordering
      // (Postgres: NULL sorts last on ASC by default; SQLite: NULL sorts
      // first on ASC by default) — see EVENT_ROW_ORDER_ASC/DESC in
      // lib/postgres-spine.js.
      const rankedQueries = capturedSql.filter((sql) => sql.includes("ROW_NUMBER()"));
      assert.ok(rankedQueries.length > 0, "expected at least one batched ROW_NUMBER() query to run");
      for (const sql of rankedQueries) {
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        const partitionOrderBy = sql.slice(sql.indexOf("PARTITION BY"), sql.search(/WHERE\s+rn\s*<=/i));
        assert.match(
          partitionOrderBy,
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          /event_seq IS NULL/i,
          `expected the window function's partition ORDER BY to pin an explicit null-last policy in:\n${sql}`
        );
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        const afterFilter = sql.slice(sql.search(/WHERE\s+rn\s*<=/i));
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        assert.match(afterFilter, /ORDER BY/i, `expected an outer ORDER BY after the rn filter in:\n${sql}`);
        assert.match(
          afterFilter,
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          /event_id/i,
          `expected the outer ORDER BY to carry an event_id tie-break in:\n${sql}`
        );
        assert.match(
          afterFilter,
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          /event_seq IS NULL/i,
          `expected the outer ORDER BY to pin an explicit null-last policy in:\n${sql}`
        );
      }
    });
  });

  test("batched tail-window admission excludes null-event_seq rows under the null-last DESC policy, even at scale where every row cannot fit in the head window", async () => {
    // Postgres's spine_events.event_seq is BIGSERIAL NOT NULL UNIQUE, so a
    // live row can never actually carry a null event_seq — insert directly
    // via raw SQL against a temp table with the NOT NULL constraint
    // dropped, to exercise the null-last ordering policy defensively.
    //
    // Why the ASC-only ("head") window cannot discriminate this mutation on
    // Postgres: fetchRowsForSummaries's `head` query (SUMMARY_EVENT_HEAD_LIMIT
    // = 5000, ASC) is the only window `trace`/`grant` correlations ever use
    // (`kind !== 'run'` returns straight after `head`, lib/postgres-spine.js).
    // Postgres's OWN default NULL ordering already sorts NULL last on ASC
    // (unlike SQLite, which sorts NULL first on ASC by default) — a fact
    // verified directly against a live engine this session:
    //   ORDER BY seq ASC, id ASC            -> {1, NULL, NULL}  (already null-last)
    //   ORDER BY (seq IS NULL), seq ASC, id ASC -> {1, NULL, NULL}  (identical)
    // So removing `(event_seq IS NULL)` from EVENT_ROW_ORDER_ASC changes
    // nothing observable on Postgres for any ASC-only path or for any `run`
    // correlation with <=SUMMARY_EVENT_HEAD_LIMIT total events, since `head`
    // alone already contains every row and mergeEventRows re-sorts the
    // final merged array with its own (unmutated) JS comparator regardless
    // of what order the SQL returned rows in — an ASC-only or small-scale
    // fixture would pass this assertion whether or not the SQL policy text
    // is present, which is exactly the gap this test must not repeat.
    //
    // Where the mutation IS observable: Postgres's DESC default is the
    // OPPOSITE of its ASC default — NULL sorts FIRST on DESC by default,
    // verified directly this session:
    //   ORDER BY seq DESC, id DESC            -> {NULL, NULL, 1}  (null-FIRST, wrong)
    //   ORDER BY (seq IS NULL), seq DESC, id DESC -> {1, NULL, NULL} (null-last, required)
    // `fetchRowsForSummaries`'s `tail`/`terminal` DESC windows exist only
    // for `kind === 'run'`, each with a small LIMIT (200 / 10). Those LIMITs
    // only affect MEMBERSHIP (which rows are admitted into the merged
    // array at all), not just order, once the correlation's total event
    // count exceeds `head`'s 5000-row ASC window — below that threshold
    // every row already reaches `head`, so the tail/terminal windows are
    // redundant regardless of the DESC mutation. This is the scale this
    // fixture must clear to be genuinely discriminating (confirmed by hand
    // this session: an 11-row and a >200-but-<5000-row fixture both failed
    // to discriminate the DESC mutation for exactly this reason).
    //
    // Fixture: 5020 real-numbered rows (event_seq 1..5020, status "mid",
    // event_type "run.progress_reported" — NOT a run-terminal type, so
    // projectSummaryStatus's terminal-event branch never fires and cannot
    // mask an ordering defect) plus 5 null-event_seq rows (status
    // "null-tail"). `head` (ASC, LIMIT 5000) admits only event_seq
    // 1..5000 (5020 numbered rows > 5000, so the top 20 by event_seq and
    // all 5 null rows are excluded from `head` regardless of ordering
    // policy). Whether event_seq 5001..5020 and the null rows reach the
    // final merged array depends entirely on `tail`'s DESC admission
    // (LIMIT 200): under the required null-last DESC policy, the null
    // rows sort after every numbered row even in DESC, so `tail` admits
    // only the top 200 real-numbered rows (event_seq 5020..4821) and the 5
    // null rows never reach the array — status must be "mid". Under the
    // mutation (bare `event_seq DESC, event_id DESC`, Postgres's default
    // null-FIRST-on-DESC), the 5 null rows occupy tail ranks 1-5, admitting
    // them into the array while displacing 5 real rows at the bottom of the
    // window — status flips to "null-tail". `event_count` is aggregate-
    // derived (assembleSummaryObject overwrites it from the independent SQL
    // aggregate row) and stays 5025 either way, proving it cannot detect
    // this membership shift — `status` is the field that can, since
    // projectSummaryStatus computes it from the hydrated `events` array and
    // assembleSummaryObject passes it through untouched.
    await withTempDb(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      const pool = getPostgresPool();
      await pool.query("ALTER TABLE spine_events ALTER COLUMN event_seq DROP NOT NULL");

      const runId = "run_null_seq_tail_admission";
      const NUMBERED_COUNT = 5020;
      // biome-ignore lint/suspicious/noEvolvingTypes: localized test assertion preserves its explicit contract.
      const values = [];
      // biome-ignore lint/suspicious/noEvolvingTypes: localized test assertion preserves its explicit contract.
      const params = [];
      for (let i = 1; i <= NUMBERED_COUNT; i += 1) {
        const base = params.length;
        values.push(
          `($${base + 1}, $${base + 2}, 'run.progress_reported', '2026-04-08T00:00:00Z', '2026-04-08T00:00:00Z', 'scn', 'trc_null_seq_tail', 'system', 'tester', 'run', $${base + 1}, 'mid', $${base + 3}, '{}'::jsonb, 'v1')`
        );
        params.push(`evt-mid-${i}`, i, runId);
      }
      await pool.query(
        `INSERT INTO spine_events (
           event_id, event_seq, event_type, occurred_at, recorded_at, scenario_id, trace_id,
           actor_type, actor_id, object_type, object_id, status, run_id, data_json, version
         ) VALUES ${values.join(", ")}`,
        params
      );
      for (let i = 1; i <= 5; i += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: localized test assertion preserves its explicit contract.
        await pool.query(
          `INSERT INTO spine_events (
             event_id, event_seq, event_type, occurred_at, recorded_at, scenario_id, trace_id,
             actor_type, actor_id, object_type, object_id, status, run_id, data_json, version
           ) VALUES ($1, NULL, 'run.progress_reported', '2026-04-08T00:00:00Z', '2026-04-08T00:00:00Z',
             'scn', 'trc_null_seq_tail', 'system', 'tester', 'run', $1, 'null-tail', $2, '{}'::jsonb, 'v1')`,
          [`evt-null-${i}`, runId]
        );
      }

      const page = await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 10, q: runId });
      const summary = page.summaries.find((s) => s.run_id === runId || s.id === runId);
      assert.ok(summary, "expected a summary for the run with null-event_seq rows at scale");
      assert.equal(
        summary.status,
        "mid",
        'the tail window must admit only real-numbered rows under the null-last DESC policy; a null-event_seq row reaching the merged array (status "null-tail") means the tail window wrongly admitted it ahead of a real row'
      );
      assert.equal(summary.event_count, NUMBERED_COUNT + 5);
    });
  });
  // A run is live for a person only while its lease's connection is theirs.
  async function ownConnections(pool: ReturnType<typeof getPostgresPool>, instances: readonly (readonly [string, string])[]) {
    for (const [instance, connector] of instances) {
      // biome-ignore lint/performance/noAwaitInLoops: the fixture rows are few.
      await pool.query(
        `INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, '{}'::jsonb, '2026-01-01T00:00:00Z') ON CONFLICT DO NOTHING`,
        [connector]
      );
      await pool.query(
        `INSERT INTO connector_instances
          (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key,
           source_binding_json, created_at, updated_at)
         VALUES ($1, 'owner_local', $2, $1, 'active', 'account', $1, '{}'::jsonb, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
         ON CONFLICT DO NOTHING`,
        [instance, connector]
      );
    }
  }
  test("status=in_progress run page lists every leased unfinished run, behind any number of newer finished runs, and has_more stays true while more remain", async () => {
    await withTempDb(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      const pool = getPostgresPool();
      // 20,000 finished runs, all newer than the two oldest running ones below.
      await pool.query(`INSERT INTO spine_events
        (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
         object_type, object_id, status, run_id, source_kind, source_id, data_json, version)
        SELECT 'finished-' || n, 'run.completed', to_char(timestamp '2026-01-01' + n * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), to_char(timestamp '2026-01-01' + n * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          'scn', 'trace', 'runtime', 'test', 'run', 'finished-' || n, 'succeeded', 'finished-' || n,
          'connector', CASE WHEN n % 2 = 0 THEN 'one' ELSE 'two' END, '{}'::jsonb, '1'
        FROM generate_series(1, 20000) n`);
      await pool.query(`INSERT INTO spine_events
        (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
         object_type, object_id, status, run_id, source_kind, source_id, data_json, version)
        SELECT event_id, type, at, at, 'scn', 'trace', 'runtime', 'test', 'run', run, status, run,
          'connector', source, '{}'::jsonb, '1'
        FROM (VALUES
          ('live-1', 'live', 'run.started', '2026-06-05T00:00:00Z', 'started', 'one'),
          ('live3-1', 'live3', 'run.started', '2025-01-02T00:00:00Z', 'started', 'one'),
          ('live2-1', 'live2', 'run.started', '2025-01-01T00:00:00Z', 'started', 'two'),
          ('ended-1', 'ended', 'run.started', '2026-06-04T00:00:00Z', 'started', 'one'),
          ('ended-2', 'ended', 'run.completed', '2026-06-04T00:01:00Z', 'succeeded', 'one'),
          ('orphan-1', 'orphan', 'run.started', '2026-06-04T00:00:00Z', 'started', 'two'),
          ('abandoned-1', 'abandoned', 'run.abandoned', '2026-06-03T00:00:00Z', 'failed', 'one'),
          ('failed-1', 'failed', 'run.failed', '2026-06-02T00:00:00Z', 'failed', 'two'),
          ('partial-1', 'partial', 'run.progress', '2026-06-01T00:00:00Z', 'in_progress', 'two')
        ) AS events(event_id, run, type, at, status, source)`);
      // Leases: three runs that are unfinished, and one ('ended') whose terminal event has landed. 'orphan' and
      // 'partial' hold no lease, so they are not running.
      await ownConnections(pool, [["i1", "one"], ["i2", "one"], ["i3", "two"], ["i4", "one"]]);
      await pool.query(`INSERT INTO controller_active_runs
        (connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at)
        VALUES ('i1', 'one', 'live', 'trace', 'scn', '2026-06-05T00:00:00Z'),
               ('i2', 'one', 'live3', 'trace', 'scn', '2025-01-02T00:00:00Z'),
               ('i3', 'two', 'live2', 'trace', 'scn', '2025-01-01T00:00:00Z'),
               ('i4', 'one', 'ended', 'trace', 'scn', '2026-06-04T00:00:00Z')`);

      const ids = (page: { summaries: { id?: string | null }[] }) => page.summaries.map((summary) => summary.id);
      // Newest last event first. The two oldest are found although 20,000 newer runs sit between them and the top.
      const all = await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 10, status: "in_progress" });
      assert.deepEqual(ids(all), ["live", "live3", "live2"]);
      assert.equal(all.hasMore, false);
      assert.equal(all.nextCursor, null);

      // Exactly a page: nothing more.
      const exact = await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 3, status: "in_progress" });
      assert.deepEqual(ids(exact), ["live", "live3", "live2"]);
      assert.equal(exact.hasMore, false);

      // More runs than the page holds: has_more is true, with a cursor, and the pages together are the whole list.
      const first = await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 2, status: "in_progress" });
      assert.deepEqual(ids(first), ["live", "live3"]);
      assert.equal(first.hasMore, true);
      assert.ok(first.nextCursor, "a page with more behind it carries a cursor");
      const second = await postgresListSpineCorrelations("run", { cursor: first.nextCursor, subjectId: "owner_local", limit: 2, status: "in_progress" });
      assert.deepEqual(ids(second), ["live2"]);
      assert.equal(second.hasMore, false);
      assert.equal(second.nextCursor, null);

      // One at a time reaches all three in the same order.
      const singles: (string | null | undefined)[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 5; page += 1) {
        const one: Awaited<ReturnType<typeof postgresListSpineCorrelations>> = await postgresListSpineCorrelations("run", {
          ...(cursor ? { cursor } : {}),
          limit: 1,
          subjectId: "owner_local",
          status: "in_progress",
        });
        singles.push(...ids(one));
        if (!(one.hasMore && one.nextCursor)) {
          break;
        }
        cursor = one.nextCursor;
      }
      assert.deepEqual(singles, ["live", "live3", "live2"]);

      // A run leaves the list when its terminal event lands, even though its lease row is still there.
      await pool.query(`INSERT INTO spine_events
        (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
         object_type, object_id, status, run_id, source_kind, source_id, data_json, version)
        VALUES ('live3-2', 'run.completed', '2025-01-02T00:05:00Z', '2025-01-02T00:05:00Z', 'scn', 'trace', 'runtime', 'test',
          'run', 'live3', 'succeeded', 'live3', 'connector', 'one', '{}'::jsonb, '1')`);
      assert.deepEqual(ids(await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 10, status: "in_progress" })), ["live", "live2"]);
    });
  });

  test("status=in_progress pages ties, filters and lifecycle the way every other run list does", async () => {
    await withTempDb(async (url) => {
      await initPostgresStorage({ backend: "postgres", databaseUrl: url });
      await createPeopleStore().adoptInstallOwner("owner_local");
      const pool = getPostgresPool();
      const insertEvent = (eventId: string, runId: string, type: string, at: string, status: string, source: string) =>
        pool.query(
          `INSERT INTO spine_events
            (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
             object_type, object_id, status, run_id, source_kind, source_id, data_json, version)
           VALUES ($1, $2, $3, $3, 'scn', 'trace', 'runtime', 'test', 'run', $4, $5, $4, 'connector', $6, '{}'::jsonb, '1')`,
          [eventId, type, at, runId, status, source]
        );
      const lease = async (instance: string, runId: string, source: string) => {
        await ownConnections(pool, [[instance, source]]);
        return pool.query(
          `INSERT INTO controller_active_runs (connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at)
           VALUES ($1, $2, $3, 'trace', 'scn', '2026-06-01T00:00:00Z')`,
          [instance, source, runId]
        );
      };
      // Two runs whose last events share one instant, one newer run, and one on another source. The tied pair has many events
      // each, so a join that repeated a run per event would show.
      const tiedAt = "2026-06-02T00:00:00Z";
      for (const run of ["tie-b", "tie-a"]) {
        await insertEvent(`${run}-1`, run, "run.started", "2026-06-01T00:00:00Z", "started", "one");
        await insertEvent(`${run}-2`, run, "run.progress", "2026-06-01T12:00:00Z", "in_progress", "one");
        await insertEvent(`${run}-3`, run, "run.progress", tiedAt, "in_progress", "one");
        await lease(`i-${run}`, run, "one");
      }
      await insertEvent("new-1", "new", "run.started", "2026-06-03T00:00:00Z", "started", "one");
      await lease("i-new", "new", "one");
      await insertEvent("other-1", "other", "run.started", "2026-05-01T00:00:00Z", "started", "two");
      await lease("i-other", "other", "two");
      // Finished and then seen again under a live lease: the terminal event decides, here and in the run's own summary.
      await insertEvent("redo-1", "redo", "run.started", "2026-06-04T00:00:00Z", "started", "one");
      await insertEvent("redo-2", "redo", "run.completed", "2026-06-04T00:01:00Z", "succeeded", "one");
      await insertEvent("redo-3", "redo", "run.started", "2026-06-04T00:02:00Z", "started", "one");
      await lease("i-redo", "redo", "one");

      const ids = (page: { summaries: { id?: string | null }[] }) => page.summaries.map((summary) => summary.id);
      const whole = await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 10, status: "in_progress" });
      // Newest last event first, ties by id ascending, each run once.
      assert.deepEqual(ids(whole), ["new", "tie-a", "tie-b", "other"]);
      assert.deepEqual(
        whole.summaries.map((summary) => summary.event_count),
        [1, 3, 3, 1],
        "each run is counted from all its events, once"
      );

      // The tie sits across a one-run page boundary: every run turns up exactly once, in the same order.
      const walked: (string | null | undefined)[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 6; page += 1) {
        const one: Awaited<ReturnType<typeof postgresListSpineCorrelations>> = await postgresListSpineCorrelations("run", {
          ...(cursor ? { cursor } : {}),
          limit: 1,
          subjectId: "owner_local",
          status: "in_progress",
        });
        walked.push(...ids(one));
        if (!(one.hasMore && one.nextCursor)) {
          break;
        }
        cursor = one.nextCursor;
      }
      assert.deepEqual(walked, ["new", "tie-a", "tie-b", "other"]);

      // A source filter narrows the same list, with the same order and has_more.
      const connector = await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 10, sourceKind: "connector", status: "in_progress" });
      assert.deepEqual(connector, whole);
      assert.deepEqual(ids(await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 10, sourceId: "two", status: "in_progress" })), ["other"]);
      const oneSource = await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 2, sourceId: "one", sourceKind: "connector", status: "in_progress" });
      assert.deepEqual(ids(oneSource), ["new", "tie-a"]);
      assert.equal(oneSource.hasMore, true);

      // One lease per run and per instance: the table refuses a second, so no run can be listed twice.
      await assert.rejects(lease("i-tie-a-2", "tie-a", "one"), /unique|duplicate/i);
      await assert.rejects(lease("i-new", "other", "two"), /unique|duplicate|primary/i);

      // The finished run is not listed, and its own summary agrees.
      assert.ok(!ids(whole).includes("redo"));
      const redo = await postgresListSpineCorrelations("run", { subjectId: "owner_local", limit: 10, q: "redo" });
      assert.deepEqual(
        redo.summaries.map((summary) => [summary.id, summary.status]),
        [["redo", "succeeded"]]
      );
    });
  });
} else {
  // biome-ignore lint/suspicious/noEmptyBlockStatements: localized test assertion preserves its explicit contract.
  test("spine-source boot/backfill DB tests (skipped: PDPP_TEST_POSTGRES_URL unset)", { skip: true }, () => {});
}
