// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Postgres-backed disclosure spine primitives.
 *
 * Spec: openspec/changes/add-postgres-runtime-storage/
 */

import { discoverySourceRunPage, isDiscoveryRead } from "../server/discovery-read-concurrency.ts";
import { createHash, randomUUID } from "node:crypto";
import { deriveTokenAuditId, historyTokenNames } from "./access-token-id.ts";
import type { PoolClient } from "pg";
import { type PersonScope, postgresPersonConnectionFilter, requirePersonScope, systemScope } from "../server/person-scope.ts";
import {
  isPostgresReadIndexValid,
  postgresQuery,
  postgresQueryWithoutJit,
  REVOKED_GRANT_INDEX_NAME,
  SERVED_COMBINATION_INDEX_NAME,
  SERVED_TIME_INDEX_NAME,
  withPostgresTransaction,
} from "../server/postgres-storage.ts";
import {
  isRunHistoryRelevantEventType,
  type RunHistorySpineEvent,
  writePostgresRunHistoryForSpineEvent,
} from "../server/stores/run-history-writer.ts";
import { type RunLeaseScope, runLeaseScopePredicate, spineOwnerPredicate } from "./spine-owner.ts";
import {
  type AppAccess,
  type AppAccessEventRow,
  type AppAccessGrantRow,
  type AppAccessInstanceRow,
  type AppAccessMemberRow,
  attachGrantLastReads,
  CLIENT_DOMAIN_VERIFICATIONS_SQL,
  projectAppAccess,
} from "./app-access.ts";
import { readAppReadingProjection } from "./app-history.ts";
import { findRunScope, type RunStreamScope } from "./run-scope.ts";
import { findSavingResumeTry } from "./saving-resume-try.ts";
import { storableText } from "./storable-text.ts";
import { wantedStatuses } from "./wanted-statuses.ts";

export const APP_ACCESS_EVENTS_SQL = `SELECT g.grant_id, e.connector_instance_id,
  NULL::text AS last_read_at,
  MAX(CASE WHEN e.event_type = 'grant.revoked' THEN e.occurred_at END) AS revoked_at,
  COUNT(*) FILTER (WHERE e.event_type = 'disclosure.served' AND e.occurred_at >= $2 AND e.occurred_at <= $3) AS reads_last_7_days
  FROM spine_events e JOIN grants g ON e.grant_id = g.grant_id
  WHERE g.subject_id = $1 AND e.event_type IN ('disclosure.served', 'grant.revoked')
  GROUP BY g.grant_id, e.connector_instance_id`;

/**
 * The same rows as APP_ACCESS_EVENTS_SQL once the combination index is valid, minus the grants that have served events
 * but no read in the last 7 days and no revocation: those pairs come from the reading projection, which already
 * lists every (grant, connection) with a served event (see mergeServedPairs). The 7-day count and the revocations read
 * their own small partial indexes (SERVED_TIME_INDEX_NAME, REVOKED_GRANT_INDEX_NAME) instead of every served event.
 */
export const APP_ACCESS_RECENT_EVENTS_SQL = `SELECT p.grant_id, p.connector_instance_id, NULL::text AS last_read_at,
  MAX(p.revoked_at) AS revoked_at, COALESCE(SUM(p.reads), 0)::bigint AS reads_last_7_days
  FROM (
    SELECT e.grant_id, e.connector_instance_id, NULL::text AS revoked_at, COUNT(*) AS reads
    FROM spine_events e WHERE e.event_type = 'disclosure.served' AND e.occurred_at >= $2 AND e.occurred_at <= $3
    GROUP BY e.grant_id, e.connector_instance_id
    UNION ALL
    SELECT e.grant_id, e.connector_instance_id, MAX(e.occurred_at), 0
    FROM spine_events e WHERE e.event_type = 'grant.revoked'
    GROUP BY e.grant_id, e.connector_instance_id
  ) p JOIN grants g ON g.grant_id = p.grant_id
  WHERE g.subject_id = $1
  GROUP BY p.grant_id, p.connector_instance_id`;

/** Add a row (no reads, no revocation) for each (grant, connection) the projection saw served that `events` lacks. */
export function mergeServedPairs(events: AppAccessEventRow[], reads: { grant_id: string; connector_instance_id: string | null }[]): AppAccessEventRow[] {
  const known = new Set(events.map((row) => JSON.stringify([row.grant_id, row.connector_instance_id])));
  const added: AppAccessEventRow[] = [];
  for (const read of reads) {
    const key = JSON.stringify([read.grant_id, read.connector_instance_id]);
    if (!known.has(key)) {
      known.add(key);
      added.push({ connector_instance_id: read.connector_instance_id, grant_id: read.grant_id, last_read_at: null, reads_last_7_days: 0, revoked_at: null });
    }
  }
  return added.length ? [...events, ...added] : events;
}

export async function postgresListAppAccess(
  subjectId: string,
  now = new Date().toISOString(),
  suppliedQuery?: typeof postgresQuery
): Promise<AppAccess[]> {
  const since = new Date(Date.parse(now) - 7 * 86_400_000).toISOString();
  // The event counts and the reading projection aggregate every served event; JIT only adds compile time to them
  // (see readAppReadingProjection). A caller-supplied `query` is used as given, even when it is `postgresQuery`
  // itself: the default is chosen by the argument being absent, not by what it equals.
  const query = suppliedQuery ?? postgresQuery;
  const queryEvents = suppliedQuery ? suppliedQuery<AppAccessEventRow> : postgresQueryWithoutJit<AppAccessEventRow>;
  // With the combination index (and the two small ones) valid, the event counts need not visit every served event.
  const recentOnly = (await Promise.all([SERVED_COMBINATION_INDEX_NAME, SERVED_TIME_INDEX_NAME, REVOKED_GRANT_INDEX_NAME].map(isPostgresReadIndexValid))).every(Boolean);
  const [grants, events, members, instances, connections, recorded, reading] = await Promise.all([
    query<AppAccessGrantRow>(
      `SELECT g.grant_id, g.client_id, g.status, g.issued_at, g.expires_at,
      g.grant_json, g.storage_binding_json, g.trust_signal_json, c.metadata_json
      FROM grants g LEFT JOIN oauth_clients c ON c.client_id = g.client_id WHERE g.subject_id = $1`,
      [subjectId]
    ),
    queryEvents(recentOnly ? APP_ACCESS_RECENT_EVENTS_SQL : APP_ACCESS_EVENTS_SQL, [subjectId, since, now]),
    query<AppAccessMemberRow>(
      `SELECT m.grant_id, m.package_id, p.package_json, p.created_at FROM grant_package_members m
      JOIN grants g ON g.grant_id = m.grant_id
      JOIN grant_packages p ON p.package_id = m.package_id AND p.subject_id = g.subject_id AND p.client_id = g.client_id
      WHERE g.subject_id = $1`,
      [subjectId]
    ),
    query<AppAccessInstanceRow>(
      `SELECT client_id, handle, internal_id FROM pairwise_identity_handles
      WHERE subject_id = $1 AND kind = 'instance'`,
      [subjectId]
    ),
    query<{ connector_id: string; connector_instance_id: string }>(
      "SELECT connector_id, connector_instance_id FROM connector_instances WHERE owner_subject_id = $1",
      [subjectId]
    ),
    query<{ client_id: string }>(CLIENT_DOMAIN_VERIFICATIONS_SQL),
    readAppReadingProjection(
      subjectId,
      { first: "0001-01-01", last: "9999-12-30", offset: 0 },
      "postgres",
      suppliedQuery ? async (sql, values) => suppliedQuery(sql, values) : undefined
    ),
  ]);
  return projectAppAccess(
    grants.rows,
    attachGrantLastReads(recentOnly ? mergeServedPairs(events.rows, reading.grants) : events.rows, reading.grants),
    members.rows,
    instances.rows,
    now,
    connections.rows,
    new Set(recorded.rows.map((row) => row.client_id))
  );
}

/** One-way, stable correlation key for redeemable device polling credentials. */
export function deriveDeviceAuditId(deviceCode: string): string {
  return /^dcfp_[A-Za-z0-9_-]{43}$/.test(deviceCode)
    ? deviceCode
    : `dcfp_${createHash("sha256").update(deviceCode).digest("base64url")}`;
}

/** Shared ingress policy; clone data so callers retain their protocol response. */
export function normalizeDeviceAuditFields(
  objectType: string | null | undefined,
  objectId: string,
  data: unknown
): { object_id: string; data: unknown } {
  if (objectType !== "pending_consent" && objectType !== "owner_device_auth") {
    return { data, object_id: objectId };
  }
  const safeData =
    data && typeof data === "object" && !Array.isArray(data) ? { ...(data as Record<string, unknown>) } : {};
  delete safeData.user_code;
  return { data: safeData, object_id: deriveDeviceAuditId(objectId) };
}

type SourceKind = "connector" | "provider_native";
type JsonObject = Record<string, unknown>;
const INSTANCE_MAINTENANCE = Symbol("instance spine maintenance");

type QueryParameter = string | number | string[] | null;
type CorrelationKind = "grant" | "run" | "trace";
type CorrelationColumn = "grant_id" | "run_id" | "trace_id";

export interface PostgresSpineEventInput {
  readonly actor_id?: string | null;
  readonly actor_type?: string | null;
  readonly client_id?: string | null;
  readonly data?: unknown;
  readonly event_id?: string | null;
  readonly event_type?: string | null;
  readonly grant_id?: string | null;
  readonly interaction_id?: string | null;
  readonly object_id?: string | null;
  readonly object_type?: string | null;
  readonly occurred_at?: string | null;
  readonly request_id?: string | null;
  readonly run_id?: string | null;
  readonly scenario_id?: string | null;
  readonly source_id?: string | null;
  readonly source_kind?: SourceKind | string | null;
  readonly status?: string | null;
  readonly stream_id?: string | null;
  readonly subject_id?: string | null;
  readonly subject_type?: string | null;
  readonly token_id?: string | null;
  readonly trace_id?: string | null;
  readonly version?: string | null;
}

export interface PostgresSpineTransactionHooks {
  readonly afterEventInsert?: () => Promise<void> | void;
  readonly afterRunHistoryWrite?: () => Promise<void> | void;
}

interface SourceObject {
  readonly id: string;
  readonly kind: SourceKind;
}

interface NormalizedSpineEvent {
  readonly actor_id: string;
  readonly actor_type: string;
  readonly client_id: string | null;
  readonly connector_instance_id: string | null;
  readonly data_json: string;
  readonly event_id: string;
  readonly event_type: string;
  readonly grant_id: string | null;
  readonly interaction_id: string | null;
  readonly object_id: string;
  readonly object_type: string;
  readonly occurred_at: string;
  readonly recorded_at: string;
  readonly request_id: string | null;
  readonly run_id: string | null;
  readonly scenario_id: string;
  readonly source_id: string | null;
  readonly source_kind: SourceKind | null;
  readonly status: string;
  readonly stream_id: string | null;
  readonly subject_id: string | null;
  readonly subject_type: string | null;
  readonly token_id: string | null;
  readonly trace_id: string;
  readonly version: string;
}

// Exported for the run-history backfill stage
// (server/stores/run-history-backfill-stage.ts), which filters the
// `connector_instance_id` field directly (a real, indexed column, not
// JSON) to scope a run_id-fetched window down to one candidate's own
// connection before folding (run_id alone is not a unique identity — see
// openspec/changes/run-history-backfill-list-cutover).
export interface SpineEventRow {
  readonly actor_id: string;
  readonly actor_type: string;
  readonly client_id: string | null;
  readonly connector_instance_id: string | null;
  readonly data_json: string | null;
  readonly event_id: string;
  readonly event_seq: number | null;
  readonly event_type: string;
  readonly grant_id: string | null;
  readonly interaction_id: string | null;
  readonly object_id: string;
  readonly object_type: string;
  readonly occurred_at: string;
  readonly recorded_at: string;
  readonly request_id: string | null;
  readonly run_id: string | null;
  readonly scenario_id: string;
  readonly source_id: string | null;
  readonly source_kind: SourceKind | null;
  readonly status: string;
  readonly stream_id: string | null;
  readonly subject_id: string | null;
  readonly subject_type: string | null;
  readonly token_id: string | null;
  readonly trace_id: string;
  readonly version: string;
}

interface SpineEventRecord {
  readonly actor_id: string;
  readonly actor_type: string;
  readonly client_id: string | null;
  readonly data: unknown;
  readonly event_id: string;
  readonly event_type: string;
  readonly grant_id: string | null;
  readonly interaction_id: string | null;
  readonly object_id: string;
  readonly object_type: string;
  readonly occurred_at: string;
  readonly recorded_at: string;
  readonly request_id: string | null;
  readonly run_id: string | null;
  readonly scenario_id: string;
  readonly source_id: string | null;
  readonly source_kind: SourceKind | null;
  readonly status: string;
  readonly stream_id: string | null;
  readonly subject_id: string | null;
  readonly subject_type: string | null;
  readonly token_id: string | null;
  readonly trace_id: string;
  readonly version: string;
}

