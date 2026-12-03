// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Explore lists records of live connections only.
 *
 * `records` has no foreign key to `connector_instances`, so removing a
 * connection can leave its records behind. Before this fix Explore's feed,
 * timeline count and over-time chart enumerated `records` partitions with no
 * join to `connector_instances`, so those leftovers showed up as if they
 * belonged to the person's live connection of the same service.
 *
 * Fixture: one service ("amazon") with a live connection and a removed one.
 * Each owns one record in the same stream.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { executeExploreRecordBuckets } from "../operations/rs-explore-record-buckets/index.ts";
import { executeExploreTimeline } from "../operations/rs-explore-timeline/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import {
  buildPostgresExploreTimelineDeps,
  buildSqliteExploreTimelineDeps,
  buildSqliteExploreRecordBucketsDeps,
  buildPostgresExploreRecordBucketsDeps,
} from "../server/explore-timeline-substrate.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const SUFFIX = `rmv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const CONNECTOR_ID = `amazon_${SUFFIX}`;
const LIVE_INSTANCE = `cin_live_${SUFFIX}`;
const REMOVED_INSTANCE = `cin_removed_${SUFFIX}`;
const EMITTED_AT = "2026-03-01T12:00:00.000Z";

const MANIFEST = JSON.stringify({
  connector_id: CONNECTOR_ID,
  display_name: "Amazon",
  protocol_version: "0.1.0",
  streams: [{ name: "orders", primary_key: "id", schema: { properties: { id: { type: "string" } }, type: "object" } }],
  version: "1.0.0",
});

async function seed(backend: "sqlite" | "postgres") {
  if (backend === "sqlite") {
    const db = getDb();
    db.prepare(
      "INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"
    ).run(CONNECTOR_ID, MANIFEST, EMITTED_AT);
    db.prepare(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, created_at, updated_at)
       VALUES (?, 'owner_self', ?, 'Amazon', 'active', 'account', 'live', ?, ?)`
    ).run(LIVE_INSTANCE, CONNECTOR_ID, EMITTED_AT, EMITTED_AT);
  } else {
    await postgresQuery(
      "INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT DO NOTHING",
      [CONNECTOR_ID, MANIFEST, EMITTED_AT]
    );
    await postgresQuery(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, created_at, updated_at)
       VALUES ($1, 'owner_self', $2, 'Amazon', 'active', 'account', 'live', $3, $3)`,
      [LIVE_INSTANCE, CONNECTOR_ID, EMITTED_AT]
    );
  }
  for (const [instance, key] of [
    [LIVE_INSTANCE, "live_order"],
    [REMOVED_INSTANCE, "removed_order"],
  ] as const) {
    // The removed connection never gets a connector_instances row: that is the state a removed
    // connection leaves behind.
    await ingestRecord(
      { connectorId: CONNECTOR_ID, connectorInstanceId: instance },
      { data: { id: key }, emitted_at: EMITTED_AT, key, stream: "orders" }
    );
  }
}

async function assertLiveOnly(
  timelineDeps: Parameters<typeof executeExploreTimeline>[1],
  bucketDeps: Parameters<typeof executeExploreRecordBuckets>[1],
  label: string
) {
  const page = await executeExploreTimeline({ cursor: null, limit: 50 }, timelineDeps);
  const keys = page.data.filter((r) => r.connector_id === CONNECTOR_ID).map((r) => r.record_key);
  assert.deepEqual(keys, ["live_order"], `${label}: the feed lists only the live connection's record`);

  const chart = await executeExploreRecordBuckets({ now: "2026-04-01T00:00:00.000Z" }, bucketDeps);
  const chartTotal = chart.buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  assert.equal(chartTotal, 1, `${label}: the over-time chart counts only the live connection's record`);
  assert.equal(chart.extent.count, 1, `${label}: the chart extent counts only the live connection's record`);

  // The "N new" count must not include records of a removed connection either.
  const first = await executeExploreTimeline({ cursor: null, limit: 1 }, timelineDeps);
  assert.equal(first.new_since_snapshot, 0, `${label}: nothing new since the snapshot`);

  const removed = await executeExploreTimeline({ cursor: null, limit: 50, removedConnections: true }, timelineDeps);
  assert.deepEqual(
    removed.data.filter((r) => r.connector_id === CONNECTOR_ID).map((r) => [r.connector_instance_id, r.record_key]),
    [[REMOVED_INSTANCE, "removed_order"]],
    `${label}: the removed scope lists only the removed connection's record`
  );
  const removedChart = await executeExploreRecordBuckets(
    { now: "2026-04-01T00:00:00.000Z", removedConnections: true },
    bucketDeps
  );
  assert.equal(removedChart.extent.count >= 1, true, `${label}: the removed scope chart sees the removed record`);
}

test("explore lists records of live connections only (sqlite)", async () => {
  initDb(":memory:");
  try {
    await seed("sqlite");
    await assertLiveOnly(buildSqliteExploreTimelineDeps(), buildSqliteExploreRecordBucketsDeps(), "sqlite");
  } finally {
    closeDb();
  }
});

test(
  "explore lists records of live connections only (postgres)",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is unset" },
  async () => {
    initDb(":memory:");
    await initPostgresStorage({ backend: "postgres", databaseUrl: configuredPostgresTestUrl as string });
    try {
      await seed("postgres");
      await assertLiveOnly(buildPostgresExploreTimelineDeps(), buildPostgresExploreRecordBucketsDeps(), "postgres");
    } finally {
      await closePostgresStorage();
      closeDb();
    }
  }
);
