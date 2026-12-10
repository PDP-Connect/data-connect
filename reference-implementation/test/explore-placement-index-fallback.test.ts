// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The PostgreSQL Explore reads place a record by event time, else first-copy time, through idx_pg_records_placement_time.
// That index is built after the service starts listening. Until it is valid the reads use the older key (event time,
// else emitted_at) that idx_pg_records_semantic_time serves, so the first start after an upgrade does not scan `records`.
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { executeExploreRecordBuckets } from "../operations/rs-explore-record-buckets/index.ts";
import { executeExploreTimeline, executeExploreUpcoming } from "../operations/rs-explore-timeline/index.ts";
import { closeDb, initDb } from "../server/db.ts";
import { buildPostgresExploreRecordBucketsDeps, buildPostgresExploreTimelineDeps } from "../server/explore-timeline-substrate.ts";
import { personScopeFromOwnerToken } from "../server/person-scope.ts";
import {
  closePostgresStorage,
  forgetPostgresReadIndexValidity,
  getPostgresPool,
  initPostgresStorage,
  isPostgresReadIndexValid,
  PLACEMENT_TIME_INDEX_NAME,
  postgresQuery,
  runPostgresRunHistoryIndexMaintenance,
} from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const stamp = "2026-12-01T00:00:00.000Z";
const NOW = "2026-12-08T00:00:00.000Z";
const person = personScopeFromOwnerToken({ tokenInfo: { subject_id: OWNER_AUTH_DEFAULT_SUBJECT_ID } });
/** The index the older placement key `COALESCE(NULLIF(semantic_time, ''), emitted_at)` is read through. */
const OLDER_KEY_INDEX_NAME = "idx_pg_records_semantic_time";

test("PostgreSQL: Explore reads use the older key until the placement index is valid, then the placement key", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
  timeout: 120_000,
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl, databaseName: `pdpp_placement_fallback_${Date.now().toString(36)}` },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      try {
        await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ('source', $1::jsonb)", [JSON.stringify({ streams: [{ name: "plain" }] })]);
        await postgresQuery(
          `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
           VALUES ('conn', $1, 'source', 'Source', 'account', 'conn', $2, $2)`, [person.personId, stamp]);
        // Neither declares an event time. Saved last, A was first copied last; B was first copied before A was saved.
        // By emitted_at (the older key) B is newer; by first copy (the placement key) A is newer.
        const insert = (key: string, emittedAt: string, firstCopiedAt: string) =>
          postgresQuery(
            `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, semantic_time, first_copied_at)
             VALUES ('source', 'conn', 'plain', $1, $1, '{}'::jsonb, $2, '', $3)`, [key, emittedAt, firstCopiedAt]);
        await insert("A", "2026-11-01T00:00:00.000Z", "2026-11-05T00:00:00.000Z");
        await insert("B", "2026-11-03T00:00:00.000Z", "2026-11-02T00:00:00.000Z");
        // Two upcoming rows (after NOW), for the same reversal.
        await insert("F1", "2026-12-20T00:00:00.000Z", "2026-12-25T00:00:00.000Z");
        await insert("F2", "2026-12-22T00:00:00.000Z", "2026-12-21T00:00:00.000Z");

        const timeline = buildPostgresExploreTimelineDeps(person);
        const buckets = buildPostgresExploreRecordBucketsDeps(person);
        const input = { connectionIds: ["conn"], streams: ["plain"] };
        const captured: { params: unknown[]; sql: string }[] = [];
        const read = async () => {
          const sent: string[] = [];
          const pool = getPostgresPool();
          const originalQuery = pool.query.bind(pool);
          (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
            if (typeof args[0] === "string") {
              sent.push(args[0]);
              captured.push({ params: Array.isArray(args[1]) ? args[1] : [], sql: args[0] });
            }
            return (originalQuery as (...a: unknown[]) => unknown)(...args);
          };
          try {
            const feed = await executeExploreTimeline(input, { ...timeline, now: () => NOW });
            const chart = await executeExploreRecordBuckets({ ...input, granularity: "day", now: NOW }, buckets);
            const newSince = await timeline.countNewSinceSnapshot({ snapshotSeq: 0 });
            return { chart, feed, newSince, sql: sent.filter((sql) => /FROM records/i.test(sql)) };
          } finally {
            (pool as unknown as { query: unknown }).query = originalQuery;
          }
        };

        // Before the index is built: the older key, and no statement is ordered by first-copy time.
        forgetPostgresReadIndexValidity();
        assert.equal(await isPostgresReadIndexValid(PLACEMENT_TIME_INDEX_NAME), false, "the index is not built yet");
        const before = await read();
        assert.deepEqual(before.feed.data.map((r) => r.record_key), ["B", "A"], "newest first by emitted_at");
        assert.deepEqual(before.chart.buckets.filter((bucket) => bucket.count > 0).map((bucket) => bucket.start), ["2026-11-01T00:00:00.000Z", "2026-11-03T00:00:00.000Z"]);
        assert.equal(before.chart.undated_count, null, "the undated count waits for the indexes");
        assert.equal(before.newSince, 4);
        assert.ok(before.sql.length > 0, "the reads were observed");
        assert.ok(before.sql.every((sql) => !sql.includes("first_copied_at")), "no statement relies on the placement key");

        // After the build: the placement key.
        await runPostgresRunHistoryIndexMaintenance();
        forgetPostgresReadIndexValidity();
        assert.equal(await isPostgresReadIndexValid(PLACEMENT_TIME_INDEX_NAME), true, "the index is valid after the build");
        const after = await read();
        assert.deepEqual(after.feed.data.map((r) => r.record_key), ["A", "B"], "newest first by first copy");
        assert.deepEqual(after.chart.buckets.filter((bucket) => bucket.count > 0).map((bucket) => bucket.start), ["2026-11-02T00:00:00.000Z", "2026-11-05T00:00:00.000Z"]);
        assert.equal(after.chart.undated_count, 0);
        assert.ok(after.sql.some((sql) => sql.includes("first_copied_at")), "the reads use the placement key");
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});