interface SpineEventPageOptions {
  readonly subjectId: string;
  readonly cursor?: string | null;
  readonly limit?: number | string | null;
  readonly newest?: boolean;
}

interface SpineCorrelationFilters {
  readonly discoveryPerson?: PersonScope;
  readonly subjectId: string;
  readonly clientId?: string | null;
  readonly connectorInstanceId?: string | null;
  readonly cursor?: string | null;
  readonly grantId?: string | null;
  readonly limit?: number | string | null;
  readonly q?: string | null;
  readonly since?: string | null;
  readonly sourceId?: string | null;
  readonly sourceKind?: SourceKind | string | null;
  readonly status?: string | readonly string[] | null;
  readonly until?: string | null;
}

interface SummaryAggregate {
  readonly event_count?: number;
  readonly first_at?: string;
  readonly id?: string;
  readonly last_at?: string;
}

export interface Summary {
  readonly actor_id: string | null;
  readonly actor_type: string | null;
  readonly browser_surface_lease_id?: string;
  readonly browser_surface_profile_key?: string;
  readonly browser_surface_status?: string;
  readonly browser_surface_wait_reason?: string;
  readonly client?: ClientMetadata | null;
  readonly client_id: string | null;
  readonly connection_id?: string | null;
  readonly connector_id: string | null;
  readonly connector_instance_id?: string | null;
  readonly event_count: number;
  readonly failure: FailureSummary | null;
  readonly first_at: string | null;
  /** Which automatic try this run was, when the scheduler started it to resume a saving stop (`findSavingResumeTry`). */
  readonly saving_resume_try?: number;
  /** The streams a run could write, when its records say (`findRunScope`). */
  readonly run_scope?: readonly RunStreamScope[];
  readonly grant_id: string | null;
  readonly grant_package_id?: string | null;
  readonly id?: string;
  readonly kinds: string[];
  readonly last_at: string | null;
  readonly needs_input: boolean;
  readonly request_id: string | null;
  readonly run_id: string | null;
  readonly source: SourceObject | null;
  readonly source_id: string | null;
  readonly source_kind: SourceKind | null;
  readonly status: string;
  readonly trace_id: string | null;
}

interface FailureSummary {
  readonly event_type: string;
  readonly reason: string | null;
}

interface ClientMetadata {
  readonly client_id: string;
  readonly client_name: string | null;
  readonly registration_mode: string | null;
}

interface CorrelationAggregateRow extends SummaryAggregate {
  readonly event_count: number;
  readonly first_at: string;
  readonly id: string;
  readonly last_at: string;
}

interface LifecycleEventRow {
  readonly actor_id: string;
  readonly data_json: string | null;
  readonly event_type: string;
  readonly occurred_at: string;
  readonly status: string;
  readonly trace_id: string;
}

interface GrantPackageRow {
  readonly grant_id: string | null;
  readonly package_id: string | null;
}

interface OAuthClientRow {
  readonly client_id: string;
  readonly metadata_json: string | null;
  readonly registration_mode: string | null;
}

const COLUMN_BY_KIND: Record<CorrelationKind, CorrelationColumn> = {
  grant: "grant_id",
  run: "run_id",
  trace: "trace_id",
};

function correlationColumn(kind: string): CorrelationColumn | null {
  return kind === "grant" || kind === "run" || kind === "trace" ? COLUMN_BY_KIND[kind] : null;
}

function correlationKind(kind: string): CorrelationKind | null {
  return kind === "grant" || kind === "run" || kind === "trace" ? kind : null;
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function nowIso(): string {
  return new Date().toISOString();
}

function eventId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function defaultString(value: string | null | undefined, fallback: string | (() => string)): string {
  return value || (typeof fallback === "function" ? fallback() : fallback);
}

function optionalString(value: string | null | undefined): string | null {
  return value || null;
}

function isSourceKind(value: unknown): value is SourceKind {
  return value === "connector" || value === "provider_native";
}

function normalizeSourceObject(value: unknown): SourceObject | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const source = value as JsonObject;
  const kind = isSourceKind(source.kind) ? source.kind : null;
  const id = nonEmptyString(source.id);
  if (kind && id) {
    return { id, kind };
  }

  const legacyKind = isSourceKind(source.binding_kind) ? source.binding_kind : null;
  if (legacyKind === "connector") {
    const connectorId = nonEmptyString(source.connector_id);
    return connectorId ? { id: connectorId, kind: "connector" } : null;
  }
  if (legacyKind === "provider_native") {
    const providerId = nonEmptyString(source.provider_id);
    return providerId ? { id: providerId, kind: "provider_native" } : null;
  }

  const connectorId = nonEmptyString(source.connector_id);
  const providerId = nonEmptyString(source.provider_id);
  if (connectorId && !providerId) {
    return { id: connectorId, kind: "connector" };
  }
  if (providerId && !connectorId) {
    return { id: providerId, kind: "provider_native" };
  }
  return null;
}

function deriveSource(input: PostgresSpineEventInput, actorType: string, actorId: string): SourceObject | null {
  const explicitKind = isSourceKind(input.source_kind) ? input.source_kind : null;
  const explicitId = nonEmptyString(input.source_id);
  if (explicitKind && explicitId) {
    return { id: explicitId, kind: explicitKind };
  }

  const data = asObject(input.data);
  const source = normalizeSourceObject(data.source) || normalizeSourceObject(data.source_binding);
  if (source) {
    return source;
  }

  const connectorId = nonEmptyString(data.connector_id);
  const providerId = nonEmptyString(data.provider_id);
  if (connectorId && !providerId) {
    return { id: connectorId, kind: "connector" };
  }
  if (providerId && !connectorId) {
    return { id: providerId, kind: "provider_native" };
  }
  if (actorType === "runtime" && actorId) {
    return { id: actorId, kind: "connector" };
  }
  return null;
}

function serializeData(inputData: unknown, source: SourceObject | null): string {
  const data = { ...asObject(inputData) };
  if (source) {
    data.source = source;
  }
  return JSON.stringify(storableText(data));
}

/**
 * The connection an event's `data` payload attributes to, or `null` when it
 * names none. Mirrors `readEventConnectionId` in
 * connector-summary-read-model.ts and lib/spine.ts's
 * `deriveConnectorInstanceIdFromEventInput` exactly (same field precedence)
 * — all three must agree on where connection identity lives in the payload.
 */
function deriveConnectorInstanceId(input: PostgresSpineEventInput): string | null {
  const data = asObject(input.data);
  return nonEmptyString(data.connector_instance_id) || nonEmptyString(data.connection_id);
}

function sourceColumns(source: SourceObject | null): Pick<NormalizedSpineEvent, "source_id" | "source_kind"> {
  return source ? { source_id: source.id, source_kind: source.kind } : { source_id: null, source_kind: null };
}

function normalize(input: PostgresSpineEventInput = {}): NormalizedSpineEvent {
  const at = defaultString(input.occurred_at, nowIso);
  const actorType = defaultString(input.actor_type, "system");
  const actorId = defaultString(input.actor_id, "system");
  const source = deriveSource(input, actorType, actorId);
  const tokenId = optionalString(input.token_id);
  const objectId = defaultString(input.object_id, () => eventId("obj"));
  const deviceAudit = normalizeDeviceAuditFields(input.object_type, objectId, input.data);
  return {
    actor_id: actorId,
    actor_type: actorType,
    client_id: optionalString(input.client_id),
    connector_instance_id: deriveConnectorInstanceId(input),
    data_json: serializeData(deviceAudit.data, source),
    event_id: defaultString(input.event_id, () => eventId("evt")),
    event_type: defaultString(input.event_type, "event"),
    grant_id: optionalString(input.grant_id),
    interaction_id: optionalString(input.interaction_id),
    object_id: input.object_type === "token" ? deriveTokenAuditId(objectId) : deviceAudit.object_id,
    object_type: defaultString(input.object_type, "object"),
    occurred_at: at,
    recorded_at: nowIso(),
    request_id: optionalString(input.request_id),
    run_id: optionalString(input.run_id),
    scenario_id: defaultString(input.scenario_id, "default"),
    ...sourceColumns(source),
    status: defaultString(input.status, "ok"),
    stream_id: optionalString(input.stream_id),
    subject_id: optionalString(input.subject_id),
    subject_type: optionalString(input.subject_type),
    token_id: tokenId === null ? null : deriveTokenAuditId(tokenId),
    trace_id: defaultString(input.trace_id, () => eventId("trace")),
    version: defaultString(input.version, "1"),
  };
}

function hydrate(row: SpineEventRow | undefined): SpineEventRecord | null {
  if (!row) {
    return null;
  }
  return {
    actor_id: row.actor_id,
    actor_type: row.actor_type,
    client_id: row.client_id,
    data: typeof row.data_json === "string" ? JSON.parse(row.data_json) : row.data_json,
    event_id: row.event_id,
    event_type: row.event_type,
    grant_id: row.grant_id,
    interaction_id: row.interaction_id,
    object_type: row.object_type,
    occurred_at: row.occurred_at,
    recorded_at: row.recorded_at,
    request_id: row.request_id,
    run_id: row.run_id,
    scenario_id: row.scenario_id,
    source_id: row.source_id,
    source_kind: row.source_kind,
    status: row.status,
    stream_id: row.stream_id,
    subject_id: row.subject_id,
    subject_type: row.subject_type,
    trace_id: row.trace_id,
    version: row.version,
    ...historyTokenNames(row),
  };
}

function sourceFromEvent(event: SpineEventRecord): SourceObject | null {
  const sourceKind = isSourceKind(event.source_kind) ? event.source_kind : null;
  if (sourceKind && event.source_id) {
    return { id: event.source_id, kind: sourceKind };
  }

  const data = asObject(event.data);
  const source = normalizeSourceObject(data.source) || normalizeSourceObject(data.source_binding);
  if (source) {
    return source;
  }

  const connectorId = nonEmptyString(data.connector_id);
  const providerId = nonEmptyString(data.provider_id);
  if (connectorId && !providerId) {
    return { id: connectorId, kind: "connector" };
  }
  if (providerId && !connectorId) {
    return { id: providerId, kind: "provider_native" };
  }
  if (event.actor_type === "runtime" && event.actor_id) {
    return { id: event.actor_id, kind: "connector" };
  }
  return null;
}

function findLatestBrowserSurfaceProjection(events: SpineEventRecord[]): JsonObject | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event?.event_type?.startsWith("run.browser_surface_")) {
      continue;
    }
    const projection = asObject(event.data).browser_surface;
    if (projection && typeof projection === "object" && !Array.isArray(projection)) {
      return projection as JsonObject;
    }
  }
  return null;
}

const BROWSER_SURFACE_PROJECTION_KEYS = [
  "browser_surface_status",
  "browser_surface_wait_reason",
  "browser_surface_lease_id",
  "browser_surface_profile_key",
];

function pickBrowserSurfaceFields(projection: JsonObject | null): Record<string, string> {
  if (!projection) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const key of BROWSER_SURFACE_PROJECTION_KEYS) {
    const value = projection[key];
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
}

function connectionIdFromBrowserSurfaceProfileKey(projection: JsonObject | null): string | null {
  const profileKey = projection?.browser_surface_profile_key;
  if (typeof profileKey !== "string" || profileKey.length === 0) {
    return null;
  }
  const suffix = profileKey.split(":").at(-1);
  return suffix?.startsWith("cin_") ? suffix : null;
}

// Exported for the run-history backfill stage
// (server/stores/run-history-backfill-stage.ts), which must filter a
// batched-fetched event window down to one candidate's own connection
// before folding it via summarizeCorrelations — run_id alone is not a unique
// identity (see openspec/changes/run-history-backfill-list-cutover), so a
// window fetched by run_id can contain more than one connection's events.
export function connectionIdFromEventData(event: SpineEventRecord): string | null {
  const data =
    event.data && typeof event.data === "object" && !Array.isArray(event.data) ? (event.data as JsonObject) : null;
  if (!data) {
    return null;
  }
  if (typeof data.connection_id === "string" && data.connection_id.length > 0) {
    return data.connection_id;
  }
  if (typeof data.connector_instance_id === "string" && data.connector_instance_id.length > 0) {
    return data.connector_instance_id;
  }
  return null;
}

function findFirstConnectionId(events: SpineEventRecord[]): string | null {
  for (const event of events) {
    const connectionId = connectionIdFromEventData(event);
    if (connectionId) {
      return connectionId;
    }
  }
  return null;
}

