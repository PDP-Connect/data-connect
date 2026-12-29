// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getDb } from "./db.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";

interface SchemaRecordTimeTarget {
  readonly connector_instance_id: string;
  readonly stream: string;
}

interface SchemaRecordTimeRow extends SchemaRecordTimeTarget {
  readonly last_updated: string | null;
}

// Keep the same count-seed gate as listAllStreams. Schema only uses the
// update time, so it can seek by stream without counting the records.
const POSTGRES_SCHEMA_RECORD_TIMES = `
  SELECT target.connector_instance_id, target.stream,
    (SELECT MAX(r.emitted_at) FROM records r
     WHERE r.connector_instance_id = target.connector_instance_id
       AND r.stream = target.stream AND r.deleted = FALSE) AS last_updated
  FROM jsonb_to_recordset($1::jsonb) AS target(connector_instance_id text, stream text)
  WHERE NOT EXISTS (
    SELECT 1 FROM record_live_count_seeds s
    WHERE s.connector_instance_id = target.connector_instance_id AND s.seeded_at IS NOT NULL
  ) OR COALESCE((
    SELECT live_count FROM record_live_counts c
    WHERE c.connector_instance_id = target.connector_instance_id AND c.stream = target.stream
  ), 0) + COALESCE((
    SELECT delta FROM record_live_count_offsets c
    WHERE c.connector_instance_id = target.connector_instance_id AND c.stream = target.stream
  ), 0) <> 0
`;

const SQLITE_SCHEMA_RECORD_TIMES = `
  WITH targets AS (
    SELECT json_extract(value, '$.connector_instance_id') AS connector_instance_id,
           json_extract(value, '$.stream') AS stream
    FROM json_each(?)
  )
  SELECT target.connector_instance_id, target.stream,
    (SELECT MAX(r.emitted_at) FROM records r
     WHERE r.connector_instance_id = target.connector_instance_id
       AND r.deleted = 0 AND r.stream = target.stream) AS last_updated
  FROM targets target
  WHERE NOT EXISTS (
    SELECT 1 FROM record_live_count_seeds s
    WHERE s.connector_instance_id = target.connector_instance_id
  ) OR EXISTS (
    SELECT 1 FROM record_live_counts c
    WHERE c.connector_instance_id = target.connector_instance_id
      AND c.stream = target.stream AND c.live_count <> 0
  )
`;

/** Reads the update times for the connection and stream pairs already selected for this owner. */
export async function readSchemaRecordTimes(
  targets: readonly SchemaRecordTimeTarget[]
): Promise<ReadonlyMap<string, ReadonlyMap<string, string>>> {
  const byInstance = new Map<string, Map<string, string>>();
  if (targets.length === 0) return byInstance;

  const argument = JSON.stringify(targets);
  const rows = isPostgresStorageBackend()
    ? (await postgresQuery<SchemaRecordTimeRow>(POSTGRES_SCHEMA_RECORD_TIMES, [argument])).rows
    : (getDb().prepare(SQLITE_SCHEMA_RECORD_TIMES).all(argument) as SchemaRecordTimeRow[]);
  for (const row of rows) {
    if (!row.last_updated) continue;
    let streams = byInstance.get(row.connector_instance_id);
    if (!streams) {
      streams = new Map();
      byInstance.set(row.connector_instance_id, streams);
    }
    streams.set(row.stream, row.last_updated);
  }
  return byInstance;
}
