// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Queue writes for `record_derived_repair_pending` (see
 * server/record-derived-repair.ts). Kept apart from the worker so that the
 * manifest publication in auth.ts can queue repairs without importing the
 * records modules.
 */

import { randomUUID } from "node:crypto";
import type { QueryResult, QueryResultRow } from "pg";
import { execDynamicSqlAcknowledged } from "../../lib/db.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery, type PostgresTransactionClient } from "../postgres-storage.ts";

export interface StoredSortReadClient {
  query<Row extends QueryResultRow>(sql: string, params?: readonly unknown[]): Promise<QueryResult<Row>>;
}

export type StoredSortCheck = (
  client: StoredSortReadClient,
  connectorInstanceId: string,
  stream: string,
  field: string
) => Promise<boolean>;

export interface RecordDerivedRepairScope {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly stream: string;
}

// Every queue write starts a new job with a fresh job_id, even when it
// replaces a row: a row that was deleted and queued again must not look like
// the job an older round still holds.
//
// `one_sort_field_job_id` holds the row's own job_id when every stored sort
// value of the stream is of one field. A new job says so only if its own mark
// does and the job it replaces did. Any other value, also the one a server from
// before this column leaves, means that some values may be of an earlier field.
const MARK_SQL_POSTGRES = `INSERT INTO record_derived_repair_pending AS pending
    (connector_instance_id, connector_id, stream, job_id, after_record_key, marked_at, one_sort_field_job_id)
  VALUES ($1, $2, $3, $5, NULL, $4, CASE WHEN $6::boolean THEN NULL ELSE $5 END)
  ON CONFLICT (connector_instance_id, stream) DO UPDATE SET
    connector_id = EXCLUDED.connector_id,
    job_id = EXCLUDED.job_id,
    one_sort_field_job_id =
      CASE WHEN pending.one_sort_field_job_id = pending.job_id THEN EXCLUDED.one_sort_field_job_id END,
    after_record_key = NULL,
    marked_at = EXCLUDED.marked_at,
    attempts = 0,
    next_attempt_at = NULL,
    last_error = NULL`;

/**
 * Queue a stream for re-derivation. Call inside the publication transaction. `sortFieldChanged` says that stored sort
 * values may be of another field than the one declared now; the row keeps that until a repair has covered the stream.
 */
export async function markRecordDerivedRepairPendingPostgres(
  client: PostgresTransactionClient,
  scope: RecordDerivedRepairScope,
  nowIso: string,
  { sortFieldChanged = false }: { readonly sortFieldChanged?: boolean } = {}
): Promise<void> {
  await client.query(MARK_SQL_POSTGRES, [
    scope.connectorInstanceId,
    scope.connectorId,
    scope.stream,
    nowIso,
    randomUUID(),
    sortFieldChanged,
  ]);
}

/**
 * Of a person's connections, those whose stored sort values of a stream are all of one field: the others wait for the
 * repair after the source changed its sort field. SQLite stores no sort value, so there it names none.
 */
export async function connectionsWithOneSortField(
  person: PersonScope,
  connectorInstanceIds: readonly string[],
  stream: string,
  snapshot?: { client: StoredSortReadClient; field: string }
): Promise<ReadonlySet<string>> {
  const { personId } = requirePersonScope(person);
  if (!isPostgresStorageBackend()) return new Set();
  // A publication can replace the declaration after the route resolved it. Check the registered field and the queue
  // in the snapshot that will read the records. A source without a registered manifest has no queued publication.
  const sql = `SELECT connector_instance_id FROM connector_instances AS connection
      WHERE owner_subject_id = $1 AND connector_instance_id = ANY($2) AND NOT EXISTS (
        SELECT 1 FROM record_derived_repair_pending AS pending
         WHERE pending.connector_instance_id = connection.connector_instance_id AND pending.stream = $3
           AND pending.one_sort_field_job_id IS DISTINCT FROM pending.job_id)
      AND ($4::text IS NULL OR NOT EXISTS (
        SELECT 1 FROM connectors
         WHERE connector_id = connection.connector_id AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(manifest->'streams') AS declared
            WHERE declared->>'name' = $3 AND declared->>'cursor_field' = $4)))`;
  const params = [personId, connectorInstanceIds, stream, snapshot?.field ?? null];
  const { rows } = await (snapshot?.client.query<{ connector_instance_id: string }>(sql, params)
    ?? postgresQuery<{ connector_instance_id: string }>(sql, params));
  return new Set(rows.map((row) => row.connector_instance_id));
}

export function markRecordDerivedRepairPendingSqlite(scope: RecordDerivedRepairScope, nowIso: string): void {
  execDynamicSqlAcknowledged(
    `INSERT INTO record_derived_repair_pending(connector_instance_id, connector_id, stream, job_id, after_record_key, marked_at)
     VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT (connector_instance_id, stream) DO UPDATE SET
       connector_id = excluded.connector_id,
       job_id = excluded.job_id,
       after_record_key = NULL,
       marked_at = excluded.marked_at,
       attempts = 0,
       next_attempt_at = NULL,
       last_error = NULL`,
    [scope.connectorInstanceId, scope.connectorId, scope.stream, randomUUID(), nowIso]
  );
}