function encodeEventCursor(eventSeq: number | null | undefined): string | null {
  return eventSeq === null || eventSeq === undefined
    ? null
    : Buffer.from(JSON.stringify({ event_seq: Number(eventSeq) })).toString("base64url");
}

function decodeEventCursor(cursor: string | null | undefined): number {
  if (!cursor) {
    return 0;
  }
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return Number(decoded.event_seq) || 0;
  } catch {
    return 0;
  }
}

function encodeSummaryCursor(summary: Summary | null | undefined): string | null {
  return summary ? `${summary.last_at}::${summary.id}` : null;
}

// Run-terminal event types — kept aligned with lib/spine.ts
// RUN_TERMINAL_EVENT_TYPES. Reference: docs/run-reconciliation-design-brief.md §3.7.
const RUN_TERMINAL_EVENT_TYPES = new Set(["run.completed", "run.failed", "run.cancelled", "run.abandoned"]);
const RUN_TERMINAL_EVENT_TYPE_LIST = [...RUN_TERMINAL_EVENT_TYPES];
// The connection an event belongs to: its column, else the same id in its data
// (older rows have a NULL column). Mirrors the SQLite run-lifecycle queries.
function runEventOwnerSql(alias = ""): string {
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  return `COALESCE(${column("connector_instance_id")}, ${column("data_json")}->>'connector_instance_id', ${column("data_json")}->>'connection_id')`;
}
const SUMMARY_EVENT_HEAD_LIMIT = 5000;
const SUMMARY_EVENT_TAIL_LIMIT = 200;
const RECENT_CORRELATION_SCAN_CHUNK = 1000;

/** Which of these runs hold a lease now. */
async function runsWithLease(runIds: readonly string[], scope: RunLeaseScope): Promise<ReadonlySet<string>> {
  if (runIds.length === 0) {
    return new Set();
  }
  const { predicate, value } = runLeaseScopePredicate(scope, "$2");
  const result = await postgresQuery<{ run_id: string }>(
    `SELECT lease.run_id FROM controller_active_runs AS lease WHERE lease.run_id = ANY($1::text[]) AND ${predicate}`,
    [runIds, value]
  );
  return new Set(result.rows.map((row) => row.run_id));
}

// Postgres mirror of `queries/spine/get-run-terminal-event.sql`: the run's
// most-recent terminal event (`ORDER BY event_seq DESC LIMIT 1`) over the
// terminal event types, or `null` when the run has no terminal event. The
// `LIMIT 1` keeps this independent of the run's event count — it never
// scans the full event list and never depends on a timeline page window.
async function readRunTerminalEvent(
  runId: string | null,
  subjectId: string | typeof INSTANCE_MAINTENANCE,
  connectionId: string | null = null
): Promise<LifecycleEventRow | null> {
  if (!runId) {
    return null;
  }
  const ownerFilter = subjectId === INSTANCE_MAINTENANCE ? "" : `AND ${spineOwnerPredicate("$4")}`;
  const params = subjectId === INSTANCE_MAINTENANCE
    ? [runId, RUN_TERMINAL_EVENT_TYPE_LIST, connectionId]
    : [runId, RUN_TERMINAL_EVENT_TYPE_LIST, connectionId, subjectId];
  const result = await postgresQuery<LifecycleEventRow>(
    `SELECT event_type, status, data_json::text AS data_json, occurred_at, trace_id, actor_id
     FROM spine_events
     WHERE run_id = $1 AND event_type = ANY($2::text[]) ${ownerFilter}
       AND ($3::text IS NULL
            OR ${runEventOwnerSql()} = $3
            OR (${runEventOwnerSql()} IS NULL
                AND trace_id IS NOT NULL
                AND trace_id IN (
                  SELECT s.trace_id FROM spine_events s
                  WHERE s.run_id = spine_events.run_id AND s.event_type = 'run.started' AND s.trace_id IS NOT NULL
                    AND ${runEventOwnerSql("s")} = $3
                    AND (SELECT COUNT(*) FROM spine_events o
                         WHERE o.run_id = spine_events.run_id AND o.event_type = 'run.started'
                           AND o.trace_id = s.trace_id) = 1)))
     ORDER BY event_seq DESC
     LIMIT 1`,
    params
  );
  return result.rows[0] ?? null;
}

// Mirror of `getLatestRunEvent` in lib/spine.ts: the newest event of a run,
// filtered to one connection and to the connections `scope`'s person may see,
// in the query, so the filters apply before the row is chosen. An event that
// names no connection is visible, as a row with no owner on record is in
// `postgresPersonConnectionFilter`.
export async function postgresGetLatestRunEvent(
  runId: string | null,
  connectionId: string | null,
  scope: PersonScope
): Promise<LifecycleEventRow | null> {
  if (!runId) {
    return null;
  }
  const person = postgresPersonConnectionFilter(scope, 3, `COALESCE(${runEventOwnerSql()}, '')`);
  const result = await postgresQuery<LifecycleEventRow>(
    `SELECT event_type, status, data_json::text AS data_json, occurred_at, trace_id, actor_id
     FROM spine_events
     WHERE run_id = $1 AND ($2::text IS NULL OR ${runEventOwnerSql()} = $2)
       AND ${person.sql}
     ORDER BY event_seq DESC
     LIMIT 1`,
    [runId, connectionId, person.param]
  );
  return result.rows[0] ?? null;
}

export function postgresGetRunTerminalEvent(
  runId: string | null,
  subjectId: string,
  connectionId: string | null = null
): Promise<LifecycleEventRow | null> {
  return readRunTerminalEvent(runId, subjectId, connectionId);
}

/** Instance-wide lifecycle lookup for background controller work. */
export function postgresGetInstanceRunTerminalEventForMaintenance(runId: string): Promise<LifecycleEventRow | null> {
  return readRunTerminalEvent(runId, INSTANCE_MAINTENANCE);
}

// Postgres mirror of `queries/spine/get-run-started-event.sql`: the run's
// `run.started` event (`ORDER BY event_seq ASC LIMIT 1`), or `null` when
// the run never reached the runtime's start emit (e.g. a launch failure
// before spawn). Bounded by `LIMIT 1` like the terminal lookup above.
export async function postgresGetRunStartedEvent(
  runId: string | null,
  subjectId: string,
  connectionId: string | null = null
): Promise<LifecycleEventRow | null> {
  if (!runId) {
    return null;
  }
  const result = await postgresQuery<LifecycleEventRow>(
    `SELECT event_type, status, data_json::text AS data_json, occurred_at, trace_id, actor_id
     FROM spine_events
     WHERE run_id = $1 AND ${spineOwnerPredicate("$3")} AND event_type = 'run.started'
       AND ($2::text IS NULL OR ${runEventOwnerSql()} = $2)
     ORDER BY event_seq ASC
     LIMIT 1`,
    [runId, connectionId, subjectId]
  );
  return result.rows[0] ?? null;
}

// Mirror of `listRunLifecycleConnectionIds` in lib/spine.ts: the distinct
// connections with a lifecycle event for a run id, among the connections
// `scope`'s person may see.
export async function postgresGetRunLifecycleConnections(runId: string, scope: PersonScope): Promise<string[]> {
  const person = postgresPersonConnectionFilter(scope, 2, `COALESCE(${runEventOwnerSql()}, '')`);
  const result = await postgresQuery<{ connection_ids_json: string }>(
    `SELECT COALESCE(jsonb_agg(DISTINCT owner_id), '[]'::jsonb)::text AS connection_ids_json
     FROM (
       SELECT ${runEventOwnerSql()} AS owner_id
       FROM spine_events
       WHERE run_id = $1
         AND event_type IN ('run.started', 'run.completed', 'run.failed', 'run.browser_surface_failed',
                            'run.cancelled', 'run.abandoned')
         AND ${person.sql}
     ) owners
     WHERE owner_id IS NOT NULL`,
    [runId, person.param]
  );
  return JSON.parse(result.rows[0]?.connection_ids_json ?? "[]") as string[];
}

// Postgres mirror of `queries/spine/get-run-record-outcomes.sql`: whole-run
// record outcomes summed in the database over every event of the run, so the
// answer never depends on a timeline page window.
export interface RunRecordOutcomesRow {
  readonly rejected_in_batches: number | string;
  readonly unaccounted_json: string | null;
  readonly unreported_batches: number | string;
}

export async function postgresGetRunRecordOutcomes(
  runId: string,
  subjectId: string,
  connectionId: string
): Promise<RunRecordOutcomesRow | null> {
  // The run is the pair ($1 run id, $2 connection id), read for one person ($3); see the SQLite
  // mirror for how an event's connection is read and what an unattributed event does.
  const result = await postgresQuery<RunRecordOutcomesRow>(
    `WITH scoped AS (
       SELECT event_type, stream_id,
              COALESCE(connector_instance_id,
                       data_json->>'connector_instance_id',
                       data_json->>'connection_id') AS owner_id,
              -- A count is a nonnegative integer, or it is not reported (NULL).
              CASE WHEN jsonb_typeof(data_json->'records_permanently_rejected') = 'number'
                        AND data_json->>'records_permanently_rejected' ~ '^[0-9]+$'
                   THEN (data_json->>'records_permanently_rejected')::numeric END AS rejected_n,
              CASE WHEN jsonb_typeof(data_json#>'{outcomes,unaccounted}') = 'number'
                        AND data_json#>>'{outcomes,unaccounted}' ~ '^[0-9]+$'
                   THEN (data_json#>>'{outcomes,unaccounted}')::numeric END AS unaccounted_n
       FROM spine_events
       WHERE run_id = $1 AND ${spineOwnerPredicate("$3")} AND event_type IN ('run.batch_ingested', 'run.stream_evidence_declared')
     ),
     batches AS (
       SELECT
         COALESCE(SUM(COALESCE(rejected_n, 0)) FILTER (WHERE owner_id = $2), 0)::text AS rejected_in_batches,
         COUNT(*) FILTER (WHERE owner_id IS NULL OR (owner_id = $2 AND rejected_n IS NULL))::text AS unreported_batches
       FROM scoped
       WHERE event_type = 'run.batch_ingested'
     ),
     evidence AS (
       SELECT stream_id, SUM(COALESCE(unaccounted_n, 0)) AS unaccounted
       FROM scoped
       WHERE event_type = 'run.stream_evidence_declared' AND owner_id = $2 AND stream_id IS NOT NULL
       GROUP BY stream_id
       HAVING SUM(COALESCE(unaccounted_n, 0)) > 0
     )
     SELECT rejected_in_batches,
            unreported_batches,
            (SELECT COALESCE(jsonb_object_agg(stream_id, unaccounted), '{}'::jsonb)::text FROM evidence)
              AS unaccounted_json
     FROM batches`,
    [runId, connectionId, subjectId]
  );
  return result.rows[0] ?? null;
}

interface SummaryEventFields {
  readonly failureEvent: SpineEventRecord | undefined;
  readonly first: SpineEventRecord | null;
  readonly hasRunStarted: boolean;
  readonly kinds: string[];
  readonly last: SpineEventRecord | null;
  readonly needsInput: boolean;
}

function selectSummaryEventFields(events: SpineEventRecord[], runCorrelation: boolean): SummaryEventFields {
  const first = events[0] ?? null;
  const last = events.at(-1) ?? first;
  const kinds = [...new Set(events.map((event) => event.event_type).filter(Boolean))];
  // Preserve the request's failed trace without using it as the run's failure.
  const failureEvent = events.find(
    (event) => (!runCorrelation || event.event_type !== "mutation.rejected") &&
      (event.status === "failed" || event.status === "rejected")
  );
  const hasRunStarted = events.some((event) => event.event_type === "run.started");
  const needsInput = events.some((event) => event.status === "needs_input");
  return { failureEvent, first, hasRunStarted, kinds, last, needsInput };
}

interface SummarySourceProjection {
  readonly connector: SourceObject | null;
  readonly source: SourceObject | null;
}

function selectSummarySourceProjection(events: SpineEventRecord[]): SummarySourceProjection {
  const sources = events.map(sourceFromEvent).filter(isPresent);
  const source = sources[0] || null;
  const connector = sources.find((candidate) => candidate.kind === "connector") || null;
  return { connector, source };
}

interface SummaryBrowserSurfaceProjection {
  readonly browserSurfaceFields: Record<string, string>;
  readonly connectionId: string | null;
}

function pickSummaryBrowserSurfaceProjection(events: SpineEventRecord[]): SummaryBrowserSurfaceProjection {
  const browserSurface = findLatestBrowserSurfaceProjection(events);
  const connectionId = findFirstConnectionId(events) ?? connectionIdFromBrowserSurfaceProfileKey(browserSurface);
  return {
    browserSurfaceFields: pickBrowserSurfaceFields(browserSurface),
    connectionId,
  };
}

function latestRunTerminalStatus(events: SpineEventRecord[]): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event && RUN_TERMINAL_EVENT_TYPES.has(event.event_type) && event.status && event.status !== "unknown") {
      return event.status;
    }
  }
  return null;
}

