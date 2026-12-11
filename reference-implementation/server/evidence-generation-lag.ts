// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one fact "this connection's saved state lags a manifest publication": the connection's summary evidence row
 * was written at an older `manifest_generation` than the connection now carries, or there is no evidence row at
 * all (nothing proves an earlier publication was absorbed, so it counts as behind). A publication advances the
 * generation; the maintenance sweep's recount (and any repair that rewrites the row) brings the row level.
 *
 * Two readers share it. A publication that changes none of the fields the derived repairs read still queues the
 * full repair for a connection that lags, so a repair that was lost or never queued is not skipped for good
 * (`derivedRepairPlan` in `auth.ts`). The source page's "recounting" line is the same predicate over the same two
 * columns.
 */

import type { getDb } from "./db.ts";

type Db = ReturnType<typeof getDb>;

interface PostgresClientLike {
  query: (sql: string, params?: unknown[]) => Promise<{ rowCount?: number | null }>;
}

/** True when the connection's evidence row is missing or behind the connection's manifest generation (SQLite). */
export function connectionEvidenceLagsSqlite(db: Db, connectorInstanceId: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM connector_instances AS instance
           LEFT JOIN connector_summary_evidence AS evidence ON evidence.connector_instance_id = instance.connector_instance_id
          WHERE instance.connector_instance_id = ?
            AND (evidence.connector_instance_id IS NULL OR evidence.manifest_generation < instance.manifest_generation)
          LIMIT 1`
      )
      .get(connectorInstanceId) !== undefined
  );
}

/** True when the connection's evidence row is missing or behind the connection's manifest generation (PostgreSQL). */
export async function connectionEvidenceLagsPostgres(
  client: PostgresClientLike,
  connectorInstanceId: string
): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 FROM connector_instances AS instance
       LEFT JOIN connector_summary_evidence AS evidence ON evidence.connector_instance_id = instance.connector_instance_id
      WHERE instance.connector_instance_id = $1
        AND (evidence.connector_instance_id IS NULL OR evidence.manifest_generation < instance.manifest_generation)
      LIMIT 1`,
    [connectorInstanceId]
  );
  return (result.rowCount ?? 0) > 0;
}
