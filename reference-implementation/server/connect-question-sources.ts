// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { streamDisplayLabel } from "../vendor/display/src/identity/stream-display.ts";
import { parseFieldRole } from "../vendor/display/src/record/declared-field-roles.ts";
import { getManifestForStorageBinding, requireResolvedPersistedGrantState } from "./auth.ts";
import { getDb } from "./db.ts";
import { isGrantLive } from "./grant-lifecycle.ts";
import { type PersonScope, requirePersonScope } from "./person-scope.ts";
import { appendGrantVisibilityClauses, postgresGrantTimeExpr } from "./postgres-records.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";
import { buildEffectiveFilter, type EffectiveFilter } from "./record-expand-helpers.ts";
import { appendSqliteGrantVisibilityClauses, resolveReadRequestBindings } from "./records.ts";
import { sqliteRecordJsonTextExpression } from "./relation-key-index-declarations.ts";

type ReadGrant = NonNullable<Parameters<typeof resolveReadRequestBindings>[0]["grant"]>;
type GrantRow = Parameters<typeof requireResolvedPersistedGrantState>[0] & {
  grant_expires_at: string | null;
  status: string;
};
type QuestionSource = { connectionId: string; label: string; newest: number; recentEvent: boolean };
type VisibleStream = {
  connectionId: string;
  eventField: string | undefined;
  label: string;
  scopes: EffectiveFilter[];
  stream: string;
};

async function readClientGrants(person: PersonScope, clientId: string): Promise<GrantRow[]> {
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

async function addGrantStreams(person: PersonScope, row: GrantRow, streams: Map<string, VisibleStream>) {
  const { grant, sourceBinding, storageBinding } = requireResolvedPersistedGrantState(row);
  if (sourceBinding.kind !== "connector") return;
  const manifest = await getManifestForStorageBinding(storageBinding);
  if (!Array.isArray(manifest?.streams)) return;
  // The resolved grant validator requires closed stream selections with instance IDs.
  const resolved = grant as unknown as ReadGrant;
  for (const selection of resolved.streams) {
    const stream = selection.name;
    const declaration = manifest.streams.find((entry) => entry.name === stream);
    if (!declaration) continue;
    const label = streamDisplayLabel(stream, { ...declaration, name: stream }, "person");
    if (!label) continue;
    const schema = declaration.schema as { properties?: Record<string, { x_pdpp_role?: unknown }> } | undefined;
    const eventField = Object.entries(schema?.properties ?? {}).find(
      ([, field]) => parseFieldRole(field.x_pdpp_role) === "event-time",
    )?.[0];
    const { bindings } = await resolveReadRequestBindings({
      person, storageBinding, grant: resolved, requestParams: {}, streamName: stream,
    }).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "connection_not_found") {
        return { bindings: [] };
      }
      throw error;
    });
    for (const { connectorInstanceId: connectionId } of bindings) {
      const key = JSON.stringify([connectionId, stream]);
      const entry = streams.get(key) ?? { connectionId, eventField, label, scopes: [], stream };
      entry.scopes.push(buildEffectiveFilter(selection, {}));
      streams.set(key, entry);
    }
  }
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

async function projectQuestionSource(
  person: PersonScope,
  entry: VisibleStream,
  now: number,
): Promise<QuestionSource | undefined> {
  const { personId } = requirePersonScope(person);
  const postgres = isPostgresStorageBackend();
  const parameter = (index: number) => postgres ? `$${index}` : `@p${index}`;
  const time = (expression: string) => postgres
    ? `EXTRACT(EPOCH FROM ${expression}) * 1000`
    : `ROUND((julianday(${expression}) - 2440587.5) * 86400000)`;
  const params: unknown[] = [personId, entry.connectionId, entry.stream, now - 14 * 86_400_000, now];
  const visible = visibilitySql(entry.scopes, params, postgres);
  const eventField = entry.eventField;
  const eventScopes = eventField
    ? entry.scopes.filter(({ fields }) => fields === null || fields.includes(eventField))
    : [];
  const eventTime = eventField && eventScopes.length
    ? `CASE WHEN ${visibilitySql(eventScopes, params, postgres)} THEN ${time(
        postgres ? postgresGrantTimeExpr(eventField) : sqliteRecordJsonTextExpression(eventField),
      )} END`
    : "NULL";
  const emittedTime = time(postgres ? "emitted_at::timestamptz" : "emitted_at");

  // Union overlapping grants before counting. An event date can only guide
  // the question when a grant exposes both that record and its event field.
  const sql = `WITH visible_records AS (
    SELECT ${eventTime} AS event_at, ${emittedTime} AS emitted_at
    FROM records
    WHERE connector_instance_id = ${parameter(2)} AND stream = ${parameter(3)} AND NOT deleted
      AND connector_instance_id IN (
        SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ${parameter(1)}
      )
      AND (${visible})
  )
  SELECT MAX(COALESCE(event_at, emitted_at)) AS newest,
    MAX(CASE WHEN event_at >= ${parameter(4)} AND event_at <= ${parameter(5)} THEN 1 ELSE 0 END) AS recent
  FROM visible_records HAVING COUNT(*) > 1`;
  type Result = { newest: string | number | null; recent: number };
  const row = postgres
    ? (await postgresQuery<Result>(sql, params)).rows[0]
    : getDb().prepare(sql).get<Result>(
        Object.fromEntries(params.map((value, index) => [`p${index + 1}`, value])),
      );
  if (!row || row.newest === null) return undefined;
  return { connectionId: entry.connectionId, label: entry.label, newest: Number(row.newest), recentEvent: row.recent === 1 };
}

export async function listConnectQuestionSources(person: PersonScope, clientId: string, now = Date.now()) {
  const streams = new Map<string, VisibleStream>();
  for (const row of await readClientGrants(person, clientId)) {
    if (isGrantLive(row.status, row.grant_expires_at, now)) await addGrantStreams(person, row, streams);
  }
  const sources: QuestionSource[] = [];
  for (const stream of streams.values()) {
    const source = await projectQuestionSource(person, stream, now);
    if (source) sources.push(source);
  }
  return sources;
}