function latestKnownEventStatus(events: SpineEventRecord[]): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.status && event.status !== "unknown") {
      return event.status;
    }
  }
  return "unknown";
}

function summaryRunId(id: string, events: SpineEventRecord[]): string | null {
  return events.find((event) => event.run_id)?.run_id || id || null;
}

/** `leased` holds the runs with a lease among those without an end event (see summarizeCorrelations). */
function projectSummaryStatus(id: string, events: SpineEventRecord[], leased: ReadonlySet<string>): string {
  // Status projection — mirror lib/spine.ts summarizeEvents logic.
  //
  // Run-correlation summaries must reflect the run's lifecycle status
  // (run.completed / run.failed / run.cancelled / run.abandoned), NOT
  // the status of incidental sub-resource events that happen to share
  // the run_id (e.g. run.batch_ingested, which carries status:'succeeded'
  // per batch — and would mislabel an in-flight run as succeeded if used
  // as the fallback). See docs/run-reconciliation-design-brief.md §3.7.
  const terminalStatus = latestRunTerminalStatus(events);
  if (terminalStatus) {
    return terminalStatus;
  }

  // One rule for "running now": no terminal event and a lease. The status=in_progress
  // list query uses the same rule. Without a lease nothing is running the run, so a run
  // that started, or whose last event still says in progress, is an orphan and must not
  // keep owner surfaces live. Non-run correlations still use the most recent
  // non-"unknown" status.
  const runId = summaryRunId(id, events);
  if (runId && leased.has(runId)) {
    return "in_progress";
  }
  const hasRunStarted = events.some((event) => event.event_type === "run.started");
  const latest = latestKnownEventStatus(events);
  if (hasRunStarted || (runId && latest === "in_progress")) {
    return "failed";
  }
  return latest;
}

function assembleSummaryObject(
  id: string,
  aggregate: SummaryAggregate,
  events: SpineEventRecord[],
  eventFields: SummaryEventFields,
  sourceProjection: SummarySourceProjection,
  browserSurfaceProjection: SummaryBrowserSurfaceProjection,
  status: string
): Summary {
  const { failureEvent, first, hasRunStarted, kinds, last, needsInput } = eventFields;
  const { connector, source } = sourceProjection;
  const { connectionId, browserSurfaceFields } = browserSurfaceProjection;
  const savingResumeTry = findSavingResumeTry(events);
  const runScope = findRunScope(events);
  let failure: FailureSummary | null = null;
  if (failureEvent) {
    const failureData = asObject(failureEvent.data);
    failure = {
      event_type: failureEvent.event_type,
      reason: typeof failureData.reason === "string" ? failureData.reason : null,
    };
  } else if (status === "failed" && hasRunStarted) {
    failure = {
      event_type: "run.started",
      reason: "orphaned_started_run",
    };
  }
  return {
    actor_id: last?.actor_id || null,
    actor_type: last?.actor_type || null,
    client_id: last?.client_id || null,
    id,
    ...(connectionId ? { connection_id: connectionId, connector_instance_id: connectionId } : {}),
    connector_id: connector?.id || null,
    event_count: Number(aggregate.event_count) || events.length,
    failure,
    first_at: aggregate.first_at || first?.occurred_at || null,
    grant_id: last?.grant_id || null,
    kinds,
    last_at: aggregate.last_at || last?.occurred_at || null,
    needs_input: needsInput,
    request_id: last?.request_id || null,
    run_id: last?.run_id || null,
    source,
    source_id: source?.id || null,
    source_kind: source?.kind || null,
    status,
    trace_id: last?.trace_id || null,
    ...browserSurfaceFields,
    ...(savingResumeTry === undefined ? {} : { saving_resume_try: savingResumeTry }),
    ...(runScope && { run_scope: runScope }),
  };
}

interface CorrelationRows {
  readonly aggregate?: SummaryAggregate;
  readonly id: string;
  readonly rows: SpineEventRow[];
}

/** Summaries in the order given. One lease read answers for all of them, however many have no end event. */
async function summarizeCorrelations(
  correlations: readonly CorrelationRows[],
  scope: RunLeaseScope,
  runCorrelation = false
): Promise<Summary[]> {
  const hydrated = correlations.map(({ aggregate = {}, id, rows }) => ({
    aggregate,
    events: rows.map(hydrate).filter(isPresent),
    id,
  }));
  const withoutEnd = hydrated
    .filter(({ events }) => !latestRunTerminalStatus(events))
    .map(({ events, id }) => summaryRunId(id, events))
    .filter(isPresent);
  const leased = await runsWithLease([...new Set(withoutEnd)], scope);
  return hydrated.map(({ aggregate, events, id }) =>
    assembleSummaryObject(
      id,
      aggregate,
      events,
      selectSummaryEventFields(events, runCorrelation),
      selectSummarySourceProjection(events),
      pickSummaryBrowserSurfaceProjection(events),
      projectSummaryStatus(id, events, leased)
    )
  );
}

// Total order policy (must match the SQL ORDER BY clauses in
// fetchRowsForSummaries below, and lib/spine.ts's SQLite equivalent): null
// event_seq sorts LAST regardless of ascending/descending direction, then
// numeric event_seq, then event_id as the final deterministic tie-break.
// event_seq is never actually null on Postgres (BIGSERIAL NOT NULL) or on a
// fresh SQLite install, but legacy SQLite rows predating the event_seq
// column can carry a genuine SQL NULL, and this must not be conflated with
// numeric 0 (see mergeEventRows below for the historical bug this guards).
function isNullSeq(eventSeq: number | null | undefined): boolean {
  return eventSeq === null || eventSeq === undefined;
}

function compareEventRowOrder(a: SpineEventRow, b: SpineEventRow): number {
  const aNull = isNullSeq(a.event_seq);
  const bNull = isNullSeq(b.event_seq);
  const nullDiff = Number(aNull) - Number(bNull);
  const seqDiff = aNull || bNull ? nullDiff : Number(a.event_seq) - Number(b.event_seq);
  return seqDiff === 0 ? String(a.event_id).localeCompare(String(b.event_id)) : seqDiff;
}

export function mergeEventRows(rows: SpineEventRow[]): SpineEventRow[] {
  // Dedup key must be event_id, not a numeric coercion of event_seq: a SQL
  // NULL event_seq comes back as JS `null`, and `Number(null) === 0` (finite,
  // not NaN), so keying on `Number(event_seq)` collapsed every distinct
  // legacy row sharing a null/duplicate event_seq onto the same map key —
  // silently dropping all but the last. event_id is the primary key, always
  // present and unique, so it can never cause this collision.
  const byId = new Map<string, SpineEventRow>();
  for (const row of rows) {
    if (!row) {
      continue;
    }
    byId.set(row.event_id, row);
  }
  return [...byId.values()].sort(compareEventRowOrder);
}

// Portable null-last total order, ascending: rows with a null event_seq
// always sort after every row with a non-null event_seq, in both the ASC
// and DESC forms below (matching compareEventRowOrder's JS semantics, and
// the SQLite ORDER BY fragments in lib/spine.ts's loadEventsForSummaries).
// This does NOT rely on Postgres's or SQLite's default NULL ordering (which
// differ: Postgres sorts NULL last on ASC/first on DESC by default; SQLite
// sorts NULL first on ASC/last on DESC by default) — the `(event_seq IS
// NULL)` boolean expression pins the same behavior on both backends
// regardless of engine default.
// event_id is the final tie-break: always present and unique, so it fully
// determines order whenever event_seq is null or (in principle) duplicated.
const EVENT_ROW_ORDER_ASC = "(event_seq IS NULL), event_seq ASC, event_id ASC";
const EVENT_ROW_ORDER_DESC = "(event_seq IS NULL), event_seq DESC, event_id DESC";

function groupEventRowsByCorrelationId(rows: SpineEventRow[], column: CorrelationColumn): Map<string, SpineEventRow[]> {
  const byId = new Map<string, SpineEventRow[]>();
  for (const row of rows) {
    const id = row[column];
    if (!id) {
      continue;
    }
    const existing = byId.get(id);
    if (existing) {
      existing.push(row);
    } else {
      byId.set(id, [row]);
    }
  }
  return byId;
}

function mergeRunEventWindows(
  ids: string[],
  windows: SpineEventRow[][],
  column: CorrelationColumn
): Map<string, SpineEventRow[]> {
  const byId = new Map<string, SpineEventRow[]>(ids.map((id) => [id, []]));
  for (const window of windows) {
    for (const row of window) {
      const id = row[column];
      if (id) {
        byId.get(id)?.push(row);
      }
    }
  }
  const merged = new Map<string, SpineEventRow[]>();
  for (const [id, rows] of byId) {
    merged.set(id, mergeEventRows(rows));
  }
  return merged;
}

// Batched form of the old per-row fetchRowsForSummary: fetches head/tail/
// terminal windows for every id in one round trip each (instead of 1-3 round
// trips per row), using a partitioned window function to keep the same
// per-id LIMIT semantics. Returns a Map<id, rows[]> so callers can look up
// each row's events the same way the per-row version did.
//
async function fetchRowsForSummaries(
  kind: CorrelationKind,
  column: CorrelationColumn,
  ids: string[],
  subjectId: string | typeof INSTANCE_MAINTENANCE,
  schemaFreshness = false
): Promise<Map<string, SpineEventRow[]>> {
  if (ids.length === 0) {
    return new Map();
  }

  // The window function's ORDER BY only decides which rows have rn <= N
  // (partition membership) — it makes no promise about the order rows come
  // back in. summarizeCorrelations relies on array order (first/last event, reverse
  // scans for status/browser-surface state), so the outer SELECT needs its
  // own explicit ORDER BY the same way the old per-row `ORDER BY event_seq
  // ASC` query did.
  const joinOwner = subjectId !== INSTANCE_MAINTENANCE && (schemaFreshness || isDiscoveryRead());
  // A selected run can contain many events from one connection. Join its
  // owner once via the query plan instead of probing the owner per event.
  const ownerJoin = joinOwner
    ? "LEFT JOIN connector_instances run_connection ON run_connection.connector_instance_id = spine_events.connector_instance_id"
    : "";
  const ownerFilter = subjectId === INSTANCE_MAINTENANCE
    ? ""
    : `AND ${spineOwnerPredicate("$3", "spine_events", joinOwner ? "run_connection.owner_subject_id" : undefined)}`;
  const ownerBind = subjectId === INSTANCE_MAINTENANCE ? [] : [subjectId];
  const read = joinOwner ? postgresQueryWithoutJit : postgresQuery;
  const head = await read<SpineEventRow>(
    `SELECT * FROM (
       SELECT spine_events.*, ROW_NUMBER() OVER (PARTITION BY ${column} ORDER BY ${EVENT_ROW_ORDER_ASC}) AS rn
       FROM spine_events ${ownerJoin}
       WHERE ${column} = ANY($1) ${ownerFilter}
     ) ranked
     WHERE rn <= $2
     ORDER BY ${column}, ${EVENT_ROW_ORDER_ASC}`,
    [ids, SUMMARY_EVENT_HEAD_LIMIT, ...ownerBind]
  );
  if (kind !== "run") {
    return groupEventRowsByCorrelationId(head.rows, column);
  }

  // Same null-last total order as the head query above, for the same
  // reason: without it, which rows land inside the tail/terminal LIMIT is
  // underspecified whenever event_seq ties or is null for more rows than the
  // window can hold. mergeEventRows sorts the final merged array by the same
  // policy regardless, so an outer ORDER BY here is not load-bearing for
  // correctness — it's added anyway so every batched query in this function
  // carries the same explicit-ordering discipline, rather than some of them
  // relying on a downstream sort to paper over their own unordered output.
  const [tail, terminal] = await Promise.all([
    read<SpineEventRow>(
      `SELECT * FROM (
         SELECT spine_events.*, ROW_NUMBER() OVER (PARTITION BY ${column} ORDER BY ${EVENT_ROW_ORDER_DESC}) AS rn
         FROM spine_events ${ownerJoin}
         WHERE ${column} = ANY($1) ${ownerFilter}
       ) ranked
       WHERE rn <= $2
       ORDER BY ${column}, ${EVENT_ROW_ORDER_DESC}`,
      [ids, SUMMARY_EVENT_TAIL_LIMIT, ...ownerBind]
    ),
    read<SpineEventRow>(
      `SELECT * FROM (
         SELECT spine_events.*, ROW_NUMBER() OVER (PARTITION BY ${column} ORDER BY ${EVENT_ROW_ORDER_DESC}) AS rn
         FROM spine_events ${ownerJoin}
         WHERE ${column} = ANY($1) ${ownerFilter} AND event_type = ANY($2::text[])
       ) ranked
       WHERE rn <= 10
       ORDER BY ${column}, ${EVENT_ROW_ORDER_DESC}`,
      [ids, RUN_TERMINAL_EVENT_TYPE_LIST, ...ownerBind]
    ),
  ]);

  return mergeRunEventWindows(ids, [head.rows, tail.rows, terminal.rows], column);
}