interface PlanNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Index Name"?: string;
  readonly "Index Cond"?: string;
  readonly Plans?: readonly PlanNode[];
}

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

test("PostgreSQL: a cursor opened before the placement index is valid is refused after it, and the reads of one operation share one mode", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset or non-dedicated",
  timeout: 120_000,
}, async () => {
  assert.ok(configuredPostgresTestUrl);
  await withTemporaryPostgresDatabase(
    { closeConnections: closePostgresStorage, connectionString: configuredPostgresTestUrl, databaseName: `pdpp_placement_cursor_${Date.now().toString(36)}` },
    async (databaseUrl) => {
      initDb(":memory:");
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      try {
        await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES ('source', $1::jsonb)", [JSON.stringify({ streams: [{ name: "plain" }] })]);
        await postgresQuery(
          `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
           VALUES ('conn', $1, 'source', 'Source', 'account', 'conn', $2, $2)`, [person.personId, stamp]);
        const insert = (key: string, emittedAt: string, firstCopiedAt: string) =>
          postgresQuery(
            `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at, semantic_time, first_copied_at)
             VALUES ('source', 'conn', 'plain', $1, $1, '{}'::jsonb, $2, '', $3)`, [key, emittedAt, firstCopiedAt]);
        for (const [key, emitted, copied] of [
          ["A", "2026-11-01T00:00:00.000Z", "2026-11-05T00:00:00.000Z"],
          ["B", "2026-11-03T00:00:00.000Z", "2026-11-02T00:00:00.000Z"],
          ["F1", "2026-12-20T00:00:00.000Z", "2026-12-25T00:00:00.000Z"],
          ["F2", "2026-12-22T00:00:00.000Z", "2026-12-21T00:00:00.000Z"],
        ] as const) {
          // biome-ignore lint/performance/noAwaitInLoops: four ordered fixture rows.
          await insert(key, emitted, copied);
        }
        const input = { connectionIds: ["conn"], limit: 1, streams: ["plain"], upcomingLimit: 1 };
        const deps = () => {
          const base = buildPostgresExploreTimelineDeps(person);
          const modes: (string | undefined)[] = [];
          let modeReads = 0;
          return {
            deps: {
              ...base,
              countNewSinceSnapshot: (i: Parameters<typeof base.countNewSinceSnapshot>[0]) => { modes.push(i.placementMode); return base.countNewSinceSnapshot(i); },
              fetchPartitionPage: (i: Parameters<typeof base.fetchPartitionPage>[0]) => { modes.push(i.placementMode); return base.fetchPartitionPage(i); },
              fetchUpcoming: (i: Parameters<NonNullable<typeof base.fetchUpcoming>>[0]) => { modes.push(i.placementMode); return (base.fetchUpcoming as NonNullable<typeof base.fetchUpcoming>)(i); },
              now: () => NOW,
              placementMode: async () => { modeReads += 1; return (base.placementMode as NonNullable<typeof base.placementMode>)(); },
            },
            modeReads: () => modeReads,
            modes,
          };
        };
        const refused = (promise: Promise<unknown>) =>
          assert.rejects(promise, (error: Error & { code?: string }) => error.code === "invalid_cursor" && /Open Explore again/.test(error.message));

        // Opened before the index: both cursors are in the older ordering, and every read of the operation says so.
        forgetPostgresReadIndexValidity();
        const first = deps();
        const page1 = await executeExploreTimeline(input, first.deps);
        assert.deepEqual(page1.data.map((r) => r.record_key), ["B"]);
        assert.deepEqual(page1.upcoming.map((r) => r.record_key), ["F1"], "soonest by emitted_at");
        assert.ok(page1.next_cursor && page1.upcoming_next_cursor);
        assert.equal(first.modeReads(), 1, "the mode is resolved once per operation");
        assert.ok(first.modes.length >= 3 && first.modes.every((mode) => mode === "emitted"), `every read of the operation uses one mode: ${first.modes.join(",")}`);

        // The console's Load more composes a rewind of the trail's first cursor (page 1) with that cursor's continuation
        // (page 2), as two requests. Both in the cursor's ordering: together they show every record once.
        const forced = (mode: "placed" | "emitted") => ({ ...deps().deps, placementMode: async () => mode });
        const [rewound, continued] = await Promise.all([
          executeExploreTimeline({ ...input, cursor: page1.next_cursor, rewindToFirstPage: true }, forced("emitted")),
          executeExploreTimeline({ ...input, cursor: page1.next_cursor }, forced("emitted")),
        ]);
        assert.deepEqual([...rewound.data, ...continued.data].map((r) => r.record_key), ["B", "A"], "each record once");
        // The index becomes valid between the two requests: the rewind would read page 1 in the new ordering (A) while
        // the continuation reads page 2 in the old one (A again), and B would be shown nowhere. The rewind is refused.
        await refused(executeExploreTimeline({ ...input, cursor: page1.next_cursor, rewindToFirstPage: true }, forced("placed")));
        const swapped = await executeExploreTimeline({ ...input, rewindToFirstPage: false }, forced("placed"));
        assert.deepEqual(swapped.data.map((r) => r.record_key), ["A"], "page 1 in the new ordering is A, so the pair would repeat A and drop B");

        // An Upcoming-only Load more (no feed trail): the head comes from a fresh first page, shown above the resumed
        // Upcoming trail. The first page is bound to the trail's first cursor, so both read in one ordering...
        const upcomingTrail = page1.upcoming_next_cursor;
        const [head, upcomingRest] = await Promise.all([
          executeExploreTimeline({ ...input, upcomingTrailHead: upcomingTrail }, forced("emitted")),
          executeExploreUpcoming({ limit: 1, upcomingCursor: upcomingTrail }, forced("emitted")),
        ]);
        assert.deepEqual([...head.upcoming, ...upcomingRest.upcoming].map((r) => r.record_key), ["F1", "F2"], "each upcoming record once");
        // ...and a first page read in the other ordering is refused rather than shown above the trail. Unbound, it would
        // show F2 (soonest by first copy) above the trail's F2, and F1 nowhere.
        await refused(executeExploreTimeline({ ...input, upcomingTrailHead: upcomingTrail }, forced("placed")));
        const unbound = await executeExploreTimeline(input, forced("placed"));
        assert.deepEqual(unbound.upcoming.map((r) => r.record_key), ["F2"], "the unbound head would repeat F2 and drop F1");
        // A record copied after the trail was opened that comes before the head: the head re-read stays in the trail's
        // snapshot. A fresh head would show F0 and push F1 out of it, while the trail continues after F1.
        await insert("F0", "2026-12-15T00:00:00.000Z", "2026-12-30T00:00:00.000Z");
        const sameSnapshot = await executeExploreTimeline({ ...input, upcomingTrailHead: upcomingTrail }, forced("emitted"));
        assert.deepEqual(sameSnapshot.upcoming.map((r) => r.record_key), ["F1"], "the head of the trail's own snapshot");
        const freshHead = await executeExploreTimeline(input, forced("emitted"));
        assert.deepEqual(freshHead.upcoming.map((r) => r.record_key), ["F0"], "a fresh head would drop F1 from the composed list");

        // Still before the index: both cursors resume.
        forgetPostgresReadIndexValidity();
        const page2 = await executeExploreTimeline({ ...input, cursor: page1.next_cursor }, deps().deps);
        assert.deepEqual(page2.data.map((r) => r.record_key), ["A"]);
        const more = await executeExploreUpcoming({ limit: 1, upcomingCursor: page1.upcoming_next_cursor }, deps().deps);
        assert.deepEqual(more.upcoming.map((r) => r.record_key), ["F2"]);

        // Pre-index plans (P2): the bucket read and the new-since count use an index, not a scan of records.
        const captured: { params: unknown[]; sql: string }[] = [];
        const pool = getPostgresPool();
        const originalQuery = pool.query.bind(pool);
        (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
          if (typeof args[0] === "string") captured.push({ params: Array.isArray(args[1]) ? args[1] : [], sql: args[0] });
          return (originalQuery as (...a: unknown[]) => unknown)(...args);
        };
        try {
          forgetPostgresReadIndexValidity();
          await executeExploreRecordBuckets({ connectionIds: ["conn"], granularity: "day", now: NOW, streams: ["plain"] }, buildPostgresExploreRecordBucketsDeps(person));
          await buildPostgresExploreTimelineDeps(person).countNewSinceSnapshot({ connectionIds: ["conn"], placementMode: "emitted", snapshotSeq: 0, streams: ["plain"] });
        } finally {
          (pool as unknown as { query: unknown }).query = originalQuery;
        }
        const bucketRead = captured.find((q) => /bucketed/.test(q.sql));
        const countRead = captured.find((q) => /LIMIT 1001/.test(q.sql));
        assert.ok(bucketRead && countRead, "both reads were observed");
        await postgresQuery("ANALYZE records");
        for (const [name, read] of [["buckets", bucketRead], ["count", countRead]] as const) {
          const client = await getPostgresPool().connect();
          try {
            await client.query("BEGIN");
            // An index must be usable: with sequential scans made unattractive, the plan still must not scan `records`.
            await client.query("SET LOCAL enable_seqscan = off");
            const plan = await client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(`EXPLAIN (FORMAT JSON) ${read.sql}`, read.params);
            await client.query("ROLLBACK");
            const root = plan.rows[0]?.["QUERY PLAN"][0]?.Plan as PlanNode;
            const nodes = planNodes(root);
            const shown = JSON.stringify(nodes.map((node) => [node["Node Type"], node["Relation Name"], node["Index Name"], node["Index Cond"]]));
            assert.ok(nodes.some((node) => node["Relation Name"] === "records"), `${name}: the plan reads records: ${shown}`);
            assert.ok(nodes.every((node) => node["Node Type"] !== "Seq Scan"), `${name}: no scan of a table: ${shown}`);
            // The index that serves the older key, by name; never the placement index, which is not valid yet.
            const named = nodes.filter((node) => node["Index Name"] !== undefined).map((node) => node["Index Name"]);
            assert.ok(named.includes(OLDER_KEY_INDEX_NAME), `${name}: the placement range is read through ${OLDER_KEY_INDEX_NAME}: ${shown}`);
            assert.ok(!named.includes(PLACEMENT_TIME_INDEX_NAME), `${name}: the placement index is not used before it is valid: ${shown}`);
            // That index's own range: the connection and the stream, then the older key's expression.
            const range = nodes.find((node) => node["Index Name"] === OLDER_KEY_INDEX_NAME);
            assert.match(range?.["Index Cond"] ?? "", /connector_instance_id/, `${name}: the range is bounded by the connection: ${shown}`);
          } finally {
            client.release();
          }
        }

        // After the index is valid, a cursor opened before it is refused with the typed invalid_cursor error (never a silent page).
        await runPostgresRunHistoryIndexMaintenance();
        forgetPostgresReadIndexValidity();
        await refused(executeExploreTimeline({ ...input, cursor: page1.next_cursor }, deps().deps));
        await refused(executeExploreTimeline({ ...input, cursor: page1.next_cursor, rewindToFirstPage: true }, deps().deps));
        await refused(executeExploreUpcoming({ limit: 1, upcomingCursor: page1.upcoming_next_cursor }, deps().deps));
        // A cursor opened after it resumes, and is refused by the older ordering's operations.
        const fresh = deps();
        const placed1 = await executeExploreTimeline(input, fresh.deps);
        assert.deepEqual(placed1.data.map((r) => r.record_key), ["A"], "newest by first copy");
        assert.deepEqual(placed1.upcoming.map((r) => r.record_key), ["F2"], "soonest by first copy");
        assert.ok(placed1.next_cursor && placed1.upcoming_next_cursor);
        assert.equal(fresh.modeReads(), 1);
        assert.ok(fresh.modes.every((mode) => mode === "placed"));
        const placed2 = await executeExploreTimeline({ ...input, cursor: placed1.next_cursor }, deps().deps);
        assert.deepEqual(placed2.data.map((r) => r.record_key), ["B"]);
        const placedMore = await executeExploreUpcoming({ limit: 1, upcomingCursor: placed1.upcoming_next_cursor }, deps().deps);
        assert.deepEqual(placedMore.upcoming.map((r) => r.record_key), ["F1"]);
        // An index repair that briefly falls back to the older ordering and then returns: an Upcoming trail opened in the
        // new ordering is shown under a head re-read during the fallback only if that head is refused.
        await refused(executeExploreTimeline({ ...input, upcomingTrailHead: placed1.upcoming_next_cursor }, forced("emitted")));
        const backAgain = await executeExploreTimeline({ ...input, upcomingTrailHead: placed1.upcoming_next_cursor }, forced("placed"));
        assert.deepEqual(backAgain.upcoming.map((r) => r.record_key), ["F2"], "once the ordering is back, the head matches its trail");
      } finally {
        await closePostgresStorage();
        closeDb();
      }
    }
  );
});
