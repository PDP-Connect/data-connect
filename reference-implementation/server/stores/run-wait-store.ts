// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import { RUN_WAIT_EVENT_TYPES, type RunWaitEvent } from "../../lib/run-person-wait.ts";
import { spineOwnerPredicate } from "../../lib/spine-owner.ts";
import { requirePersonScope, type PersonScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";

const eventTypes = RUN_WAIT_EVENT_TYPES.map(type => `'${type}'`).join(", ");

/** Read the run's requests without paging through unrelated timeline events. */
export async function readRunWaitEvents(runId: string, scope: PersonScope): Promise<RunWaitEvent[]> {
  const postgres = isPostgresStorageBackend();
  const sql = `WITH requests AS (
      SELECT event_seq, event_type, interaction_id, occurred_at, data_json,
             connector_instance_id, subject_id, grant_id, actor_type, actor_id
      FROM spine_events ${postgres ? "" : "INDEXED BY idx_spine_events_run"}
      WHERE run_id = ${postgres ? "$1" : "?"} AND event_type IN (${eventTypes})
    )
    SELECT event_type, interaction_id, occurred_at, data_json
    FROM requests event
    WHERE ${spineOwnerPredicate(postgres ? "$2" : "?", "event")}
    ORDER BY event_seq`;
  const params = [runId, requirePersonScope(scope).personId];
  type Row = Omit<RunWaitEvent, "data"> & { data_json: unknown };
  if (postgres) {
    const { rows } = await postgresQuery<Row>(sql, params);
    return rows.map(({ data_json, ...event }) => ({ ...event, data: data_json }));
  }
  return [...iterateDynamicSqlAcknowledged<Row>(sql, params)].map(({ data_json, ...event }) => {
    try {
      return { ...event, data: JSON.parse(String(data_json)) as unknown };
    } catch {
      return { ...event, data: {} };
    }
  });
}

export async function runHasStoredRecord(runId: string, scope: PersonScope): Promise<boolean> {
  const postgres = isPostgresStorageBackend();
  const sql = `WITH batches AS (
      SELECT connector_instance_id, subject_id, grant_id, actor_type, actor_id, data_json
      FROM spine_events ${postgres ? "" : "INDEXED BY idx_spine_events_run"}
      WHERE run_id = ${postgres ? "$1" : "?"} AND event_type = 'run.batch_ingested'
    )
    SELECT 1 AS saved FROM batches event
    WHERE ${postgres ? "data_json @? '$.records_accepted ? (@ > 0)'"
      : "json_type(data_json, '$.records_accepted') IN ('integer', 'real') AND json_extract(data_json, '$.records_accepted') > 0"}
      AND ${spineOwnerPredicate(postgres ? "$2" : "?", "event")}
    LIMIT 1`;
  const params = [runId, requirePersonScope(scope).personId];
  if (postgres) return (await postgresQuery(sql, params)).rows.length > 0;
  const [row] = iterateDynamicSqlAcknowledged<{ saved: number }>(sql, params);
  return row?.saved === 1;
}