/** Instance-wide event windows for the run-history backfill worker. */
export function postgresLoadRunEventsForBackfill(runIds: string[]): Promise<Map<string, SpineEventRow[]>> {
  return fetchRowsForSummaries("run", "run_id", runIds, INSTANCE_MAINTENANCE);
}

/** Fold terminal evidence already selected by the run-history backfill worker. */
export async function postgresSummarizeRunForBackfill(
  runId: string,
  rows: SpineEventRow[],
  connectorInstanceId: string | null
): Promise<Summary> {
  const [summary] = await summarizeCorrelations([{ id: runId, rows }], { connectorInstanceId }, true);
  return summary as Summary;
}

/** Fold the person's visible events for an already-bounded set of run IDs. */
export async function postgresFoldRunSummariesByIds(
  runIds: readonly string[],
  subjectId: string
): Promise<Map<string, Summary>> {
  const ids = [...new Set(runIds.filter((id) => typeof id === "string" && id.length > 0))];
  const eventsById = await fetchRowsForSummaries("run", "run_id", ids, subjectId);
  const runs = [...eventsById].filter(([, rows]) => rows.length > 0).map(([id, rows]) => ({ id, rows }));
  const summaries = await summarizeCorrelations(runs, { subjectId }, true);
  return new Map(runs.map(({ id }, index) => [id, summaries[index] as Summary]));
}

/** A finished run, as far as the freshness of a source's data needs it. */
export interface EndedRun {
  /** Its newest event the person may see; null when the event log has none, and then nothing can be said about it. */
  readonly last_at: string | null;
  /** The place of that event in the log. */
  readonly last_seq: number;
  readonly run_id: string;
  readonly run_scope?: readonly RunStreamScope[];
  readonly status: string;
}

/**
 * What `run_history` holds for a started run that the event log reads as failed: its browser was lost, or its
 * completion named no status. A row filled in later says "failed" for the same run.
 */
const FAILED_UNDER_ANOTHER_WORD = ["surface_failed", "unknown"];

/** One source's newest finished runs from `run_history`, newest end first. Null when the event log must answer. */
export async function postgresOwnerFreshnessRuns(
  scope: PersonScope,
  input: Omit<SpineCorrelationFilters, "subjectId">,
  limit: number
): Promise<readonly EndedRun[] | null> {
  requirePersonScope(scope);
  const filters = {...input, subjectId: scope.personId};
  const scan = await connectionScanScope("run_id", filters);
  if (!scan || scan === "empty" || !filters.connectorInstanceId || !filters.sourceId) return null;
  const statuses = wantedStatuses(filters);
  if (!statuses?.length) return null;
  const person = postgresPersonConnectionFilter(scope, 5, "run_history.connector_instance_id");
  // Of each run only its newest time and the events `findRunScope` reads, so a long run costs no more than a short one.
  // As in the event log's own list, the time is that of the source's last own event (closing a run after a restart is not
  // one), and a run whose browser never came up is passed over: its row says failed, but it never started.
  // That is asked with a LIMIT 1 for each run: as EXISTS it became a join that read every event of the source.
  const selected = await postgresQueryWithoutJit<{ events: string | null; last_at: string | null; last_seq: string | null; run_id: string; status: string }>(
    `SELECT h.run_id, CASE WHEN h.status = ANY($7::text[]) THEN 'failed' ELSE h.status END AS status,
            (SELECT MAX(e.occurred_at) FROM spine_events e
              WHERE e.run_id = h.run_id AND e.connector_instance_id = $1 AND ${spineOwnerPredicate("$5", "e")}
                AND e.source_kind = 'connector' AND e.source_id = $2) AS last_at,
            (SELECT MAX(e.event_seq) FROM spine_events e
              WHERE e.run_id = h.run_id AND e.connector_instance_id = $1 AND ${spineOwnerPredicate("$5", "e")}
                AND e.source_kind = 'connector' AND e.source_id = $2)::text AS last_seq,
            (SELECT json_agg(json_build_object('event_type', e.event_type, 'data', e.data_json) ORDER BY e.event_seq)::text
               FROM spine_events e
              WHERE e.run_id = h.run_id AND e.connector_instance_id = $1 AND e.event_type = ANY($6::text[])
                AND ${spineOwnerPredicate("$5", "e")}) AS events
     FROM (
       SELECT id, run_id, status, completed_at FROM run_history
       WHERE connector_instance_id = $1 AND connector_id = $2 AND completed_at IS NOT NULL
         AND run_id IS NOT NULL AND status = ANY($3::text[]) AND status <> 'skipped'
         AND ${person.sql}
         AND (SELECT 1 FROM spine_events e
           WHERE e.run_id = run_history.run_id AND e.connector_instance_id = $1 AND e.event_type = ANY($6::text[]) LIMIT 1) IS NOT NULL
         AND (status <> ALL($7::text[]) OR (SELECT 1 FROM spine_events e
           WHERE e.run_id = run_history.run_id AND e.connector_instance_id = $1 AND e.event_type = 'run.started' LIMIT 1) IS NOT NULL)
       ORDER BY COALESCE(completed_at, started_at) DESC, id DESC LIMIT $4
     ) h
     ORDER BY h.completed_at DESC, h.id DESC`,
    [
      filters.connectorInstanceId,
      filters.sourceId,
      statuses.includes("failed") ? [...statuses, ...FAILED_UNDER_ANOTHER_WORD] : [...statuses],
      limit,
      person.param,
      ["run.started", ...RUN_TERMINAL_EVENT_TYPE_LIST],
      FAILED_UNDER_ANOTHER_WORD,
    ],
    scan.timeoutMs
  );
  return selected.rows.map(({ events, last_at, last_seq, run_id, status }) => {
    const run_scope = findRunScope(events ? JSON.parse(events) : []);
    return { last_at, last_seq: Number(last_seq ?? 0), run_id, status, ...(run_scope && { run_scope }) };
  });
}

function hasOnlyFirstPageRecentFilters(filters: SpineCorrelationFilters): boolean {
  return !(
    filters.cursor ||
    filters.since ||
    filters.until ||
    filters.status ||
    filters.clientId ||
    filters.connectorInstanceId ||
    filters.sourceKind ||
    filters.sourceId ||
    filters.grantId ||
    filters.q
  );
}

interface RecentCorrelationScanRow {
  /** Null on the one row that says rows were read and no id among them is wanted. */
  readonly id: string | null;
  readonly last_at: string | null;
  readonly scanned: number;
  readonly oldest_at: string | null;
  readonly boundary: string | null;
}

/**
 * Widths of the newest-first scan. Each tier is one statement over the newest N rows; the next, ten times wider,
 * runs only when the last could not decide. The last tier (`null`) reads every row, so the answer is always exact.
 */
function recentCorrelationScanWidths(
  limit: number,
  base = Math.max(RECENT_CORRELATION_SCAN_CHUNK, limit * 20)
): (number | null)[] {
  return [base, base * 10, base * 100, null];
}

/**
 * Candidates for the newest `limit + 1` correlation ids, found by widening one index-ordered scan of the newest rows
 * instead of paging it: every id whose newest event is at or after the (limit + 1)th newest time, so every id tied
 * with the (limit + 1)th is included. It does not order them; the caller's SQL does (see
 * listRecentCorrelationAggregates).
 */
async function scanRecentCorrelationRows(
  column: CorrelationColumn,
  limit: number,
  scope: RecentScanScope,
  base?: number
): Promise<string[]> {
  let found: string[] = [];
  for (const width of recentCorrelationScanWidths(limit, base)) {
    // The planner prices this read of at most `width` index entries as a read of the whole table, which is past the
    // point where PostgreSQL compiles a plan: half a second of compiling for a read of a few milliseconds.
    const result = await postgresQueryWithoutJit<RecentCorrelationScanRow>(
      `WITH batch AS (
         SELECT ${column} AS id, occurred_at
         FROM spine_events
         WHERE ${column} IS NOT NULL${scope.sql}
         ORDER BY occurred_at DESC, event_seq DESC
         LIMIT $1
       ), ids AS (
         SELECT id, MAX(occurred_at) AS last_at FROM batch GROUP BY id
       ), newest AS (
         SELECT id, last_at FROM ids${scope.idSql ? ` WHERE ${scope.idSql("ids.id")}` : ""}
       ), cutoff AS (
         SELECT last_at FROM newest ORDER BY last_at DESC OFFSET $2 LIMIT 1
       ), span AS (
         SELECT COUNT(*)::int AS scanned, MIN(occurred_at) AS oldest_at FROM batch
       )
       SELECT newest.id, newest.last_at, span.scanned, span.oldest_at, (SELECT last_at FROM cutoff) AS boundary
       FROM span LEFT JOIN newest ON newest.last_at >= COALESCE((SELECT last_at FROM cutoff), newest.last_at)`,
      [width, limit, ...scope.params],
      scope.timeoutMs
    );
    const first = result.rows[0];
    if (!first) {
      return [];
    }
    found = result.rows.flatMap((row) => row.id ?? []);
    // Every row was read, or fewer rows exist than the width: nothing older can change the answer.
    if (width === null || first.scanned < width) {
      return found;
    }
    // With more than `limit` ids, the answer is final once the scan reaches strictly past the boundary time;
    // ids tied at the boundary time may still sit beyond the scanned rows.
    if (first.boundary !== null && first.oldest_at !== first.boundary) {
      return found;
    }
  }
  return found;
}

/**
 * The newest `limit + 1` ids with their totals, in the order every other page of this list uses: `last_at DESC, id ASC`
 * under the database's own collation, the same as the keyset cursor's `id > cursor`. The order and the cut are made by
 * the aggregate statement, never re-sorted here: JavaScript's `localeCompare` and PostgreSQL's collation disagree on
 * mixed-case and non-ASCII ids, and a tie sliced in one order and continued in the other loses an id between pages.
 *
 * Consistency: the scan tiers and this aggregate are separate statements, so an event written between them can move
 * an id into or out of the page, and the totals are those at the aggregate's moment. The list never mixes pages from
 * one moment with another's: each page is read afresh, as before this scan existed (the old paging used up to one
 * statement per 1,000 rows, a wider window).
 *
 * `base` is the first tier's width; tests pass a small one to reach every tier.
 */
export function listRecentCorrelationAggregates(
  column: CorrelationColumn,
  limit: number,
  subjectId: string,
  base?: number
): Promise<CorrelationAggregateRow[]> {
  return recentCorrelationAggregates(column, limit, { params: [subjectId], sql: ` AND ${spineOwnerPredicate("$3")}` }, base);
}

async function recentCorrelationAggregates(
  column: CorrelationColumn,
  limit: number,
  scope: RecentScanScope,
  base?: number,
  after: SummaryCursor | null = null
): Promise<CorrelationAggregateRow[]> {
  // A page after a cursor totals every row of the scope, from an index alone; the first page only its candidates.
  const candidates = after ? null : await scanRecentCorrelationRows(column, limit, scope, base);
  if (candidates?.length === 0) {
    return [];
  }
  const read = (sql: string, params: unknown[]) =>
    scope.timeoutMs
      ? postgresQueryWithoutJit<CorrelationAggregateRow>(sql, params, scope.timeoutMs)
      : postgresQuery<CorrelationAggregateRow>(sql, params);
  const aggregate = await read(
    `SELECT id, first_at, last_at, event_count
     FROM (
       SELECT ${column} AS id, MIN(occurred_at) AS first_at, MAX(occurred_at) AS last_at, COUNT(*)::int AS event_count
       FROM spine_events
       WHERE ${column} ${after ? "IS NOT NULL" : "= ANY($1::text[])"}${scope.sql}
       GROUP BY ${column}${after ? ` HAVING ${afterCursorPredicate(column, `$${scope.params.length + 3}`, "$1")}` : ""}
     ) AS ids${scope.idSql ? ` WHERE ${scope.idSql("ids.id")}` : ""}
     ORDER BY last_at DESC, id ASC
     LIMIT $2`,
    [after ? after.id : candidates, limit + 1, ...scope.params, ...(after ? [after.lastAt] : [])]
  );
  return aggregate.rows;
}

/**
 * The rows a newest-first scan and its totals read, as SQL appended after `$1` and `$2` (both statements bind two
 * values of their own first).
 */
interface RecentScanScope {
  /**
   * A condition on an id, checked once per id after its rows are grouped. In `sql` it would be checked on every event:
   * 1.3 million times, 20 s, on a connection with 66,000 runs.
   */
  readonly idSql?: (id: string) => string;
  readonly sql: string;
  readonly params: QueryParameter[];
  /** The most one statement may take; past it the read throws `PostgresStatementTimeoutError`. Absent: no limit. */
  readonly timeoutMs?: number;
}

