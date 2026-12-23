// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readStoredTime } from "@pdpp/display/date-words";
import type { requireResolvedPersistedGrantState } from "../auth.ts";
import { getDb } from "../db.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { appendGrantVisibilityClauses, postgresGrantInstantExpr } from "../postgres-records.ts";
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
    expires_at AS grant_expires_at, grant_json, storage_binding_json, grant_digest, status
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

const DAY_MS = 86_400_000;
const WEEK_EVENT_PAGE_SIZE = 128;

function eventIsInWeek(text: unknown, week: QuestionWeek): boolean {
  if (typeof text !== "string") return false;
  const event = readStoredTime(text);
  if (event.kind === "instant") return event.ms >= week.startMs && event.ms < week.endMs;
  return event.kind !== "unreadable" && event.day >= week.startDay && event.day < week.endDay;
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
  const scopeParams = [personId, entry.connectionId, entry.stream];
  const recordsInScope = `FROM records
    WHERE connector_instance_id = ${parameter(2)} AND stream = ${parameter(3)} AND NOT deleted
      AND connector_instance_id IN (
        SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ${parameter(1)}
      )`;
  const readRows = async <Row extends Record<string, unknown>>(sql: string, binds: unknown[]): Promise<Row[]> =>
    postgres
      ? (await postgresQuery<Row>(sql, binds)).rows
      : getDb().prepare(sql).all<Row>(Object.fromEntries(binds.map((value, index) => [`p${index + 1}`, value])));
  const params: unknown[] = [...scopeParams];
  const visible = visibilitySql(entry.scopes, params, postgres);
  const eventField = entry.eventField;
  const eventScopes = eventField
    ? entry.scopes.filter(({ fields }) => fields === null || fields.includes(eventField))
    : [];
  let eventTime = "NULL";
  if (eventField && eventScopes.length) {
    const eventVisible = visibilitySql(eventScopes, params, postgres);
    const field = postgres ? postgresRecordJsonTextExpression(eventField) : sqliteRecordJsonTextExpression(eventField);
    eventTime = `CASE WHEN ${eventVisible} THEN ${time(
      postgres ? postgresGrantInstantExpr(eventField) : `CASE WHEN typeof(${field}) = 'text' THEN ${field} END`,
    )} END`;
  }
  const emittedTime = time(postgres ? "emitted_at::timestamptz" : "emitted_at");
  // Union overlapping grants before counting each readable record once.
  const [row] = await readRows<{ newest: string | number | null }>(`
    SELECT MAX(COALESCE(${eventTime}, ${emittedTime})) AS newest
    ${recordsInScope} AND (${visible}) HAVING COUNT(*) > 1`, params);
  if (!row || row.newest === null) return undefined;
  const source = { connectionId: entry.connectionId, label: entry.label, newest: Number(row.newest) };
  if (!week || !eventField || !eventScopes.length) return { ...source, eventLastWeek: false };

  const eventParams: unknown[] = [...scopeParams];
  const eventVisible = visibilitySql(eventScopes, eventParams, postgres);
  const eventText = postgres ? postgresRecordJsonTextExpression(eventField) : sqliteRecordJsonTextExpression(eventField);
  // The written prefix of an explicit instant can differ from its UTC day by at most a day.
  // Keep that margin and any non-date prefix (such as whitespace) for the shared parser to check.
  const earliest = new Date(week.startMs - DAY_MS).toISOString().slice(0, 10);
  const latest = new Date(week.endMs + DAY_MS).toISOString().slice(0, 10);
  const first = parameter(eventParams.push(earliest));
  const last = parameter(eventParams.push(latest));
  const candidates = `SELECT record_key, ${eventText} AS event_text ${recordsInScope}
    AND (${eventVisible})
    AND (SUBSTR(${eventText}, 1, 1) NOT BETWEEN '0' AND '9'
      OR SUBSTR(${eventText}, 1, 10) BETWEEN ${first} AND ${last})`;
  let after: string | undefined;
  while (true) {
    const binds = [...eventParams];
    const seek = after === undefined ? "" : ` AND record_key > ${parameter(binds.push(after))}`;
    const page = await readRows<{ record_key: string; event_text: unknown }>(
      `${candidates}${seek} ORDER BY record_key LIMIT ${WEEK_EVENT_PAGE_SIZE}`, binds);
    if (page.some(({ event_text }) => eventIsInWeek(event_text, week))) {
      return { ...source, eventLastWeek: true };
    }
    if (page.length < WEEK_EVENT_PAGE_SIZE) return { ...source, eventLastWeek: false };
    after = page.at(-1)?.record_key;
  }
}
