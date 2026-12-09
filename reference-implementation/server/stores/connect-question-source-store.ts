// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { requireResolvedPersistedGrantState } from "../auth.ts";
import { getDb } from "../db.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { appendGrantVisibilityClauses, postgresGrantTimeExpr } from "../postgres-records.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import type { EffectiveFilter } from "../record-expand-helpers.ts";
import { appendSqliteGrantVisibilityClauses } from "../records.ts";
import { postgresRecordJsonTextExpression, sqliteRecordJsonTextExpression } from "../relation-key-index-declarations.ts";

type GrantRow = Parameters<typeof requireResolvedPersistedGrantState>[0] & {
  grant_expires_at: string | null;
  status: string;
};
export type QuestionSource = { connectionId: string; label: string; newest: number; eventLastWeek: boolean };
export type QuestionWeek = { startDay: string; endDay: string; startMs: number; endMs: number };
export type VisibleStream = {
  connectionId: string;
  eventField: string | undefined;
  label: string;
  scopes: EffectiveFilter[];
  stream: string;
};

export async function readClientGrants(person: PersonScope, clientId: string): Promise<GrantRow[]> {
  const { personId } = requirePersonScope(person);
  const sql = `SELECT grant_id AS persisted_grant_id, subject_id AS grant_subject_id,
    client_id AS grant_client_id, access_mode AS grant_access_mode,
    expires_at AS grant_expires_at, grant_json, storage_binding_json, status
    FROM grants WHERE subject_id = ? AND client_id = ? AND status = 'active'`;
  if (isPostgresStorageBackend()) {
    return (await postgresQuery<GrantRow>(
      sql.replace("grant_json, storage_binding_json", "grant_json::text, storage_binding_json::text")
        .replace("subject_id = ? AND client_id = ?", "subject_id = $1 AND client_id = $2"),
      [personId, clientId],
    )).rows;
  }
  return getDb().prepare(sql).all<GrantRow>(personId, clientId);
}

function visibilitySql(scopes: EffectiveFilter[], params: unknown[], postgres: boolean) {
  return scopes.map((scope) => {
    const clauses: string[] = [];
    if (postgres) {
      appendGrantVisibilityClauses(clauses, params, scope);
    } else {
      const binds: Parameters<typeof appendSqliteGrantVisibilityClauses>[1] = [];
      appendSqliteGrantVisibilityClauses(clauses, binds, scope, (position) => `@p${params.length + position}`);
      params.push(...binds);
    }
    return clauses.length ? `(${clauses.join(" AND ")})` : "TRUE";
  }).join(" OR ");
}

export async function projectQuestionSource(
  person: PersonScope,
  entry: VisibleStream,
  week: QuestionWeek | undefined,
): Promise<QuestionSource | undefined> {
  const { personId } = requirePersonScope(person);
  const postgres = isPostgresStorageBackend();
  const parameter = (index: number) => postgres ? `$${index}` : `@p${index}`;
  const time = (expression: string) => postgres
    ? `EXTRACT(EPOCH FROM ${expression}) * 1000`
    : `ROUND((julianday(${expression}) - 2440587.5) * 86400000)`;
  const params: unknown[] = [personId, entry.connectionId, entry.stream];
  const visible = visibilitySql(entry.scopes, params, postgres);
  const eventField = entry.eventField;
  const eventScopes = eventField
    ? entry.scopes.filter(({ fields }) => fields === null || fields.includes(eventField))
    : [];
  let eventTime = "NULL";
  let eventText = "NULL";
  if (eventField && eventScopes.length) {
    const eventVisible = visibilitySql(eventScopes, params, postgres);
    const field = postgres ? postgresRecordJsonTextExpression(eventField) : sqliteRecordJsonTextExpression(eventField);
    eventText = `CASE WHEN ${eventVisible} THEN ${field} END`;
    eventTime = `CASE WHEN ${eventVisible} THEN ${time(
      postgres ? postgresGrantTimeExpr(eventField) : `CASE WHEN typeof(${field}) = 'text' THEN ${field} END`,
    )} END`;
  }
  // A written date belongs to that calendar day. An instant belongs to the reader's local day.
  const withinWeek = week ? `CASE WHEN event_at IS NULL THEN FALSE
    WHEN LENGTH(event_text) = 10 THEN event_text >= ${parameter(params.push(week.startDay))}
      AND event_text < ${parameter(params.push(week.endDay))}
    ELSE event_at >= ${parameter(params.push(week.startMs))}
      AND event_at < ${parameter(params.push(week.endMs))} END` : "FALSE";
  const emittedTime = time(postgres ? "emitted_at::timestamptz" : "emitted_at");

  // Union overlapping grants before counting. An event date can only guide
  // the question when a grant exposes both that record and its event field.
  const sql = `WITH visible_records AS (
    SELECT ${eventTime} AS event_at, ${eventText} AS event_text, ${emittedTime} AS emitted_at
    FROM records
    WHERE connector_instance_id = ${parameter(2)} AND stream = ${parameter(3)} AND NOT deleted
      AND connector_instance_id IN (
        SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ${parameter(1)}
      )
      AND (${visible})
  )
  SELECT MAX(COALESCE(event_at, emitted_at)) AS newest,
    MAX(CASE WHEN ${withinWeek} THEN 1 ELSE 0 END) AS last_week
  FROM visible_records HAVING COUNT(*) > 1`;
  type Result = { newest: string | number | null; last_week: number };
  const row = postgres
    ? (await postgresQuery<Result>(sql, params)).rows[0]
    : getDb().prepare(sql).get<Result>(
        Object.fromEntries(params.map((value, index) => [`p${index + 1}`, value])),
      );
  if (!row || row.newest === null) return undefined;
  return { connectionId: entry.connectionId, label: entry.label, newest: Number(row.newest), eventLastWeek: row.last_week === 1 };
}