const DEFAULT_CONNECTION_RUN_READ_TIMEOUT_MS = 15_000;

/**
 * The most one statement may take when it reads one connection's runs, so that a few slow ones cannot hold every
 * database connection the pages need. Its callers answer "unknown" past it. Well above the 2 to 3 s such a read takes
 * at 100,000 runs. Read per call, so a test can lower it.
 */
function connectionRunReadTimeoutMs(): number {
  const configured = Number(process.env.PDPP_CONNECTION_RUN_READ_TIMEOUT_MS);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_CONNECTION_RUN_READ_TIMEOUT_MS;
}

/**
 * The scan scope for a list that names one connection: that connection's rows, with the owner decided once instead
 * of on every row. "empty" when the person sees none of them; null when the list must take the full aggregate.
 *
 * The owner predicate (spineOwnerPredicate) takes the connection's recorded owner first, so on the rows of a
 * connection that has one it is true on every row or on none. Deciding it once lets the newest-first scan walk the
 * source index. With the per-row form the planner reads the connection's whole history, which costs seconds per call
 * on a connection with a few hundred thousand events, and the scheduler asks for every scheduled connection on every
 * tick. A connection with no recorded owner keeps the full aggregate, as does a list with any filter that decides
 * which ids come first. A status other than in-progress is still decided after summarizing
 * (postgresListSpineCorrelations); here it only leaves out the runs that cannot have it (endedOtherwisePredicate).
 */
async function connectionScanScope(column: CorrelationColumn, filters: SpineCorrelationFilters): Promise<RecentScanScope | "empty" | null> {
  const connectorInstanceId = filters.connectorInstanceId;
  if (
    !connectorInstanceId ||
    filters.since ||
    filters.until ||
    filters.clientId ||
    filters.grantId ||
    filters.q ||
    isExactInProgressRunList(column, filters)
  ) {
    return null;
  }
  const result = await postgresQuery<{ owner: string | null; viewer: boolean }>(
    `SELECT (SELECT owner_subject_id FROM connector_instances WHERE connector_instance_id = $1) AS owner,
            EXISTS (SELECT 1 FROM people WHERE subject_id = $2) AS viewer`,
    [connectorInstanceId, filters.subjectId]
  );
  const row = result.rows[0];
  if (!row?.viewer) {
    return "empty";
  }
  if (row.owner === null || row.owner === undefined) {
    return null;
  }
  if (row.owner !== filters.subjectId) {
    return "empty";
  }
  const params: QueryParameter[] = [connectorInstanceId];
  const parts = ["connector_instance_id = $3"];
  if (filters.sourceKind) {
    params.push(String(filters.sourceKind));
    parts.push(`source_kind = $${params.length + 2}`);
  }
  if (filters.sourceId) {
    params.push(filters.sourceId);
    parts.push(`source_id = $${params.length + 2}`);
  }
  const sql = parts.map((part) => ` AND ${part}`).join("");
  const timeoutMs = connectionRunReadTimeoutMs();
  const statuses = wantedStatuses(filters);
  if (column === "run_id" && statuses) {
    const statusesParam = `$${params.push([...statuses]) + 2}::text[]`;
    return { idSql: (id) => endedOtherwisePredicate(id, "$3", statusesParam), params, sql, timeoutMs };
  }
  return { params, sql, timeoutMs };
}

/**
 * Leaves out the runs of one connection that ended, and never with a wanted status. Without it, asking for a status
 * a connection rarely or never had summarizes its whole history, window by window, to find nothing.
 *
 * It only narrows: a run with no end event, an unknown end status or several ends of which one matches stays in, and
 * its summary decides (projectSummaryStatus). A run whose browser never came up has `run.browser_surface_failed` as its
 * only end. It is left out when nothing else in it can decide: no start, no other end, no event with a wanted status.
 */
function endedOtherwisePredicate(runId: string, instanceParam: string, statusesParam: string): string {
  // NOT EXISTS, not NOT IN: PostgreSQL reads a NOT IN list too long for its memory again for every run.
  return `NOT EXISTS (
    SELECT 1 FROM spine_events ended
    WHERE ended.run_id = ${runId} AND ended.connector_instance_id = ${instanceParam}
      AND ended.event_type = ANY (ARRAY['run.completed', 'run.failed', 'run.cancelled', 'run.abandoned'])
      AND ended.status NOT IN ('', 'unknown') AND ended.status <> ALL (${statusesParam})
      AND NOT EXISTS (
        SELECT 1 FROM spine_events other
        WHERE other.run_id = ended.run_id AND other.status = ANY (${statusesParam})
          AND other.event_type = ANY (ARRAY['run.completed', 'run.failed', 'run.cancelled', 'run.abandoned'])))
    AND NOT EXISTS (
    SELECT 1 FROM spine_events ended
    WHERE ended.run_id = ${runId} AND ended.connector_instance_id = ${instanceParam}
      AND ended.event_type = 'run.browser_surface_failed'
      AND ended.status NOT IN ('', 'unknown') AND ended.status <> ALL (${statusesParam})
      AND NOT EXISTS (
        SELECT 1 FROM spine_events other
        WHERE other.run_id = ended.run_id
          AND (other.status = ANY (${statusesParam}) OR other.event_type = ANY (
            ARRAY['run.started', 'run.completed', 'run.failed', 'run.cancelled', 'run.abandoned']))))`;
}

const SPINE_INSERT_EVENT_SQL = `INSERT INTO spine_events (
       event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id,
       actor_type, actor_id, subject_type, subject_id, object_type, object_id,
       status, request_id, grant_id, run_id, source_kind, source_id, client_id, stream_id,
       token_id, interaction_id, connector_instance_id, data_json, version
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11, $12,
       $13, $14, $15, $16, $17, $18, $19, $20,
       $21, $22, $23, $24::jsonb, $25
     )
     RETURNING *`;

function spineInsertEventParams(event: NormalizedSpineEvent): unknown[] {
  return [
    event.event_id,
    event.event_type,
    event.occurred_at,
    event.recorded_at,
    event.scenario_id,
    event.trace_id,
    event.actor_type,
    event.actor_id,
    event.subject_type,
    event.subject_id,
    event.object_type,
    event.object_id,
    event.status,
    event.request_id,
    event.grant_id,
    event.run_id,
    event.source_kind,
    event.source_id,
    event.client_id,
    event.stream_id,
    event.token_id,
    event.interaction_id,
    event.connector_instance_id,
    event.data_json,
    event.version,
  ];
}

const RUN_HISTORY_PROJECTION_SCOPE = systemScope("project a run event into run history");

function toRunHistorySpineEvent(event: NormalizedSpineEvent, rawData: unknown): RunHistorySpineEvent {
  const data =
    rawData && typeof rawData === "object" && !Array.isArray(rawData) ? (rawData as Record<string, unknown>) : {};
  return {
    actorType: event.actor_type,
    connectorId: event.source_kind === "connector" ? event.source_id : null,
    connectorInstanceId: event.connector_instance_id,
    data,
    eventType: event.event_type,
    occurredAt: event.occurred_at,
    runId: event.run_id,
    status: event.status,
  };
}

export async function postgresEmitSpineEvent(input: PostgresSpineEventInput = {}): Promise<SpineEventRecord | null> {
  const event = normalize(input);

  if (!isRunHistoryRelevantEventType(event.event_type)) {
    const result = await postgresQuery<SpineEventRow>(SPINE_INSERT_EVENT_SQL, spineInsertEventParams(event));
    return hydrate(result.rows[0]);
  }

  // Run/terminal events also write run_history (Authority Slice A): wrap
  // both writes in one transaction so the spine event and its run-history
  // row cannot diverge. See server/stores/run-history-writer.ts.
  return withPostgresTransaction(async (client) =>
    appendNormalizedPostgresSpineEventInTransaction(client, event, input.data)
  );
}

/**
 * Append one spine event and its run_history projection on an existing
 * PostgreSQL transaction client. It never opens or commits a transaction.
 */
export async function appendPostgresSpineEventInTransaction(
  client: PoolClient,
  input: PostgresSpineEventInput,
  hooks: PostgresSpineTransactionHooks = {}
): Promise<SpineEventRecord | null> {
  const event = normalize(input);
  return await appendNormalizedPostgresSpineEventInTransaction(client, event, input.data, hooks);
}

async function appendNormalizedPostgresSpineEventInTransaction(
  client: PoolClient,
  event: NormalizedSpineEvent,
  rawData: unknown,
  hooks: PostgresSpineTransactionHooks = {}
): Promise<SpineEventRecord | null> {
  const result = await client.query<SpineEventRow>(SPINE_INSERT_EVENT_SQL, spineInsertEventParams(event));
  await hooks.afterEventInsert?.();
  if (isRunHistoryRelevantEventType(event.event_type)) {
    await writePostgresRunHistoryForSpineEvent(RUN_HISTORY_PROJECTION_SCOPE, client, toRunHistorySpineEvent(event, rawData));
    await hooks.afterRunHistoryWrite?.();
  }
  return hydrate(result.rows[0]);
}

/**
 * Write a spine event on a transaction already owned by the caller.
 *
 * Stateful stores use this seam when the domain write and its audit fact must
 * commit or roll back together. The caller owns commit/rollback; this helper
 * only normalizes and inserts the event, including the run-history projection
 * when the event type requires one.
 */
export function postgresEmitSpineEventWithClient(
  client: PoolClient,
  input: PostgresSpineEventInput = {}
): Promise<SpineEventRecord | null> {
  return appendPostgresSpineEventInTransaction(client, input);
}

export async function postgresEmitSpineEventInTransaction(
  client: PoolClient,
  input: PostgresSpineEventInput = {}
): Promise<SpineEventRecord | null> {
  const event = normalize(input);
  const result = await client.query<SpineEventRow>(SPINE_INSERT_EVENT_SQL, spineInsertEventParams(event));
  if (isRunHistoryRelevantEventType(event.event_type)) {
    await writePostgresRunHistoryForSpineEvent(RUN_HISTORY_PROJECTION_SCOPE, client, toRunHistorySpineEvent(event, input.data));
  }
  return hydrate(result.rows[0]);
}

export async function postgresListSpineEventsPage(
  kind: string,
  id: string,
  opts: SpineEventPageOptions
): Promise<{ events: SpineEventRecord[]; limit: number; next_cursor: string | null; truncated: boolean }> {
  const column = correlationColumn(kind);
  const limit = Math.max(1, Math.min(Number(opts.limit) || 50, 500));
  if (!column) {
    return { events: [], limit, next_cursor: null, truncated: false };
  }
  const cursorSeq = decodeEventCursor(opts.cursor);
  const result = await postgresQuery<SpineEventRow>(
    `SELECT * FROM spine_events
     WHERE ${column} = $1 AND event_seq > $2 AND ${spineOwnerPredicate("$4")}
     ORDER BY event_seq ${opts.newest ? "DESC" : "ASC"}
     LIMIT $3`,
    [id, cursorSeq, limit + 1, opts.subjectId]
  );
  const truncated = result.rows.length > limit;
  const rows = result.rows.slice(0, limit);
  if (opts.newest) rows.reverse();
  const last = rows.at(-1);
  return {
    events: rows.map(hydrate).filter(isPresent),
    limit,
    next_cursor: truncated && !opts.newest ? encodeEventCursor(last?.event_seq) : null,
    truncated,
  };
}

/**
 * Look up the parent grant-package id for each grant id. The binding
 * fact lives on `grant_package_members`; the package's MCP refresh
 * token carries `tokens.package_id` but has a NULL `grant_id`, so a
 * tokens-side lookup misses every child grant. Returns a `Map<grantId,
 * packageId>` containing only grants that are package-bound. Used by
 * `listSpineCorrelations` to decorate grant rows on the operator
 * surface; called once per page so the join cost stays bounded.
 */
export async function postgresGrantPackageIdsForGrants(grantIds: string[]): Promise<Map<string, string>> {
  if (!Array.isArray(grantIds) || grantIds.length === 0) {
    return new Map();
  }
  const placeholders = grantIds.map((_, i) => `$${i + 1}`).join(", ");
  const result = await postgresQuery<GrantPackageRow>(
    `SELECT grant_id, package_id
       FROM grant_package_members
       WHERE grant_id IN (${placeholders})`,
    grantIds
  );
  const out = new Map<string, string>();
  for (const row of result.rows) {
    if (row.grant_id && row.package_id && !out.has(row.grant_id)) {
      out.set(row.grant_id, row.package_id);
    }
  }
  return out;
}

