// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * StorageBackend interface for record-level storage operations.
 *
 * Each dialect (SQLite, Postgres) provides one implementation. The
 * orchestration layer selects the adapter once via
 * `isPostgresStorageBackend()` and then calls through the interface;
 * dialect-specific SQL never leaks into shared orchestration code.
 *
 * `record_json` is ALWAYS a string in the returned rows. Postgres stores
 * record_json as jsonb; the adapter must JSON.stringify() before returning
 * so callers can rely on a uniform string type.
 */

import type { QueryResultRow } from "pg";

import { iterate, referenceQueries } from "../lib/db.ts";
import { postgresVisitInPages } from "./postgres-records.ts";
import { isPostgresStorageBackend } from "./postgres-storage.ts";
import { visitInTurns } from "./read-turns.ts";

/**
 * A single row as returned by `listRowsForAggregation`.
 *
 * `record_json` is guaranteed to be a JSON string (never a parsed object)
 * regardless of how the underlying dialect stores the payload.
 */
export interface AggregationRow {
  record_json: string;
  record_key: string;
}

interface AggregationDatabaseRow extends AggregationRow, QueryResultRow {}

/**
 * Minimal storage interface for aggregation reads.
 *
 * `listRowsForAggregation` gives `visit` every non-deleted row for the given
 * connector instance + stream, ordered by record_key ascending. `record_json`
 * must be a string. It reads in short turns with other requests in between, and
 * stops when the app that asked has gone. Postgres reads one snapshot. SQLite
 * takes saves in between: a record that stays is visited once, and a record saved
 * or deleted during the read may be visited or not.
 */
export interface StorageBackend {
  listRowsForAggregation: (
    params: { connectorInstanceId: string; stream: string },
    visit: (row: AggregationRow) => void
  ) => Promise<void>;
}

/**
 * Postgres adapter: one page of rows for each statement.
 */
function createPostgresStorageBackend(): StorageBackend {
  return {
    listRowsForAggregation({ connectorInstanceId, stream }, visit) {
      const page = `SELECT record_key, record_json::text AS record_json
           FROM records
          WHERE connector_instance_id = $1
            AND stream = $2
            AND deleted = FALSE
            AND ($3::text IS NULL OR record_key > $3)
          ORDER BY record_key ASC
          LIMIT $4`;
      return postgresVisitInPages(
        (client, after, limit) => client.query<AggregationDatabaseRow>(page, [connectorInstanceId, stream, after, limit]),
        visit
      );
    },
  };
}

/**
 * SQLite adapter: the registered query, started again at the last key for each turn.
 */
function createSqliteStorageBackend(): StorageBackend {
  return {
    listRowsForAggregation({ connectorInstanceId, stream }, visit) {
      return visitInTurns<AggregationRow, string>(
        (last) =>
          iterate<AggregationRow>(referenceQueries.recordsAggregateIterateStreamRecordsForAggregation, [
            connectorInstanceId,
            stream,
            last ?? "",
          ]),
        (row) => row.record_key,
        visit
      );
    },
  };
}

/**
 * Select and return the appropriate StorageBackend for the current process.
 * Call once at the adapter-selection point; do not call inside shared
 * orchestration loops.
 */
export function createStorageBackend(): StorageBackend {
  if (isPostgresStorageBackend()) {
    return createPostgresStorageBackend();
  }
  return createSqliteStorageBackend();
}
