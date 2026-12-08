// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Seeds live record counts for connections that have none trusted yet, one
 * bounded round per maintenance tick.
 *
 * A connection needs a seed after it is created, after a restore, and after an
 * install that found the count triggers missing or changed. Seeding a
 * connection never blocks its writers on PostgreSQL; on SQLite a seed is one
 * short write transaction. A seed that loses a race is tried again next round.
 * Records whose connection is not in `connector_instances` are never seeded:
 * nothing can show them as a source.
 */

import { getDb } from "./db.ts";
import { type SystemScope, systemScope } from "./person-scope.ts";
import { getPostgresPool, isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";
import { seedPostgresRecordLiveCounts, seedSqliteRecordLiveCounts } from "./record-live-counts.ts";

export interface RecordLiveCountSeedRoundResult {
  /** Seeds that lost a race with another seed or a reset; tried again next round. */
  readonly raced: number;
  readonly seeded: number;
  /** True when connections were left for a later round (limit or time budget). */
  readonly incomplete: boolean;
}

const DEFAULT_LIMIT = 25;

const UNSEEDED_SQL = `SELECT ci.connector_instance_id AS id FROM connector_instances ci
  LEFT JOIN record_live_count_seeds s ON s.connector_instance_id = ci.connector_instance_id
  WHERE s.seeded_at IS NULL`;

/**
 * PostgreSQL orders by the last claim's generation, never-tried first, so a
 * source whose seed keeps racing with its writers goes to the back.
 */
const POSTGRES_ORDER = "ORDER BY s.generation NULLS FIRST, ci.connector_instance_id";
const SQLITE_ORDER = "ORDER BY ci.connector_instance_id";

async function listUnseededConnections(_scope: SystemScope, limit: number): Promise<string[]> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{ id: string }>(`${UNSEEDED_SQL} ${POSTGRES_ORDER} LIMIT $1`, [limit]);
    return result.rows.map((row) => row.id);
  }
  const rows = getDb().prepare(`${UNSEEDED_SQL} ${SQLITE_ORDER} LIMIT ?`).all(limit) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/**
 * Seeds unseeded connections in id order until `limit` are done or
 * `maxDurationMs` passes (checked between connections). One connection's
 * failure does not stop the others; the first failure is thrown at the end.
 */
export async function runRecordLiveCountSeedRound(
  options: { readonly limit?: number; readonly maxDurationMs?: number; readonly nowIso?: () => string } = {}
): Promise<RecordLiveCountSeedRoundResult> {
  const scope = systemScope("record live count seeding");
  const deadline = Date.now() + (options.maxDurationMs ?? Number.POSITIVE_INFINITY);
  const limit = options.limit ?? DEFAULT_LIMIT;
  const nowIso = options.nowIso ?? (() => new Date().toISOString());
  const listed = await listUnseededConnections(scope, limit + 1);
  let incomplete = listed.length > limit;
  let seeded = 0;
  let raced = 0;
  let firstError: unknown = null;
  for (const connectorInstanceId of listed.slice(0, limit)) {
    if (Date.now() >= deadline) {
      incomplete = true;
      break;
    }
    try {
      if (isPostgresStorageBackend()) {
        // biome-ignore lint/performance/noAwaitInLoops: one connection at a time keeps the round's load bounded.
        const outcome = await seedPostgresRecordLiveCounts(scope, getPostgresPool(), connectorInstanceId, nowIso());
        if (outcome === "seeded") seeded += 1;
        else raced += 1;
      } else {
        const db = getDb();
        db.transaction(() => seedSqliteRecordLiveCounts(scope, db, connectorInstanceId, nowIso())).immediate();
        seeded += 1;
      }
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== null) {
    throw firstError;
  }
  return { incomplete: incomplete || raced > 0, raced, seeded };
}
