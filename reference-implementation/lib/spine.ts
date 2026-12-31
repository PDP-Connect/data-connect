// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { deriveTokenAuditId, historyTokenNames } from "./access-token-id.ts";
import { randomBytes } from "node:crypto";
import { getDb } from "../server/db.ts";
import { withoutAppReadScope } from "../server/app-read-scope.ts";
import { type PersonScope, requirePersonScope, sqlitePersonConnectionFilter, systemScope } from "../server/person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
  isRunHistoryRelevantEventType,
  type RunHistorySpineEvent,
  writeSqliteRunHistoryForSpineEventOn,
} from "../server/stores/run-history-writer.ts";
import {
  type AppAccess,
  type AppAccessEventRow,
  type AppAccessGrantRow,
  type AppAccessInstanceRow,
  type AppAccessMemberRow,
  CLIENT_DOMAIN_VERIFICATIONS_SQL,
  projectAppAccess,
} from "./app-access.ts";
import {
  execNamedOn,
  getOne,
  iterateDynamicSqlAcknowledged,
  referenceQueries,
  decodeCursor as wrapperDecodeCursor,
  encodeCursor as wrapperEncodeCursor,
} from "./db.ts";
import {
  normalizeDeviceAuditFields,
  postgresEmitSpineEvent,
  postgresGetInstanceRunTerminalEventForMaintenance,
  postgresGetRunRecordOutcomes,
  postgresGetLatestRunEvent,
  postgresGetRunLifecycleConnections,
  postgresGetRunStartedEvent,
  postgresGetRunTerminalEvent,
  postgresListAppAccess,
  postgresListRunSummariesByConnectorIds,
  postgresListSpineCorrelations,
  type EndedRun,
  postgresOwnerFreshnessRuns,
  postgresListSpineEventsPage,
  postgresSearchSpine,
  type RunRecordOutcomesRow,
} from "./postgres-spine.ts";
import { findRunScope, type RunStreamScope } from "./run-scope.ts";
import { RUN_WAIT_EVENT_TYPES, type RunWaitEvent } from "./run-person-wait.ts";
import { findSavingResumeTry } from "./saving-resume-try.ts";
import { type RunLeaseScope, runLeaseScopePredicate, spineOwnerPredicate } from "./spine-owner.ts";
import { wantedStatuses } from "./wanted-statuses.ts";
import { runHistoryMissingUpTo } from "../server/stores/run-history-freshness-ready.ts";

/**
 * Narrow shape of the `better-sqlite3` database the spine module actually
 * exercises. We do not `import type Database from "better-sqlite3"` here so
 * this module stays typeable without depending on the native-addon types
 * being resolvable from the linter's sandbox; db.js supplies the real handle.
 */
interface SpinePreparedStatement {
  all: (...params: unknown[]) => unknown[];
  get: (...params: unknown[]) => unknown;
  run: (...params: unknown[]) => unknown;
}

interface BetterSqliteDatabase {
  prepare: (sql: string) => SpinePreparedStatement;
}

export const DEFAULT_SCENARIO_ID = "scn_reference_default";
const SPINE_VERSION = "reference.spine.v1";

export type SpineDatabase = BetterSqliteDatabase;

export async function listAppAccessSqlite(
  subjectId: string,
  now = new Date().toISOString(),
  db: SpineDatabase = getDb()
): Promise<AppAccess[]> {
  const grants = db
    .prepare(`SELECT g.grant_id, g.client_id, g.status, g.issued_at, g.expires_at,
    g.grant_json, g.storage_binding_json, g.trust_signal_json, c.metadata_json
    FROM grants g LEFT JOIN oauth_clients c ON c.client_id = g.client_id WHERE g.subject_id = ?`)
    .all(subjectId) as AppAccessGrantRow[];
  const events = db
    .prepare(`SELECT e.grant_id, e.connector_instance_id,
    MAX(CASE WHEN e.event_type = 'disclosure.served' THEN e.occurred_at END) AS last_read_at,
    MAX(CASE WHEN e.event_type = 'grant.revoked' THEN e.occurred_at END) AS revoked_at,
    SUM(CASE WHEN e.event_type = 'disclosure.served' AND e.occurred_at >= ? AND e.occurred_at <= ? THEN 1 ELSE 0 END) AS reads_last_7_days
    FROM spine_events e WHERE e.grant_id IN (SELECT grant_id FROM grants WHERE subject_id = ?)
    AND e.event_type IN ('disclosure.served', 'grant.revoked') GROUP BY e.grant_id, e.connector_instance_id`)
    .all(new Date(Date.parse(now) - 7 * 86_400_000).toISOString(), now, subjectId) as AppAccessEventRow[];
  const members = db
    .prepare(`SELECT m.grant_id, m.package_id, p.package_json, p.created_at FROM grant_package_members m
    JOIN grants g ON g.grant_id = m.grant_id
    JOIN grant_packages p ON p.package_id = m.package_id AND p.subject_id = g.subject_id AND p.client_id = g.client_id
    WHERE g.subject_id = ?`)
    .all(subjectId) as AppAccessMemberRow[];
  const instances = db
    .prepare(`SELECT client_id, handle, internal_id FROM pairwise_identity_handles
    WHERE subject_id = ? AND kind = 'instance'`)
    .all(subjectId) as AppAccessInstanceRow[];
  const connections = db
    .prepare("SELECT connector_id, connector_instance_id FROM connector_instances WHERE owner_subject_id = ?")
    .all(subjectId) as { connector_id: string; connector_instance_id: string }[];
  const recorded = new Set((db.prepare(CLIENT_DOMAIN_VERIFICATIONS_SQL).all() as { client_id: string }[]).map((row) => row.client_id));
  return projectAppAccess(grants, events, members, instances, now, connections, recorded);
}

export function listAppAccess(subjectId: string, now = new Date().toISOString()): AppAccess[] | Promise<AppAccess[]> {
  return isPostgresStorageBackend() ? postgresListAppAccess(subjectId, now) : listAppAccessSqlite(subjectId, now);
}

export type SpineCorrelationKey = "trace" | "grant" | "run";

type SourceKind = "connector" | "provider_native";

export interface SourceObject {
  readonly id: string;
  readonly kind: SourceKind;
}

export interface SpineTraceContext {
  readonly request_id: string;
  readonly scenario_id: string;
  readonly trace_id: string;
}

/**
 * Input shape accepted by `emitSpineEvent`. All fields are optional:
 * `normalizeSpineEventInput` fills in IDs and default actor/subject/object tags.
 * `data` is serialized into `data_json` for storage.
 */
