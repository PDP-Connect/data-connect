// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The reads of the record-attribution check (lib/orphaned-record-check.ts).
 *
 * Install-wide scope only: they look for records that belong to no connection,
 * so they cannot be read as any one person's.
 */

import { getDb } from "../db.ts";
import { requireSystemScope, type SystemScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresBulkQuery } from "../postgres-storage.ts";

/** Where a page of one connection's records ended. */
export interface RecordPosition {
  readonly record_key: string;
  readonly stream: string;
}

export interface ConnectionRecordRow extends RecordPosition {
  readonly connector_id: string;
  readonly deleted: boolean | number;
  readonly [column: string]: unknown;
}

/** On PostgreSQL in the lane for background work, so that it never takes a connection from a person's request. */
async function readRows<Row extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<Row[]> {
  if (isPostgresStorageBackend()) {
    let position = 0;
    const numbered = sql.replaceAll("?", () => {
      position += 1;
      return `$${position}`;
    });
    return (await postgresBulkQuery<Row>(numbered, params)).rows;
  }
  const raw = getDb();
  return raw.prepare(sql).all(...params) as Row[];
}

/**
 * The connection ids that records carry and `connector_instances` does not have, in order.
 *
 * Neither database steps from one value of an index to the next by itself, so the recursion does: each step reads the
 * next id from an index that starts with `connector_instance_id`. The records of a connection that exists are never
 * read.
 */
export async function listIdsWithoutConnection(scope: SystemScope): Promise<string[]> {
  requireSystemScope(scope);
  const rows = await readRows<{ id: string }>(
    `
WITH RECURSIVE ids(id) AS (
  SELECT connector_instance_id
    FROM (SELECT connector_instance_id FROM records ORDER BY connector_instance_id LIMIT 1) AS first_id
  UNION ALL
  SELECT (SELECT r.connector_instance_id FROM records r
           WHERE r.connector_instance_id > ids.id
           ORDER BY r.connector_instance_id LIMIT 1)
    FROM ids
   WHERE ids.id IS NOT NULL
)
SELECT ids.id
  FROM ids
 WHERE ids.id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM connector_instances ci WHERE ci.connector_instance_id = ids.id)`,
    []
  );
  return rows.map(({ id }) => id);
}

/** The next records of one connection id, deleted ones included, from directly after `after`. */
export async function readConnectionRecordPage(
  scope: SystemScope,
  connectorInstanceId: string,
  after: RecordPosition,
  limit: number
): Promise<ConnectionRecordRow[]> {
  requireSystemScope(scope);
  return await readRows<ConnectionRecordRow>(
    `
SELECT stream, record_key, connector_id, deleted
  FROM records
 WHERE connector_instance_id = ? AND (stream, record_key) > (?, ?)
 ORDER BY stream, record_key
 LIMIT ?`,
    [connectorInstanceId, after.stream, after.record_key, limit]
  );
}