function clientMetadataFromOAuthRow(row: OAuthClientRow): ClientMetadata {
  let metadata: JsonObject = {};
  try {
    metadata = typeof row.metadata_json === "string" ? asObject(JSON.parse(row.metadata_json)) : {};
  } catch {
    metadata = {};
  }
  const clientName =
    typeof metadata.client_name === "string" && metadata.client_name.trim() ? metadata.client_name.trim() : null;
  return {
    client_id: row.client_id,
    client_name: clientName,
    registration_mode:
      typeof row.registration_mode === "string" && row.registration_mode ? row.registration_mode : null,
  };
}

/**
 * Look up registered OAuth client metadata for the current page of grant
 * summaries. This is reference-operator display metadata only; the verified
 * identity remains the grant summary's top-level `client_id`.
 */
export async function postgresClientMetadataForClients(clientIds: string[]): Promise<Map<string, ClientMetadata>> {
  if (!Array.isArray(clientIds) || clientIds.length === 0) {
    return new Map();
  }
  const placeholders = clientIds.map((_, i) => `$${i + 1}`).join(", ");
  const result = await postgresQuery<OAuthClientRow>(
    `SELECT client_id, registration_mode, metadata_json::text AS metadata_json
       FROM oauth_clients
       WHERE client_id IN (${placeholders})`,
    clientIds
  );
  const out = new Map<string, ClientMetadata>();
  for (const row of result.rows) {
    if (row.client_id && !out.has(row.client_id)) {
      out.set(row.client_id, clientMetadataFromOAuthRow(row));
    }
  }
  return out;
}

function annotateGrantPackageId(summary: Summary, packageByGrant: Map<string, string>): Summary {
  if (!summary) {
    return summary;
  }
  const gid = summary.grant_id || summary.id;
  const packageId = gid ? packageByGrant.get(gid) : null;
  return packageId ? { ...summary, grant_package_id: packageId } : summary;
}

function annotateClientMetadata(summary: Summary, clientById: Map<string, ClientMetadata>): Summary {
  if (!summary.client_id) {
    return summary;
  }
  const client = clientById.get(summary.client_id);
  return client ? { ...summary, client } : summary;
}

interface CorrelationAggregateQuery {
  readonly params: QueryParameter[];
  readonly sql: string;
}

/**
 * `status=in_progress` on the run list is answered inside the query, not by filtering a
 * page afterwards, so `has_more` and the cursor are exact. One rule decides "running
 * now", here and in `projectSummaryStatus`: no terminal event and a lease
 * (`controller_active_runs`). Every run the controller starts holds a lease from
 * admission until its terminal event, so the query reads the lease table's runs and
 * never scans every run. A run without a lease is not running.
 */
function isExactInProgressRunList(column: CorrelationColumn, filters: SpineCorrelationFilters): boolean {
  return column === "run_id" && filters.status === "in_progress";
}

function inProgressRunPredicate(terminalTypesParam: string, subjectBinding: string): string {
  const { predicate: leaseInScope } = runLeaseScopePredicate({ subjectId: "" }, subjectBinding);
  return `run_id IN (
    SELECT lease.run_id FROM controller_active_runs lease
    WHERE ${leaseInScope} AND NOT EXISTS (
        SELECT 1 FROM spine_events terminal
        WHERE terminal.run_id = lease.run_id AND terminal.event_type = ANY(${terminalTypesParam}) AND terminal.status <> 'unknown'))`;
}

interface SummaryCursor {
  readonly id: string;
  readonly lastAt: string;
}

/** Reads the keyset cursor `<last_at>::<id>` (encodeSummaryCursor); null when there is none. */
function parseSummaryCursor(value: unknown): SummaryCursor | null {
  const cursor = typeof value === "string" ? value : "";
  const separator = cursor.indexOf("::");
  return separator > 0 ? { id: cursor.slice(separator + 2), lastAt: cursor.slice(0, separator) } : null;
}

/** The groups after a cursor in the lists' `last_at DESC, id ASC` order. */
function afterCursorPredicate(column: CorrelationColumn, lastAtParam: string, idParam: string): string {
  return `(MAX(occurred_at) < ${lastAtParam} OR (MAX(occurred_at) = ${lastAtParam} AND ${column} > ${idParam}))`;
}

function buildCorrelationAggregateQuery(
  column: CorrelationColumn,
  filters: SpineCorrelationFilters,
  limit: number
): CorrelationAggregateQuery {
  const whereParts = [`${column} IS NOT NULL`, spineOwnerPredicate("$1")];
  const params: QueryParameter[] = [filters.subjectId];
  if (filters.clientId) {
    params.push(filters.clientId);
    whereParts.push(`client_id = $${params.length}`);
  }
  if (filters.connectorInstanceId) {
    params.push(filters.connectorInstanceId);
    whereParts.push(`connector_instance_id = $${params.length}`);
  }
  if (filters.sourceKind) {
    params.push(String(filters.sourceKind));
    whereParts.push(`source_kind = $${params.length}`);
  }
  if (filters.sourceId) {
    params.push(filters.sourceId);
    whereParts.push(`source_id = $${params.length}`);
  }
  if (filters.grantId && column !== "grant_id") {
    params.push(filters.grantId);
    whereParts.push(`grant_id = $${params.length}`);
  }
  if (filters.q) {
    params.push(`%${String(filters.q)}%`);
    whereParts.push(`${column} LIKE $${params.length}`);
  }
  if (isExactInProgressRunList(column, filters)) {
    params.push(RUN_TERMINAL_EVENT_TYPE_LIST);
    whereParts.push(inProgressRunPredicate(`$${params.length}::text[]`, "$1"));
  }

  const havingParts: string[] = [];
  if (filters.since) {
    params.push(filters.since);
    havingParts.push(`MAX(occurred_at) >= $${params.length}`);
  }
  if (filters.until) {
    params.push(filters.until);
    havingParts.push(`MIN(occurred_at) <= $${params.length}`);
  }
  const after = parseSummaryCursor(filters.cursor);
  if (after) {
    params.push(after.lastAt, after.id);
    havingParts.push(afterCursorPredicate(column, `$${params.length - 1}`, `$${params.length}`));
  }
  const havingSql = havingParts.length > 0 ? ` HAVING ${havingParts.join(" AND ")}` : "";
  params.push(limit + 1);
  const limitPlaceholder = `$${params.length}`;
  return {
    params,
    sql: `SELECT ${column} AS id, MIN(occurred_at) AS first_at, MAX(occurred_at) AS last_at, COUNT(*)::int AS event_count
       FROM spine_events
       WHERE ${whereParts.join(" AND ")}
       GROUP BY ${column}${havingSql}
       ORDER BY last_at DESC, id ASC
       LIMIT ${limitPlaceholder}`,
  };
}

async function postgresNewestSourceRuns(
  ids: readonly string[],
  person: PersonScope,
  limit: number,
  connectionId: string | null = null
) {
  const connectionScope = connectionId ? "AND connection.connector_instance_id = $4" : "";
  const eventConnection = connectionId ? "AND event.connector_instance_id = $4" : "";
  const legacyPageScope = connectionId
    ? "event.connector_instance_id = $4 AND event.run_id IS NOT NULL"
    : "event.source_kind = 'connector' AND event.source_id = source.source_id";
  // A recorded connection owner takes precedence over every field on its
  // events. Seek each owned connection's time index before merging by run ID.
  // A run outside its connection's window already has enough distinct runs
  // ahead of it to stay outside the source's window, even after deduplication.
  // Older unbound events can only change the answer down to the last candidate
  // of a full owned window. Read time-ordered pages up to that cutoff before
  // testing ownership, so the planner cannot trade the time index for a sort.
  // Both scans keep timestamp ties before using the database's run ID order.
  return postgresQueryWithoutJit<CorrelationAggregateRow & { readonly source_id: string }>(
    `WITH RECURSIVE sources AS MATERIALIZED (
       SELECT source.id AS source_id
       FROM unnest($1::text[]) source(id)
       WHERE EXISTS (SELECT 1 FROM people WHERE subject_id = $2)
         AND EXISTS (
           SELECT 1 FROM spine_events event
           WHERE event.source_kind = 'connector' AND event.source_id = source.id
             AND event.run_id IS NOT NULL ${eventConnection}
         )
     ), owned_runs(source_id, connection_id, visited, id, last_at) AS (
       SELECT source.source_id, connection.connector_instance_id, ARRAY[]::text[], NULL::text, newest.occurred_at
       FROM sources source
       JOIN connector_instances connection ON connection.connector_id = source.source_id
         AND connection.owner_subject_id = $2 ${connectionScope}
       CROSS JOIN LATERAL (
         SELECT event.occurred_at FROM spine_events event
         WHERE event.connector_instance_id = connection.connector_instance_id AND event.run_id IS NOT NULL
         ORDER BY event.occurred_at DESC, event.event_seq DESC LIMIT 1
       ) newest
       UNION ALL
       SELECT owned.source_id, owned.connection_id, owned.visited || candidate.run_id,
              candidate.run_id, candidate.occurred_at
       FROM owned_runs owned
       CROSS JOIN LATERAL (
         SELECT tied.run_id, tied.occurred_at
         FROM (
           SELECT event.run_id, event.occurred_at FROM spine_events event
           WHERE event.connector_instance_id = owned.connection_id AND event.run_id IS NOT NULL
             -- Check source attribution inside the instance index; independent source
             -- conditions let the planner choose a full source scan and sort again.
             AND (CASE WHEN event.source_kind = 'connector' THEN event.source_id END) = owned.source_id
             AND event.run_id <> ALL(owned.visited) AND event.occurred_at <= owned.last_at
           ORDER BY event.occurred_at DESC FETCH FIRST 1 ROW WITH TIES
         ) tied
         ORDER BY tied.run_id ASC LIMIT 1
       ) candidate
       WHERE cardinality(owned.visited) < $3
     ), owned_window AS MATERIALIZED (
       SELECT source_id, id, last_at
       FROM (
         SELECT source_id, id, MAX(last_at) AS last_at,
                ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY MAX(last_at) DESC, id ASC) AS rank
         FROM owned_runs WHERE id IS NOT NULL
         GROUP BY source_id, id
       ) ranked
       WHERE rank <= $3
     ), owned_floor AS (
       SELECT source_id, MIN(last_at) AS last_at FROM owned_window
       GROUP BY source_id HAVING COUNT(*) = $3
     ), legacy_pages(source_id, floor_at, edge_at, first_page, visited, ids, times) AS (
       SELECT source.source_id, COALESCE(owned_floor.last_at, oldest.occurred_at), newest.occurred_at,
              true, ARRAY[]::text[], ARRAY[]::text[], ARRAY[]::text[]
       FROM sources source
       LEFT JOIN owned_floor USING (source_id)
       CROSS JOIN LATERAL (
         SELECT event.occurred_at FROM spine_events event
         WHERE ${legacyPageScope}
         ORDER BY event.occurred_at DESC LIMIT 1
       ) newest
       LEFT JOIN LATERAL (
         SELECT event.occurred_at FROM spine_events event
         WHERE ${legacyPageScope}
         ORDER BY event.occurred_at ASC LIMIT 1
       ) oldest ON owned_floor.last_at IS NULL
       UNION ALL
       SELECT source.source_id, source.floor_at, page.edge_at, false, source.visited || page.ids, page.ids, page.times
       FROM legacy_pages source
       CROSS JOIN LATERAL (
         WITH page AS MATERIALIZED (
           SELECT event.run_id, event.occurred_at, event.source_kind, event.source_id, event.connector_instance_id,
                  event.subject_id, event.grant_id, event.actor_type, event.actor_id
           FROM spine_events event
           WHERE ${legacyPageScope}
             AND event.occurred_at >= source.floor_at AND event.occurred_at <= source.edge_at
             AND (source.first_page OR event.occurred_at < source.edge_at)
           ORDER BY event.occurred_at DESC FETCH FIRST 128 ROWS WITH TIES
         ), visible AS (
           SELECT event.run_id, MAX(event.occurred_at) AS last_at
           FROM page event
           LEFT JOIN connector_instances connection ON connection.connector_instance_id = event.connector_instance_id
           WHERE event.source_kind = 'connector' AND event.source_id = source.source_id
             AND event.run_id IS NOT NULL AND event.run_id <> ALL(source.visited)
             -- An event may predate its connection row or carry a mismatched source ID.
             AND (connection.owner_subject_id IS NULL OR connection.connector_id <> source.source_id)
             AND ${spineOwnerPredicate("$2", "event", "connection.owner_subject_id")}
           GROUP BY event.run_id
           ORDER BY last_at DESC, event.run_id ASC LIMIT $3
         )
         SELECT (SELECT MIN(occurred_at) FROM page) AS edge_at,
                COALESCE(ARRAY_AGG(run_id ORDER BY last_at DESC, run_id ASC), ARRAY[]::text[]) AS ids,
                COALESCE(ARRAY_AGG(last_at ORDER BY last_at DESC, run_id ASC), ARRAY[]::text[]) AS times
         FROM visible
       ) page
       WHERE cardinality(source.visited) < $3 AND page.edge_at IS NOT NULL
         AND (source.first_page OR source.edge_at > source.floor_at)
     ), candidates AS (
       SELECT source_id, id, last_at FROM owned_window
       UNION ALL
       SELECT source_id, run.id, run.last_at
       FROM legacy_pages CROSS JOIN LATERAL unnest(ids, times) run(id, last_at)
     ), newest AS (
       SELECT source_id, id, last_at
       FROM (
         SELECT source_id, id, MAX(last_at) AS last_at,
                ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY MAX(last_at) DESC, id ASC) AS rank
         FROM candidates GROUP BY source_id, id
       ) ranked
       WHERE rank <= $3
     )
     SELECT newest.source_id, newest.id, totals.first_at, newest.last_at, totals.event_count
     FROM newest
     CROSS JOIN LATERAL (
       WITH ownership AS MATERIALIZED (
         SELECT event.connector_instance_id, event.subject_id, event.grant_id, event.actor_type, event.actor_id,
                MIN(event.occurred_at) AS first_at, COUNT(*) AS n
         FROM spine_events event
         WHERE event.source_kind = 'connector' AND event.source_id = newest.source_id
           AND event.run_id = newest.id ${eventConnection}
         GROUP BY event.connector_instance_id, event.subject_id, event.grant_id, event.actor_type, event.actor_id
       )
       SELECT MIN(event.first_at) AS first_at, SUM(event.n)::int AS event_count
       FROM ownership event WHERE ${spineOwnerPredicate("$2", "event")}
     ) totals
     ORDER BY newest.source_id ASC, newest.last_at DESC, newest.id ASC`,
    [[...ids], requirePersonScope(person).personId, limit, ...(connectionId ? [connectionId] : [])]
  );
}