export interface SpineEventInput {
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

/**
 * Persisted spine event record as written to `spine_events` and as returned by
 * `listSpineEvents` (with `data_json` re-hydrated into `data`).
 */
export interface SpineEventRecord {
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

interface NormalizedSpineEvent {
  readonly actor_id: string;
  readonly actor_type: string;
  readonly client_id: string | null;
  readonly connector_instance_id: string | null;
  readonly data_json: string;
  readonly event_id: string;
  readonly event_type: string | null;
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

interface SpineEventRow {
  readonly actor_id: string;
  readonly actor_type: string;
  readonly client_id: string | null;
  readonly data_json: string | null;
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

export interface SpineCorrelationFilters {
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
  /** One status, or several: a correlation with any of them is listed. */
  readonly status?: string | readonly string[] | null;
  readonly until?: string | null;
}

export interface SpineFailureSummary {
  readonly event_type: string;
  readonly reason: string | null;
}

export interface SpineClientMetadata {
  readonly client_id: string;
  readonly client_name: string | null;
  readonly registration_mode: string | null;
}

export interface SpineSummary {
  actor_id: string;
  actor_type: string;
  browser_surface_lease_id?: string;
  browser_surface_profile_key?: string;
  browser_surface_status?: string;
  browser_surface_wait_reason?: string;
  client?: SpineClientMetadata | null;
  client_id: string | null;
  connection_id?: string | null;
  connector_id: string | null;
  connector_instance_id?: string | null;
  event_count: number;
  failure: SpineFailureSummary | null;
  first_at: string;
  /** Which automatic try this run was, when the scheduler started it to resume a saving stop (`findSavingResumeTry`). */
  saving_resume_try?: number;
  /** The streams a run could write, when its records say (`findRunScope`). */
  run_scope?: readonly RunStreamScope[];
  grant_id: string | null;
  /**
   * Parent grant-package id when the grant's binding token carries
   * `package_id`. Populated by `listSpineCorrelations` for kind=`grant`
   * via a per-row tokens lookup. Surfaced on `_ref/grants` as an
   * optional field; pre-package-aware consumers ignore it.
   */
  grant_package_id?: string | null;
  id?: string;
  kinds: string[];
  last_at: string;
  needs_input: boolean;
  request_id: string | null;
  run_id: string | null;
  source: SourceObject | null;
  source_id: string | null;
  source_kind: SourceKind | null;
  status: string;
  trace_id: string | null;
}

export interface SpineCorrelationPage {
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly summaries: SpineSummary[];
}

export interface SpineSearchResult {
  readonly exact: { readonly kind: SpineCorrelationKey; readonly id: string } | null;
  readonly grants: SpineSummary[];
  readonly runs: SpineSummary[];
  readonly traces: SpineSummary[];
}

export function generateSpineId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function safeJsonParse(raw: string | null | undefined, fallback: unknown = null): unknown {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function createTraceContext({
  scenarioId = DEFAULT_SCENARIO_ID,
}: {
  scenarioId?: string;
} = {}): SpineTraceContext {
  return {
    request_id: generateSpineId("req"),
    scenario_id: scenarioId,
    trace_id: generateSpineId("trc"),
  };
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value ? value : fallback;
}

function asOptionalString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function asSourceKind(value: unknown): SourceKind | null {
  return value === "connector" || value === "provider_native" ? value : null;
}

function normalizeSourceObject(value: unknown): SourceObject | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const source = value as Record<string, unknown>;
  const kind = asSourceKind(source.kind);
  const id = asOptionalString(source.id);
  if (kind && id) {
    return { id, kind };
  }

  const legacyKind = asSourceKind(source.binding_kind);
  if (legacyKind === "connector") {
    // biome-ignore lint/suspicious/noShadow: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const id = asOptionalString(source.connector_id);
    return id ? { id, kind: "connector" } : null;
  }
  if (legacyKind === "provider_native") {
    // biome-ignore lint/suspicious/noShadow: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
    const id = asOptionalString(source.provider_id);
    return id ? { id, kind: "provider_native" } : null;
  }

  const connectorId = asOptionalString(source.connector_id);
  const providerId = asOptionalString(source.provider_id);
  if (connectorId && !providerId) {
    return { id: connectorId, kind: "connector" };
  }
  if (providerId && !connectorId) {
    return { id: providerId, kind: "provider_native" };
  }
  return null;
}

function deriveSourceFromEventInput(input: SpineEventInput, actorType: string, actorId: string): SourceObject | null {
  const explicitKind = asSourceKind(input.source_kind);
  const explicitId = asOptionalString(input.source_id);
  if (explicitKind && explicitId) {
    return { id: explicitId, kind: explicitKind };
  }

  const data =
    input.data && typeof input.data === "object" && !Array.isArray(input.data)
      ? (input.data as Record<string, unknown>)
      : null;
  const source = normalizeSourceObject(data?.source) ?? normalizeSourceObject(data?.source_binding);
  if (source) {
    return source;
  }

  const connectorId = asOptionalString(data?.connector_id);
  const providerId = asOptionalString(data?.provider_id);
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

/**
 * The connection an event's `data` payload attributes to, or `null` when it
 * names none. Mirrors `readEventConnectionId` in
 * connector-summary-read-model.ts exactly (same field precedence) — that
 * reader is what ultimately consumes this value once promoted to the
 * `spine_events.connector_instance_id` column, so the two must agree on
 * where connection identity lives in the payload. Most spine event types
 * (grants, tokens, interactions, traces) carry no connection attribution and
 * correctly return null here.
 */
function deriveConnectorInstanceIdFromEventInput(input: SpineEventInput): string | null {
  const data =
    input.data && typeof input.data === "object" && !Array.isArray(input.data)
      ? (input.data as Record<string, unknown>)
      : null;
  if (!data) {
    return null;
  }
  return asOptionalString(data.connector_instance_id) ?? asOptionalString(data.connection_id);
}

function serializeSpineEventData(inputData: unknown, source: SourceObject | null): string {
  const data =
    inputData && typeof inputData === "object" && !Array.isArray(inputData)
      ? { ...(inputData as Record<string, unknown>) }
      : {};
  if (source) {
    data.source = source;
  }
  return JSON.stringify(data);
}

function normalizeSpineEventInput(input: SpineEventInput): NormalizedSpineEvent {
  const occurredAt = asString(input.occurred_at, nowIso());
  const actorType = asString(input.actor_type, "system");
  const actorId = asString(input.actor_id, "pdpp_reference");
  const source = deriveSourceFromEventInput(input, actorType, actorId);
  const tokenId = asOptionalString(input.token_id);
  const objectId = asString(input.object_id, generateSpineId("obj"));
  const deviceAudit = normalizeDeviceAuditFields(input.object_type, objectId, input.data);
  return {
    actor_id: actorId,
    actor_type: actorType,
    client_id: asOptionalString(input.client_id),
    connector_instance_id: deriveConnectorInstanceIdFromEventInput(input),
    data_json: serializeSpineEventData(deviceAudit.data, source),
    event_id: asString(input.event_id, generateSpineId("evt")),
    event_type: asOptionalString(input.event_type),
    grant_id: asOptionalString(input.grant_id),
    interaction_id: asOptionalString(input.interaction_id),
    object_id: input.object_type === "token" ? deriveTokenAuditId(objectId) : deviceAudit.object_id,
    object_type: asString(input.object_type, "event"),
    occurred_at: occurredAt,
    recorded_at: nowIso(),
    request_id: asOptionalString(input.request_id),
    run_id: asOptionalString(input.run_id),
    scenario_id: asString(input.scenario_id, DEFAULT_SCENARIO_ID),
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    source_id: source?.id ?? null,
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    source_kind: source?.kind ?? null,
    status: asString(input.status, "succeeded"),
    stream_id: asOptionalString(input.stream_id),
    subject_id: asOptionalString(input.subject_id),
    subject_type: asOptionalString(input.subject_type),
    token_id: tokenId === null ? null : deriveTokenAuditId(tokenId),
    trace_id: asString(input.trace_id, generateSpineId("trc")),
    version: asString(input.version, SPINE_VERSION),
  };
}

/**
 * Emit a spine event synchronously. Declared `async` for backwards-compatible
 * return shape (callers already `await` it); internally the `better-sqlite3`
 * INSERT is synchronous, so the returned Promise resolves on the next tick
 * with no I/O wait. That means callers inside a `db.transaction(fn)` block
 * can either call this without `await` or use the synchronous insert path
 * directly — the DB write has already happened when the call returns.
 */
/**
 * Process-local boot-epoch singleton.
 *
 * Set once per process by `startServer` after `controller.booted` is
 * emitted (see docs/run-reconciliation-design-brief.md §3.4). Read by
 * `runConnector` and any other `run.started` emitter to stamp events.
 *
 * Stays unset until `setCurrentBootEpoch` is called — `emitSpineEvent`
 * will reject `run.started` emissions until then (see
 * `assertRunStartedIsStamped`).
 */
let currentBootEpoch: BootEpoch | null = null;

export interface BootEpoch {
  readonly boot_epoch: string;
  readonly controller_id: string;
  readonly seq: number;
}

export function setCurrentBootEpoch(epoch: BootEpoch): void {
  if (!epoch.boot_epoch || typeof epoch.boot_epoch !== "string") {
    throw new Error("setCurrentBootEpoch: boot_epoch must be a non-empty string");
  }
  if (typeof epoch.seq !== "number" || !Number.isFinite(epoch.seq) || epoch.seq < 1) {
    throw new Error("setCurrentBootEpoch: seq must be a positive integer");
  }
  if (!epoch.controller_id || typeof epoch.controller_id !== "string") {
    throw new Error("setCurrentBootEpoch: controller_id must be a non-empty string");
  }
  currentBootEpoch = { ...epoch };
}

export function getCurrentBootEpoch(): BootEpoch | null {
  return currentBootEpoch;
}

export function clearCurrentBootEpoch(): void {
  currentBootEpoch = null;
}

export interface SqliteSpineTransactionHooks {
  readonly afterEventInsert?: () => void;
  readonly afterRunHistoryWrite?: () => void;
}

/** Append one event and its run-history projection on a caller-owned handle. */
export function appendSqliteSpineEventInTransaction(
  input: SpineEventInput,
  db: SpineDatabase,
  hooks: SqliteSpineTransactionHooks = {}
): SpineEventRecord {
  assertRunEventHasConnectorInstanceId(input);
  assertRunStartedIsStamped(input);
  const event = normalizeSpineEventInput(input);
  execNamedOn(db, referenceQueries.spineInsertEvent, event);
  hooks.afterEventInsert?.();
  if (isRunHistoryRelevantEventType(event.event_type)) {
    writeSqliteRunHistoryForSpineEventOn(RUN_HISTORY_PROJECTION_SCOPE, toRunHistorySpineEvent(event, input.data), db);
    hooks.afterRunHistoryWrite?.();
  }
  return hydrateNormalizedEvent(event);
}

export function emitSpineEvent(
  input: SpineEventInput = {},
  dbHandle: SpineDatabase | null = null
): Promise<SpineEventRecord | null> {
  try {
    assertRunEventHasConnectorInstanceId(input);
    assertRunStartedIsStamped(input);
  } catch (e) {
    return Promise.reject(e);
  }

  if (!dbHandle && isPostgresStorageBackend()) {
    return withoutAppReadScope(() => postgresEmitSpineEvent(input));
  }

  return Promise.resolve(insertSqliteSpineEvent(input, dbHandle));
}

function insertSqliteSpineEvent(input: SpineEventInput, dbHandle: SpineDatabase | null): SpineEventRecord | null {
  const db = dbHandle ?? (getDb() as SpineDatabase | undefined);
  if (!db) {
    return null;
  }
  return appendSqliteSpineEventInTransaction(input, db);
}

/**
 * Write one SQLite spine event before returning to a caller-owned transaction.
 *
 * This is the explicit atomic-audit seam for stores already running inside a
 * synchronous better-sqlite3 transaction. Any validation or INSERT failure
 * throws before this function returns, so the caller's transaction rolls back.
 */
export function emitSqliteSpineEventSynchronously(
  input: SpineEventInput = {},
  dbHandle: SpineDatabase | null = null
): SpineEventRecord | null {
  assertRunEventHasConnectorInstanceId(input);
  assertRunStartedIsStamped(input);
  return insertSqliteSpineEvent(input, dbHandle);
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
    eventType: event.event_type ?? "",
    occurredAt: event.occurred_at,
    runId: event.run_id,
    status: event.status,
  };
}

/**
 * New run-timeline rows are connection-owned facts. A connector type, a
 * browser profile, and an adjacent timeline event are not an identity: each
 * can be ambiguous after a connection is reconfigured or duplicated. Keep
 * the nullable column for historical and sub-resource rows, but reject an
 * unbound run-creation event before either storage backend sees it.
 */
function assertRunEventHasConnectorInstanceId(input: SpineEventInput): void {
  if (input.event_type !== "run.started") {
    return;
  }
  const data =
    input.data && typeof input.data === "object" && !Array.isArray(input.data)
      ? (input.data as Record<string, unknown>)
      : null;
  const connectorInstanceId = data?.connector_instance_id;
  if (typeof connectorInstanceId !== "string" || connectorInstanceId.trim().length === 0) {
    throw new Error(
      "emitSpineEvent: new run.started events require data.connector_instance_id (non-empty immutable connector instance identity); do not infer it from connector_id, browser state, or event history."
    );
  }
  const connectionId = data?.connection_id;
  if (typeof connectionId === "string" && connectionId.length > 0 && connectionId !== connectorInstanceId) {
    throw new Error(
      "emitSpineEvent: run event data.connection_id must exactly match data.connector_instance_id when both are provided."
    );
  }
}

/**
 * Boot-epoch reconciliation invariant — spine-layer enforcement.
 *
 * Every `run.started` event MUST be stamped with the current boot's
 * `boot_epoch` (UUID) and `seq` (monotonic integer) in `data_json`.
 * The runtime controller (`startServer` in `reference-implementation/
 * server/index.js`) populates the singleton at boot; `runConnector`
 * reads it when emitting `run.started`. Anything that bypasses that
 * path — test fixtures, import scripts, future code paths — would
 * silently corrupt the orphan-recovery invariant by emitting events
 * that look prior-epoch forever and get re-abandoned every boot.
 *
 * Failing loudly here makes stamping a property of the spine schema
 * (enforced at every write), not a runtime convention.
 *
 * See docs/run-reconciliation-design-brief.md §3.3.
 *
 * `data` may be absent on legacy callers; the check is keyed off
 * `event_type` so non-run events are unaffected.
 */
function assertRunStartedIsStamped(input: SpineEventInput): void {
  if (input.event_type !== "run.started") {
    return;
  }
  const data = (input.data ?? {}) as Record<string, unknown>;
  const epoch = data.boot_epoch;
  // biome-ignore lint/style/useDestructuring: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  const seq = data.seq;
  if (typeof epoch !== "string" || epoch.length === 0) {
    throw new Error(
      "emitSpineEvent: run.started requires data.boot_epoch (string uuid); controller singleton not initialized? " +
        "See docs/run-reconciliation-design-brief.md §3.3."
    );
  }
  if (typeof seq !== "number" || !Number.isFinite(seq) || seq < 1) {
    throw new Error(
      "emitSpineEvent: run.started requires data.seq (positive integer); controller singleton not initialized? " +
        "See docs/run-reconciliation-design-brief.md §3.3."
    );
  }
}

function hydrateNormalizedEvent(event: NormalizedSpineEvent): SpineEventRecord {
  return {
    actor_id: event.actor_id,
    actor_type: event.actor_type,
    client_id: event.client_id,
    data: safeJsonParse(event.data_json, {}),
    event_id: event.event_id,
    event_type: event.event_type ?? "",
    grant_id: event.grant_id,
    interaction_id: event.interaction_id,
    object_id: event.object_id,
    object_type: event.object_type,
    occurred_at: event.occurred_at,
    recorded_at: event.recorded_at,
    request_id: event.request_id,
    run_id: event.run_id,
    scenario_id: event.scenario_id,
    source_id: event.source_id,
    source_kind: event.source_kind,
    status: event.status,
    stream_id: event.stream_id,
    subject_id: event.subject_id,
    subject_type: event.subject_type,
    token_id: event.token_id,
    trace_id: event.trace_id,
    version: event.version,
  };
}

function hydrateRows(rows: readonly SpineEventRow[]): SpineEventRecord[] {
  return rows.map((row) => ({
    actor_id: row.actor_id,
    actor_type: row.actor_type,
    client_id: row.client_id,
    data: safeJsonParse(row.data_json, {}),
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
  }));
}

/**
 * Spine event list, paginated. The triple `(kind, id)` selects which
 * correlation column is queried. The query filters to the person before
 * applying the page limit. `cursor` is opaque and comes from the previous page.
 *
 * The legacy `eventType` and bare-else (full-table) filters from the
 * pre-bounded `listSpineEvents` are intentionally not supported here:
 * neither had a non-test production caller, and both are unbounded
 * scans of the spine.

 */
export type SpineCorrelationKind = "trace" | "grant" | "run";

export interface SpineEventPageOptions {
  readonly subjectId: string;
  readonly cursor?: string | null;
  readonly limit: number;
  /** The last `limit` events, oldest first, and no cursor: what is going on now is at the end of a long run. */
  readonly newest?: boolean;
}

export interface SpineEventPage {
  readonly events: readonly SpineEventRecord[];
  readonly limit: number;
  readonly next_cursor: string | null;
  readonly truncated: boolean;
}

function decodeEventSeqFromCursor(cursor: string | null | undefined): number {
  // First page: `event_seq > 0` returns every row (event_seq is assigned
  // monotonically starting at 1). Cursors carry the last observed
  // event_seq so the next page picks up where we left off. The cursor is
  // opaque to clients and refers only to stable logical ordering — never
  // SQLite `rowid`.
  // Spec: openspec/changes/replace-spine-rowid-cursor-with-event-seq/specs/
  //       reference-implementation-architecture/spec.md
  if (!cursor) {
    return 0;
  }
  const decoded = wrapperDecodeCursor(cursor);
  return decoded.r;
}

/**
 * `getMany` returns rows as `Record<string, unknown>` because the
 * wrapper's generic only constrains "the shape has indexable string
 * keys." better-sqlite3 hands back plain objects whose keys are the
 * SELECTed columns; for `SELECT event_seq AS id, *` against
 * `spine_events`, those columns are exactly the `SpineEventRow` shape
 * plus an `id` (the event_seq projection used by the cursor builder).
 * The cast here is structural, not lossy.
 */
// The wrapper's `Page<R extends Record<string, unknown>>` generic can't
// know that this specific query selects the SpineEventRow shape; the
// SELECT is fixed in the .sql artifact. Reinterpret here at the
// boundary, cast through `unknown` to keep TS structurally honest.
type SpineEventRowProjection = readonly Record<string, unknown>[];
const asSpineEventRows = (rows: SpineEventRowProjection): SpineEventRow[] => rows as unknown as SpineEventRow[];

export function listSpineEventsPage(
  kind: SpineCorrelationKind,
  id: string,
  opts: SpineEventPageOptions
): SpineEventPage {
  if (isPostgresStorageBackend()) {
    return postgresListSpineEventsPage(kind, id, opts) as unknown as SpineEventPage;
  }

  const cursorEventSeq = decodeEventSeqFromCursor(opts.cursor ?? null);
  const scoped = [...iterateDynamicSqlAcknowledged<Record<string, unknown>>(
    `SELECT * FROM spine_events
      WHERE ${CORRELATION_COLUMN[kind]} = ? AND event_seq > ? AND ${spineOwnerPredicate("?")}
      ORDER BY event_seq ${opts.newest ? "DESC" : "ASC"} LIMIT ?`,
    [id, cursorEventSeq, opts.subjectId, opts.limit + 1]
  )];
  const rows = scoped.slice(0, opts.limit);
  if (opts.newest) rows.reverse();
  const tail = rows.at(-1);
  const truncated = scoped.length > opts.limit;
  return {
    events: hydrateRows(asSpineEventRows(rows)),
    limit: opts.limit,
    next_cursor: truncated && tail && !opts.newest ? wrapperEncodeCursor({ k: Number(tail.event_seq), r: Number(tail.event_seq), v: 1 }) : null,
    truncated,
  };
}

/** Read the run's requests without paging through unrelated timeline events. */
export async function readRunWaitEvents(runId: string, scope: PersonScope): Promise<RunWaitEvent[]> {
  const postgres = isPostgresStorageBackend();
  const eventTypes = RUN_WAIT_EVENT_TYPES.map(type => `'${type}'`).join(", ");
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
  type Row = Omit<RunWaitEvent, "data"> & { data_json: unknown };
  const params = [runId, requirePersonScope(scope).personId];
  const rows = postgres
    ? (await postgresQuery<Row>(sql, params)).rows
    : [...iterateDynamicSqlAcknowledged<Row>(sql, params)];
  return rows.map(({ data_json, ...event }) => ({ ...event, data: postgres ? data_json : safeJsonParse(String(data_json), {}) }));
}

/**
 * Window-independent terminal status for a run. One of `completed`,
 * `failed`, `cancelled`, `abandoned`, or `null` when the run has no
 * terminal event yet.
 */
export type RunTerminalStatus = "completed" | "failed" | "cancelled" | "abandoned";

interface RunLifecycleEventRow {
  readonly actor_id?: string | null;
  readonly data_json?: string | null;
  readonly event_type: string;
  readonly occurred_at?: string | null;
  readonly trace_id?: string | null;
}

const RUN_TERMINAL_EVENT_TYPE_TO_STATUS: Record<string, RunTerminalStatus> = {
  "run.abandoned": "abandoned",
  "run.browser_surface_failed": "failed",
  "run.cancelled": "cancelled",
  "run.completed": "completed",
  "run.failed": "failed",
};

/**
 * Bounded single-event projection of a run lifecycle milestone
 * (`run.started` or the most-recent terminal event). `data` is the
 * event's parsed `data_json` payload (`null` when absent or malformed);
 * `actor_id` carries the connector id the runtime stamped on the event.
 * Consumed by the `GET /_ref/runs/:runId` run-handle status route.
 */
export interface RunLifecycleEventSummary {
  readonly actor_id: string | null;
  readonly data: Record<string, unknown> | null;
  readonly event_type: string;
  readonly occurred_at: string | null;
  readonly trace_id: string | null;
}

function summarizeRunLifecycleRow(row: RunLifecycleEventRow | null | undefined): RunLifecycleEventSummary | null {
  if (!row || typeof row.event_type !== "string") {
    return null;
  }
  let data: Record<string, unknown> | null = null;
  if (typeof row.data_json === "string" && row.data_json) {
    try {
      const parsed: unknown = JSON.parse(row.data_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed payloads read as "no data", never as a thrown 500.
    }
  }
  return {
    actor_id: typeof row.actor_id === "string" && row.actor_id ? row.actor_id : null,
    data,
    event_type: row.event_type,
    occurred_at: typeof row.occurred_at === "string" && row.occurred_at ? row.occurred_at : null,
    trace_id: typeof row.trace_id === "string" && row.trace_id ? row.trace_id : null,
  };
}

/**
 * A run-keyed read for one person. `run_id` alone is not a unique identity, so
 * the read is also narrowed to the connection the caller resolved (`null` only
 * when no lifecycle event names one); the person filter is applied in the same
 * statement, so another person's run is never found.
 */
function personScopedRunSql(sql: string, runIdColumn: "e.run_id" | "run_id", eventTable: "e" | "spine_events"): string {
  const marker = `WHERE ${runIdColumn} = ?`;
  if (!sql.includes(marker)) {
    throw new Error("a run query lost its run id filter, so the person filter cannot be applied");
  }
  return sql.replace(marker, `${marker} AND ${spineOwnerPredicate("?", eventTable)}`);
}

function scopedRunEvent(
  query: typeof referenceQueries.spineGetRunTerminalEvent,
  runId: string,
  subjectId: string,
  connectionId: string | null,
  connectionBindCount: number,
  eventTable: "e" | "spine_events"
): RunLifecycleEventRow | null {
  const sql = personScopedRunSql(query.sql, eventTable === "e" ? "e.run_id" : "run_id", eventTable);
  const binds = [runId, subjectId, ...Array.from({ length: connectionBindCount }, () => connectionId)];
  return [...iterateDynamicSqlAcknowledged<RunLifecycleEventRow>(sql, binds)][0] ?? null;
}

async function fetchRunTerminalEventRow(
  runId: string,
  subjectId: string,
  connectionId: string | null = null
): Promise<RunLifecycleEventRow | null> {
  if (!runId) {
    return null;
  }
  return isPostgresStorageBackend()
    ? await postgresGetRunTerminalEvent(runId, subjectId, connectionId)
    : scopedRunEvent(referenceQueries.spineGetRunTerminalEvent, runId, subjectId, connectionId, 3, "e");
}

/**
 * Resolve a run's terminal status from its most-recent terminal spine
 * event, independent of any paginated timeline window. Uses the bounded
 * `ORDER BY event_seq DESC LIMIT 1` terminal-event query
 * (`queries/spine/get-run-terminal-event.sql` for SQLite,
 * `postgresGetRunTerminalEvent` for Postgres) — it never scans the run's
 * full event list and never depends on `limit`/`cursor`. Returns `null`
 * when the run has no terminal event (still active / in progress).
 */
export async function getRunTerminalStatus(runId: string, subjectId: string): Promise<RunTerminalStatus | null> {
  const row = await fetchRunTerminalEventRow(runId, subjectId);
  if (!row) {
    return null;
  }
  return RUN_TERMINAL_EVENT_TYPE_TO_STATUS[row.event_type] ?? null;
}

/** Instance-wide status for the controller to settle a run it dispatched. */
export async function getInstanceRunTerminalStatusForMaintenance(runId: string): Promise<RunTerminalStatus | null> {
  const row = isPostgresStorageBackend()
    ? await postgresGetInstanceRunTerminalEventForMaintenance(runId)
    : getOne<RunLifecycleEventRow>(referenceQueries.spineGetRunTerminalEvent, [runId, null, null, null]);
  return row ? RUN_TERMINAL_EVENT_TYPE_TO_STATUS[row.event_type] ?? null : null;
}

/**
 * Full bounded projection of a run's most-recent terminal event
 * (status + occurred_at + connector/trace identity + parsed payload).
 * Same `LIMIT 1` read as `getRunTerminalStatus`; returns `null` when
 * the run has no terminal event yet.
 */
export async function getRunTerminalEvent(
  runId: string,
  subjectId: string,
  connectionId: string | null = null
): Promise<(RunLifecycleEventSummary & { readonly status: RunTerminalStatus }) | null> {
  const summary = summarizeRunLifecycleRow(await fetchRunTerminalEventRow(runId, subjectId, connectionId));
  if (!summary) {
    return null;
  }
  const status = RUN_TERMINAL_EVENT_TYPE_TO_STATUS[summary.event_type];
  if (!status) {
    return null;
  }
  return { ...summary, status };
}

/**
 * Bounded projection of a run's `run.started` event
 * (`queries/spine/get-run-started-event.sql` for SQLite,
 * `postgresGetRunStartedEvent` for Postgres; `ORDER BY event_seq ASC
 * LIMIT 1`). Returns `null` when the run never reached the runtime's
 * start emit — e.g. a launch failure before the connector child spawned.
 */
export async function getRunStartedEvent(
  runId: string,
  subjectId: string,
  connectionId: string | null = null
): Promise<RunLifecycleEventSummary | null> {
  if (!runId) {
    return null;
  }
  let row: RunLifecycleEventRow | null | undefined;
  if (isPostgresStorageBackend()) {
    row = (await postgresGetRunStartedEvent(runId, subjectId, connectionId)) as RunLifecycleEventRow | null;
  } else {
    row = scopedRunEvent(referenceQueries.spineGetRunStartedEvent, runId, subjectId, connectionId, 2, "spine_events");
  }
  return summarizeRunLifecycleRow(row);
}

// The connection an event belongs to: its column, else the same id in its data
// (older rows have a NULL column). Mirrors `runEventOwnerSql` in postgres-spine.ts.
const SQLITE_RUN_EVENT_OWNER_SQL =
  "COALESCE(connector_instance_id, json_extract(data_json, '$.connector_instance_id'), json_extract(data_json, '$.connection_id'))";
// The person filter reads the same connection id; an event that names none is
// visible, as a row with no owner on record is in `sqlitePersonConnectionFilter`.
const SQLITE_RUN_EVENT_PERSON_COLUMN = `COALESCE(${SQLITE_RUN_EVENT_OWNER_SQL}, '')`;

/**
 * The newest event of any type for a run, read for one connection (`null` for
 * a read of the run id alone) and only among the connections `scope`'s person
 * may see. Both filters are part of the query, so another connection's newer
 * events under the same run id cannot hide this one, and another person's run
 * is not found.
 */
export async function getLatestRunEvent(
  runId: string,
  connectionId: string | null,
  scope: PersonScope
): Promise<RunLifecycleEventSummary | null> {
  if (!runId) {
    return null;
  }
  if (isPostgresStorageBackend()) {
    return summarizeRunLifecycleRow(
      (await postgresGetLatestRunEvent(runId, connectionId, scope)) as RunLifecycleEventRow | null | undefined
    );
  }
  const person = sqlitePersonConnectionFilter(scope, SQLITE_RUN_EVENT_PERSON_COLUMN);
  // REVIEWED-DYNAMIC: the person filter is built by `sqlitePersonConnectionFilter`; a static query file cannot
  // carry it, and the person-scope ratchet counts a file that does not name a person. Bounded by LIMIT 1.
  for (const row of iterateDynamicSqlAcknowledged<RunLifecycleEventRow>(
    `SELECT event_type, status, data_json, occurred_at, trace_id, actor_id
     FROM spine_events
     WHERE run_id = ?
       AND (? IS NULL OR ${SQLITE_RUN_EVENT_OWNER_SQL} = ?)
       AND ${person.sql}
     ORDER BY event_seq DESC
     LIMIT 1`,
    [runId, connectionId, connectionId, ...person.binds]
  )) {
    return summarizeRunLifecycleRow(row);
  }
  return null;
}

/**
 * The distinct connections that have a lifecycle event (`run.started` or a
 * terminal event) for `runId`, among the connections `scope`'s person may see.
 * `run_id` alone is not a unique identity: more than one connection here means
 * the bare id is ambiguous, and a caller must not pick one. Empty when no
 * lifecycle event names a connection.
 */
export async function listRunLifecycleConnectionIds(runId: string, scope: PersonScope): Promise<string[]> {
  if (!runId) {
    return [];
  }
  if (isPostgresStorageBackend()) {
    return await postgresGetRunLifecycleConnections(runId, scope);
  }
  const person = sqlitePersonConnectionFilter(scope, SQLITE_RUN_EVENT_PERSON_COLUMN);
  // REVIEWED-DYNAMIC: see `getLatestRunEvent`. One run id's lifecycle events are few; the result is one row.
  for (const row of iterateDynamicSqlAcknowledged<{ connection_ids_json: string | null }>(
    `SELECT json_group_array(DISTINCT owner_id) AS connection_ids_json
     FROM (
       SELECT ${SQLITE_RUN_EVENT_OWNER_SQL} AS owner_id
       FROM spine_events
       WHERE run_id = ?
         AND event_type IN ('run.started', 'run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled', 'run.abandoned')
         AND ${person.sql}
     )
     WHERE owner_id IS NOT NULL`,
    [runId, ...person.binds]
  )) {
    return row.connection_ids_json ? (JSON.parse(row.connection_ids_json) as string[]) : [];
  }
  return [];
}

/**
 * Whole-run record outcomes the connector reported through spine events,
 * summed over ALL of the run's events (never a timeline page), for one run of
 * one connection (`RunKey`).
 *
 * `rejected_in_batches` is the sum of `records_permanently_rejected` over the
 * run's `run.batch_ingested` events, or `null` when some batch event carries
 * no such count (events from before the field existed): that sum would be a
 * guess, so it is absent rather than a smaller number. A batch event that
 * names no connection cannot be proven this run's, so it counts as unreported
 * too. `unaccounted_by_stream`
 * merges `run.stream_evidence_declared` `outcomes.unaccounted` per stream and
 * lists only streams with a positive count.
 */
export interface RunRecordOutcomes {
  readonly rejected_in_batches: number | null;
  readonly unaccounted_by_stream: Readonly<Record<string, number>>;
}

/**
 * A run's identity: its id AND the connection that owns it. `run_id` alone is
 * not unique across connections (see `connectionIdFromEventData`), so any read
 * keyed by a run takes this pair, never the bare id.
 */
export interface RunKey {
  readonly connectionId: string;
  readonly runId: string;
}

export async function getRunRecordOutcomes({ connectionId, runId }: RunKey, subjectId: string): Promise<RunRecordOutcomes> {
  const query = referenceQueries.spineGetRunRecordOutcomes;
  let row: RunRecordOutcomesRow | null | undefined;
  if (isPostgresStorageBackend()) {
    row = await postgresGetRunRecordOutcomes(runId, subjectId, connectionId);
  } else {
    const sql = personScopedRunSql(query.sql, "run_id", "spine_events");
    [row] = iterateDynamicSqlAcknowledged<RunRecordOutcomesRow>(sql, [runId, subjectId, connectionId, connectionId, connectionId]);
  }
  const unaccounted = row?.unaccounted_json ? (JSON.parse(row.unaccounted_json) as Record<string, number>) : {};
  return {
    rejected_in_batches: Number(row?.unreported_batches ?? 0) > 0 ? null : Number(row?.rejected_in_batches ?? 0),
    unaccounted_by_stream: unaccounted,
  };
}

/**
 * Summary cap. Internal callers (`listSpineCorrelations`, `searchSpine`)
 * fetch up to this many events per correlation row to compute summaries.
 * The number is generous enough to fit every current real-world run
 * (largest observed: 2,542 events) and bounded enough to prevent the
 * archived V8-scavenger pathology from re-emerging via a per-row scan.
 *
 * If a correlation's true event count exceeds this cap, summaries
 * computed from the truncated sample may miss connector_id, terminal
 * failure label, or interaction state that lives beyond the window.
 * The SQL aggregate's `event_count` remains accurate; only the
 * derived-from-events fields can degrade. A future change should
 * replace per-row hydration with two bounded queries (first events +
 * last events) feeding a refactored `summarizeEventsBounded`. Tracked
 * in `bound-spine-and-record-read-paths/tasks.md` § Deferred follow-up.
 */
const SUMMARY_EVENT_CAP = 5000;

// Portable null-last total order, ascending: rows with a null event_seq
// always sort after every row with a non-null event_seq. This does NOT rely
// on SQLite's default NULL ordering (NULL sorts first on ASC by default) —
// the `(event_seq IS NULL)` expression pins the same null-last behavior
// SQLite and Postgres share here (see EVENT_ROW_ORDER_ASC in
// lib/postgres-spine.js, which both databases must encode identically).
// event_id is the final tie-break: always present and unique, so it fully
// determines order whenever event_seq is null or (in principle) duplicated.
const EVENT_ROW_ORDER_ASC = "(event_seq IS NULL), event_seq ASC, event_id ASC";

/**
 * Fetches the first-`SUMMARY_EVENT_CAP` event window for every id in one
 * query instead of one query per id. Mirrors the Postgres
 * `fetchRowsForSummaries` batching (`lib/postgres-spine.js`) — a
 * `ROW_NUMBER() OVER (PARTITION BY ...)` keeps the same per-id LIMIT
 * semantics a per-row `LIMIT ?` query would have.
 *
 */
const INSTANCE_MAINTENANCE = Symbol("instance spine maintenance");

function loadEventsForSummaries(
  kind: SpineCorrelationKind,
  ids: readonly string[],
  subjectId: string | typeof INSTANCE_MAINTENANCE
): Map<string, SpineEventRecord[]> {
  const byId = new Map<string, SpineEventRecord[]>();
  if (ids.length === 0) {
    return byId;
  }
  const column = CORRELATION_COLUMN[kind];
  const placeholders = ids.map(() => "?").join(", ");
  const ownerFilter = subjectId === INSTANCE_MAINTENANCE ? "" : `AND ${spineOwnerPredicate("?")}`;
  const ownerBind = subjectId === INSTANCE_MAINTENANCE ? [] : [subjectId];
  // REVIEWED-DYNAMIC: IN-list cardinality is page-bounded by the caller
  // (aggregate rows already capped at `sqlLimit`, itself a small multiple
  // of clampLimit's ≤500 ceiling); `column` is drawn from the fixed
  // CORRELATION_COLUMN map, never caller input.
  //
  // The window function's ORDER BY only decides which rows have rn <= N
  // (partition membership) — it makes no promise about the order rows come
  // back in. summarizeEvents relies on array order (first/last event,
  // reverse scans for status), so the outer SELECT needs its own explicit
  // ORDER BY the same way the old per-row `ORDER BY event_seq ASC` query did.
  const rows = [
    ...iterateDynamicSqlAcknowledged<Record<string, unknown>>(
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY ${column} ORDER BY ${EVENT_ROW_ORDER_ASC}) AS rn
         FROM spine_events
         WHERE ${column} IN (${placeholders}) ${ownerFilter}
       ) ranked
       WHERE rn <= ?
       ORDER BY ${column}, ${EVENT_ROW_ORDER_ASC}`,
      [...ids, ...ownerBind, SUMMARY_EVENT_CAP]
    ),
  ];
  const grouped = new Map<string, Record<string, unknown>[]>();
  for (const id of ids) {
    grouped.set(id, []);
  }
  for (const row of rows) {
    const id = row[column] as string;
    grouped.get(id)?.push(row);
  }
  for (const [id, idRows] of grouped) {
    byId.set(id, hydrateRows(asSpineEventRows(idRows)));
  }
  return byId;
}

/** Instance-wide event windows for the run-history backfill worker. */
export function loadRunEventsForBackfill(runIds: readonly string[]): Map<string, SpineEventRecord[]> {
  return loadEventsForSummaries("run", runIds, INSTANCE_MAINTENANCE);
}

/** Fold terminal evidence already selected by the run-history backfill worker. */
export function summarizeRunForBackfill(
  events: readonly SpineEventRecord[],
  connectorInstanceId: string | null
): SpineSummary | null {
  return summarizeEvents(events, { connectorInstanceId }, true);
}

/**
 * Aggregate spine events into per-correlation summaries.
 *
 * Reference-only helper used by the `_ref` list surfaces.
 */
function connectorIdFromEvent(ev: SpineEventRecord): string | null {
  if (ev.source_kind === "connector" && ev.source_id) {
    return ev.source_id;
  }
  if (ev.actor_type === "runtime" && ev.actor_id) {
    return ev.actor_id;
  }
  const d = (ev.data && typeof ev.data === "object" ? ev.data : {}) as Record<string, unknown>;
  if (typeof d.connector_id === "string") {
    return d.connector_id;
  }
  const sourceBinding = d.source_binding;
  if (sourceBinding && typeof sourceBinding === "object") {
    const id = (sourceBinding as Record<string, unknown>).connector_id;
    if (typeof id === "string") {
      return id;
    }
  }
  // biome-ignore lint/style/useDestructuring: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  const source = d.source;
  if (source && typeof source === "object") {
    const normalized = normalizeSourceObject(source);
    if (normalized?.kind === "connector") {
      return normalized.id;
    }
  }
  return null;
}

function sourceFromEvent(ev: SpineEventRecord): SourceObject | null {
  const sourceKind = asSourceKind(ev.source_kind);
  if (sourceKind && ev.source_id) {
    return { id: ev.source_id, kind: sourceKind };
  }
  const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : {};
  const source = normalizeSourceObject(data.source) ?? normalizeSourceObject(data.source_binding);
  if (source) {
    return source;
  }
  if (typeof data.connector_id === "string") {
    return { id: data.connector_id, kind: "connector" };
  }
  if (typeof data.provider_id === "string") {
    return { id: data.provider_id, kind: "provider_native" };
  }
  if (ev.actor_type === "runtime" && ev.actor_id) {
    return { id: ev.actor_id, kind: "connector" };
  }
  return null;
}

function pickFirstNonNull<T extends keyof SpineEventRecord>(
  events: readonly SpineEventRecord[],
  key: T
): SpineEventRecord[T] | null {
  for (const ev of events) {
    const value = ev[key];
    if (value !== null && value !== undefined) {
      return value;
    }
  }
  return null;
}
// RUN_TERMINAL_EVENT_TYPES — the canonical set of terminal events for a
// run lifecycle. `run.browser_surface_failed` is a terminal pre-launch
// failure: the connector never receives a browser surface, so no later
// `run.failed` event will arrive from connector execution. All run-status
// projection code must read from this set; never hardcode subset checks like
// `["completed", "failed"]` elsewhere.
const RUN_TERMINAL_EVENT_TYPES = new Set([
  "run.completed",
  "run.failed",
  "run.browser_surface_failed",
  "run.cancelled",
  "run.abandoned",
]);

// Walk events newest-first and pick the most recent status that satisfies
// `accept`. Returns `null` when no event matches.
function findLatestStatus(
  events: readonly SpineEventRecord[],
  accept: (event: SpineEventRecord) => boolean
): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!(ev && accept(ev))) {
      continue;
    }
    const s = ev.status;
    if (s && s !== "unknown") {
      return s;
    }
  }
  return null;
}

// Run-correlation summaries must reflect the run's lifecycle status
// (`run.completed` / `run.failed`), NOT the status of incidental sub-resource
// events that happen to share the run_id (e.g. `run.stream_session_resolved`,
// which carries `status: "completed"` when an *operator-side* stream cleanly
// closes — independent of whether the connector run itself succeeded).
// Without this filter, a run that emits both `run.failed` AND a
// `run.stream_session_resolved` (status="completed") would surface as
// "completed" in the dashboard, which is dishonest about the real outcome.
//
// Note: this is a targeted patch over a deeper design tension — the spine
// event model conflates run-lifecycle status with sub-resource status under
// a single `status` column. The deeper fix is for the spec to distinguish
// run-terminal events from sub-resource events explicitly. Tracked in
// `openspec/changes/refine-spine-status-semantics-for-mixed-correlations/`.
//
// A started run with no terminal event is only live if the controller still
// has an active lease for its run_id. Without that lease, it is an orphaned
// started run and must not keep the dashboard auto-polling indefinitely.
function hasActiveRunLease(runId: string | null, scope: RunLeaseScope): boolean {
  if (!runId) {
    return false;
  }
  const db = getDb() as SpineDatabase | undefined;
  if (!db) {
    return false;
  }
  const { predicate, value } = runLeaseScopePredicate(scope, "?");
  for (const row of iterateDynamicSqlAcknowledged<{ readonly active?: number }>(
    `SELECT 1 AS active FROM controller_active_runs AS lease WHERE run_id = ? AND ${predicate} LIMIT 1`,
    [runId, value]
  )) {
    return Boolean(row);
  }
  return false;
}

function pickSummaryStatus(events: readonly SpineEventRecord[], scope: RunLeaseScope): string {
  const terminalStatus = findLatestStatus(events, (ev) => RUN_TERMINAL_EVENT_TYPES.has(ev.event_type));
  if (terminalStatus) {
    return terminalStatus;
  }

  // One rule for "running now": no terminal event and a lease. The status=in_progress
  // list query uses the same rule. Without a lease nothing is running the run, so a run
  // that started, or whose last event still says in progress, is an orphan.
  const runId = pickFirstNonNull(events, "run_id") as string | null;
  if (hasActiveRunLease(runId, scope)) {
    return "in_progress";
  }
  const latest = findLatestStatus(events, () => true);
  if (events.some((ev) => ev.event_type === "run.started") || (runId && latest === "in_progress")) {
    return "failed";
  }

  return latest ?? "unknown";
}

function findFirstConnectorId(events: readonly SpineEventRecord[]): string | null {
  for (const ev of events) {
    const c = connectorIdFromEvent(ev);
    if (c) {
      return c;
    }
  }
  return null;
}

function findFirstSource(events: readonly SpineEventRecord[]): SourceObject | null {
  for (const ev of events) {
    const s = sourceFromEvent(ev);
    if (s) {
      return s;
    }
  }
  return null;
}

function findLatestBrowserSurfaceProjection(events: readonly SpineEventRecord[]): Record<string, unknown> | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event?.event_type?.startsWith("run.browser_surface_")) {
      continue;
    }
    const data = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : null;
    const projection = data?.browser_surface;
    if (projection && typeof projection === "object" && !Array.isArray(projection)) {
      return projection as Record<string, unknown>;
    }
  }
  return null;
}

const BROWSER_SURFACE_PROJECTION_KEYS = [
  "browser_surface_status",
  "browser_surface_wait_reason",
  "browser_surface_lease_id",
  "browser_surface_profile_key",
] as const;

function pickBrowserSurfaceFields(projection: Record<string, unknown> | null): Record<string, string> {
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

function connectionIdFromBrowserSurfaceProfileKey(projection: Record<string, unknown> | null): string | null {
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
// before folding it with the unmodified summarizeEvents — run_id alone is
// not a unique identity (see openspec/changes/
// run-history-backfill-list-cutover), so a window fetched by run_id can
// contain more than one connection's events.
export function connectionIdFromEventData(event: SpineEventRecord): string | null {
  const data = event.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : null;
  if (!data) {
    return null;
  }
  const record = data as Record<string, unknown>;
  if (typeof record.connection_id === "string" && record.connection_id.length > 0) {
    return record.connection_id;
  }
  if (typeof record.connector_instance_id === "string" && record.connector_instance_id.length > 0) {
    return record.connector_instance_id;
  }
  return null;
}

function findFirstConnectionId(events: readonly SpineEventRecord[]): string | null {
  for (const event of events) {
    const connectionId = connectionIdFromEventData(event);
    if (connectionId) {
      return connectionId;
    }
  }
  return null;
}

// Exported for the run-history backfill stage
// (server/stores/run-history-backfill-stage.ts,
// terminal-read-architecture-fable-0730.md §9/R9.2), which reuses this fold
// UNCHANGED rather than re-deriving run status from spine events itself.
function summarizeEvents(
  events: readonly SpineEventRecord[],
  scope: RunLeaseScope,
  runCorrelation = false
): SpineSummary | null {
  if (events.length === 0) {
    return null;
  }
  // biome-ignore lint/style/useDestructuring: Preserves established ordered async behavior, boundary contract, or dynamic test-harness type where a mechanical rewrite would change semantics.
  const first = events[0];
  const last = events.at(-1);
  if (!(first && last)) {
    return null;
  }
  const kinds = Array.from(new Set(events.map((e) => e.event_type))).slice(0, 16);
  const status = pickSummaryStatus(events, scope);
  // A rejected request is still a failure when viewing its own trace, but
  // once joined to a run it is attempt evidence, not that run's failure.
  const terminalFailure = events.find(
    (e) => (!runCorrelation || e.event_type !== "mutation.rejected") &&
      (e.status === "failed" || e.status === "rejected")
  );
  const inferredOrphanFailure =
    !terminalFailure && status === "failed" && events.some((e) => e.event_type === "run.started")
      ? { event_type: "run.started", reason: "orphaned_started_run" }
      : null;
  const source = findFirstSource(events);
  const browserSurface = findLatestBrowserSurfaceProjection(events);
  const connectionId = findFirstConnectionId(events) ?? connectionIdFromBrowserSurfaceProfileKey(browserSurface);
  const savingResumeTry = findSavingResumeTry(events);
  const runScope = findRunScope(events);

  return {
    client_id: pickFirstNonNull(events, "client_id") as string | null,
    connector_id: findFirstConnectorId(events),
    event_count: events.length,
    first_at: first.occurred_at,
    grant_id: pickFirstNonNull(events, "grant_id") as string | null,
    kinds,
    last_at: last.occurred_at,
    needs_input: hasPendingRunInteraction(events, status),
    request_id: pickFirstNonNull(events, "request_id") as string | null,
    run_id: pickFirstNonNull(events, "run_id") as string | null,
    source,
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    source_id: source?.id ?? null,
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    source_kind: source?.kind ?? null,
    status,
    trace_id: pickFirstNonNull(events, "trace_id") as string | null,
    ...(connectionId ? { connection_id: connectionId, connector_instance_id: connectionId } : {}),
    actor_id: first.actor_id,
    actor_type: first.actor_type,
    ...pickBrowserSurfaceFields(browserSurface),
    ...(savingResumeTry === undefined ? {} : { saving_resume_try: savingResumeTry }),
    ...(runScope && { run_scope: runScope }),
    failure: terminalFailure
      ? {
          event_type: terminalFailure.event_type,
          reason: readFailureReason(terminalFailure.data),
        }
      : inferredOrphanFailure,
  };
}

function hasPendingRunInteraction(events: readonly SpineEventRecord[], status: string): boolean {
  if (["succeeded", "failed", "cancelled", "rejected"].includes(status)) {
    return false;
  }

  const completed = new Set(
    events
      .filter((event) => event.event_type === "run.interaction_completed")
      .map((event) => event.interaction_id)
      .filter((value): value is string => typeof value === "string" && value.length > 0)
  );

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.event_type !== "run.interaction_required") {
      continue;
    }
    if (typeof event.interaction_id !== "string" || event.interaction_id.length === 0) {
      continue;
    }
    return !completed.has(event.interaction_id);
  }

  return false;
}

function readFailureReason(data: unknown): string | null {
  if (!data || typeof data !== "object") {
    return null;
  }
  const d = data as Record<string, unknown>;
  if (typeof d.reason === "string") {
    return d.reason;
  }
  if (typeof d.failure_reason === "string") {
    return d.failure_reason;
  }
  return null;
}

function decodeCursor(cursor: string | null | undefined): string | null {
  return cursor || null;
}

function applyFilters(summary: SpineSummary, filters: SpineCorrelationFilters): boolean {
  const statuses = wantedStatuses(filters);
  if (statuses && !statuses.includes(summary.status)) {
    return false;
  }
  if (filters.since && summary.last_at < filters.since) {
    return false;
  }
  if (filters.until && summary.first_at > filters.until) {
    return false;
  }
  if (filters.clientId && summary.client_id !== filters.clientId) {
    return false;
  }
  if (filters.connectorInstanceId && summary.connector_instance_id !== filters.connectorInstanceId) {
    return false;
  }
  if (filters.sourceKind && summary.source_kind !== filters.sourceKind) {
    return false;
  }
  if (filters.sourceId && summary.source_id !== filters.sourceId) {
    return false;
  }
  if (filters.grantId && summary.grant_id !== filters.grantId) {
    return false;
  }
  return true;
}

type GrantLifecycleKind = "revoked" | "denied" | "failed" | "issued" | null;

const DENIED_EVENT_TYPES = new Set(["grant.denied", "consent.denied"]);
const FAILED_EVENT_TYPES = new Set(["grant.rejected", "request.rejected"]);
const FAILED_STATUSES = new Set(["rejected", "failed"]);

function classifyGrantEvent(ev: SpineEventRecord): GrantLifecycleKind {
  const t = ev.event_type;
  if (!t) {
    return null;
  }
  if (t === "grant.revoked" || ev.status === "revoked") {
    return "revoked";
  }
  if (DENIED_EVENT_TYPES.has(t)) {
    return "denied";
  }
  if (FAILED_EVENT_TYPES.has(t) || FAILED_STATUSES.has(ev.status)) {
    return "failed";
  }
  if (t === "grant.issued" || ev.status === "issued") {
    return "issued";
  }
  return null;
}

function deriveGrantLifecycleStatus(events: readonly SpineEventRecord[]): string {
  // Pick the most advanced terminal state across the grant's event history.
  // Order of precedence (strongest wins): revoked > denied > failed/rejected > issued > pending.
  let status = "pending";
  for (const ev of events) {
    const kind = classifyGrantEvent(ev);
    if (kind === "revoked") {
      return "revoked";
    }
    if (kind === "denied" && status !== "revoked") {
      status = "denied";
    } else if (kind === "failed" && (status === "pending" || status === "issued")) {
      status = "failed";
    } else if (kind === "issued" && status === "pending") {
      status = "issued";
    }
  }
  return status;
}

const CORRELATION_COLUMN: Record<SpineCorrelationKey, "trace_id" | "grant_id" | "run_id"> = {
  grant: "grant_id",
  run: "run_id",
  trace: "trace_id",
};

const CORRELATION_KIND_FOR_COLUMN: Record<"trace_id" | "grant_id" | "run_id", SpineCorrelationKind> = {
  grant_id: "grant",
  run_id: "run",
  trace_id: "trace",
};

interface CorrelationAggregateRow {
  readonly event_count: number;
  readonly first_at: string;
  readonly id: string;
  readonly last_at: string;
}

function parseCursor(raw: string | null): { lastAt: string | null; id: string | null } {
  if (!raw) {
    return { id: null, lastAt: null };
  }
  const sep = raw.indexOf("::");
  if (sep <= 0) {
    return { id: null, lastAt: null };
  }
  return { id: raw.slice(sep + 2), lastAt: raw.slice(0, sep) };
}

function clampLimit(raw: unknown): number {
  const value = Number(raw) || 50;
  return Math.max(1, Math.min(value, 500));
}

/**
 * SQL-level aggregation of spine events into per-correlation summaries.
 *
 * Shape:
 *   1. SQL `GROUP BY <correlation_column>` with bounded aggregates and SQL
 *      LIMIT/ORDER BY. `since`/`until`/`status` (strict — i.e., existence of
 *      any matching event) push into the WHERE clause. `clientId`/`sourceKind`/
 *      `sourceId`/`grantId` are event-column equality filters pushed into WHERE too.
 *   2. SQL `q` narrowing via LIKE on the indexed correlation columns.
 *      Secondary-field LIKE (request_id / client_id / source_id) stays as a
 *      page-scope filter in JS to avoid a Cartesian product in the GROUP BY.
 *   3. Page-scope hydration: for the at-most-`limit` group ids, fetch their
 *      events via `listSpineEventsSync` and run `summarizeEvents` /
 *      `deriveGrantLifecycleStatus` to produce the same response shape.
 *   4. Page-scope JS filters: fuzzy `q` match on secondary fields.
 *
 * Backwards-compatible return shape: `{summaries, hasMore, nextCursor}`. The
 * cursor remains `"<last_at>::<id>"`.
 */
export function listSpineCorrelations(
  key: SpineCorrelationKey | string,
  filters: SpineCorrelationFilters
): Promise<SpineCorrelationPage> {
  if (isPostgresStorageBackend()) {
    return postgresListSpineCorrelations(key, filters) as Promise<SpineCorrelationPage>;
  }
  return Promise.resolve(listSpineCorrelationsSqlite(key, filters));
}

/** The newest finished runs of one source, from `run_history`. */
export interface EndedRuns {
  /** Runs recorded up to this place in the event log can be missing here. */
  readonly missingUpTo: number;
  readonly runs: readonly Pick<EndedRun, "last_at" | "last_seq" | "run_scope" | "status">[];
}

/** Null means read the event log. SQLite keeps that path until atomic writer coverage is established. */
export async function listEndedRuns(scope: PersonScope, filters: Omit<SpineCorrelationFilters, "subjectId">, limit: number): Promise<EndedRuns | null> {
  const missingUpTo = isPostgresStorageBackend() && filters.connectorInstanceId ? runHistoryMissingUpTo(filters.connectorInstanceId) : null;
  if (missingUpTo === null) return null;
  const runs = await postgresOwnerFreshnessRuns(scope, filters, limit);
  return runs && { missingUpTo, runs };
}

type ConnectorRunAggregate = CorrelationAggregateRow & { readonly source_id: string };

function sqliteNewestSourceRuns(
  ids: readonly string[],
  person: PersonScope,
  limit: number
): ConnectorRunAggregate[] {
  // The partial source/run index answers the existence check without walking
  // events with no run. Each step then seeks the newest remaining event in
  // the time index. The previous page used descending run ids for tied times.
  return [...iterateDynamicSqlAcknowledged<ConnectorRunAggregate>(
    `WITH RECURSIVE args(ids, subject_id, max_runs) AS (
       SELECT ?, subject_id, ? FROM people WHERE subject_id = ?
     ),
     newest(source_id, visited, ceiling) AS (
       SELECT source.value, json('[]'), (
         SELECT upper_bound.occurred_at FROM spine_events upper_bound
         WHERE upper_bound.source_kind = 'connector' AND upper_bound.source_id = source.value
         ORDER BY upper_bound.occurred_at DESC LIMIT 1
       )
       FROM json_each((SELECT ids FROM args)) source
       WHERE EXISTS (
         SELECT 1 FROM spine_events
         WHERE source_kind = 'connector' AND source_id = source.value AND run_id IS NOT NULL
       )
       UNION ALL
       SELECT newest.source_id, json_insert(newest.visited, '$[#]', json((
         SELECT json_array(event.run_id, event.occurred_at)
         FROM spine_events event
         WHERE event.source_kind = 'connector' AND event.source_id = newest.source_id
           AND event.run_id IS NOT NULL AND ${spineOwnerPredicate("(SELECT subject_id FROM args)", "event")}
           AND event.occurred_at <= COALESCE(json_extract(newest.visited, '$[#-1][1]'), newest.ceiling)
           AND NOT EXISTS (
             SELECT 1 FROM json_each(newest.visited) picked
             WHERE json_extract(picked.value, '$[0]') = event.run_id
           )
         ORDER BY event.occurred_at DESC, event.run_id DESC
         LIMIT 1
       ))), newest.ceiling
       FROM newest
       WHERE json_array_length(newest.visited) < (SELECT max_runs FROM args)
         AND json_type(newest.visited, '$[#-1]') IS NOT 'null'
     ), candidates AS MATERIALIZED (
       SELECT source_id, json_extract(visited, '$[#-1][0]') AS id, json_extract(visited, '$[#-1][1]') AS last_at
       FROM newest
       WHERE json_type(visited, '$[#-1]') = 'array'
     )
     SELECT candidates.source_id, candidates.id, MIN(event.occurred_at) AS first_at,
            candidates.last_at, COUNT(*) AS event_count
     FROM candidates CROSS JOIN spine_events event
     WHERE event.source_kind = 'connector' AND event.source_id = candidates.source_id
       AND event.run_id = candidates.id AND ${spineOwnerPredicate("(SELECT subject_id FROM args)", "event")}
     GROUP BY candidates.source_id, candidates.id, candidates.last_at
     ORDER BY candidates.source_id ASC, candidates.last_at DESC, candidates.id DESC`,
    [JSON.stringify(ids), limit, requirePersonScope(person).personId]
  )];
}

/**
 * Return the person's bounded run candidates for each connector in the page.  The map is keyed by connector
 * id, never instance id: callers still perform the existing exact
 * connection/browser-profile match and singleton-active fallback themselves.
 */
export function listRunSummariesByConnectorIds(
  connectorIds: readonly string[],
  person: PersonScope,
  status: string | null = null,
  options: { schemaFreshness?: boolean } = {}
): Promise<ReadonlyMap<string, readonly SpineSummary[]>> {
  const { personId: subjectId } = requirePersonScope(person);
  const ids = [...new Set(connectorIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (isPostgresStorageBackend()) {
    return postgresListRunSummariesByConnectorIds(ids, person, status, options) as Promise<ReadonlyMap<string, readonly SpineSummary[]>>;
  }
  const byConnector = new Map<string, SpineSummary[]>(ids.map((id) => [id, []]));
  if (ids.length === 0 || !(getDb() as SpineDatabase | undefined)) {
    return Promise.resolve(byConnector);
  }
  const placeholders = ids.map(() => "?").join(", ");
  const rows = options.schemaFreshness ? sqliteNewestSourceRuns(ids, person, 4) : [
    ...iterateDynamicSqlAcknowledged<ConnectorRunAggregate>(
      `WITH grouped AS (
         SELECT source_id, run_id AS id, MIN(occurred_at) AS first_at, MAX(occurred_at) AS last_at, COUNT(*) AS event_count
         FROM spine_events
         WHERE run_id IS NOT NULL AND source_kind = 'connector' AND source_id IN (${placeholders})
           AND ${spineOwnerPredicate("?")}
         GROUP BY source_id, run_id
       ), ranked AS (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY last_at DESC, id ASC) AS rn
         FROM grouped
       )
       SELECT source_id, id, first_at, last_at, event_count
       FROM ranked
       WHERE rn <= ?
       ORDER BY source_id ASC, last_at DESC, id ASC`,
      // Status is projected from hydrated events inside the candidate window.
      [...ids, subjectId, 256]
    ),
  ];
  const eventsById = loadEventsForSummaries(
    "run",
    rows.map((row) => row.id),
    subjectId
  );
  for (const row of rows) {
    const summary = hydrateAggregateRow(row, "run", { sourceId: row.source_id, sourceKind: "connector", subjectId }, eventsById);
    if (summary && (status === null || summary.status === status)) {
      const bucket = byConnector.get(row.source_id);
      if (bucket && bucket.length < 64) {
        bucket.push(summary);
      }
    }
  }
  return Promise.resolve(byConnector);
}

interface CorrelationAggregateSql {
  readonly runWindow?: {
    scoped: string;
    binds: (string | number)[];
    cursor: { lastAt: string; id: string } | null;
  };
  readonly binds: (string | number)[];
  readonly sql: string;
}

/**
 * `status=in_progress` on the run list is answered inside the query, not by filtering
 * a page afterwards, so `has_more` and the cursor are exact. One rule decides "running
 * now", here and in `pickSummaryStatus`: no terminal event and a lease
 * (`controller_active_runs`). Every run the controller starts holds a lease from
 * admission until its terminal event, so the query reads the lease table's runs and
 * never scans every run. A run without a lease is not running.
 */
function isExactInProgressRunList(column: string, filters: SpineCorrelationFilters): boolean {
  return column === "run_id" && filters.status === "in_progress";
}

function inProgressRunPredicate(terminalTypePlaceholders: string): string {
  const { predicate: leaseInScope } = runLeaseScopePredicate({ subjectId: "" }, "?");
  return `run_id IN (
    SELECT lease.run_id FROM controller_active_runs lease
    WHERE ${leaseInScope} AND NOT EXISTS (
        SELECT 1 FROM spine_events terminal
        WHERE terminal.run_id = lease.run_id AND terminal.event_type IN (${terminalTypePlaceholders}) AND terminal.status <> 'unknown'))`;
}

// Builds the GROUP-BY aggregate query that narrows correlations before
// per-id event hydration. SQL filters cover columns that are constant across
// every event in a correlation (client_id, source_kind/id, grant_id),
// since/until become HAVING clauses over MIN/MAX(occurred_at), and the q
// LIKE applies only to the indexed correlation column. Secondary-field q
// matching stays in the per-row page-scope pass.
function buildCorrelationAggregateSql(
  column: string,
  filters: SpineCorrelationFilters,
  sqlLimit: number
): CorrelationAggregateSql {
  const whereParts = [`${column} IS NOT NULL`, spineOwnerPredicate("?")];
  const whereBinds: (string | number)[] = [filters.subjectId];
  const havingParts: string[] = [];
  const havingBinds: (string | number)[] = [];

  if (filters.since) {
    havingParts.push("MAX(occurred_at) >= ?");
    havingBinds.push(filters.since);
  }
  if (filters.until) {
    havingParts.push("MIN(occurred_at) <= ?");
    havingBinds.push(filters.until);
  }
  if (filters.clientId) {
    whereParts.push("client_id = ?");
    whereBinds.push(filters.clientId);
  }
  if (filters.connectorInstanceId) {
    whereParts.push("connector_instance_id = ?");
    whereBinds.push(filters.connectorInstanceId);
  }
  if (filters.sourceKind) {
    whereParts.push("source_kind = ?");
    whereBinds.push(String(filters.sourceKind));
  }
  if (filters.sourceId) {
    whereParts.push("source_id = ?");
    whereBinds.push(filters.sourceId);
  }
  if (filters.grantId && column !== "grant_id") {
    whereParts.push("grant_id = ?");
    whereBinds.push(filters.grantId);
  }
  if (filters.q) {
    whereParts.push(`${column} LIKE ?`);
    whereBinds.push(`%${String(filters.q)}%`);
  }
  if (isExactInProgressRunList(column, filters)) {
    const terminalTypes = [...RUN_TERMINAL_EVENT_TYPES];
    whereParts.push(inProgressRunPredicate(terminalTypes.map(() => "?").join(", ")));
    whereBinds.push(filters.subjectId, ...terminalTypes);
  }

  const scoped = `SELECT ${column}, occurred_at FROM spine_events WHERE ${whereParts.join(" AND ")}`;
  const { lastAt: cursorLastAt, id: cursorId } = parseCursor(decodeCursor(filters.cursor));
  if (
    column === "run_id" && filters.connectorInstanceId && filters.sourceKind && filters.sourceId &&
    !isExactInProgressRunList(column, filters) && havingParts.length === 0
  ) {
    // Include the cursor event so we can skip its whole run without probing for it again.
    const cursor = cursorLastAt && cursorId ? { lastAt: cursorLastAt, id: cursorId } : null;
    return {
      binds: cursor ? [...whereBinds, cursor.lastAt, cursor.id] : whereBinds,
      sql: `SELECT run_id AS id, occurred_at FROM (${scoped})
            ${cursor ? "WHERE (occurred_at, run_id) <= (?, ?)" : ""}
            ORDER BY occurred_at DESC, run_id DESC`,
      runWindow: { scoped, binds: whereBinds, cursor },
    };
  }

  if (cursorLastAt && cursorId) {
    havingParts.push(`(MAX(occurred_at) < ? OR (MAX(occurred_at) = ? AND ${column} < ?))`);
    havingBinds.push(cursorLastAt, cursorLastAt, cursorId);
  }
  const havingSql = havingParts.length > 0 ? ` HAVING ${havingParts.join(" AND ")}` : "";

  const sql = `
    SELECT
      ${column} AS id,
      MIN(occurred_at) AS first_at,
      MAX(occurred_at) AS last_at,
      COUNT(*) AS event_count
    FROM (${scoped})
    GROUP BY ${column}${havingSql}
    ORDER BY last_at DESC, id DESC
    LIMIT ?
  `;
  return { binds: [...whereBinds, ...havingBinds, sqlLimit], sql };
}

function readCorrelationAggregates(query: CorrelationAggregateSql, limit: number): CorrelationAggregateRow[] {
  const { sql, binds, runWindow } = query;
  if (!runWindow) return [...iterateDynamicSqlAcknowledged<CorrelationAggregateRow>(sql, binds)];

  const { scoped, cursor } = runWindow;
  const earlierRuns = new Set<string>();
  const prior = `SELECT 1 FROM (${scoped}) WHERE run_id = ? AND (occurred_at, run_id) >= (?, ?) LIMIT 1`;
  // The first event of each run fixes its place. Count as we walk so a short list needs just one pass.
  // Once the page is full, finish its totals through the run index, strictly below the last event read.
  const runs = new Map<string, { id: string; first_at: string; last_at: string; event_count: number }>();
  for (const { id, occurred_at } of iterateDynamicSqlAcknowledged<{ id: string; occurred_at: string }>(sql, binds)) {
    if (earlierRuns.has(id)) continue;
    const run = runs.get(id);
    if (run) {
      run.first_at = occurred_at;
      run.event_count++;
      continue;
    }
    // An older event must not bring a run back. Check at most once per run, even for a long sync.
    if (cursor && ((occurred_at === cursor.lastAt && id === cursor.id) ||
      [...iterateDynamicSqlAcknowledged(prior, [...runWindow.binds, id, cursor.lastAt, cursor.id])].length)) {
      earlierRuns.add(id);
      continue;
    }
    runs.set(id, { id, first_at: occurred_at, last_at: occurred_at, event_count: 1 });
    if (runs.size < limit) continue;

    // The last run is only a lookahead. Its other events, including ties, need no totals.
    const ids = [...runs.keys()].slice(0, -1);
    const params = [...runWindow.binds, JSON.stringify(ids), occurred_at, id];
    const totals = `SELECT run_id AS id, MIN(occurred_at) AS first_at, COUNT(*) AS event_count
                    FROM (${scoped}) WHERE run_id IN (SELECT value FROM json_each(?))
                      AND (occurred_at, run_id) < (?, ?)
                    GROUP BY run_id`;
    for (const older of iterateDynamicSqlAcknowledged<Omit<CorrelationAggregateRow, "last_at">>(totals, params)) {
      const recent = runs.get(older.id);
      if (recent) {
        recent.first_at = older.first_at;
        recent.event_count += older.event_count;
      }
    }
    break;
  }
  return [...runs.values()];
}

function matchesSecondaryQ(summary: SpineSummary, id: string, q: string | null | undefined): boolean {
  if (!q) {
    return true;
  }
  const needle = String(q).toLowerCase();
  const hay =
    `${id} ${summary.request_id || ""} ${summary.grant_id || ""} ${summary.run_id || ""} ${summary.client_id || ""} ${summary.source_id || ""}`.toLowerCase();
  return hay.includes(needle);
}

function hydrateAggregateRow(
  aggRow: CorrelationAggregateRow,
  key: SpineCorrelationKey | string,
  filters: SpineCorrelationFilters,
  eventsById: ReadonlyMap<string, SpineEventRecord[]>
): SpineSummary | null {
  const events = eventsById.get(aggRow.id) ?? [];
  if (events.length === 0) {
    return null;
  }
  const s = summarizeEvents(events, { subjectId: filters.subjectId }, key === "run");
  if (!s) {
    return null;
  }
  s.id = aggRow.id;
  // The hydration sample is capped; the aggregate row carries the full
  // correlation extent computed by SQL.
  s.first_at = aggRow.first_at;
  s.last_at = aggRow.last_at;
  s.event_count = aggRow.event_count;
  if (key === "grant") {
    s.status = deriveGrantLifecycleStatus(events);
  }
  if (!applyFilters(s, filters)) {
    return null;
  }
  if (!matchesSecondaryQ(s, aggRow.id, filters.q)) {
    return null;
  }
  return s;
}

// For grant correlations, attach the grant_package_id when the grant is a
// member of a package. The membership lookup is one query per page row,
// guarded by a non-null grant id.
function attachGrantPackageMembership(summaries: readonly SpineSummary[]): void {
  for (const s of summaries) {
    const gid = s.grant_id ?? s.id ?? null;
    if (!gid) {
      continue;
    }
    const row = getOne<{ readonly package_id: string | null }>(
      referenceQueries.authGrantPackageMembersGetPackageIdByGrant,
      [gid]
    );
    if (row?.package_id) {
      s.grant_package_id = row.package_id;
    }
  }
}

interface RegisteredClientMetadataRow {
  readonly client_id: string;
  readonly metadata_json: string | null;
  readonly registration_mode: string | null;
}

function clientMetadataFromOAuthRow(row: RegisteredClientMetadataRow): SpineClientMetadata {
  const metadata = safeJsonParse(row.metadata_json, {}) as Record<string, unknown>;
  const clientName =
    typeof metadata.client_name === "string" && metadata.client_name.trim() ? metadata.client_name.trim() : null;
  return {
    client_id: row.client_id,
    client_name: clientName,
    registration_mode:
      typeof row.registration_mode === "string" && row.registration_mode ? row.registration_mode : null,
  };
}

function attachClientMetadata(summaries: readonly SpineSummary[]): void {
  const clientIds = Array.from(
    new Set(
      summaries
        .map((s) => s.client_id)
        .filter((value): value is string => typeof value === "string" && value.length > 0)
    )
  );
  if (clientIds.length === 0) {
    return;
  }
  const placeholders = clientIds.map(() => "?").join(", ");
  // REVIEWED-DYNAMIC: IN-list cardinality is page-bounded by clampLimit (≤500);
  // values are bound parameters and LIMIT is the same page-bound cardinality.
  const rows = [
    ...iterateDynamicSqlAcknowledged<RegisteredClientMetadataRow>(
      `SELECT client_id, registration_mode, metadata_json
       FROM oauth_clients
       WHERE client_id IN (${placeholders})
       LIMIT ?`,
      [...clientIds, clientIds.length]
    ),
  ];
  const byClientId = new Map(rows.map((row) => [row.client_id, clientMetadataFromOAuthRow(row)]));
  for (const summary of summaries) {
    if (summary.client_id) {
      summary.client = byClientId.get(summary.client_id) ?? null;
    }
  }
}

function listSpineCorrelationsSqlite(
  key: SpineCorrelationKey | string,
  filters: SpineCorrelationFilters
): SpineCorrelationPage {
  const empty: SpineCorrelationPage = { hasMore: false, nextCursor: null, summaries: [] };
  if (!(getDb() as SpineDatabase | undefined)) {
    return empty;
  }
  const column = CORRELATION_COLUMN[key as SpineCorrelationKey];
  if (!column) {
    return empty;
  }

  const limit = clampLimit(filters.limit);
  // `status=in_progress` on runs is exact: the query keeps only running runs, so it
  // scans one page plus a lookahead row and needs no status filter after.
  //
  // Otherwise over-fetch by a generous multiplier so the remaining page-scope JS
  // filters (status, connectorId for non-run correlations, fuzzy q on secondary
  // fields) have room to reject without under-filling the response. A window that
  // ends before the runs do reports `has_more` with a cursor at the last run it
  // looked at, even when it found no match, so a caller can always continue and is
  // never told "nothing more" about runs it did not examine.
  const exact = isExactInProgressRunList(column, filters);
  const scanLimit = exact ? limit : limit * 4;
  const hydrateFilters = exact ? { ...filters, status: null } : filters;

  // One lookahead row past the window says whether the window ended before the runs did.
  const query = buildCorrelationAggregateSql(column, filters, scanLimit + 1);
  const fetched = readCorrelationAggregates(query, scanLimit + 1);
  const aggRows = fetched.slice(0, scanLimit);

  const correlationKind = CORRELATION_KIND_FOR_COLUMN[column];
  const eventsById = loadEventsForSummaries(
    correlationKind,
    aggRows.map((row) => row.id),
    filters.subjectId
  );
  const summaries: SpineSummary[] = [];
  for (const aggRow of aggRows) {
    const summary = hydrateAggregateRow(aggRow, key, hydrateFilters, eventsById);
    if (!summary) {
      continue;
    }
    summaries.push(summary);
    if (summaries.length >= limit + 1) {
      break;
    }
  }

  const matchesBeyondPage = summaries.length > limit;
  const hasMore = matchesBeyondPage || fetched.length > scanLimit;
  const page = summaries.slice(0, limit);
  const tail = page.at(-1);
  const lastScanned = aggRows.at(-1);
  let nextCursor: string | null = null;
  if (hasMore && matchesBeyondPage && tail) {
    nextCursor = `${tail.last_at}::${tail.id ?? ""}`;
  } else if (hasMore && lastScanned) {
    nextCursor = `${lastScanned.last_at}::${lastScanned.id}`;
  }

  if (key === "grant" && page.length > 0) {
    attachGrantPackageMembership(page);
  }
  if ((key === "grant" || key === "trace") && page.length > 0) {
    attachClientMetadata(page);
  }

  return { hasMore, nextCursor, summaries: page };
}

interface SpineSearchBySecondaryRow {
  readonly trace_id: string | null;
}

/**
 * SQL-indexed search across spine_events. Exact match uses equality on the
 * indexed (trace_id, grant_id, run_id) columns and a fallback equality on
 * request_id. Fuzzy matches use LIKE on each indexed column; we fetch at
 * most `limit + 1` distinct ids per column and summarize them page-scope.
 */
export function searchSpine(query: unknown, subjectId: string): Promise<SpineSearchResult> {
  if (isPostgresStorageBackend()) {
    return postgresSearchSpine(query, subjectId) as Promise<SpineSearchResult>;
  }
  return Promise.resolve(searchSpineSqlite(query, subjectId));
}

function searchSpineSqlite(query: unknown, subjectId: string): SpineSearchResult {
  const db = getDb() as SpineDatabase | undefined;
  const empty: SpineSearchResult = { exact: null, grants: [], runs: [], traces: [] };
  if (!db) {
    return empty;
  }
  const q = String(query || "").trim();
  if (!q) {
    return empty;
  }

  return {
    exact: findExactMatch(q, subjectId),
    grants: summariesForLike("grant_id", q, subjectId),
    runs: summariesForLike("run_id", q, subjectId),
    traces: summariesForLike("trace_id", q, subjectId),
  };
}

function findExactMatch(q: string, subjectId: string): { kind: SpineCorrelationKey; id: string } | null {
  const columns: readonly { column: "trace_id" | "grant_id" | "run_id"; kind: SpineCorrelationKey }[] = [
    { column: "trace_id", kind: "trace" },
    { column: "grant_id", kind: "grant" },
    { column: "run_id", kind: "run" },
  ];

  for (const { column, kind } of columns) {
    const match = [...iterateDynamicSqlAcknowledged(
      `SELECT 1 FROM spine_events WHERE ${column} = ? AND ${spineOwnerPredicate("?")} LIMIT 1`,
      [q, subjectId]
    )];
    if (match.length) {
      return { id: q, kind };
    }
  }
  const [entry] = iterateDynamicSqlAcknowledged<SpineSearchBySecondaryRow>(
    `SELECT trace_id FROM spine_events WHERE request_id = ? AND ${spineOwnerPredicate("?")} LIMIT 1`,
    [q, subjectId]
  );
  return entry?.trace_id ? { id: entry.trace_id, kind: "trace" } : null;
}

interface SpineSearchLikeRow {
  readonly id: string;
  readonly last_at: string;
}

function summariesForLike(column: "trace_id" | "grant_id" | "run_id", q: string, subjectId: string): SpineSummary[] {
  const like = `%${q}%`;
  const idRows = [...iterateDynamicSqlAcknowledged<SpineSearchLikeRow>(
    `SELECT ${column} AS id, MAX(occurred_at) AS last_at
       FROM spine_events WHERE ${column} LIKE ? AND ${spineOwnerPredicate("?")}
      GROUP BY ${column} ORDER BY last_at DESC, id LIMIT 10`,
    [like, subjectId]
  )];

  const correlationKind = CORRELATION_KIND_FOR_COLUMN[column];
  const eventsById = loadEventsForSummaries(
    correlationKind,
    idRows.map((row) => row.id),
    subjectId
  );
  const out: SpineSummary[] = [];
  for (const { id } of idRows) {
    const events = eventsById.get(id) ?? [];
    if (events.length === 0) {
      continue;
    }
    const s = summarizeEvents(events, { subjectId }, column === "run_id");
    if (!s) {
      continue;
    }
    s.id = id;
    if (column === "grant_id") {
      s.status = deriveGrantLifecycleStatus(events);
    }
    out.push(s);
  }
  return out;
}
