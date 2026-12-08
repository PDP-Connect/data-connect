// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The PostgreSQL Explore reads place a record by event time, else first-copy time, through idx_pg_records_placement_time.
// That index is built after the service starts listening. Until it is valid the reads use the older key (event time,
// else emitted_at) that idx_pg_records_semantic_time serves, so the first start after an upgrade does not scan `records`.
import assert from "node:assert/strict";
import test from "node:test";
import { executeExploreRecordBuckets } from "../operations/rs-explore-record-buckets/index.ts";
import { executeExploreTimeline } from "../operations/rs-explore-timeline/index.ts";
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
const person = personScopeFromOwnerToken({});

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

        const timeline = buildPostgresExploreTimelineDeps(person);
        const buckets = buildPostgresExploreRecordBucketsDeps(person);
        const input = { connectionIds: ["conn"], streams: ["plain"] };
        const read = async () => {
          const sent: string[] = [];
          const pool = getPostgresPool();
          const originalQuery = pool.query.bind(pool);
          (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
            if (typeof args[0] === "string") sent.push(args[0]);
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
        assert.equal(before.newSince, 2);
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