async function loadCorrelationAggregates(
  column: CorrelationColumn,
  filters: SpineCorrelationFilters,
  limit: number
): Promise<CorrelationAggregateRow[]> {
  if (hasOnlyFirstPageRecentFilters(filters)) {
    return listRecentCorrelationAggregates(column, limit, filters.subjectId);
  }
  const connection = await connectionScanScope(column, filters);
  if (connection === "empty") {
    return [];
  }
  const after = parseSummaryCursor(filters.cursor);
  if (connection) {
    return recentCorrelationAggregates(column, limit, connection, undefined, after);
  }
  // A legacy connection without a recorded owner cannot use the
  // connection-index path above. Its first page can still seek from the
  // newest end with the usual per-event owner check.
  const discovery = column === "run_id" && !after ? discoverySourceRunPage(filters) : null;
  if (discovery) {
    return (await postgresNewestSourceRuns([discovery.connectorId], discovery.person, limit + 1, discovery.connectionId)).rows;
  }
  const query = buildCorrelationAggregateQuery(column, filters, limit);
  const result = await postgresQuery<CorrelationAggregateRow>(query.sql, query.params);
  return result.rows;
}

async function decorateCorrelationSummaries(kind: CorrelationKind, summaries: Summary[]): Promise<Summary[]> {
  let decorated = summaries;
  if (kind === "grant" && summaries.length > 0) {
    const ids = summaries
      .map((summary) => summary.grant_id || summary.id)
      .filter((value): value is string => Boolean(value));
    const packageByGrant = await postgresGrantPackageIdsForGrants(ids);
    if (packageByGrant.size > 0) {
      decorated = decorated.map((summary) => annotateGrantPackageId(summary, packageByGrant));
    }
  }

  if ((kind === "grant" || kind === "trace") && decorated.length > 0) {
    const clientIds = [
      ...new Set(decorated.map((summary) => summary.client_id).filter((value): value is string => Boolean(value))),
    ];
    const clientById = await postgresClientMetadataForClients(clientIds);
    if (clientById.size > 0) {
      decorated = decorated.map((summary) => annotateClientMetadata(summary, clientById));
    }
  }
  return decorated;
}

let runListHydrationHook: (() => Promise<void>) | null = null;

/** Test seam: runs between the run-id read and event hydration of a correlation list. */
export function __testOnlySetRunListHydrationHook(hook: (() => Promise<void>) | null): void {
  runListHydrationHook = hook;
}

export async function postgresListSpineCorrelations(
  kind: string,
  filters: SpineCorrelationFilters
): Promise<{ hasMore: boolean; nextCursor: string | null; summaries: Summary[] }> {
  const column = correlationColumn(kind);
  const key = correlationKind(kind);
  if (!(column && key)) {
    return { hasMore: false, nextCursor: null, summaries: [] };
  }
  const limit = Math.max(1, Math.min(Number(filters.limit) || 50, 500));

  // `status=in_progress` on runs: the id query keeps only leased runs without an end
  // event, so `has_more` and the cursor come from that query and the window is one
  // page plus a lookahead. Ids and events are separate reads, though, so a run can end
  // between them. Every row is therefore re-checked against its projected status
  // after hydration and a run that is no longer running is dropped. The page can then
  // be short; `has_more` and the cursor still describe the id window, so a caller
  // continues from the last run examined.
  //
  // Any other status is projected from the run's events, so it is filtered after
  // summarizing, inside a window of `limit * 4` runs. A window that ends before the
  // runs do reports `has_more` with a cursor at the last run it looked at, even
  // when it found no match, so a caller can always continue and is never told
  // "nothing more" about runs it did not examine.
  const exact = isExactInProgressRunList(column, filters);
  const wanted = wantedStatuses(filters);
  const scanLimit = exact ? limit : wanted ? limit * 4 : limit;
  const resultRows = await loadCorrelationAggregates(column, filters, scanLimit);
  const scannedRows = resultRows.slice(0, scanLimit);
  await runListHydrationHook?.();
  const eventsById = await fetchRowsForSummaries(
    key,
    column,
    scannedRows.map((row) => row.id),
    filters.subjectId
  );
  const scanned = await summarizeCorrelations(
    scannedRows.map((row) => ({ aggregate: row, id: row.id, rows: eventsById.get(row.id) || [] })),
    { subjectId: filters.subjectId },
    key === "run"
  );
  const matches = wanted ? scanned.filter((s) => wanted.includes(s.status)) : scanned;

  const windowEndedEarly = resultRows.length > scanLimit;
  const hasMore = matches.length > limit || windowEndedEarly;
  const page = matches.slice(0, limit);
  const cursorSource = matches.length > limit ? page.at(-1) : scanned.at(-1);
  return {
    hasMore,
    nextCursor: hasMore ? encodeSummaryCursor(cursorSource) : null,
    summaries: await decorateCorrelationSummaries(key, page),
  };
}

/**
 * Page-scoped connector run hydration.  This is deliberately not another
 * public correlation-list shape: the caller has already selected an exact
 * connector-summary identity page, and needs the same bounded run candidates
 * for each of those connector ids.  One partitioned aggregate replaces the
 * old one-list-query-per-connector pattern; `fetchRowsForSummaries` retains
 * the established head/tail/terminal event windows for every selected run.
 */
export async function postgresListRunSummariesByConnectorIds(
  connectorIds: readonly string[],
  person: PersonScope,
  status: string | null,
  options: { schemaFreshness?: boolean } = {}
): Promise<Map<string, Summary[]>> {
  const { personId: subjectId } = requirePersonScope(person);
  const ids = [...new Set(connectorIds.filter((id) => typeof id === "string" && id.length > 0))];
  const byConnector = new Map<string, Summary[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) {
    return byConnector;
  }
  // Schema inspects the four candidates of its former limit-one status
  // read. Unlike the longer list, it filters status after ranking.
  const schemaCandidates = options.schemaFreshness
    ? await postgresNewestSourceRuns(ids, person, 4)
    : null;
  // The longer list gets its 64-row page plus one lookahead candidate.
  const aggregates = schemaCandidates ?? await postgresQuery<CorrelationAggregateRow & { readonly source_id: string }>(
    `WITH candidate_runs AS (
       SELECT DISTINCT run_id
       FROM spine_events
       WHERE run_id IS NOT NULL AND source_kind = 'connector' AND source_id = ANY($1)
         AND ${spineOwnerPredicate("$5")}
     ), latest_terminal AS (
       SELECT DISTINCT ON (terminal.run_id) terminal.run_id, terminal.status
       FROM spine_events terminal
       INNER JOIN candidate_runs candidate ON candidate.run_id = terminal.run_id
       WHERE terminal.event_type = ANY($2::text[]) AND ${spineOwnerPredicate("$5", "terminal")}
       ORDER BY terminal.run_id, terminal.occurred_at DESC, terminal.event_seq DESC
     ), grouped AS (
       SELECT event.source_id, event.run_id AS id, MIN(event.occurred_at) AS first_at, MAX(event.occurred_at) AS last_at, COUNT(*)::int AS event_count
       FROM spine_events event
       LEFT JOIN latest_terminal terminal ON terminal.run_id = event.run_id
       WHERE event.run_id IS NOT NULL
         AND event.source_kind = 'connector'
         AND event.source_id = ANY($1)
         AND ${spineOwnerPredicate("$5", "event")}
         AND ($3::text IS NULL OR terminal.status = $3)
       GROUP BY event.source_id, event.run_id
     ), ranked AS (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY last_at DESC, id ASC) AS rn
       FROM grouped
     )
     SELECT source_id, id, first_at, last_at, event_count
     FROM ranked
     WHERE rn <= $4
     ORDER BY source_id ASC, last_at DESC, id ASC`,
    [ids, RUN_TERMINAL_EVENT_TYPE_LIST, status, 65, subjectId]
  );
  const eventsById = await fetchRowsForSummaries(
    "run",
    "run_id",
    aggregates.rows.map((row) => row.id),
    subjectId,
    options.schemaFreshness
  );
  const summaries = await summarizeCorrelations(
    aggregates.rows.map((row) => ({ aggregate: row, id: row.id, rows: eventsById.get(row.id) || [] })),
    { subjectId },
    true
  );
  for (const [index, summary] of summaries.entries()) {
    if (status === null || summary.status === status) {
      const bucket = byConnector.get(aggregates.rows[index]?.source_id ?? "");
      if (bucket && bucket.length < 64) {
        bucket.push(summary);
      }
    }
  }
  return byConnector;
}

interface SearchExactRow {
  readonly grant_id: string | null;
  readonly run_id: string | null;
  readonly trace_id: string | null;
}

interface ExactMatch {
  readonly id: string;
  readonly kind: CorrelationKind;
}

function exactSpineMatch(query: string, row: SearchExactRow | undefined): ExactMatch | null {
  if (row?.trace_id === query) {
    return { id: query, kind: "trace" };
  }
  if (row?.grant_id === query) {
    return { id: query, kind: "grant" };
  }
  if (row?.run_id === query) {
    return { id: query, kind: "run" };
  }
  return null;
}

async function searchSpineSummaries(kind: CorrelationKind, like: string, subjectId: string): Promise<Summary[]> {
  const column = COLUMN_BY_KIND[kind];
  const correlations = await postgresQuery<CorrelationAggregateRow>(
    `SELECT ${column} AS id, MIN(occurred_at) AS first_at, MAX(occurred_at) AS last_at, COUNT(*)::int AS event_count
     FROM spine_events
     WHERE ${column} ILIKE $1 AND ${spineOwnerPredicate("$2")}
     GROUP BY ${column}
     ORDER BY id ASC
     LIMIT 25`,
    [like, subjectId]
  );
  const eventsById = await fetchRowsForSummaries(
    kind,
    column,
    correlations.rows.map((row) => row.id),
    subjectId
  );
  return summarizeCorrelations(
    correlations.rows.map((row) => ({ aggregate: row, id: row.id, rows: eventsById.get(row.id) || [] })),
    { subjectId },
    kind === "run"
  );
}

export async function postgresSearchSpine(query: unknown, subjectId: string): Promise<{
  exact: ExactMatch | null;
  grants: Summary[];
  runs: Summary[];
  traces: Summary[];
}> {
  const q = String(query || "").trim();
  if (!q) {
    return { exact: null, grants: [], runs: [], traces: [] };
  }
  const exactResult = await postgresQuery<SearchExactRow>(
    `SELECT trace_id, grant_id, run_id
     FROM spine_events
     WHERE (trace_id = $1 OR grant_id = $1 OR run_id = $1) AND ${spineOwnerPredicate("$2")}
     LIMIT 1`,
    [q, subjectId]
  );
  const [exactRow] = exactResult.rows;
  const exact = exactSpineMatch(q, exactRow);

  const like = `%${q}%`;

  return {
    exact,
    grants: await searchSpineSummaries("grant", like, subjectId),
    runs: await searchSpineSummaries("run", like, subjectId),
    traces: await searchSpineSummaries("trace", like, subjectId),
  };
}
