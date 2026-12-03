// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ExploreRecordBucketsDependencies } from "../../operations/rs-explore-record-buckets/index.ts";
import type { ExploreTimelineDependencies } from "../../operations/rs-explore-timeline/index.ts";
import { getDb } from "../../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../../server/postgres-storage.ts";

const SEEDED_AT = "2026-01-01T00:00:00.000Z";
const SEEDED_MANIFEST = JSON.stringify({
  connector_id: "seeded",
  display_name: "Seeded",
  protocol_version: "0.1.0",
  streams: [],
  version: "1.0.0",
});

/**
 * Give every connection that owns a record in the open database a live
 * `connector_instances` row (and its `connectors` row when missing).
 *
 * `records` has no foreign key to `connector_instances`, and many fixtures
 * ingest records for an invented `connector_instance_id`. Explore lists only
 * connections that exist, so a fixture that asserts what Explore returns calls
 * this after seeding to say "these connections are live". A fixture about a
 * REMOVED connection simply does not call it for that connection's records, or
 * deletes the row afterwards.
 *
 * Call after the last ingest and before the first read. Idempotent.
 */
export async function declareSeededRecordsLive(): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `INSERT INTO connectors(connector_id, manifest, created_at)
       SELECT DISTINCT r.connector_id, $1::jsonb, $2 FROM records r
       WHERE r.connector_id <> '' ON CONFLICT DO NOTHING`,
      [SEEDED_MANIFEST, SEEDED_AT]
    );
    await postgresQuery(
      `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, created_at, updated_at)
       SELECT DISTINCT ON (r.connector_instance_id) r.connector_instance_id, 'owner_self', r.connector_id,
         r.connector_id, 'active', 'account', r.connector_instance_id, $1, $1
       FROM records r
       WHERE r.connector_instance_id <> '' AND r.connector_id <> ''
       ORDER BY r.connector_instance_id
       ON CONFLICT DO NOTHING`,
      [SEEDED_AT]
    );
    return;
  }
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at)
     SELECT DISTINCT r.connector_id, ?, ? FROM records r WHERE r.connector_id <> ''`
  ).run(SEEDED_MANIFEST, SEEDED_AT);
  db.prepare(
    `INSERT OR IGNORE INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name,
       status, source_kind, source_binding_key, created_at, updated_at)
     SELECT r.connector_instance_id, 'owner_self', MIN(r.connector_id), MIN(r.connector_id), 'active', 'account',
       r.connector_instance_id, ?, ?
     FROM records r
     WHERE r.connector_instance_id <> '' AND r.connector_id <> ''
     GROUP BY r.connector_instance_id`
  ).run(SEEDED_AT, SEEDED_AT);
}

/**
 * Explore dependencies whose reads first declare every seeded record's
 * connection live. Wrap the real dependencies with this when a fixture invents
 * `connector_instance_id` values for records and asserts what Explore returns.
 */
export function withSeededConnectionsLive(deps: ExploreTimelineDependencies): ExploreTimelineDependencies {
  return {
    ...deps,
    countNewSinceSnapshot: async (input) => {
      await declareSeededRecordsLive();
      return deps.countNewSinceSnapshot(input);
    },
    listPartitions: async (input) => {
      await declareSeededRecordsLive();
      return deps.listPartitions(input);
    },
  };
}

/** Bucket-count dependencies that declare every seeded record's connection live before each read. */
export function withSeededConnectionsLiveBuckets(deps: ExploreRecordBucketsDependencies): ExploreRecordBucketsDependencies {
  return {
    ...deps,
    fetchBucketRows: async (input) => {
      await declareSeededRecordsLive();
      return deps.fetchBucketRows(input);
    },
  };
}
