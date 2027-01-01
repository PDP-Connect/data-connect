// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Postgres-backed record and blob runtime capabilities.
 *
 * This module intentionally sits behind the existing async record/blob
 * capability functions. Operation modules keep receiving host-provided
 * capabilities and do not import this file.
 *
 * Spec: openspec/changes/add-postgres-runtime-storage/
 */

import type { StagedBlob } from "./stores/blob-pieces.ts";
import { appReadSignal } from "./app-read-scope.ts";
import { frozenSortField, orderedByGrant, RECORD_LIST_DEADLINE, usesRecordKeyOrder } from "./record-query-helpers.ts";
import { appendPostgresBrowsePredicate, browsePlacementRequested, browseTextRequested } from "./browse-content.ts";
import { placementSqlFor, postgresPlacementMode } from "./explore-timeline-substrate.ts";
import { requireCursorPlacement, type PlacementMode } from "../operations/rs-explore-timeline/index.ts";
import { changeEligibilityFields, projectionRequiredFields } from "../operations/read-projection.ts";
import { recordPlacement } from "../vendor/display/src/record/record-placement.ts";
import { createHash } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import {
  buildLimitClampedWarning,
  clampRecordsPageLimit,
  enforceConnectionNarrowing,
  projectStorageDisplayName,
  resolveRequestConnectionId,
} from "./connection-id-request.ts";
import { type FilterField, parseFilterRecordJson } from "./client-request-filters.ts";
import { assertConnectorInstanceWritableStatus, assertPostgresConnectionOwnerMayWrite } from "./connector-instance-admission.ts";
import { isAppendOnlyStream } from "./append-only-records.ts";
import { encodeKey } from "./record-key.ts";
import { crashPoint } from "./crash-point.ts";
import { type RecordProvenance, recordProvenancePostgres } from "./stores/acquisition-batch-store.ts";
import {
  type ConnectorInstanceWriteOwnership,
  withConnectorInstanceWrite,
} from "./connector-instance-write-coordinator.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { assertConnectorManifestStreamSubsetWithClient } from "./connector-manifest-write-fence.ts";
import { assertManifestReadAuthority, declaredGrantedStreams } from "./manifest-read-authority.ts";
import { semanticScopeByteBounds } from "./postgres-semantic-key-index.ts";
import { utcSpelling, utcSpellingSql } from "./sort-instant.ts";
import { markRecordDerivedRepairPendingPostgres, type StoredSortCheck, type StoredSortReadClient } from "./stores/record-derived-repair-store.ts";
import {
  type BulkChunkBudget,
  isPostgresStorageBackend,
  asPostgresStatementTimeoutError,
  postgresBulkStatementTimeoutMs,
  postgresQuery as rawPostgresQuery,
  postgresQueryBounded,
  runBulkChunksWithinStatementBudget,
  withPostgresBulkTransaction,
  withPostgresSnapshotRead,
  withPostgresTransaction,
} from "./postgres-storage.ts";
import { startReadTurn } from "./read-turns.ts";
import { postgresRecordJsonTextExpression } from "./relation-key-index-declarations.ts";
import {
  assertExpansionInstanceAuthorized,
  assertNonEmptyJsonField,
  recordIdentityError,
  buildEffectiveFilter,
  normalizeExpandRequest,
  normalizePrimaryKey,
} from "./record-expand-helpers.ts";
import {
  assertFieldPath,
  assertFieldVisibleToGrant,
  assertReadableStringField,
  buildWindowEnvelope,
  classifyFieldType,
  countChars,
  fieldWindowError,
  normalizeWindowSelector,
} from "./record-field-window.ts";
import {
  LINK_LIMIT,
  type LinkTarget,
  linksExpired,
  linksToSwitched,
  linkTargets,
  type StreamCounter,
  switchedKeys,
  targetHeads,
} from "./change-links.ts";
import {
  type ChangesPageLimits,
  type ChangesStart,
  type ChangesWindow,
  type ChangesWindowRead,
  changesWindowPage,
  NARROW_CHANGE_WINDOW,
} from "./records-change-session.ts";
import {
  compileRequestFilters,
  INSTANT_KEY_SCALE,
  LEAP_SECOND_DAYS,
  nonNullSchemaTypes,
  parseTimeBound,
  passesRequestFilters,
  passesTimeConstraint,
  rejectFiltersWithChangesFeed,
} from "./record-filters.ts";
import { reportInvalidRecordTime } from "./invalid-record-time.ts";
import {
  EXPIRED_HISTORY_MESSAGE,
  erasedKeptFields,
  OWNER_HELD_ROW_SQL,
  ownerDeleteHoldsKey,
  passedFiltersAtHorizon,
  replacementKeys,
  storedCopyStays,
} from "./record-erasure.ts";
import { type ErasedSize, postgresOwnerDeleteHolds } from "./stores/record-erasure-store.ts";
import { declaredRecordEventTimeField, semanticTimeForStorage, SEMANTIC_TIME_UNKNOWN } from "./semantic-time-coercion.ts";
import {
  firstCopiedAtNow,
  getChangeHistoryLimit,
  nowIso,
  RecordIngestRunTerminalError,
  resolveStorageConnectorId,
  resolveStorageConnectorInstanceId,
} from "./storage-utils.ts";
import { readableFieldNamesOfScope, ungrantedFieldsError } from "./readable-fields.ts";
import { createPostgresConnectorInstanceStore } from "./stores/connector-instance-store.ts";
import { advancePostgresDeviceIngestPrefix } from "./stores/device-exporter-store.ts";
import { applyRetainedSizeDeltaWithin } from "./retained-size-read-model.ts";
import type { SystemScope } from "./person-scope.ts";
import {
  askDeletionPostgres,
  compareCountStreams,
  forgetAllDeletionsPostgres,
  forgetDeletionsPostgres,
  isDeletionApprovedPostgres,
  isDeletionToDecide,
  removeOutsideSyncPostgres,
} from "./stores/requested-deletion-store.ts";
import { markSearchIndexDirtyPostgres } from "./stores/search-index-dirty-store.ts";

type JsonObject = Record<string, unknown>;
function filterRecordData(value: unknown): JsonObject | null {
  if (typeof value === "string") {
    return parseFilterRecordJson(value);
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

async function sequentially<T>(items: readonly T[], visit: (item: T) => Promise<void>): Promise<void> {
  const item = items.at(0);
  if (item === undefined) {
    return;
  }
  await visit(item);
  await sequentially(items.slice(1), visit);
}

interface PgClient {
  query: (text: string, values?: readonly unknown[]) => Promise<{ rows: PgRow[]; rowCount: number | null }>;
}

async function postgresQuery(
  text: string,
  values: unknown[] = []
): Promise<{ rows: PgRow[]; rowCount: number | null }> {
  const result = await rawPostgresQuery<PgRow>(text, values);
  return { rowCount: result.rowCount, rows: result.rows };
}

interface ManifestStream {
  consent_time_field?: string;
  cursor_field?: string;
  /** Set when the stream was reduced to facts, which drop the schema the declared event field is read from. */
  event_time_field?: string;
  name?: string;
  primary_key?: string | string[];
  schema?: { required?: string[]; properties?: Record<string, FieldSchema> };
  semantics?: string;
}

interface FieldSchema {
  format?: string;
  type?: string | string[];
  [key: string]: unknown;
}

interface ConnectorManifest {
  connector_id?: string;
  connector_key?: string;
  streams?: ManifestStream[];
}

interface StreamGrant {
  filter_fields?: Record<string, FilterField>;
  fields?: string[] | null;
  instance_ids?: string[];
  required_fields?: string[];
  name: string;
  resources?: string[];
  sort_field?: string;
  time_constraint?: { field: string; since?: string; until?: string } | null;
}

interface ConnectorGrant {
  streams: StreamGrant[];
}

interface RecordIdentity {
  connectionId: string;
  displayName?: string;
}

interface PgRow {
  revision?: string;
  __fk?: string | null;
  __rn?: number;
  binding_inserted?: boolean;
  erased_kept_fields?: string | null;
  blob_inserted?: boolean;
  retained_size_applied?: boolean;
  blob_bytes?: number | string;
  blob_id?: string;
  bytes?: number | string;
  changes_floor?: number | string;
  connector_count?: number | string;
  connector_id?: string;
  connector_instance_id?: string;
  consent_time_type?: string | null;
  deletion_asked?: boolean;
  consent_time_value?: string | null;
  count?: number | string;
  cursor_value?: string | null;
  data?: Buffer;
  deleted?: boolean;
  deleted_at?: string | null;
  earliest?: Date | string | null;
  earliest_ingested_at?: string | null;
  emitted_at: string;
  field_text?: string | null;
  field_type?: string;
  has_event_time?: boolean;
  id?: string;
  is_anchored?: boolean;
  is_identical?: boolean;
  last_updated?: string | null;
  latest?: Date | string | null;
  latest_ingested_at?: string | null;
  manifest?: unknown;
  match_pos?: number | string | null;
  max_time?: string | null;
  max_version?: number | string;
  mime_type?: string | null;
  min_time?: string | null;
  min_version?: number | string;
  name?: string;
  primary_key_text?: string;
  record_changes_json_bytes?: number | string;
  record_count?: number | string;
  record_json: unknown;
  record_json_bytes?: number | string;
  record_json_text?: string;
  record_key: string;
  reset_generation?: string;
  semantic_time?: string | null;
  sha256?: string;
  size_bytes?: number | string;
  stream?: string;
  stream_count?: number | string;
  streams?: unknown;
  total?: number | string;
  total_chars?: number | string | null;
  value?: number | string;
  version?: number | string;
  window_text?: string | null;
}

interface EffectiveFilter {
  // Delivery projection in `fields`; `eligibilityFields` decides whether a change is reported.
  eligibilityFields?: string[] | null;
  fields?: string[] | null;
  resources?: string[] | null;
  timeConstraint?: { field: string; since?: string; type?: "date" | "date-time"; until?: string } | null;
  timeConstraintField?: string | null;
}

interface CompiledFilter {
  field: string;
  fieldSchema?: FieldSchema;
  kind: string;
  operators?: Record<string, unknown>;
  value?: unknown;
}

interface ResolvedSort {
  direction: "ASC" | "DESC";
  field: string;
}

interface QueryRequestParams extends Record<string, unknown> {
  [RECORD_LIST_DEADLINE]?: number;
  changes_since?: string;
  connection_id?: string;
  connector_instance_id?: string;
  count?: string;
  cursor?: string;
  expand?: unknown;
  expand_limit?: number;
  fields?: string[];
  filter?: Record<string, unknown>;
  limit?: number | string;
  order?: string;
  sort?: string | string[];
  window?: string;
}

type ExpansionEntry = ReturnType<typeof normalizeExpandRequest>[number];

interface ResponseRecord extends JsonObject {
  expanded?: JsonObject;
  // Logical byte length of this record's current `record_json`
  // (octet_length(record_json)). Only populated on the single-record-detail
  // read path (`postgresGetRecord`) — never on a list response. Mirrors
  // `ResponseRecord.record_json_bytes` in `server/records.ts` (SQLite).
  record_json_bytes?: number;
}

interface ResponseRow {
  record_key: string;
  responseRecord: ResponseRecord;
}

interface RecordSnapshot {
  data: JsonObject | null;
  deleted: boolean;
  deleted_at: string | null;
  emitted_at: string;
  /** Set when an owner's delete erased this version (record-erasure.ts). */
  erasedKept: ReadonlySet<string> | null;
  record_key: string;
  version: number;
}

/** What an owner's delete tells the erasure that runs inside its transaction. */
interface ContentErasureFacts {
  consentTimeField: unknown;
  /** Absent when no delete entry is appended, because the source had already deleted the record. */
  deleteVersion?: number;
  primaryKey: readonly string[];
  primaryKeyText: string | null;
}

export type PostgresContentErasure = (client: PoolClient, facts: ContentErasureFacts) => Promise<ErasedSize>;

interface PgQueryError extends Error {
  code?: string;
  param?: string;
  statusCode?: number;
}

interface IngestRecord {
  data?: JsonObject;
  emitted_at?: string;
  key: unknown;
  /** See RecordEnvelope.missing_fields in server/records.ts. */
  missing_fields?: unknown;
  /** See RecordEnvelope.only_if_absent in server/records.ts. */
  only_if_absent?: unknown;
  op?: "upsert" | "delete";
  /** See RecordEnvelope.replaced_by in server/records.ts. */
  replaced_by?: unknown;
  stream: string;
}

type DeviceReservation = Record<string, unknown> & {
  deviceId?: string;
  inputIndex: number;
  savedInputIndexes?: ReadonlySet<number>;
  sourceInstanceId?: string;
};

interface IngestOptions {
  /** See RecordIngestOptions.approvedDeletion in server/records.ts. */
  approvedDeletion?: boolean;
  attemptContext?: DeviceAttemptContext | null;
  /** Set only by the owner's delete: runs in the transaction before it locks any row. */
  beforeRowLocks?: (client: PoolClient) => Promise<void>;
  /** See DeviceReservation in server/records.ts. */
  deviceReservation?: DeviceReservation;
  /** Set only by the owner's delete: erase the record's content in the same transaction. */
  eraseContent?: PostgresContentErasure;
  /** The key was read back from storage (delete by id); skip the producer identity guard. */
  keyIsStored?: boolean;
  /** See RecordIngestOptions.provenance in server/records.ts. */
  provenance?: RecordProvenance;
  /** See RecordIngestOptions.requireConnectionAdmission in server/records.ts. */
  requireConnectionAdmission?: boolean;
  /** See RecordIngestOptions.requireDeclaredStream in server/records.ts. */
  requireDeclaredStream?: boolean;
  /** See RecordIngestOptions.runId in server/records.ts. */
  runId?: string | null;
}

interface IngestOutcome {
  accepted: boolean;
  changed: boolean;
  /** An append-only stream kept the record it already had; the data sent differs from it. */
  conflict?: true;
  retainedSizeDelta?: JsonObject;
  /** The size delta committed with the write; the caller must not add it again. */
  retainedSizeDeltaApplied?: boolean;
  self_healed?: boolean;
  /** See RecordIngestOutcome.resetGeneration in server/records.ts. */
  resetGeneration?: string;
  version?: number;
}

interface DurableIngestOutcome {
  kind: "noop" | "changed" | "conflict";
  op?: "upsert" | "delete";
  retainedSizeDelta?: JsonObject;
  retainedSizeDeltaApplied?: boolean;
  resetGeneration?: string;
  selfHeal?: boolean;
  version?: number;
}

interface WindowSelector {
  after?: number;
  before?: number;
  limit: number;
  limitClamped: boolean;
  mode: "offset" | "query";
  offset: number;
  query?: string;
}

/**
 * Resolve `(connection_id, display_name)` identity for a postgres-backed
 * record read. Returns `null` when the binding is absent and a
 * `display_name`-less identity when the store row has only a placeholder
 * label. Mirrors `resolveRecordIdentityForBinding` in records.ts so the
 * Postgres branch decorates records the same shape SQLite emits.
 */
async function resolveRecordIdentityForBinding(
  connectorInstanceId: string,
  connectorId: string | null
): Promise<RecordIdentity | null> {
  if (!connectorInstanceId) {
    return null;
  }
  const identity: RecordIdentity = { connectionId: connectorInstanceId };
  try {
    const store = createPostgresConnectorInstanceStore();
    const instance = await store.get(connectorInstanceId);
    if (instance) {
      const displayName = projectStorageDisplayName(instance.displayName, {
        connectorId: connectorId || instance.connectorId,
        connectorInstanceId,
      });
      if (displayName) {
        identity.displayName = displayName;
      }
    }
  } catch {
    // Identity lookup failures degrade to connection_id-only decoration.
  }
  return identity;
}

// Canonical public-read graded-count vocabulary. Mirrors
// `SUPPORTED_COUNT_KINDS` in records.ts. Kept in sync by duplication so
// postgres-records.ts does not import from records.ts (records.ts
// dispatches into postgres-records.ts — the dep must run one way only).
//
// Spec: openspec/changes/canonicalize-public-read-contract/specs/
//       reference-implementation-architecture/spec.md
//       (#"Counts are opt-in and cost-graded").
const SUPPORTED_COUNT_KINDS_PG = new Set(["none", "estimated", "exact"]);

function invalidQueryError(message: string, code = "invalid_request"): PgQueryError {
  const err: PgQueryError = new Error(message);
  err.code = code;
  return err;
}

/**
 * Validate the requested count grade against the canonical
 * `none|estimated|exact` vocabulary. Empty / absent passes through;
 * the server applies `none` as the default. Mirrors the SQLite path.
 */
function validateCountKind(value: unknown): void {
  if (value === null || value === undefined || value === "") {
    return;
  }
  if (typeof value !== "string" || !SUPPORTED_COUNT_KINDS_PG.has(value)) {
    throw invalidQueryError(`count must be one of: ${[...SUPPORTED_COUNT_KINDS_PG].join(", ")}`);
  }
}

// Canonical `window` opt-in vocabulary, mirrored from records.ts's
// `SUPPORTED_WINDOW_KINDS` (see the one-way-dependency note above). The
// Postgres list path validates the `window` value with the same strict
// discipline as the SQLite path AND computes `meta.window` to parity via
// computePostgresRecordWindow: a JSON-extract min/max scan over the logical
// `consent_time_field` whose timestamp normalization matches the SQLite
// reference's `new Date(...)` parse.
//
// Spec: openspec/changes/complete-explorer-slvp-ideal/specs/
//       reference-implementation-architecture/spec.md
//       (#"The record-list read MAY expose bounded window aggregate metadata").
const SUPPORTED_WINDOW_KINDS_PG = new Set(["none", "exact"]);

/**
 * Validate the requested window grade against the canonical `none|exact`
 * vocabulary. Empty / absent / `none` passes through (the server omits
 * `meta.window`); any other value is a typed invalid-query error. Mirrors the
 * SQLite path's `validateWindowKind`.
 */
function validateWindowKind(value: unknown): void {
  if (value === null || value === undefined || value === "") {
    return;
  }
  if (typeof value !== "string" || !SUPPORTED_WINDOW_KINDS_PG.has(value)) {
    throw invalidQueryError(`window must be one of: ${[...SUPPORTED_WINDOW_KINDS_PG].join(", ")}`);
  }
}


/**
 * Validate the canonical `sort` parameter against the manifest stream's
 * declared cursor field, and return the resolved direction the runtime
 * will apply. Mirrors `validateCanonicalSort` in records.ts for the
 * Postgres-backed path — sign-prefix controls direction, the only
 * advertised sortable field is the stream's cursor field, and anything
 * else is rejected with a typed `invalid_sort` error.
 *
 * Returns `null` when no `sort` is supplied, or
 *   `{ field, direction: 'ASC' | 'DESC' }`.
 */
function validateCanonicalSort(
  value: unknown,
  manifestStream: ManifestStream | null,
  grantStream?: StreamGrant | null
): ResolvedSort | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const raw = Array.isArray(value) ? value.join(",") : String(value);
  const entries = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    return null;
  }
  const cursorField = frozenSortField(manifestStream, grantStream);
  const sortableFields = cursorField ? new Set([cursorField]) : new Set<string>();
  let resolved: ResolvedSort | null = null;
  for (const entry of entries) {
    const direction = entry.startsWith("-") ? "DESC" : "ASC";
    const field = direction === "DESC" ? entry.slice(1) : entry;
    if (!field) {
      const err = invalidQueryError("Empty sort field", "invalid_sort");
      err.param = "sort";
      throw err;
    }
    if (sortableFields.size === 0 || !sortableFields.has(field)) {
      const err = invalidQueryError(
        `Sort field '${field}' is not advertised as sortable; check /v1/schema for the canonical sort vocabulary.`,
        "invalid_sort"
      );
      err.param = "sort";
      throw err;
    }
    if (resolved && resolved.direction !== direction) {
      const err = invalidQueryError(`Conflicting sort directions for field '${field}'`, "invalid_sort");
      err.param = "sort";
      throw err;
    }
    resolved = { direction, field };
  }
  return resolved;
}

function parsePageOrder(rawOrder: unknown): "ASC" | "DESC" {
  if (rawOrder === null || rawOrder === undefined || rawOrder === "") {
    return "DESC";
  }
  if (rawOrder === "asc") {
    return "ASC";
  }
  if (rawOrder === "desc") {
    return "DESC";
  }
  throw invalidQueryError("order must be asc or desc");
}

/**
 * Resolve the effective list order from the canonical `sort` parameter
 * and the legacy `order` parameter. Mirrors `resolveListOrder` in
 * records.ts: canonical `sort` wins; legacy `order` is honored only when
 * `sort` is absent; if both are sent and disagree, reject with
 * `invalid_sort` rather than silently picking one.
 */
function resolveListOrder(rawOrder: unknown, resolvedSort: ResolvedSort | null): "ASC" | "DESC" {
  if (resolvedSort) {
    if (rawOrder !== null && rawOrder !== undefined && rawOrder !== "") {
      const legacyOrder = parsePageOrder(rawOrder);
      if (legacyOrder !== resolvedSort.direction) {
        const err = invalidQueryError(
          `sort and order disagree: sort resolves to ${resolvedSort.direction}, order=${rawOrder}. Send only canonical \`sort\`.`,
          "invalid_sort"
        );
        err.param = "sort";
        throw err;
      }
    }
    return resolvedSort.direction;
  }
  return parsePageOrder(rawOrder);
}

function mergeMetaCount(existingMeta: unknown, count: unknown): JsonObject {
  const base: JsonObject =
    existingMeta && typeof existingMeta === "object" && !Array.isArray(existingMeta)
      ? { ...(existingMeta as JsonObject) }
      : {};
  base.count = count;
  return base;
}

function mergeMetaWindow(existingMeta: unknown, window: unknown): JsonObject {
  const base: JsonObject =
    existingMeta && typeof existingMeta === "object" && !Array.isArray(existingMeta)
      ? { ...(existingMeta as JsonObject) }
      : {};
  base.window = window;
  return base;
}
const KEY_SEPARATOR = "\u0001";
let postgresRecordSortBackfillPhaseHook: ((point: string, context: JsonObject) => Promise<void> | void) | null = null;

/** Test-only seam for deterministic registration/backfill ordering. */
export function __setPostgresRecordSortBackfillPhaseHookForTest(
  hook: ((point: string, context: JsonObject) => Promise<void> | void) | null
): void {
  postgresRecordSortBackfillPhaseHook = typeof hook === "function" ? hook : null;
}

async function maybePostgresRecordSortBackfillPhaseForTest(point: string, context: JsonObject): Promise<void> {
  await postgresRecordSortBackfillPhaseHook?.(point, context);
}

function decodeKey(keyStr: string): string | string[] {
  try {
    const parsed = JSON.parse(keyStr);
    return Array.isArray(parsed) ? parsed : keyStr;
  } catch {
    return keyStr;
  }
}

function getStreamGrant(grant: ConnectorGrant, stream: string): StreamGrant {
  const streamGrant = grant.streams.find((entry) => entry.name === stream);
  if (!streamGrant) {
    const err: PgQueryError = new Error(`Stream '${stream}' not in grant`);
    err.code = "grant_stream_not_allowed";
    throw err;
  }
  return streamGrant;
}

function getManifestStream(manifest: ConnectorManifest | null, stream: string): ManifestStream | null {
  return manifest?.streams?.find((entry) => entry.name === stream) || null;
}

function requiredFieldsFor(manifestStream: ManifestStream | null): string[] {
  return Array.isArray(manifestStream?.schema?.required) ? manifestStream.schema.required : [];
}

function primaryKeyFieldsFor(manifestStream: ManifestStream | null): string[] {
  const primary = manifestStream?.primary_key;
  if (Array.isArray(primary)) {
    return primary;
  }
  if (typeof primary === "string") {
    return [primary];
  }
  return ["id"];
}

function fieldsFor(
  streamGrant: StreamGrant,
  requestFields: string[] | null | undefined,
  requiredFields: string[]
): string[] | null {
  let effective: string[] | null = null;
  if (Array.isArray(streamGrant.fields) && streamGrant.fields.length > 0) {
    effective = [...streamGrant.fields];
  }
  if (Array.isArray(requestFields)) {
    if (effective) {
      const grantedFields = effective;
      const refusal = ungrantedFieldsError(requestFields, grantedFields);
      if (refusal) {
        throw refusal;
      }
      effective = requestFields.filter((field) => grantedFields.includes(field));
    } else {
      effective = [...requestFields];
    }
  }
  if (effective) {
    const seen = new Set(effective);
    // `fields` is the public projection. A resolved client grant has its
    // own `instance_ids` property and freezes that projection at grant
    // resolution, with its `required_fields`. Filtering and record identity are computed separately, so current
    // manifest requirements cannot add response fields. Owner grants carry neither and use the current manifest.
    for (const required of projectionRequiredFields(streamGrant, requiredFields)) {
      if (!seen.has(required)) {
        effective.push(required);
        seen.add(required);
      }
    }
  }
  return effective;
}

function projectFields(data: JsonObject | null, fields: string[] | null): JsonObject | null {
  if (!(fields && data)) {
    return data;
  }
  const out: JsonObject = {};
  for (const field of fields) {
    if (Object.hasOwn(data, field)) {
      out[field] = data[field];
    }
  }
  return out;
}

function primaryKeyText(data: JsonObject | null, recordKey: string, manifestStream: ManifestStream | null): string {
  const parts = primaryKeyFieldsFor(manifestStream).map((field) => {
    const value = data?.[field];
    return value === undefined || value === null ? recordKey : value;
  });
  return parts.map((part) => String(part ?? "")).join(KEY_SEPARATOR);
}

function cursorValue(data: JsonObject | null, manifestStream: ManifestStream | null): string | null {
  const field = manifestStream?.cursor_field;
  if (!field) {
    return null;
  }
  const value = data?.[field];
  return value === undefined || value === null ? null : utcSpelling(String(value));
}

// SEMANTIC time (when the thing happened) to stamp on a record at ingest, for
// the Explore merged-timeline sort. Resolves the declared event-time field, or
// when none is declared the manifest consent_time_field then cursor_field, from `data`, coerced epoch-aware, yielding
// SEMANTIC_TIME_UNKNOWN (empty string) when no semantic field is declared or the
// value is missing/unparseable/a sentinel. An unknown date is stored as ABSENT
// rather than backfilled with ingest time; readers COALESCE to emitted_at for
// ordering. Mirrors computeIngestSemanticTime in the SQLite path (records.ts)
// via the shared coercion leaf, so the two backends cannot drift apart.
function semanticTimeValue(data: unknown, manifestStream: ManifestStream | null): string {
  if (!data || typeof data !== "object") {
    return SEMANTIC_TIME_UNKNOWN;
  }
  return semanticTimeForStorage(data, {
    consentTimeField: manifestStream?.consent_time_field,
    cursorField: manifestStream?.cursor_field,
    eventTimeField: manifestStream?.event_time_field ?? declaredRecordEventTimeField(manifestStream),
  });
}

/** A stream's declaration, and a token that differs after every change of the connector's stored declaration. */
interface StreamDeclaration {
  revision: string | null;
  stream: ManifestStream | null;
}

const manifestStreamCache = new Map<string, StreamDeclaration>();

function manifestStreamFromFacts(facts: {
  appendOnly?: boolean;
  consentTimeField?: string | null;
  cursorField?: string | null;
  eventTimeField?: string | null;
  primaryKey?: string | string[] | null;
}): ManifestStream {
  return {
    ...(facts.consentTimeField ? { consent_time_field: facts.consentTimeField } : {}),
    ...(facts.cursorField ? { cursor_field: facts.cursorField } : {}),
    ...(facts.eventTimeField ? { event_time_field: facts.eventTimeField } : {}),
    ...(facts.primaryKey ? { primary_key: facts.primaryKey } : {}),
    ...(facts.appendOnly ? { semantics: "append_only" } : {}),
  };
}

function manifestStreamCacheKey(connectorId: string, stream: string): string {
  return `${connectorId}\u0000${stream}`;
}

export function invalidatePostgresRecordManifestCache(connectorId: string | null = null): void {
  if (!connectorId) {
    manifestStreamCache.clear();
    return;
  }
  const prefix = `${connectorId}\u0000`;
  for (const key of manifestStreamCache.keys()) {
    if (key.startsWith(prefix)) {
      manifestStreamCache.delete(key);
    }
  }
}

function normalizeManifestRow(row: PgRow | null | undefined): ConnectorManifest | null {
  if (!row?.manifest) {
    return null;
  }
  if (typeof row.manifest === "string") {
    try {
      return JSON.parse(row.manifest);
    } catch {
      return null;
    }
  }
  return row.manifest;
}

/** The mark of the stored declaration that `StreamDeclaration.revision` holds. */
export async function readPostgresDeclarationRevision(
  client: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> },
  connectorId: string
): Promise<string | null> {
  const { rows } = await client.query("SELECT xmin::text AS revision FROM connectors WHERE connector_id = $1", [
    connectorId,
  ]);
  return (rows[0] as { revision: string } | undefined)?.revision ?? null;
}

async function getCachedPostgresDeclaration(connectorId: string, stream: string): Promise<StreamDeclaration> {
  const key = manifestStreamCacheKey(connectorId, stream);
  const cached = manifestStreamCache.get(key);
  if (cached) {
    return cached;
  }

  const result = await postgresQuery(
    `SELECT manifest, xmin::text AS revision
       FROM connectors
      WHERE connector_id = $1`,
    [connectorId]
  );
  const manifest = normalizeManifestRow((result.rows[0] as PgRow | undefined) ?? undefined);
  const declaration = {
    revision: (result.rows[0]?.revision as string | undefined) ?? null,
    stream: getManifestStream(manifest, stream),
  };
  manifestStreamCache.set(key, declaration);
  return declaration;
}

function manifestConnectorId(manifest: ConnectorManifest | null | undefined): string | null {
  const raw = manifest?.connector_key || manifest?.connector_id;
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  return canonicalConnectorKey(raw) ?? raw.trim();
}

/**
 * Repair manifest-derived cursor values without entering the ingest writer
 * fence. Only a stream that holds a wrong value is repaired, page by page, so
 * no statement locks a whole stream. A manifest refresh can so restore the
 * canonical sort key while retrieval-index maintenance is intentionally
 * disabled.
 */
export async function postgresBackfillRecordCursorValuesForManifest(
  manifest: ConnectorManifest
): Promise<{ updated: number }> {
  if (!isPostgresStorageBackend()) {
    return { updated: 0 };
  }
  const connectorId = manifestConnectorId(manifest);
  if (!(connectorId && Array.isArray(manifest.streams))) {
    return { updated: 0 };
  }

  const streamFacts = manifest.streams
    .map((manifestStream) => ({
      cursorField: nonEmptyJsonField(manifestStream?.cursor_field),
      definition: recordDerivedColumnsStream(manifestStream),
      stream: typeof manifestStream?.name === "string" ? manifestStream.name : null,
    }))
    .filter((facts): facts is typeof facts & { cursorField: string; stream: string } =>
      Boolean(facts.stream && facts.cursorField)
    );

  const updated = await streamFacts.reduce(async (previous, { definition, stream, cursorField }) => {
    const total = await previous;
    // Reading takes no lock on the rows, and finds nothing in the usual case.
    const wrong = await postgresQuery(
      `SELECT DISTINCT connector_instance_id
         FROM records
        WHERE connector_id = $1
          AND stream = $2
          AND deleted = FALSE
          AND cursor_value IS DISTINCT FROM ${utcSpellingSql("(record_json ->> $3)")}`,
      [connectorId, stream, cursorField]
    );
    return wrong.rows.reduce(async (streamPrevious, { connector_instance_id: connectorInstanceId }) => {
      const streamTotal = await streamPrevious;
      const scope = { connectorId, connectorInstanceId: String(connectorInstanceId), stream };
      try {
        const budget: BulkChunkBudget = { chunkSize: RECORD_DERIVED_REPAIR_PAGE };
        return streamTotal + (await repairRecordDerivedColumnsStream({ ...scope, budget, manifest, manifestStream: definition }));
      } catch {
        // A sync holds the records, or the database is slow: the background repair does it, and tries again if it must.
        await withPostgresTransaction((client) =>
          // Values that are wrong for this field are known to be stored.
          markRecordDerivedRepairPendingPostgres(client, scope, new Date().toISOString(), { sortFieldChanged: true })
        );
        return streamTotal;
      }
    }, Promise.resolve(total));
  }, Promise.resolve(0));
  return { updated };
}

const RECORD_DERIVED_REPAIR_PAGE = 256;

/** The manifest-derived record columns for one stream, as `postgresRepairRecordDerivedColumnsPage` reads them. */
export function recordDerivedColumnsStream(manifestStream: unknown): ManifestStream {
  const candidate = (manifestStream ?? {}) as ManifestStream;
  return manifestStreamFromFacts({
    consentTimeField: nonEmptyJsonField(candidate.consent_time_field),
    cursorField: nonEmptyJsonField(candidate.cursor_field),
    eventTimeField: declaredRecordEventTimeField(candidate),
    primaryKey: primaryKeyFieldsFor(candidate),
  });
}

/**
 * Re-derive `cursor_value`, `primary_key_text` and `semantic_time` for up to
 * one page of a stream's records after `afterRecordKey`, in record-key order.
 * Each chunk is one fenced, set-based UPDATE in its own bulk transaction, and
 * unchanged rows are filtered out, so a rerun rewrites nothing it already
 * repaired. `withinChunk` runs inside each chunk's transaction (a durable
 * cursor advances with the rows it covers); throwing rolls that chunk back.
 *
 * The page read outside the transaction picks only record keys. Each chunk
 * reads `record_json` again under the connector-instance lock that every
 * record write takes, with the rows locked, and derives from that. A payload
 * read before the lock could be older than one an ingestion commits while the
 * repair waits, and would overwrite the newer payload's derived columns.
 */
export async function postgresRepairRecordDerivedColumnsPage(input: {
  readonly afterRecordKey: string | null;
  readonly budget: BulkChunkBudget;
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly manifest: Record<string, unknown>;
  readonly manifestStream: ManifestStream;
  readonly stream: string;
  readonly withinChunk?: (client: PostgresTransactionClient, lastRecordKey: string) => Promise<void>;
}): Promise<{ readonly done: boolean; readonly lastRecordKey: string | null; readonly updated: number }> {
  const { connectorId, connectorInstanceId, manifestStream, stream } = input;
  // Bounded like the chunk transactions below, so a page that stalls anywhere ends at the statement timeout and
  // cannot hold the one-repair-at-a-time chain for ever.
  const page = await postgresQueryBounded(
    `SELECT record_key
       FROM records
      WHERE connector_id = $1
        AND connector_instance_id = $2
        AND stream = $3
        AND deleted = FALSE
        AND ($4::text IS NULL OR record_key > $4)
      ORDER BY record_key
      LIMIT ${String(RECORD_DERIVED_REPAIR_PAGE)}`,
    [connectorId, connectorInstanceId, stream, input.afterRecordKey],
    postgresBulkStatementTimeoutMs()
  );
  const recordKeys = page.rows.map((row) => String(row.record_key));
  let updated = 0;
  await runBulkChunksWithinStatementBudget(recordKeys, input.budget, async (chunk) => {
    const result = await withPostgresBulkTransaction(
      async (client) => {
        await assertConnectorManifestStreamSubsetWithClient(client, connectorId, input.manifest);
        const current = await client.query(
          `SELECT record_key, record_json::text AS record_json
             FROM records
            WHERE connector_id = $1
              AND connector_instance_id = $2
              AND stream = $3
              AND record_key = ANY($4::text[])
              AND deleted = FALSE
            FOR UPDATE`,
          [connectorId, connectorInstanceId, stream, chunk]
        );
        const derived = current.rows.map((row) => {
          const data = filterRecordData(row.record_json);
          return {
            cursor: cursorValue(data, manifestStream),
            primary: primaryKeyText(data, row.record_key, manifestStream),
            recordKey: String(row.record_key),
            semanticTime: semanticTimeValue(data, manifestStream),
          };
        });
        const applied = await client.query(
          `UPDATE records r
              SET cursor_value = v.cursor_value, primary_key_text = v.primary_key_text, semantic_time = v.semantic_time
             FROM unnest($4::text[], $5::text[], $6::text[], $7::text[])
               AS v(record_key, cursor_value, primary_key_text, semantic_time)
            WHERE r.connector_id = $1
              AND r.connector_instance_id = $2
              AND r.stream = $3
              AND r.record_key = v.record_key
              AND r.deleted = FALSE
              AND (r.cursor_value IS DISTINCT FROM v.cursor_value
                OR r.primary_key_text IS DISTINCT FROM v.primary_key_text
                OR r.semantic_time IS DISTINCT FROM v.semantic_time)`,
          [
            connectorId,
            connectorInstanceId,
            stream,
            derived.map((entry) => entry.recordKey),
            derived.map((entry) => entry.cursor),
            derived.map((entry) => entry.primary),
            derived.map((entry) => entry.semanticTime),
          ]
        );
        const lastRecordKey = chunk.at(-1);
        if (input.withinChunk && lastRecordKey !== undefined) {
          await input.withinChunk(client, lastRecordKey);
        }
        return applied;
      },
      { lockConnectorInstanceId: connectorInstanceId }
    );
    updated += Number(result.rowCount || 0);
  });
  invalidatePostgresRecordManifestCache(connectorId);
  return {
    done: page.rows.length < RECORD_DERIVED_REPAIR_PAGE,
    lastRecordKey: recordKeys.at(-1) ?? input.afterRecordKey,
    updated,
  };
}

/** `postgresRepairRecordDerivedColumnsPage` for one stream of one connection, from its first record to its last. */
async function repairRecordDerivedColumnsStream(input: {
  readonly budget: BulkChunkBudget;
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly manifest: ConnectorManifest;
  readonly manifestStream: ManifestStream;
  readonly stream: string;
}): Promise<number> {
  const manifest = input.manifest as unknown as Record<string, unknown>;
  let afterRecordKey: string | null = null;
  let updated = 0;
  for (;;) {
    const page = await postgresRepairRecordDerivedColumnsPage({ ...input, afterRecordKey, manifest });
    updated += page.updated;
    if (page.done) {
      return updated;
    }
    afterRecordKey = page.lastRecordKey;
  }
}

export async function postgresBackfillRecordSortPositionsForManifest(
  manifest: ConnectorManifest
): Promise<{ updated: number }> {
  const connectorId = manifestConnectorId(manifest);
  if (!(connectorId && Array.isArray(manifest.streams))) {
    return { updated: 0 };
  }

  const streamFacts = manifest.streams
    .map((manifestStream) => ({
      consentTimeField: nonEmptyJsonField(manifestStream?.consent_time_field),
      cursorField: nonEmptyJsonField(manifestStream?.cursor_field),
      eventTimeField: declaredRecordEventTimeField(manifestStream),
      primaryKey: primaryKeyFieldsFor(manifestStream),
      stream: typeof manifestStream?.name === "string" ? manifestStream.name : null,
    }))
    .filter((facts): facts is typeof facts & { stream: string } => typeof facts.stream === "string");
  if (streamFacts.length === 0) {
    return { updated: 0 };
  }

  // Enumerate once, then retain one fence while repairing every manifest
  // stream for that instance. Cursor, primary key, and semantic time are all
  // manifest-derived durable facts; keep them coherent with one generation
  // without allocating a new record version or emitting a notification.
  const instances = await postgresQuery(
    `SELECT DISTINCT connector_instance_id
       FROM records
      WHERE connector_id = $1
        AND stream = ANY($2::text[])
      ORDER BY connector_instance_id`,
    [connectorId, streamFacts.map(({ stream }) => stream)]
  );
  const repairBudget: BulkChunkBudget = { chunkSize: RECORD_DERIVED_REPAIR_PAGE };
  const backfillStream = (connectorInstanceId: string, facts: (typeof streamFacts)[number]): Promise<number> =>
    repairRecordDerivedColumnsStream({
      budget: repairBudget,
      connectorId,
      connectorInstanceId,
      manifest,
      manifestStream: manifestStreamFromFacts(facts),
      stream: facts.stream,
    });
  const updated = await instances.rows.reduce(async (previous, { connector_instance_id: connectorInstanceId }) => {
    const total = await previous;
    if (!connectorInstanceId) {
      return total;
    }
    await maybePostgresRecordSortBackfillPhaseForTest("before-instance-fence", { connectorId, connectorInstanceId });
    const instanceUpdated = await withConnectorInstanceWrite(connectorInstanceId, async () => {
      await maybePostgresRecordSortBackfillPhaseForTest("inside-instance-fence", { connectorId, connectorInstanceId });
      return streamFacts.reduce(
        async (streamPrevious, facts) => (await streamPrevious) + (await backfillStream(connectorInstanceId, facts)),
        Promise.resolve(0)
      );
    }, undefined, { purpose: "other" });
    return total + instanceUpdated;
  }, Promise.resolve(0));
  invalidatePostgresRecordManifestCache(connectorId);
  return { updated };
}

/**
 * Resolve skipped final device-ingest keys from the current authoritative Postgres
 * projection and repair the manifest-derived columns in the same transaction.
 * The caller holds the connector-instance fence (or the records module has
 * re-entered it), so a retry cannot read one payload and repair indexes from a
 * different writer's payload. This is deliberately version-free: it repairs
 * cursor/primary-key/semantic facts only and never appends history or emits a
 * client event.
 */
type StorageTarget =
  | string
  | {
      connector_id?: string;
      connectorId?: string;
      connector_instance_id?: string;
      connectorInstanceId?: string;
    }
  | null
  | undefined;

interface DevicePrepareRecord {
  data?: JsonObject;
  emitted_at?: string;
  key: unknown;
  op?: "upsert" | "delete";
  stream: string;
}

interface DevicePreparePlanEntry {
  record: DevicePrepareRecord;
  [key: string]: unknown;
}

interface DeviceAttemptStreamFacts {
  consentTimeField?: string | null;
  cursorField?: string | null;
  eventTimeField?: string | null;
  primaryKey?: string | string[];
}

interface DeviceAttemptContext {
  /** See DeviceAttemptContext.declarationRevision in server/device-ingest-attempt-context.ts. */
  declarationRevision?: string | null;
  streams?: Record<string, DeviceAttemptStreamFacts>;
}

export function postgresPrepareDeviceFinalRecords(
  storageTarget: StorageTarget,
  plan: DevicePreparePlanEntry[],
  attemptContext: DeviceAttemptContext | null | undefined
): Promise<DevicePreparePlanEntry[]> {
  const connectorId = resolveStorageConnectorId(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId ?? "");
  return withPostgresTransaction(
    async (client) => {
      const result: DevicePreparePlanEntry[] = [];
      const resetGeneration = await readPostgresRecordResetGeneration(client, connectorInstanceId);
      await plan.reduce(async (previous, entry) => {
        await previous;
        const input = entry.record;
        const recordKey = encodeKey(input.key);
        const currentResult = await client.query(
          `SELECT record_json, emitted_at, deleted, version
           FROM records
          WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3
          FOR UPDATE`,
          [connectorInstanceId, input.stream, recordKey]
        );
        const current = currentResult.rows[0] || null;
        if (!current || current.deleted) {
          result.push({
            ...entry,
            record: { ...input, data: {}, op: "delete" },
            resetGeneration,
            version: current ? Number(current.version) : undefined,
          });
          return;
        }

        const data = (
          typeof current.record_json === "string" ? JSON.parse(current.record_json) : current.record_json
        ) as JsonObject;
        const facts = attemptContext?.streams?.[input.stream] ?? null;
        const manifestStream = facts ? manifestStreamFromFacts(facts) : null;
        const semanticTime = facts ? semanticTimeForStorage(data, facts) : SEMANTIC_TIME_UNKNOWN;
        const cursor = cursorValue(data, manifestStream);
        const primary = primaryKeyText(data, recordKey, manifestStream);
        await client.query(
          `UPDATE records
            SET cursor_value = $4,
                primary_key_text = $5,
                semantic_time = $6
          WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3
            AND deleted = FALSE
            AND (cursor_value, primary_key_text, semantic_time) IS DISTINCT FROM ($4, $5, $6)`,
          [connectorInstanceId, input.stream, recordKey, cursor, primary, semanticTime]
        );
        result.push({
          ...entry,
          record: {
            ...input,
            data,
            emitted_at: current.emitted_at || input.emitted_at,
            op: "upsert",
          },
          resetGeneration,
          version: Number(current.version),
        });
      }, Promise.resolve());
      return result;
    },
    { lockConnectorInstanceId: connectorInstanceId }
  );
}

function encodeCursor(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(token: string): JsonObject | null {
  try {
    return JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function responseRecord({
  stream,
  row,
  fields,
  identity = null,
}: {
  stream: string;
  row: PgRow;
  fields: string[] | null;
  identity?: RecordIdentity | null;
}): ResponseRecord {
  const record: ResponseRecord = {
    data: projectFields(row.record_json as JsonObject | null, fields),
    emitted_at: row.emitted_at,
    id: row.record_key,
    object: "record",
    stream,
  };
  // Only `postgresGetRecord`'s single-row query selects `record_json_bytes`;
  // list-path callers of this shared helper (queryPostgresChangesSince,
  // queryPostgresPagedRecords) do not, so `row.record_json_bytes` is
  // `undefined` there and this is a no-op — never a fabricated `0`.
  if (row.record_json_bytes !== undefined && row.record_json_bytes !== null) {
    record.record_json_bytes = Number(row.record_json_bytes);
  }
  decorateRecordWithConnectionIdentity(record, identity);
  return record;
}

function deletedResponseRecord({
  stream,
  row,
  identity = null,
}: {
  stream: string;
  row: Pick<PgRow, "deleted_at" | "emitted_at" | "record_key">;
  identity?: RecordIdentity | null;
}): ResponseRecord {
  const record: ResponseRecord = {
    deleted: true,
    deleted_at: row.deleted_at || row.emitted_at,
    emitted_at: row.emitted_at,
    id: row.record_key,
    object: "record",
    removal: "deleted",
    stream,
  };
  decorateRecordWithConnectionIdentity(record, identity);
  return record;
}

function leftQueryResponseRecord({
  stream,
  recordKey,
  identity,
}: {
  stream: string;
  recordKey: string;
  identity: RecordIdentity | null;
}): ResponseRecord {
  const record: ResponseRecord = { deleted: true, id: recordKey, object: "record", removal: "left_query", stream };
  decorateRecordWithConnectionIdentity(record, identity);
  return record;
}

/**
 * Attach canonical `connection_id` and the deprecated `connector_instance_id`
 * alias to a response record when the runtime knows the binding without
 * guessing. Mirrors `decorateRecordWithConnectionIdentity` in records.ts so
 * Postgres-backed responses match SQLite-backed responses.
 *
 * Spec: openspec/changes/canonicalize-public-read-contract/specs/
 *       reference-implementation-architecture/spec.md
 */
function decorateRecordWithConnectionIdentity(record: JsonObject | null, identity: RecordIdentity | null): void {
  if (!(record && identity)) {
    return;
  }
  const connectionId = typeof identity.connectionId === "string" ? identity.connectionId.trim() : "";
  if (connectionId) {
    record.connection_id = connectionId;
    record.connector_instance_id = connectionId;
    // instance_id is the grant's handle for this source instance. Grants carry
    // the stored connector instance id today; switch to clientVisibleInstanceId
    // when pairwise grants are wired.
    record.instance_id = connectionId;
  }
  const displayName = typeof identity.displayName === "string" ? identity.displayName.trim() : "";
  if (displayName) {
    record.display_name = displayName;
  }
}

function postgresRangeCastForField(fieldSchema: FieldSchema | null | undefined): string {
  const types = nonNullSchemaTypes(fieldSchema);
  if (types.size !== 1) {
    return "text";
  }
  const [only] = [...types];
  if (only === "integer" || only === "number") {
    return "numeric";
  }
  if (only === "string" && fieldSchema?.format === "date") {
    return "date";
  }
  if (only === "string" && fieldSchema?.format === "date-time") {
    return "timestamptz";
  }
  return "text";
}

function buildRangeFilterClauses(
  filter: CompiledFilter,
  rawFilter: Record<string, unknown> | null | undefined,
  params: unknown[]
): string[] {
  const rawOperators = rawFilter?.[filter.field];
  const rawOperatorMap: Record<string, unknown> =
    rawOperators && typeof rawOperators === "object" && !Array.isArray(rawOperators)
      ? (rawOperators as Record<string, unknown>)
      : {};
  const operators = filter.operators ?? {};
  const cast = postgresRangeCastForField(filter.fieldSchema);
  const fieldExpr = jsonStringExpr(filter.field);
  const instantCast = cast === "timestamptz" || cast === "date";
  const lhs = instantCast ? postgresInstantExpr(fieldExpr) : `${fieldExpr}::${cast}`;
  const clauses = [`record_json ? ${postgresJsonKeyLiteral(filter.field)}`, `${fieldExpr} IS NOT NULL`];
  // A date-only field must not admit a date-time as the same calendar day.
  if (cast === "date") {
    clauses.push(`${fieldExpr} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`);
  }
  for (const op of ["gte", "gt", "lte", "lt"]) {
    if (!Object.hasOwn(operators, op)) {
      continue;
    }
    const operator = { gt: ">", gte: ">=", lt: "<", lte: "<=" }[op];
    const value = Object.hasOwn(rawOperatorMap, op) ? rawOperatorMap[op] : operators[op];
    params.push(value);
    const bound = instantCast ? postgresInstantExpr(`$${params.length}::text`) : `$${params.length}::${cast}`;
    clauses.push(`${lhs} ${operator} ${bound}`);
  }
  return clauses;
}

function buildFilterClause(
  compiledFilters: CompiledFilter[],
  rawFilter: Record<string, unknown> | null | undefined,
  params: unknown[]
): string {
  if (!Array.isArray(compiledFilters) || compiledFilters.length === 0) {
    return "";
  }
  const clauses: string[] = [];
  for (const filter of compiledFilters) {
    assertNonEmptyJsonField(filter.field, "filter");
    if (filter.kind === "client") {
      continue;
    }
    if (filter.kind === "range") {
      clauses.push(...buildRangeFilterClauses(filter, rawFilter, params));
      continue;
    }
    const fieldExpr = jsonStringExpr(filter.field);
    params.push(filter.value);
    clauses.push(`${fieldExpr} = $${params.length}`);
  }
  return clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "";
}

export function __buildPostgresFilterClauseForTest(
  filter: Record<string, unknown>,
  streamGrant: StreamGrant,
  manifestStream: ManifestStream | null
): { clause: string; params: unknown[] } {
  const compiledFilters = compileRequestFilters(filter, streamGrant, manifestStream ?? {});
  const params: unknown[] = [];
  return {
    clause: buildFilterClause(compiledFilters, filter, params),
    params,
  };
}

/** The digits of a second below the millisecond in a stored field, as `subMillisecondDigits` reads them. Ordered as bytes. */
function postgresInstantDigitsExpr(field: string): string {
  return `(rtrim(coalesce(substring(${postgresTopLevelJsonExpr(field)} from ':[0-9]{2}[.][0-9]{3}([0-9]+)'), ''), '0') COLLATE "C")`;
}

/**
 * Compare a stored field with a grant bound. The JavaScript reader reads the bound, so it is never read a second way in
 * SQL. Only a bound with digits below a millisecond needs them compared: `(key, digits)` against its own pair. A bound it
 * cannot read is refused: `requireTimeConstraint` throws first for a stored grant, and this throws if one ever gets here.
 */
function grantTimeClause(field: string, timeExpr: string, operator: ">=" | "<", bound: string | null, params: unknown[]): string {
  const read = parseTimeBound(bound);
  if (read === null) {
    throw Object.assign(new Error("Grant time_constraint is malformed"), { code: "grant_invalid" });
  }
  const key = `$${params.push(read.key.toString())}::numeric`;
  return read.digits === ""
    ? `${timeExpr} ${operator} ${key}`
    : `(${timeExpr}, ${postgresInstantDigitsExpr(field)}) ${operator} (${key}, $${params.push(read.digits)}::text)`;
}

function appendGrantTimeClauses(
  whereParts: string[],
  params: unknown[],
  timeConstraint: NonNullable<EffectiveFilter["timeConstraint"]>
): void {
  const grantTimeExpr = postgresGrantTimeExpr(timeConstraint.field, timeConstraint.type);
  whereParts.push(`${grantTimeExpr} IS NOT NULL`);
  if (timeConstraint.since !== undefined) {
    whereParts.push(grantTimeClause(timeConstraint.field, grantTimeExpr, ">=", timeConstraint.since, params));
  }
  if (timeConstraint.until !== undefined) {
    whereParts.push(grantTimeClause(timeConstraint.field, grantTimeExpr, "<", timeConstraint.until, params));
  }
}

export function appendGrantVisibilityClauses(whereParts: string[], params: unknown[], effective: EffectiveFilter): void {
  if (effective.timeConstraint) {
    appendGrantTimeClauses(whereParts, params, effective.timeConstraint);
  }

  if (effective.resources && effective.resources.length > 0) {
    params.push(effective.resources);
    whereParts.push(`record_key = ANY($${params.length}::text[])`);
  }
}

export function __buildPostgresGrantVisibilityForTest(streamGrant: StreamGrant): {
  params: unknown[];
  whereParts: string[];
} {
  const whereParts: string[] = [];
  const params: unknown[] = [];
  appendGrantVisibilityClauses(whereParts, params, buildEffectiveFilter(streamGrant, {}) as unknown as EffectiveFilter);
  return { params, whereParts };
}

function isVisiblePostgresSnapshot(snapshot: RecordSnapshot | null, effective: EffectiveFilter): boolean {
  if (!snapshot || snapshot.deleted || !snapshot.data) {
    return false;
  }
  if (effective.resources && !effective.resources.includes(snapshot.record_key)) {
    return false;
  }
  if (!passesTimeConstraint(snapshot.data, effective.timeConstraint)) {
    return false;
  }
  return true;
}

async function getPostgresSnapshotAtVersion(
  client: PgClient,
  connectorInstanceId: string,
  stream: string,
  recordKey: string,
  version: number
): Promise<RecordSnapshot | null> {
  if (!Number.isInteger(version) || version < 0) {
    return null;
  }
  const result = await client.query(
    `SELECT version, record_json::text AS record_json, emitted_at, deleted, deleted_at, erased_kept_fields
       FROM record_changes
      WHERE connector_instance_id = $1
        AND stream = $2
        AND record_key = $3
        AND version <= $4
      ORDER BY version DESC
      LIMIT 1`,
    [connectorInstanceId, stream, recordKey, version]
  );
  const [row] = result.rows;
  if (!row) {
    return null;
  }
  return {
    data: filterRecordData(row.record_json),
    deleted: row.deleted === true,
    deleted_at: row.deleted_at ?? null,
    emitted_at: row.emitted_at,
    erasedKept: erasedKeptFields(row.erased_kept_fields),
    record_key: recordKey,
    version: Number(row.version),
  };
}

function nonEmptyJsonField(field: unknown): string | null {
  if (!(typeof field === "string" && field.length > 0)) {
    return null;
  }
  return field;
}

function recordOrderExpressions(
  manifestStream: ManifestStream | null, keyOrder = false, ownField: string | null = null
): { cursorSql: string; primarySql: string } {
  if (keyOrder) return { cursorSql: "NULL::text", primarySql: 'record_key COLLATE "C"' };
  if (ownField) return { cursorSql: `(${utcSpellingSql(jsonStringExpr(ownField))})`, primarySql: "primary_key_text" };
  const cursorField = nonEmptyJsonField(manifestStream?.cursor_field);
  return {
    cursorSql: cursorField ? "cursor_value" : "emitted_at",
    primarySql: "primary_key_text",
  };
}

const DEFAULT_UNINDEXED_LIST_TIMEOUT_MS = 5000;

/**
 * How long a page of a list that sorts by the value in each record may read, all its statements together. It sorts the
 * whole stream for each page: 200,000 records take about 0.4 s, or 1.4 s at 3 KB a record. A filter also reads the
 * records it refuses, about 30,000 a second. An operator with a slower database or a larger stream can raise it. It is
 * read for each page, so a test can lower it.
 */
function unindexedListTimeoutMs(): number {
  const configured = Number(process.env.PDPP_UNINDEXED_LIST_TIMEOUT_MS);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_UNINDEXED_LIST_TIMEOUT_MS;
}

/** A client whose statements share a deadline. The statement that passes it is cancelled. */
function withinTimeLimit(
  client: PoolClient, endsAt: number, timedOut: (cause?: unknown) => Error
): StoredSortReadClient {
  return {
    async query<Row extends QueryResultRow>(sql: string, params?: readonly unknown[]) {
      const left = Math.ceil(endsAt - performance.now());
      if (left <= 0) throw timedOut();
      await client.query(`SET LOCAL statement_timeout = ${left}`);
      return await client.query<Row>(sql, params?.slice()).catch((error: unknown) => {
        throw asPostgresStatementTimeoutError(error) ? timedOut(error) : error;
      });
    },
  };
}

function optionalListTookTooLong(cause?: unknown): Error {
  return Object.assign(new Error("This record list took too long to read", { cause }), { code: "record_list_timeout" });
}

function orderChanged(): PgQueryError {
  const message = "The order of these records changed since this cursor was made. Start again without a cursor";
  return Object.assign(new Error(message), { code: "invalid_cursor" });
}

/**
 * Waiting helps only while the stored sort values are being rebuilt. A stream whose definition now names another sort
 * field than the app's grant is sorted from the records for good, so the text says only what helps in both cases.
 */
function listTookTooLong(cause?: unknown): Error {
  const message =
    "This list took too long to read: its order has no index, so every page sorts the whole list. Without a filter it " +
    "is faster. The server's operator can allow more time with PDPP_UNINDEXED_LIST_TIMEOUT_MS";
  return Object.assign(new Error(message, { cause }), {
    code: "record_list_timeout",
    retry_after_seconds: 60,
  });
}

function jsonStringExpr(field: string): string {
  return postgresTopLevelJsonExpr(field);
}

function postgresTopLevelJsonExpr(field: string): string {
  assertNonEmptyJsonField(field, "json_string");
  return postgresRecordJsonTextExpression(field);
}

function postgresJsonKeyLiteral(field: string): string {
  assertNonEmptyJsonField(field, "json_key");
  return `'${field.replace(/'/g, "''")}'`;
}

/**
 * A stored date or date-time as an instant, decided the way `parseDateValue` (record-filters.ts) decides it and the
 * same in every database session time zone. The value is trimmed of ASCII whitespace; it must be an ISO date, or an
 * ISO date-time with a time of day, that names a day that exists; anything else is NULL, so the row is withheld. A
 * date is the UTC midnight of that day, a time with no zone is UTC, "Z" or an offset (at most 23:59) is exact, and
 * fractions are cut to milliseconds. A plain `text::timestamptz` would read a zoneless value in the session's zone
 * and would also accept "infinity" and "March 3, 2026", which the in-process reader withholds.
 */
export function postgresInstantExpr(textExpr: string): string {
  // Trimmed, and cut to three fraction digits before any cast: Postgres would otherwise round "...59.9999999" up
  // to the next second, where the in-process reader keeps the milliseconds.
  const trimmed = `regexp_replace(btrim(${textExpr}, E' \\t\\n\\r\\f\\x0B'), '([.][0-9]{3})[0-9]*', E'\\\\1')`;
  const time = "[Tt ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]+)?)?";
  const zone = "(Z|z|[+-]([01][0-9]|2[0-3])(:?[0-5][0-9])?)";
  const shape = `^[0-9]{4}-[0-9]{2}-[0-9]{2}(${time}${zone}?)?$`;
  const zoned = `^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ][0-9:.]+${zone}$`;
  // Postgres reads no offset of 16:00 or more, so that offset is taken off the time of day here.
  const wideOffset = "[+-](1[6-9]|2[0-3])(:?[0-5][0-9])?$";
  const local = `regexp_replace(${trimmed}, '${wideOffset}', '')`;
  const offsetPart = (pattern: string) => `coalesce(substring(${trimmed} from '${pattern}'), '0')::int`;
  const offset = `make_interval(hours => ${offsetPart("[+-]([0-9]{2}):?([0-9]{2})?$")}, mins => ${offsetPart("[+-][0-9]{2}:?([0-9]{2})$")})`;
  return `(CASE WHEN ${trimmed} ~ '${shape}' THEN
    CASE WHEN ${trimmed} ~ '${zoned}' AND ${trimmed} ~ '${wideOffset}' THEN
      CASE WHEN pg_input_is_valid(${local}, 'timestamp') THEN (date_trunc('milliseconds', (${local})::timestamp) AT TIME ZONE 'UTC')
        + (CASE WHEN ${trimmed} ~ '[+][0-9:]+$' THEN -1 ELSE 1 END) * ${offset} END
    WHEN ${trimmed} ~ '${zoned}' THEN
      CASE WHEN pg_input_is_valid(${trimmed}, 'timestamp with time zone') THEN date_trunc('milliseconds', (${trimmed})::timestamptz) END
    ELSE
      CASE WHEN pg_input_is_valid(${trimmed}, 'timestamp') THEN (date_trunc('milliseconds', (${trimmed})::timestamp) AT TIME ZONE 'UTC') END
    END
  END)`;
}

/**
 * A stored text as an instant key, the number `parseRecordInstantKeyBigInt` (record-filters.ts) computes: epoch
 * milliseconds times INSTANT_KEY_SCALE, with a valid leap second (23:59:60.fff UTC on a day in LEAP_SECOND_DAYS) in the
 * slots between `:59.999` and the next minute. `timestamptz` cannot hold second 60, so the leap second is read as
 * second 59 and moved. `type` is the grant's frozen type: the text must be a valid RFC 3339 value of it, or of either
 * type when the grant has none. Anything else is NULL, so the row is withheld.
 */
function postgresInstantKeyExpr(textExpr: string, type?: "date" | "date-time"): string {
  const t = `regexp_replace(${textExpr}, '([.][0-9]{3})[0-9]*', E'\\\\1')`;
  const isDate = `${textExpr} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`;
  const isDateTime = `${textExpr} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?([Zz]|[+-][0-9]{2}:[0-9]{2})$'`;
  const typeGate =
    type === "date"
      ? isDate
      : type === "date-time"
        ? isDateTime
        : type === undefined
          ? `(${isDate} OR ${isDateTime})`
          : "FALSE"; // a type that is neither is an unreadable constraint; `requireTimeConstraint` refuses it first
  const base = postgresInstantExpr(`regexp_replace(${t}, ':60', ':59')`);
  // The leap second read as second 59 is `23:59:59` UTC on a listed day; no other value is a valid `:60`. Compared as
  // timestamps, not text: the text of a timestamp changes with the session DateStyle.
  const leapSeconds = LEAP_SECOND_DAYS.map((day) => `timestamp '${day} 23:59:59'`).join(", ");
  const wholeSecondMs = `(extract(epoch from date_trunc('second', ${base})) * 1000)`;
  // Year 0000 is accepted by PostgreSQL and by no other reader here.
  return `(CASE WHEN ${typeGate} AND ${t} !~ '^0000' THEN
    CASE WHEN ${t} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ][0-9]{2}:[0-9]{2}:60' THEN
      CASE WHEN date_trunc('second', ${base} AT TIME ZONE 'UTC') IN (${leapSeconds})
      THEN (${wholeSecondMs} + 999) * ${INSTANT_KEY_SCALE}
        + rpad(coalesce(substring(${t} from ':60[.]([0-9]{1,3})'), '0'), 3, '0')::int + 1
      END
    ELSE round(extract(epoch from ${base}) * 1000) * ${INSTANT_KEY_SCALE}
    END
  END)`;
}

/**
 * A stored field as a `timestamptz` instant (`postgresInstantExpr`), for a caller that does arithmetic on it. It reads
 * no leap second and checks no type; a grant's visibility uses `postgresGrantTimeExpr`, which returns an instant key.
 */
export function postgresGrantInstantExpr(field: string): string {
  const literal = field.replace(/'/g, "''");
  return `(CASE WHEN jsonb_typeof(record_json->'${literal}') = 'string' THEN ${postgresInstantExpr(postgresTopLevelJsonExpr(field))} END)`;
}

export function postgresGrantTimeExpr(field: string, type?: "date" | "date-time"): string {
  const literal = field.replace(/'/g, "''");
  return `(CASE WHEN jsonb_typeof(record_json->'${literal}') = 'string' THEN ${postgresInstantKeyExpr(postgresTopLevelJsonExpr(field), type)} END)`;
}

function childResponseRecord({
  stream,
  row,
  fields,
}: {
  stream: string;
  row: PgRow;
  fields: string[] | null;
}): ResponseRecord {
  const rawData = filterRecordData(row.record_json);
  return {
    data: projectFields(rawData, fields),
    emitted_at: row.emitted_at,
    id: row.record_key,
    object: "record",
    stream,
  };
}

/**
 * Postgres equivalent of `records.ts#hydrateExpandedRelations`.
 *
 * For each requested expansion, runs one window-function batched query
 * to fetch child rows for the entire parent page in a single round
 * trip. Children are partitioned by foreign key and ranked by the child
 * stream's manifest-declared (cursor_field, primary_key) basis so the
 * per-parent slice and per-parent `has_more` signal match the SQLite
 * engine. Grant projection (`fields`, `time_constraint`, `resources`) is
 * enforced in SQL exactly as the SQLite path enforces it.
 *
 * Throws `invalid_expand` if the child manifest is missing or declares
 * a child stream whose foreign-key/primary-key fields fail the
 * literal top-level JSON-key validation.
 *
 * Spec: openspec/changes/add-postgres-expand-hydration/specs/
 *       reference-implementation-architecture/spec.md
 */
async function hydratePostgresExpandedRelations({
  connectorInstanceId,
  expansions,
  parentRows,
  manifest,
}: {
  connectorInstanceId: string;
  expansions: ExpansionEntry[];
  parentRows: ResponseRow[];
  manifest: ConnectorManifest | null;
}): Promise<void> {
  if (!(expansions.length && parentRows.length)) {
    return;
  }
  await sequentially(expansions, (expansion) =>
    hydratePostgresExpansion({ connectorInstanceId, expansion, manifest, parentRows })
  );
}

function resolvePostgresExpansionFields(
  expansion: ExpansionEntry,
  manifest: ConnectorManifest | null
): {
  childEffective: EffectiveFilter;
  childFields: string[] | null;
  childStream: string;
  cursorField: string | null;
  foreignKeyField: string;
  primaryKeyField: string;
} {
  const childStream = expansion.relationship.stream;
  const childManifestStream = manifest?.streams?.find((entry) => entry.name === childStream);
  if (!childManifestStream) {
    const err: PgQueryError = new Error(`Expand relation '${expansion.name}' targets unknown stream '${childStream}'`);
    err.code = "invalid_expand";
    throw err;
  }
  const foreignKeyField = expansion.relationship.foreign_key;
  assertNonEmptyJsonField(foreignKeyField, "foreign_key");
  if (typeof foreignKeyField !== "string") {
    throw invalidQueryError("Expand relation foreign_key must be a string", "invalid_expand");
  }
  let primaryKeyFields: string[];
  if (Array.isArray(childManifestStream.primary_key)) {
    primaryKeyFields = childManifestStream.primary_key;
  } else if (typeof childManifestStream.primary_key === "string") {
    primaryKeyFields = [childManifestStream.primary_key];
  } else {
    primaryKeyFields = ["id"];
  }
  if (primaryKeyFields.length === 0) {
    const err: PgQueryError = new Error(
      `Expand relation '${expansion.name}' child '${childStream}' is missing a primary_key`
    );
    err.code = "invalid_expand";
    throw err;
  }
  if (primaryKeyFields.length > 1) {
    const err: PgQueryError = new Error(
      `Expand relation '${expansion.name}' child '${childStream}' uses a multi-part primary_key (not implemented)`
    );
    err.code = "invalid_expand";
    throw err;
  }
  const [primaryKeyField] = primaryKeyFields;
  if (!primaryKeyField) {
    throw invalidQueryError("Expand relation primary_key is empty", "invalid_expand");
  }
  assertNonEmptyJsonField(primaryKeyField, "primary_key");
  const childRequiredFields = Array.isArray(childManifestStream.schema?.required)
    ? childManifestStream.schema.required
    : [];
  const childEffective = buildEffectiveFilter(
    expansion.childGrant,
    {},
    childRequiredFields
  ) as unknown as EffectiveFilter;
  return {
    childEffective,
    childFields: childEffective.fields ?? null,
    childStream,
    cursorField: childManifestStream.cursor_field || null,
    foreignKeyField,
    primaryKeyField,
  };
}

function attachPostgresExpansionRows(
  expansion: ExpansionEntry,
  parentRows: ResponseRow[],
  childFields: string[] | null,
  childStream: string,
  resultRows: PgRow[]
): void {
  const buckets = new Map<string, PgRow[]>();
  for (const row of resultRows) {
    const fk = row.__fk === null ? "" : String(row.__fk);
    if (!buckets.has(fk)) {
      buckets.set(fk, []);
    }
    buckets.get(fk)?.push(row);
  }
  for (const parentRow of parentRows) {
    if (!parentRow.responseRecord.expanded) {
      parentRow.responseRecord.expanded = {};
    }
    const matches = buckets.get(parentRow.record_key) || [];
    if (expansion.relationship.cardinality === "has_one") {
      const [first] = matches;
      parentRow.responseRecord.expanded[expansion.name] = first
        ? childResponseRecord({ fields: childFields, row: first, stream: childStream })
        : null;
      continue;
    }
    const sliced = matches.slice(0, expansion.limit);
    parentRow.responseRecord.expanded[expansion.name] = {
      data: sliced.map((row) => childResponseRecord({ fields: childFields, row, stream: childStream })),
      has_more: matches.length > expansion.limit,
      object: "list",
    };
  }
}

async function hydratePostgresExpansion({
  connectorInstanceId,
  expansion,
  parentRows,
  manifest,
  execute = postgresQuery,
}: {
  connectorInstanceId: string;
  expansion: ExpansionEntry;
  parentRows: ResponseRow[];
  manifest: ConnectorManifest | null;
  /** Runs the statement; a test passes one that records it instead of sending it. */
  execute?: (sql: string, params: unknown[]) => Promise<{ rows: PgRow[] }>;
}): Promise<void> {
  if (!parentRows.length) {
    return;
  }

  assertExpansionInstanceAuthorized(expansion.childGrant, connectorInstanceId);
  const { childEffective, childFields, childStream, cursorField, foreignKeyField, primaryKeyField } =
    resolvePostgresExpansionFields(expansion, manifest);

  const fkExpr = jsonStringExpr(foreignKeyField);
  const pkExpr = jsonStringExpr(primaryKeyField);

  // Build ORDER BY: cursor first (nulls last), then primary key.
  const orderByParts: string[] = [];
  if (cursorField) {
    const cursorExpr = jsonStringExpr(cursorField);
    orderByParts.push(`${cursorExpr} ASC NULLS LAST`);
  }
  orderByParts.push(`${pkExpr} ASC`);
  const orderBySql = orderByParts.join(", ");

  const params: unknown[] = [connectorInstanceId, childStream];
  const whereParts = ["connector_instance_id = $1", "stream = $2", "deleted = FALSE"];

  if (childEffective.timeConstraint) {
    appendGrantTimeClauses(whereParts, params, childEffective.timeConstraint);
  }

  if (childEffective.resources && childEffective.resources.length > 0) {
    params.push(childEffective.resources);
    whereParts.push(`record_key = ANY($${params.length}::text[])`);
  }

  // Parent foreign-key narrowing — one batched IN-list per relation.
  const parentKeys = parentRows.map((row) => row.record_key);
  params.push(parentKeys);
  whereParts.push(`${fkExpr} = ANY($${params.length}::text[])`);

  // Per-partition cap.
  //   has_one  → rn = 1   (take one per parent).
  //   has_many → rn <= limit + 1   (+1 gives the caller a `has_more` signal).
  const rankBound = expansion.relationship.cardinality === "has_one" ? 1 : expansion.limit + 1;
  params.push(rankBound);

  const sql = `
      WITH ranked AS (
        SELECT
          record_key,
          record_json,
          emitted_at,
          ${fkExpr} AS __fk,
          ROW_NUMBER() OVER (
            PARTITION BY ${fkExpr}
            ORDER BY ${orderBySql}
          ) AS __rn
        FROM records
        WHERE ${whereParts.join(" AND ")}
      )
      SELECT record_key, record_json, emitted_at, __fk
      FROM ranked
      WHERE __rn <= $${params.length}
    `;

  const result = await execute(sql, params);

  attachPostgresExpansionRows(expansion, parentRows, childFields, childStream, result.rows);
}

/**
 * Test seam: the statement and parameters `expand[]=<relation>` sends to PostgreSQL for the given parent keys. It runs
 * the real function with an executor that records the statement, so the test of the relationship-key index plans exactly
 * what the server sends. The statement is built, and so judged by the person-scope ratchet, in that one function.
 */
export async function __buildPostgresExpansionQueryForTest(args: {
  connectorInstanceId: string;
  grant: unknown;
  manifest: ConnectorManifest;
  parentKeys: string[];
  relation: string;
  stream: string;
}): Promise<{ params: unknown[]; sql: string }> {
  const manifestStream = args.manifest.streams?.find((entry) => entry.name === args.stream);
  const [expansion] = normalizeExpandRequest(
    { expand: args.relation } as unknown as Parameters<typeof normalizeExpandRequest>[0],
    args.stream,
    args.grant as Parameters<typeof normalizeExpandRequest>[2],
    manifestStream as unknown as Parameters<typeof normalizeExpandRequest>[3],
    "DESC"
  );
  if (!expansion) {
    throw new Error(`expand relation '${args.relation}' did not resolve`);
  }
  let captured: { params: unknown[]; sql: string } | null = null;
  await hydratePostgresExpansion({
    connectorInstanceId: args.connectorInstanceId,
    execute: async (sql, params) => {
      captured = { params, sql };
      return { rows: [] };
    },
    expansion,
    manifest: args.manifest,
    parentRows: args.parentKeys.map((record_key) => ({ record_key, responseRecord: {} }) as unknown as ResponseRow),
  });
  if (!captured) {
    throw new Error("the expansion sent no statement");
  }
  return captured;
}

/**
 * Atomically allocate the next stream version for a
 * `(connector_instance_id, stream)` pair, strictly above every durable
 * floor: the `version_counter` row, the max retained `record_changes`
 * version, and the max current `records` version.
 *
 * The plain `max_version + 1` counter bump is unsafe whenever the counter
 * has fallen *behind* the durable history/current state — observed live as
 * GitHub current-projection drift where `records.version` and
 * `record_changes.version` were already ahead of `version_counter.max_version`
 * (counter lagging by one). An unanchored-row self-heal then re-allocated an
 * already-used stream version, and the subsequent `record_changes` insert
 * collided on `PRIMARY KEY(connector_instance_id, stream, version)`, rejecting
 * the row inside an otherwise-"succeeded" batch.
 *
 * Construction (single statement, concurrency-safe):
 *   - `GREATEST(counter, max(record_changes.version), max(records.version))+1`
 *     is computed in one INSERT…ON CONFLICT…RETURNING. The two `MAX`
 *     subqueries are correlated to the scoped pair and `COALESCE`d to 0 so an
 *     empty history/current set degrades to the pure counter behavior.
 *   - On first allocation (no conflicting row) the floor is taken in the
 *     `VALUES` subselects; on conflict the `ON CONFLICT DO UPDATE` re-reads
 *     `version_counter.max_version` (now row-locked) and folds the same two
 *     floors back in.
 *   - Two concurrent allocators serialize on the `version_counter` row lock
 *     the upsert takes, and `version_counter.max_version` is always part of
 *     the `GREATEST`, so the second allocator observes the first's committed
 *     increment and cannot return the same version. The history/current
 *     floors only ever raise the result; they never let it repeat.
 *
 * Mirrors the SQLite reference allocator's intent (single durable
 * statement, no read-then-write window); the floor folding is Postgres-only
 * because the live drift was Postgres-only.
 */
/** Allocate `count` versions in a row. Returns the last one, and the clear of the source they come after. */
async function allocateNextVersion(
  client: PgClient,
  connectorId: string,
  connectorInstanceId: string,
  stream: string,
  count = 1
): Promise<{ resetGeneration: string; version: number }> {
  const result = await client.query(
    `INSERT INTO version_counter (connector_id, connector_instance_id, stream, max_version)
     VALUES (
       $1, $2, $3,
       GREATEST(
         0,
         COALESCE((SELECT MAX(version) FROM record_changes
                    WHERE connector_instance_id = $2 AND stream = $3), 0),
         COALESCE((SELECT MAX(version) FROM records
                    WHERE connector_instance_id = $2 AND stream = $3), 0)
       ) + $4::bigint
     )
     ON CONFLICT (connector_instance_id, stream) DO UPDATE
       SET max_version = GREATEST(
             version_counter.max_version,
             COALESCE((SELECT MAX(version) FROM record_changes
                        WHERE connector_instance_id = version_counter.connector_instance_id
                          AND stream = version_counter.stream), 0),
             COALESCE((SELECT MAX(version) FROM records
                        WHERE connector_instance_id = version_counter.connector_instance_id
                          AND stream = version_counter.stream), 0)
           ) + $4::bigint
     RETURNING max_version,
       (SELECT record_reset_generation::text FROM connector_instances WHERE connector_instance_id = $2) AS reset_generation`,
    [connectorId, connectorInstanceId, stream, count]
  );
  const allocated = result.rows[0]?.max_version;
  if (allocated === null) {
    throw new Error("Postgres version allocation returned no version");
  }
  return { resetGeneration: String(result.rows[0]?.reset_generation ?? "0"), version: Number(allocated) };
}

async function repairPostgresIdenticalIngest({
  client,
  connectorInstanceId,
  current,
  options,
  recordKey,
  stream,
  storedCursorValue,
  storedPrimaryKeyText,
  storedSemanticTime,
}: {
  client: PgClient;
  connectorInstanceId: string;
  current: PgRow | null;
  options: IngestOptions;
  recordKey: string;
  stream: string;
  storedCursorValue: string | null;
  storedPrimaryKeyText: string;
  storedSemanticTime: string | null;
}): Promise<"noop" | "normal" | "self_heal"> {
  if (!current || current.deleted || !current.is_identical) {
    return "normal";
  }
  const anchorResult = await client.query(
    `SELECT 1 FROM record_changes
      WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3 AND version = $4
      LIMIT 1`,
    [connectorInstanceId, stream, recordKey, current.version]
  );
  if (anchorResult.rows.length === 0) {
    return "self_heal";
  }
  if (options.attemptContext) {
    await client.query(
      `UPDATE records
          SET cursor_value = $4,
              primary_key_text = $5,
              semantic_time = $6
        WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3
          AND deleted = FALSE
          AND (cursor_value, primary_key_text, semantic_time) IS DISTINCT FROM ($4, $5, $6)`,
      [connectorInstanceId, stream, recordKey, storedCursorValue, storedPrimaryKeyText, storedSemanticTime]
    );
  }
  return "noop";
}

async function prunePostgresRecordChanges({
  changeHistoryLimit,
  client,
  connectorInstanceId,
  nextVersion,
  stream,
}: {
  changeHistoryLimit: number;
  client: PgClient;
  connectorInstanceId: string;
  nextVersion: number;
  stream: string;
}): Promise<{ bytes: number; rows: number }> {
  if (changeHistoryLimit <= 0) {
    return { bytes: 0, rows: 0 };
  }
  const cutoff = nextVersion - changeHistoryLimit;
  const pruned = await client.query(
    `SELECT COUNT(*)::bigint AS count,
            COALESCE(SUM(octet_length(COALESCE(record_json::text, ''))), 0)::bigint AS bytes
       FROM record_changes rc
      WHERE rc.connector_instance_id = $1 AND rc.stream = $2 AND rc.version <= $3
        AND NOT EXISTS (
          SELECT 1 FROM records r
           WHERE r.connector_instance_id = rc.connector_instance_id
             AND r.stream = rc.stream
             AND r.record_key = rc.record_key
             AND r.version = rc.version
        )
        AND EXISTS (
          SELECT 1 FROM record_changes n
           WHERE n.connector_instance_id = rc.connector_instance_id
             AND n.stream = rc.stream
             AND n.record_key = rc.record_key
             AND n.version > rc.version
             AND n.version <= $3
        )`,
    [connectorInstanceId, stream, cutoff]
  );
  // Pruning keeps an anchor per live key plus each key's newest row at or below
  // the horizon, so every cursor at or above the horizon can still be
  // reconstructed. MIN(version) in record_changes cannot say that (a cold
  // anchor pins it near 1), so record the horizon durably, in the transaction
  // that removes the rows. Cursors below it return cursor_expired.
  if (cutoff > 0) {
    await client.query(
      `UPDATE version_counter SET changes_floor = GREATEST(changes_floor, $3)
        WHERE connector_instance_id = $1 AND stream = $2`,
      [connectorInstanceId, stream, cutoff]
    );
  }
  await client.query(
    `DELETE FROM record_changes rc
     WHERE rc.connector_instance_id = $1 AND rc.stream = $2 AND rc.version <= $3
       AND NOT EXISTS (
         SELECT 1 FROM records r
          WHERE r.connector_instance_id = rc.connector_instance_id
            AND r.stream = rc.stream
            AND r.record_key = rc.record_key
            AND r.version = rc.version
       )
       AND EXISTS (
         SELECT 1 FROM record_changes n
          WHERE n.connector_instance_id = rc.connector_instance_id
            AND n.stream = rc.stream
            AND n.record_key = rc.record_key
            AND n.version > rc.version
            AND n.version <= $3
       )`,
    [connectorInstanceId, stream, cutoff]
  );
  return {
    bytes: Number(pruned.rows[0]?.bytes || 0),
    rows: Number(pruned.rows[0]?.count || 0),
  };
}

async function writePostgresIngestMutation({
  client,
  connectorId,
  connectorInstanceId,
  effectiveEmittedAt,
  nextVersion,
  op,
  recordJson,
  recordKey,
  stream,
  storedCursorValue,
  storedPrimaryKeyText,
  storedSemanticTime,
  current,
}: {
  client: PgClient;
  connectorId: string | null;
  connectorInstanceId: string;
  effectiveEmittedAt: string;
  nextVersion: number;
  op: "upsert" | "delete";
  recordJson: string | null;
  recordKey: string;
  stream: string;
  storedCursorValue: string | null;
  storedPrimaryKeyText: string;
  storedSemanticTime: string | null;
  current: PgRow | null;
}): Promise<number> {
  let nextRecordJsonBytes = 0;
  if (op === "delete") {
    await client.query(
      `UPDATE records
       SET connector_id = $6, deleted = TRUE, deleted_at = $4, emitted_at = $4, version = $5
       WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3`,
      [connectorInstanceId, stream, recordKey, effectiveEmittedAt, nextVersion, connectorId]
    );
    await client.query(
      `INSERT INTO record_changes
         (connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at, deleted, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, TRUE, $7)`,
      [
        connectorId,
        connectorInstanceId,
        stream,
        recordKey,
        nextVersion,
        JSON.stringify(current?.record_json),
        effectiveEmittedAt,
      ]
    );
  } else {
    const stored = await client.query(
      `INSERT INTO records
         (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, deleted_at, cursor_value, primary_key_text, semantic_time, first_copied_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, FALSE, NULL, $8, $9, $10, $11)
       ON CONFLICT (connector_instance_id, stream, record_key) DO UPDATE
         SET connector_id = EXCLUDED.connector_id,
             record_json = EXCLUDED.record_json,
             emitted_at = EXCLUDED.emitted_at,
             version = EXCLUDED.version,
             deleted = FALSE,
             deleted_at = NULL,
             cursor_value = EXCLUDED.cursor_value,
             primary_key_text = EXCLUDED.primary_key_text,
             semantic_time = EXCLUDED.semantic_time
       RETURNING COALESCE(octet_length(record_json::text), 0)::bigint AS record_json_bytes`,
      [
        connectorId,
        connectorInstanceId,
        stream,
        recordKey,
        recordJson,
        effectiveEmittedAt,
        nextVersion,
        storedCursorValue,
        storedPrimaryKeyText,
        storedSemanticTime,
        // first_copied_at is this server's clock at the first copy, never the envelope's emitted_at.
        // Only the INSERT branch writes it; DO UPDATE keeps the stored value.
        firstCopiedAtNow(effectiveEmittedAt),
      ]
    );
    nextRecordJsonBytes = Number(stored.rows[0]?.record_json_bytes || 0);
    await client.query(
      `INSERT INTO record_changes
         (connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at, deleted, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, FALSE, NULL)`,
      [connectorId, connectorInstanceId, stream, recordKey, nextVersion, recordJson, effectiveEmittedAt]
    );
  }

  return nextRecordJsonBytes;
}

type PostgresTransactionClient = Parameters<Parameters<typeof withPostgresTransaction>[0]>[0];

// Run-admission fence: `FOR UPDATE` takes Postgres' row lock on this run's
// run_history row, so this SELECT blocks until any concurrent terminal write
// (writePostgresRunHistoryForSpineEvent's `UPDATE ... WHERE status='running'`,
// which takes the same row lock implicitly) commits or rolls back —
// whichever transaction reaches the row first wins, giving a linearized
// ordering rather than a check-then-write race. Fails CLOSED: a caller that
// supplies a runId is asserting run-bound ingestion, and runtime/index.ts
// always awaits the run.started spine write (which durably inserts this row
// with status='running') before spawning the child that could ever call
// flushBatch — so a genuine run-bound write is guaranteed to find its row. A
// missing row for a supplied runId means the id is spoofed, mistyped, or
// belongs to a run this process never started; none of those should be
// admitted. Must be called from inside the same transaction as the mutation
// it guards. See harden-ingest-run-admission-fence.
async function assertPostgresRunStillAdmitted(
  client: PostgresTransactionClient,
  runId: string | null | undefined,
  connectorInstanceId: string
): Promise<void> {
  if (!runId) {
    return;
  }
  const runStatusResult = await client.query<{ status: string }>(
    "SELECT status FROM run_history WHERE run_id = $1 AND connector_instance_id = $2 FOR UPDATE",
    [runId, connectorInstanceId]
  );
  const runStatus = runStatusResult.rows[0]?.status;
  if (!runStatus || runStatus !== "running") {
    throw new RecordIngestRunTerminalError(runId);
  }
}

/**
 * Opt-in re-check, inside the SAME locked transaction as the mutation it
 * guards, that the `connector_instances` row still exists AND is in a
 * writable lifecycle state before writing. Mirrors
 * `assertPostgresRunStillAdmitted`'s shape and rationale: the
 * transaction-scoped advisory lock (`lockConnectorInstanceId`) only
 * serializes THIS transaction against another writer for the SAME
 * connector instance — it does not, on its own, reject a write whose
 * transaction starts fresh AFTER a concurrent delete already committed and
 * removed the row, or after a concurrent revoke already committed and
 * flipped its status. Re-checking inside every locked transaction (not once
 * before a whole batch) closes that TOCTOU for EVERY record in a batch, not
 * only the first — see server/records.ts's `assertConnectorInstanceWritable`
 * for the pre-transaction-native single-check precedent this replaces.
 *
 * `revoked` is the only status this rejects (2026-08-10 revise): revoke is
 * the terminal "stop collecting" signal (server/routes/owner-connection-revoke.ts),
 * so a write racing a concurrent revoke must not durably land after the
 * owner revoked it. `active` and `draft` both admit writes -- `draft` is the
 * pre-activation state a static-secret connection's first successful ingest
 * itself must be able to reach (activateDraft flips draft -> active only
 * AFTER a write succeeds), so rejecting `draft` here would make that
 * connect path unable to ever complete. `paused` is deliberately left
 * unaffected: it is a scheduler/refresh-run policy signal (whether to
 * auto-run collection), not a per-write admission gate, and no caller of
 * this assertion has ever depended on `paused` refusing writes -- narrowing
 * to that state without evidence a fresh defect exists there is out of
 * scope for this fix. See harden-connector-instance-write-fence-transaction-native.
 */
// Test-only fault seam mirroring records.ts's admission-phase hooks. Fires
// with `{ connectorInstanceId }` at point
// `"after-connector-instance-admission-lock"`, right after this transaction
// has taken Postgres' row lock on the connector_instances row (below) but
// before the writable-status assertion runs. Lets a test suspend a writer
// here, attempt a concurrent revoke (which must block on the same row lock),
// then resume -- proving the lock genuinely serializes admission against a
// concurrent revoke rather than merely re-checking a stale read.
type PostgresAdmissionLockedPhaseHook = (point: string, context: Record<string, unknown>) => Promise<void> | void;
let postgresAdmissionLockedPhaseHook: PostgresAdmissionLockedPhaseHook | null = null;

export function __setPostgresAdmissionLockedPhaseHookForTest(hook: unknown): void {
  postgresAdmissionLockedPhaseHook = typeof hook === "function" ? (hook as PostgresAdmissionLockedPhaseHook) : null;
}

async function maybeAfterConnectorInstanceAdmissionLockPhase(
  point: string,
  context: Record<string, unknown>
): Promise<void> {
  await postgresAdmissionLockedPhaseHook?.(point, context);
}

async function assertPostgresConnectorInstanceWritable(
  client: PostgresTransactionClient,
  connectorInstanceId: string
): Promise<void> {
  const {
    rows: [row],
  } = await client.query<{ status: string }>(
    "SELECT status FROM connector_instances WHERE connector_instance_id = $1 FOR UPDATE",
    [connectorInstanceId]
  );
  await maybeAfterConnectorInstanceAdmissionLockPhase("after-connector-instance-admission-lock", {
    connectorInstanceId,
  });
  assertConnectorInstanceWritableStatus(row?.status ?? null, connectorInstanceId);
  await assertPostgresConnectionOwnerMayWrite(client, connectorInstanceId);
}

/** Everything a write needs that comes from the sent record and its declaration, not from what is stored. */
async function preparePostgresIngest(connectorId: string | null, record: IngestRecord, options: IngestOptions) {
  const { stream, key, data, emitted_at: emittedAt, op = "upsert" } = record;
  const recordKey = encodeKey(key);
  const recordJson = data ? JSON.stringify(data) : null;

  // Validate record identity against the manifest-declared primary_key (covers
  // non-`id` and compound keys), via the same shared guard the SQLite store
  // uses. Falls back to the legacy data.id check when no primary_key is known.
  const attemptStreamFacts = options.attemptContext?.streams?.[stream] ?? null;
  const resolvedConnectorId = connectorId ?? "";
  // Everything below comes from one reading of the declaration, and the save checks that it is still the stored one
  // (`assertPostgresDeclarationUnchanged`). A device batch brings its own facts and the revision they were read from;
  // only its missing fields are looked up.
  const frozenRevision = attemptStreamFacts ? options.attemptContext?.declarationRevision : undefined;
  const declaration =
    attemptStreamFacts && record.missing_fields === undefined
      ? null
      : await getCachedPostgresDeclaration(resolvedConnectorId, stream);
  const identityManifestStream = attemptStreamFacts
    ? manifestStreamFromFacts(attemptStreamFacts)
    : (declaration?.stream ?? null);
  // A delete by stored id has only the key: there is no producer data to check,
  // and a record stored before the guard tightened must stay deletable.
  // Raised inside the write below, after it has seen whether the owner deleted this key: a copy of an owner-deleted
  // record is ignored, not refused.
  const identityError = options.keyIsStored
    ? null
    : recordIdentityError(normalizePrimaryKey(identityManifestStream?.primary_key), key, data ?? null);
  const appendOnly = isAppendOnlyStream(identityManifestStream);

  const effectiveEmittedAt = emittedAt || nowIso();
  const manifestStream = op === "delete" || identityError ? null : identityManifestStream;
  const storedCursorValue = op === "delete" ? null : cursorValue(data ?? null, manifestStream);
  const storedPrimaryKeyText = op === "delete" ? recordKey : primaryKeyText(data ?? null, recordKey, manifestStream);
  const storedSemanticTime = op === "delete" ? null : attemptStreamFacts
    ? semanticTimeForStorage(data, attemptStreamFacts)
    : semanticTimeValue(data ?? null, manifestStream);
  return {
    appendOnly,
    /** What this was prepared under. Empty when a caller gave facts of its own and no revision. */
    declarations: [
      ...(declaration ? [declaration] : []),
      ...(frozenRevision === undefined ? [] : [{ revision: frozenRevision, stream: identityManifestStream }]),
    ] satisfies StreamDeclaration[],
    declaredFields: record.missing_fields === undefined ? null : declaration?.stream?.schema?.properties,
    effectiveEmittedAt,
    identityError,
    identityManifestStream,
    op,
    recordJson,
    recordKey,
    /** Log a time the declaration calls for and the record does not have. Call it once for each record that is written. */
    reportInvalidTime: () => {
      if (op !== "delete" && !identityError) {
        reportInvalidRecordTime({
          connectorId: resolvedConnectorId,
          data,
          field: manifestStream?.consent_time_field,
          recordKey,
          stream,
        });
      }
    },
    storedCursorValue,
    storedPrimaryKeyText,
    storedSemanticTime,
    stream,
  };
}

/** Whether a sync asked to delete this record (server/stores/requested-deletion-store.ts), read with the record. */
const DELETION_ASKED_SQL = `, EXISTS (SELECT 1 FROM connector_requested_deletions d
              WHERE d.connector_instance_id = records.connector_instance_id AND d.stream = records.stream
                AND d.record_key = records.record_key) AS deletion_asked`;

export function postgresIngestRecord(
  scope: SystemScope,
  storageTarget: StorageTarget,
  record: IngestRecord,
  options: IngestOptions = {}
): Promise<IngestOutcome> {
  return withOneMoreAttempt(() => prepareAndSavePostgresRecord(scope, storageTarget, record, options));
}

async function prepareAndSavePostgresRecord(
  scope: SystemScope,
  storageTarget: StorageTarget,
  record: IngestRecord,
  options: IngestOptions
): Promise<IngestOutcome> {
  const connectorId = resolveStorageConnectorId(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId ?? "");
  const resolvedConnectorId = connectorId ?? "";
  const changeHistoryLimit = getChangeHistoryLimit();
  const prepared = await preparePostgresIngest(connectorId, record, options);
  const {
    appendOnly,
    declaredFields,
    effectiveEmittedAt,
    identityError,
    identityManifestStream,
    op,
    recordJson,
    recordKey,
    storedCursorValue,
    storedPrimaryKeyText,
    storedSemanticTime,
    stream,
  } = prepared;

  crashPoint("ingest:before-write-transaction");
  const outcome = await withPostgresTransaction<DurableIngestOutcome>(
    async (client) => {
      await options.beforeRowLocks?.(client);
      if (options.requireConnectionAdmission) {
        await assertPostgresConnectorInstanceWritable(client, connectorInstanceId);
      }
      await assertPostgresRunStillAdmitted(client, options.runId, connectorInstanceId);
      await assertPostgresDeclarationUnchanged(client, resolvedConnectorId, [prepared], options);
      const finishDurableOutcome = async (value: DurableIngestOutcome): Promise<DurableIngestOutcome> => {
        if (options.deviceReservation) {
          await advancePostgresDeviceIngestPrefix(
            client,
            options.deviceReservation,
            options.deviceReservation.inputIndex
          );
        }
        if (options.provenance) {
          await recordProvenancePostgres(scope, client, connectorInstanceId, options.provenance, [record]);
        }
        return value;
      };
      // No-op equivalence is computed at the `jsonb` level via a server-side
      // `record_json = $::jsonb` comparison. The naive `JSON.stringify` of
      // the JS object node-postgres parses out of jsonb does not round-trip
      // to the bytes the connector emitted: Postgres' `::text` output adds
      // whitespace and the parsed object's key order matches Postgres'
      // internal storage. Either gap silently turns identical re-ingests
      // into version churn, observed in production as Slack `workspace`
      // accumulating 31k+ versions of the same payload. `jsonb` equality is
      // structural and ignores both incidental layout differences.
      const replacedBy =
        op === "delete" && record.replaced_by !== undefined ? replacementKeys(record.replaced_by, recordKey) : undefined;
      // How many of the replacements are settled (isStoredOrOwnerDeleted), read under the same connection lock. Any other
      // write asks for its own row only.
      const settledReplacements = replacedBy
        ? `, (SELECT count(*)::int FROM records
              WHERE connector_instance_id = $1 AND stream = $2 AND record_key = ANY($5::text[])
                AND (NOT deleted OR ${OWNER_HELD_ROW_SQL})) AS settled_replacements`
        : "";
      const currentResult = await client.query(
        `SELECT record_json,
              deleted,
              version,
              erased_kept_fields,
              primary_key_text,
              COALESCE(octet_length(record_json::text), 0)::bigint AS record_json_bytes,
              ($4::jsonb IS NOT DISTINCT FROM record_json) AS is_identical
              ${settledReplacements}${op === "delete" ? "" : DELETION_ASKED_SQL}
       FROM records
       WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3
       FOR UPDATE`,
        [connectorInstanceId, stream, recordKey, recordJson, ...(replacedBy ? [replacedBy] : [])]
      );
      const current = currentResult.rows[0] || null;

      const requestedKey = { connectorInstanceId, recordKey, stream };
      if (
        options.approvedDeletion &&
        !(await isDeletionApprovedPostgres(scope, client, requestedKey))
      ) {
        return finishDurableOutcome({ kind: "noop" });
      }
      if (options.approvedDeletion || current?.deletion_asked) {
        await forgetDeletionsPostgres(scope, client, connectorInstanceId, [{ recordKey, stream }]);
      }
      if (op !== "delete" && ownerDeleteHoldsKey(current)) {
        return finishDurableOutcome({ kind: "noop" });
      }
      if (identityError && !options.approvedDeletion) {
        throw identityError;
      }
      if (op === "delete" && options.eraseContent && current?.deleted && !ownerDeleteHoldsKey(current)) {
        // The source deleted it and its content is still here. The owner's delete erases that, with no new version:
        // apps were already told of the delete.
        await markSearchIndexDirtyPostgres(
          client,
          { connectorId: resolvedConnectorId, connectorInstanceId, stream },
          nowIso(),
          false
        );
        const erasedOnly = await options.eraseContent(client, {
          consentTimeField: identityManifestStream?.consent_time_field,
          primaryKey: normalizePrimaryKey(identityManifestStream?.primary_key),
          primaryKeyText: current.primary_key_text == null ? null : String(current.primary_key_text),
        });
        await applyRetainedSizeDeltaWithin(client, {
          connectorId,
          connectorInstanceId,
          currentRecordJsonBytesDelta: 0,
          recordCountDelta: 0,
          recordHistoryCountDelta: 0,
          recordHistoryJsonBytesDelta: erasedOnly.historyBytesDelta,
          blobBytesDelta: -erasedOnly.blobBytes,
          blobCountDelta: -erasedOnly.blobCount,
          recordRejectionCountDelta: -erasedOnly.rejectionCount,
          recordRejectionPayloadBytesDelta: -erasedOnly.rejectionBytes,
          stream,
        });
        return finishDurableOutcome({
          kind: "changed",
          op,
          retainedSizeDeltaApplied: true,
          selfHeal: false,
          version: Number(current.version),
        });
      }
      if (op === "delete" && (!current || current.deleted)) {
        return finishDurableOutcome({ kind: "noop" });
      }
      if (isDeletionToDecide(record, options)) {
        await askDeletionPostgres(
          scope,
          client,
          {
            ...requestedKey,
            device: options.deviceReservation,
            emittedAt: effectiveEmittedAt,
            runId: options.runId ?? null,
          },
          nowIso()
        );
        return finishDurableOutcome({ kind: "noop" });
      }
      if (!current && options.deviceReservation?.savedInputIndexes?.has(options.deviceReservation.inputIndex)) {
        return finishDurableOutcome({ kind: "noop" });
      }
      if (
        op !== "delete" &&
        record.only_if_absent &&
        current &&
        !current.deleted &&
        storedCopyStays(record, current.record_json, declaredFields)
      ) {
        return finishDurableOutcome({ kind: "noop" });
      }
      if (replacedBy !== undefined && (!replacedBy || current?.settled_replacements !== replacedBy.length)) {
        return finishDurableOutcome({ kind: "noop" });
      }

      const ingestDisposition =
        op === "delete"
          ? "normal"
          : await repairPostgresIdenticalIngest({
              client,
              connectorInstanceId,
              current,
              options,
              recordKey,
              storedCursorValue,
              storedPrimaryKeyText,
              storedSemanticTime,
              stream,
            });
      // The stored record of an append-only stream stays as it is: no version and no change-history row, so neither
      // the changed-write path nor re-anchoring applies.
      if (appendOnly && op !== "delete" && current && !current.deleted) {
        return finishDurableOutcome({ kind: current.is_identical ? "noop" : "conflict" });
      }
      if (ingestDisposition === "noop") {
        return finishDurableOutcome({ kind: "noop" });
      }
      const selfHeal = ingestDisposition === "self_heal";

      if (op === "delete" && !options.approvedDeletion) {
        await removeOutsideSyncPostgres(scope, client, requestedKey);
      }
      const allocated = await allocateNextVersion(client, resolvedConnectorId, connectorInstanceId, stream);
      const nextVersion = allocated.version;
      crashPoint("ingest:after-version-allocation");
      const currentRecordJsonBytes = current && !current.deleted ? Number(current.record_json_bytes || 0) : 0;
      const nextRecordJsonBytes = await writePostgresIngestMutation({
        client,
        connectorId,
        connectorInstanceId,
        current,
        effectiveEmittedAt,
        nextVersion,
        op,
        recordJson,
        recordKey,
        storedCursorValue,
        storedPrimaryKeyText,
        storedSemanticTime,
        stream,
      });
      crashPoint("ingest:after-record-write");

      // Scope-keyed dirty mark, inside the SAME transaction/client as the
      // record mutation above: this scope's lexical/semantic index may now be
      // stale. See server/stores/search-index-dirty-store.ts.
      await markSearchIndexDirtyPostgres(
        client,
        { connectorId: resolvedConnectorId, connectorInstanceId, stream },
        nowIso(),
        false
      );
      crashPoint("ingest:after-dirty-mark");

      // The delete is permanent: the content of the row and of every version goes in this same transaction.
      const erased = await options.eraseContent?.(client, {
        consentTimeField: identityManifestStream?.consent_time_field,
        deleteVersion: nextVersion,
        primaryKey: normalizePrimaryKey(identityManifestStream?.primary_key),
        primaryKeyText: current?.primary_key_text == null ? null : String(current.primary_key_text),
      });

      const insertedChangeJsonBytes =
        erased?.historyBytesDelta ?? (op === "delete" ? currentRecordJsonBytes : nextRecordJsonBytes);
      const { bytes: prunedBytesForDelta, rows: prunedRowsForDelta } = await prunePostgresRecordChanges({
        changeHistoryLimit,
        client,
        connectorInstanceId,
        nextVersion,
        stream,
      });

      const retainedSizeDelta = {
        connectorId,
        connectorInstanceId,
        currentRecordJsonBytesDelta:
          op === "delete" ? -currentRecordJsonBytes : nextRecordJsonBytes - currentRecordJsonBytes,
        recordCountDelta: (() => {
          if (op === "delete") {
            return -1;
          }
          if (current?.deleted) {
            return 1;
          }
          return current ? 0 : 1;
        })(),
        recordHistoryCountDelta: 1 - prunedRowsForDelta,
        recordHistoryJsonBytesDelta: insertedChangeJsonBytes - prunedBytesForDelta,
        ...(erased
          ? {
              blobBytesDelta: -erased.blobBytes,
              blobCountDelta: -erased.blobCount,
              recordRejectionCountDelta: -erased.rejectionCount,
              recordRejectionPayloadBytesDelta: -erased.rejectionBytes,
            }
          : {}),
        stream,
      };
      // The size delta commits with the record it describes. If it cannot be applied, the rows are marked for a
      // refresh in this same transaction; if even that fails, the write fails. Nothing is left for after the commit.
      await applyRetainedSizeDeltaWithin(client, retainedSizeDelta);

      crashPoint("ingest:before-commit");
      return finishDurableOutcome({
        kind: "changed",
        op,
        retainedSizeDeltaApplied: true,
        selfHeal,
        resetGeneration: allocated.resetGeneration,
        version: nextVersion,
      });
    },
    { lockConnectorInstanceId: connectorInstanceId }
  );
  crashPoint("ingest:after-commit-before-ack");
  prepared.reportInvalidTime();

  if (outcome.kind === "noop") {
    return { accepted: true, changed: false };
  }
  if (outcome.kind === "conflict") {
    return { accepted: true, changed: false, conflict: true };
  }
  // Preserve the version allocated by the authoritative transaction until the
  // composition seam has emitted its after-commit notification.  HTTP callers
  // do not serialize this adapter result, but dropping the field here made
  // every PostgreSQL notification publish version 0 while SQLite published the
  // real stream version.
  const result: IngestOutcome = {
    accepted: true,
    changed: true,
    ...(outcome.retainedSizeDelta ? { retainedSizeDelta: outcome.retainedSizeDelta } : {}),
    ...(outcome.retainedSizeDeltaApplied ? { retainedSizeDeltaApplied: true } : {}),
    ...(outcome.version === undefined ? {} : { resetGeneration: outcome.resetGeneration, version: outcome.version }),
  };
  if (outcome.selfHeal) {
    result.self_healed = true;
  }
  return result;
}

/** The most records of a batch that are saved in one transaction, so another writer never waits for more. */
export const POSTGRES_INGEST_GROUP_MAX = 100;
/** Fewer records than this gain nothing from a group. */
const INGEST_GROUP_MIN = 8;

type PreparedIngest = Awaited<ReturnType<typeof preparePostgresIngest>> & { sent: IngestRecord };

/**
 * The connector's declaration is not the one a save was prepared under, or no longer has the stream. Nothing was saved.
 * It is about no record: after one more attempt the sender gets a failure it can retry, and its next request is checked
 * against the new declaration from the start. For a device batch, whose facts are frozen, the second attempt fails as
 * well: only the next request reads new facts.
 */
export class DeclarationChangedError extends Error {
  readonly code = "connector_declaration_changed";
  constructor() {
    super("The connector's declaration changed while records were saved");
    this.name = "DeclarationChangedError";
  }
}

/**
 * Prepare and save, and do both once more when the declaration changed in between (or, for a group, after a deadlock).
 * In both cases nothing was saved and no record is at fault. There is one more attempt in all, not one for each cause.
 */
export async function withOneMoreAttempt<T>(prepareAndSave: () => Promise<T>, afterDeadlock = false): Promise<T> {
  try {
    return await prepareAndSave();
  } catch (err) {
    const deadlock = afterDeadlock && (err as { code?: unknown } | null)?.code === "40P01";
    if (!(deadlock || err instanceof DeclarationChangedError)) {
      throw err;
    }
    console.warn(`[records] saved again: ${deadlock ? "deadlock (40P01)" : "the declaration changed"}`);
    return await prepareAndSave();
  }
}

/**
 * The one check of the declaration, for a record and for a group: in the transaction of the save, before anything is
 * decided from what was prepared. A change of a declaration locks the connector's sources before it writes
 * (`lockConnectionsOfConnector`), so none can commit between this check and the end of an admitted save.
 */
async function assertPostgresDeclarationUnchanged(
  client: PgClient,
  connectorId: string,
  prepared: readonly Pick<PreparedIngest, "declarations">[],
  options: IngestOptions
): Promise<void> {
  const declarations = prepared.flatMap((entry) => entry.declarations);
  if (declarations.length === 0) {
    return;
  }
  const current = await readPostgresDeclarationRevision(client, connectorId);
  if (declarations.some(({ revision, stream }) => revision !== current || (options.requireDeclaredStream && !stream))) {
    invalidatePostgresRecordManifestCache(connectorId);
    throw new DeclarationChangedError();
  }
}

/**
 * The records from the start of `records` that one transaction can save together: upserts with a valid identity and
 * no key twice (a second write of a key must see the first). A record that cannot be prepared ends the group, so that
 * it gives its own error when it is saved alone. Empty when there are too few. Takes no lock.
 */
export async function postgresPrepareRecordGroup<T>(
  storageTarget: StorageTarget,
  records: readonly T[],
  read: (record: T) => IngestRecord,
  options: IngestOptions
): Promise<PreparedIngest[]> {
  if (getChangeHistoryLimit() > 0 || records.length < INGEST_GROUP_MIN) {
    return [];
  }
  const connectorId = resolveStorageConnectorId(storageTarget);
  const group: PreparedIngest[] = [];
  const keys = new Set<string>();
  for (const sent of records.slice(0, POSTGRES_INGEST_GROUP_MAX)) {
    let record: IngestRecord;
    let prepared: PreparedIngest;
    try {
      record = read(sent);
      // biome-ignore lint/performance/noAwaitInLoops: the group ends at the first record that cannot join it.
      prepared = { ...(await preparePostgresIngest(connectorId, record, options)), sent: record };
    } catch {
      break;
    }
    const key = JSON.stringify([prepared.stream, prepared.recordKey]);
    if (
      prepared.op === "delete" ||
      record.only_if_absent ||
      prepared.identityError ||
      prepared.recordJson === null ||
      keys.has(key)
    ) {
      break;
    }
    keys.add(key);
    group.push(prepared);
  }
  return group.length < INGEST_GROUP_MIN ? [] : group;
}

/**
 * Save a prepared group in one transaction, with the results `postgresIngestRecord` gives when it takes the same
 * records one by one in the same order. Returns one outcome for each record. When it throws, nothing of the group
 * was saved, unless the error says that the outcome of the commit is unknown (`ConnectorInstanceStalledError`).
 */
export async function postgresIngestRecordGroup(
  scope: SystemScope,
  storageTarget: StorageTarget,
  group: readonly PreparedIngest[],
  options: IngestOptions
): Promise<IngestOutcome[]> {
  const connectorId = resolveStorageConnectorId(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId ?? "");
  const outcomes = await withPostgresTransaction(
    async (client) => {
      if (options.requireConnectionAdmission) {
        await assertPostgresConnectorInstanceWritable(client, connectorInstanceId);
      }
      await assertPostgresRunStillAdmitted(client, options.runId, connectorInstanceId);
      await assertPostgresDeclarationUnchanged(client, connectorId ?? "", group, options);
      const results = await writePostgresIngestGroup(scope, client, connectorId, connectorInstanceId, group, options);
      if (options.deviceReservation) {
        await advancePostgresDeviceIngestPrefix(
          client,
          options.deviceReservation,
          options.deviceReservation.inputIndex,
          group.length
        );
      }
      if (options.provenance) {
        await recordProvenancePostgres(
          scope,
          client,
          connectorInstanceId,
          options.provenance,
          group.map((entry) => entry.sent)
        );
      }
      crashPoint("ingest:group-before-commit");
      return results;
    },
    { lockConnectorInstanceId: connectorInstanceId }
  );
  for (const prepared of group) {
    prepared.reportInvalidTime();
  }
  return outcomes;
}

/**
 * What is stored for each key of the group, locked. A key with no row is not in the map.
 *
 * Each key is looked up by itself. As a plain join PostgreSQL chooses the plan from its statistics, and those lag
 * behind in a new source: it then read every record of the source for each group. The lock inside the subquery keeps
 * the lookup apart. The keys are sorted before the lookup, so that all writers lock records in one order.
 */
async function readPostgresIngestGroupState(
  client: PgClient,
  connectorInstanceId: string,
  group: readonly PreparedIngest[]
): Promise<Map<number, PgRow>> {
  const { rows } = await client.query(
    `SELECT sent.position,
            r.record_json, r.deleted, r.version, r.erased_kept_fields,
            COALESCE(octet_length(r.record_json::text), 0)::bigint AS record_json_bytes,
            (sent.record_json::jsonb IS NOT DISTINCT FROM r.record_json) AS is_identical,
            EXISTS (
              SELECT 1 FROM record_changes c
               WHERE c.connector_instance_id = r.connector_instance_id AND c.stream = r.stream
                 AND c.record_key = r.record_key AND c.version = r.version
            ) AS is_anchored,
            EXISTS (
              SELECT 1 FROM connector_requested_deletions d
               WHERE d.connector_instance_id = r.connector_instance_id AND d.stream = r.stream
                 AND d.record_key = r.record_key
            ) AS deletion_asked
       FROM (SELECT * FROM unnest($2::text[], $3::text[], $4::text[])
                    WITH ORDINALITY AS list(stream, record_key, record_json, position)
              ORDER BY stream, record_key) AS sent
      CROSS JOIN LATERAL (
              SELECT * FROM records
               WHERE connector_instance_id = $1 AND stream = sent.stream AND record_key = sent.record_key
                 FOR UPDATE
            ) AS r`,
    [
      connectorInstanceId,
      group.map((entry) => entry.stream),
      group.map((entry) => entry.recordKey),
      group.map((entry) => entry.recordJson),
    ]
  );
  return new Map(rows.map((row) => [Number((row as { position?: unknown }).position) - 1, row]));
}

async function writePostgresIngestGroup(
  scope: SystemScope,
  client: PostgresTransactionClient,
  connectorId: string | null,
  connectorInstanceId: string,
  group: readonly PreparedIngest[],
  options: IngestOptions
): Promise<IngestOutcome[]> {
  const stored = await readPostgresIngestGroupState(client, connectorInstanceId, group);
  const sentAgain = group.filter((_, position) => stored.get(position)?.deletion_asked);
  if (sentAgain.length > 0) {
    await forgetDeletionsPostgres(scope, client, connectorInstanceId, sentAgain);
  }
  // The same decisions, in the same order, as `postgresIngestRecord` takes for one record.
  const outcomes: (IngestOutcome | null)[] = [];
  const refreshed: PreparedIngest[] = [];
  const writes = new Map<string, { current: PgRow | null; entry: PreparedIngest; position: number }[]>();
  for (const [position, entry] of group.entries()) {
    const current = stored.get(position) ?? null;
    const unchanged = current && !current.deleted && current.is_identical;
    const { inputIndex = 0, savedInputIndexes } = options.deviceReservation ?? {};
    if (ownerDeleteHoldsKey(current) || (!current && savedInputIndexes?.has(inputIndex + position))) {
      outcomes.push({ accepted: true, changed: false });
      continue;
    }
    if (unchanged && current.is_anchored) {
      refreshed.push(entry);
      outcomes.push({ accepted: true, changed: false });
      continue;
    }
    if (entry.appendOnly && current && !current.deleted) {
      outcomes.push({ accepted: true, changed: false, ...(unchanged ? {} : { conflict: true as const }) });
      continue;
    }
    outcomes.push(null);
    writes.set(entry.stream, [...(writes.get(entry.stream) ?? []), { current, entry, position }]);
  }
  if (options.attemptContext && refreshed.length > 0) {
    await client.query(
      `UPDATE records r
          SET cursor_value = sent.cursor_value, primary_key_text = sent.primary_key_text, semantic_time = sent.semantic_time
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
           AS sent(stream, record_key, cursor_value, primary_key_text, semantic_time)
        WHERE r.connector_instance_id = $1 AND r.stream = sent.stream AND r.record_key = sent.record_key
          AND r.deleted = FALSE
          AND (r.cursor_value, r.primary_key_text, r.semantic_time)
              IS DISTINCT FROM (sent.cursor_value, sent.primary_key_text, sent.semantic_time)`,
      [
        connectorInstanceId,
        refreshed.map((entry) => entry.stream),
        refreshed.map((entry) => entry.recordKey),
        refreshed.map((entry) => entry.storedCursorValue),
        refreshed.map((entry) => entry.storedPrimaryKeyText),
        refreshed.map((entry) => entry.storedSemanticTime),
      ]
    );
  }
  for (const [stream, streamWrites] of [...writes].sort(([a], [b]) => compareCountStreams(a, b))) {
    // biome-ignore lint/performance/noAwaitInLoops: one transaction client runs one statement at a time.
    const written = await writePostgresIngestGroupStream(client, connectorId, connectorInstanceId, stream, streamWrites);
    for (const [index, { current, position }] of streamWrites.entries()) {
      const live = current && !current.deleted ? current : null;
      outcomes[position] = {
        accepted: true,
        changed: true,
        retainedSizeDeltaApplied: true,
        ...(live?.is_identical ? { self_healed: true } : {}),
        resetGeneration: written.resetGeneration,
        version: written.versions[index] as number,
      };
    }
  }
  return outcomes as IngestOutcome[];
}

/** Write one stream's records of a group and what goes with them. Returns the version of each, and the clear they come after. */
async function writePostgresIngestGroupStream(
  client: PostgresTransactionClient,
  connectorId: string | null,
  connectorInstanceId: string,
  stream: string,
  writes: readonly { current: PgRow | null; entry: PreparedIngest }[]
): Promise<{ resetGeneration: string; versions: number[] }> {
  const last = await allocateNextVersion(client, connectorId ?? "", connectorInstanceId, stream, writes.length);
  const versions = writes.map((_, index) => last.version - writes.length + 1 + index);
  const entries = writes.map((write) => write.entry);
  const { rows } = await client.query(
    `INSERT INTO records
       (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, deleted_at, cursor_value, primary_key_text, semantic_time, first_copied_at)
     SELECT $1, $2, $3, record_key, record_json::jsonb, emitted_at, version, FALSE, NULL, cursor_value, primary_key_text, semantic_time, first_copied_at
       FROM unnest($4::text[], $5::text[], $6::text[], $7::bigint[], $8::text[], $9::text[], $10::text[], $11::text[])
         AS sent(record_key, record_json, emitted_at, version, cursor_value, primary_key_text, semantic_time, first_copied_at)
     ON CONFLICT (connector_instance_id, stream, record_key) DO UPDATE
       SET connector_id = EXCLUDED.connector_id,
           record_json = EXCLUDED.record_json,
           emitted_at = EXCLUDED.emitted_at,
           version = EXCLUDED.version,
           deleted = FALSE,
           deleted_at = NULL,
           cursor_value = EXCLUDED.cursor_value,
           primary_key_text = EXCLUDED.primary_key_text,
           semantic_time = EXCLUDED.semantic_time
     RETURNING COALESCE(octet_length(record_json::text), 0)::bigint AS record_json_bytes`,
    [
      connectorId,
      connectorInstanceId,
      stream,
      entries.map((entry) => entry.recordKey),
      entries.map((entry) => entry.recordJson),
      entries.map((entry) => entry.effectiveEmittedAt),
      versions,
      entries.map((entry) => entry.storedCursorValue),
      entries.map((entry) => entry.storedPrimaryKeyText),
      entries.map((entry) => entry.storedSemanticTime),
      entries.map((entry) => firstCopiedAtNow(entry.effectiveEmittedAt)),
    ]
  );
  await client.query(
    `INSERT INTO record_changes
       (connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at, deleted, deleted_at)
     SELECT $1, $2, $3, record_key, version, record_json::jsonb, emitted_at, FALSE, NULL
       FROM unnest($4::text[], $5::bigint[], $6::text[], $7::text[]) AS sent(record_key, version, record_json, emitted_at)`,
    [
      connectorId,
      connectorInstanceId,
      stream,
      entries.map((entry) => entry.recordKey),
      versions,
      entries.map((entry) => entry.recordJson),
      entries.map((entry) => entry.effectiveEmittedAt),
    ]
  );
  await markSearchIndexDirtyPostgres(
    client,
    { connectorId: connectorId ?? "", connectorInstanceId, stream },
    nowIso(),
    false
  );
  const nextBytes = rows.reduce((sum, row) => sum + Number(row.record_json_bytes || 0), 0);
  const live = writes.flatMap(({ current }) => (current && !current.deleted ? [current] : []));
  await applyRetainedSizeDeltaWithin(client, {
    connectorId,
    connectorInstanceId,
    currentRecordJsonBytesDelta: nextBytes - live.reduce((sum, row) => sum + Number(row.record_json_bytes || 0), 0),
    recordCountDelta: writes.length - live.length,
    recordHistoryCountDelta: writes.length,
    recordHistoryJsonBytesDelta: nextBytes,
    stream,
  });
  return { resetGeneration: last.resetGeneration, versions };
}

/** The owner's delete of one record. A source's delete goes through `postgresIngestRecord` and erases nothing. */
export function postgresDeleteRecord(
  scope: SystemScope,
  storageTarget: StorageTarget,
  stream: string,
  recordId: string,
  eraseContent: PostgresContentErasure,
  beforeRowLocks: (client: PoolClient) => Promise<void>
): Promise<IngestOutcome> {
  return postgresIngestRecord(
    scope,
    storageTarget,
    { data: {}, key: decodeKey(recordId), op: "delete", stream },
    { beforeRowLocks, eraseContent, keyIsStored: true }
  );
}

interface RecordListResponse extends JsonObject {
  data: ResponseRecord[];
  has_more: boolean;
  meta?: JsonObject;
  next_changes_since?: string;
  next_cursor?: string;
  object: "list";
}

/**
 * What one changed record looks like to this read between `since` and `candidate.version`, or null when the read may
 * not learn of the change. `retell` returns the current state even when its projection is what the caller last saw.
 */
async function visiblePostgresChange(
  client: PgClient,
  candidate: { key: string; retell: boolean; version: number },
  stream: string,
  since: number,
  {
    compiledFilters,
    connectorInstanceId,
    effective,
    identity,
  }: Pick<PreparedPostgresRecordRead, "compiledFilters" | "connectorInstanceId" | "effective" | "identity">
): Promise<ResponseRecord | null> {
  const previous = await getPostgresSnapshotAtVersion(client, connectorInstanceId, stream, candidate.key, since);
  const current = await getPostgresSnapshotAtVersion(
    client,
    connectorInstanceId,
    stream,
    candidate.key,
    candidate.version
  );
  if (!current) {
    return null;
  }
  // Whether this read held the record at the horizon, by the caller's grant and by its request filter.
  const served =
    !!previous && isVisiblePostgresSnapshot(previous, effective) && passedFiltersAtHorizon(previous, compiledFilters);
  if (current.deleted) {
    return served ? deletedResponseRecord({ identity, row: current, stream }) : null;
  }
  // An erased version that is not the delete entry means the owner deleted the record after this session's horizon.
  // It cannot be judged by the filter any more; the session holds it back, and the next one reports the delete.
  const matches = !!current.erasedKept || passesRequestFilters(current.data, compiledFilters);
  if (!(isVisiblePostgresSnapshot(current, effective) && matches)) {
    // The record still exists but left this read's window or filter. Core §4 "Visibility": one removal, without a time.
    return served ? leftQueryResponseRecord({ identity, recordKey: candidate.key, stream }) : null;
  }
  const fields = effective.fields ?? null;
  const eligibilityFields = effective.eligibilityFields === undefined ? fields : effective.eligibilityFields;
  // An erased version compares as changed: what is left of it says nothing about what it held.
  const unchanged =
    !candidate.retell &&
    served &&
    !(previous.erasedKept || current.erasedKept) &&
    JSON.stringify(projectFields(previous.data, eligibilityFields)) ===
      JSON.stringify(projectFields(current.data, eligibilityFields));
  if (unchanged) {
    return null;
  }
  return responseRecord({
    fields: null,
    identity,
    row: {
      emitted_at: current.emitted_at,
      record_json: projectFields(current.data, fields),
      record_key: candidate.key,
      version: current.version,
    },
    stream,
  });
}

/** `clientLearnsOfChange` in server/records.ts, on this database. */
export function postgresReadShowsChange(
  connectorInstanceId: string,
  stream: string,
  candidate: { key: string; retell: boolean; version: number },
  effective: EffectiveFilter
): Promise<boolean> {
  return withPostgresSnapshotRead(
    async (client) =>
      (await visiblePostgresChange(client, candidate, stream, candidate.version - 1, {
        compiledFilters: [],
        connectorInstanceId,
        effective,
        identity: null,
      })) !== null
  );
}

/** Decimal text so values beyond 2^53-1 survive; a missing connection reads as "0". */
export async function readPostgresRecordResetGeneration(client: PgClient, connectorInstanceId: string): Promise<string> {
  const result = await client.query(
    "SELECT record_reset_generation::text AS reset_generation FROM connector_instances WHERE connector_instance_id = $1",
    [connectorInstanceId]
  );
  return String(result.rows[0]?.reset_generation ?? "0");
}

type PostgresChangesSinceReadHook = (point: string, context: Record<string, unknown>) => Promise<void> | void;
let postgresChangesSinceReadHook: PostgresChangesSinceReadHook | null = null;

/**
 * Test-only seam: runs between the changes feed's epoch/floor read and its
 * history reads, so a test can land a concurrent prune at exactly that point.
 */
export function __setPostgresChangesSinceReadHookForTest(hook: unknown): void {
  postgresChangesSinceReadHook = typeof hook === "function" ? (hook as PostgresChangesSinceReadHook) : null;
}

function postgresCursorExpired(message: string): PgQueryError {
  const err: PgQueryError = new Error(message);
  err.code = "cursor_expired";
  return err;
}

/**
 * Check one connection's change window against its stream's history inside
 * the caller's snapshot, and return the reset generation and the current
 * head. `sessionMax` is null when a session starts, whose horizon is that
 * head, and the frozen horizon on a continued page.
 */
async function validatePostgresChangesWindow(
  client: PgClient,
  connectorInstanceId: string,
  stream: string,
  window: { epoch?: string | undefined; sessionMax: number | null; since: number }
): Promise<{ epoch: string; head: number }> {
  const { since, sessionMax } = window;
  // A bulk reset deletes the stream's records, history and version counter and
  // advances the connection's reset generation in one transaction, so versions
  // can be reissued afterwards. A token minted under an earlier generation
  // names a version space that no longer exists. `beginning` and version-0
  // tokens hold no consumer state and stay valid.
  const epoch = await readPostgresRecordResetGeneration(client, connectorInstanceId);
  const holdsNoState = sessionMax === null && since === 0;
  if (!holdsNoState && (window.epoch ?? "0") !== epoch) {
    throw postgresCursorExpired("changes_since cursor predates a stream reset; full re-sync required");
  }
  const maxResult = await client.query(
    "SELECT max_version, changes_floor FROM version_counter WHERE connector_instance_id = $1 AND stream = $2",
    [connectorInstanceId, stream]
  );
  const head = maxResult.rows[0] ? Number(maxResult.rows[0].max_version) : 0;
  const changesFloor = maxResult.rows[0] ? Number(maxResult.rows[0].changes_floor) : 0;
  await postgresChangesSinceReadHook?.("after-floor-read", { connectorInstanceId, stream });
  // `changes_floor` is the horizon below which history was pruned or compacted:
  // a cursor below it would get its deletions silently suppressed. `beginning`
  // needs no predecessor. A continued page is read at its frozen horizon; once
  // the floor passes that horizon the session expires.
  if ((since > 0 && since < changesFloor) || (sessionMax !== null && sessionMax < changesFloor)) {
    throw postgresCursorExpired(EXPIRED_HISTORY_MESSAGE);
  }
  // The counter only grows within a generation, so a token past the head names
  // versions this database never issued, as after restoring an older backup.
  // Answering it would return an empty page and a token at the older head,
  // which cannot tell the client to drop what it learned after that head.
  if (Math.max(since, sessionMax ?? 0) > head) {
    throw postgresCursorExpired("changes_since cursor is ahead of the stream's history; full re-sync required");
  }
  return { epoch, head };
}

async function queryPostgresRecordPage({
  after,
  browseWhere,
  browseParams,
  clientFilter,
  connectorInstanceId,
  countParams,
  countWhere,
  effective,
  expansions,
  fields,
  identity,
  limit,
  keyOrder,
  manifest,
  manifestStream,
  order,
  placementMode,
  requestParams,
  requestWarnings,
  resolveOrder,
  stream,
}: {
  // A typed sort position to resume strictly after, in place of a
  // `requestParams.cursor` string (multi-connection reads).
  after?: JsonObject | null;
  browseWhere?: string;
  browseParams?: unknown[];
  clientFilter: ((recordJson: unknown) => boolean) | null;
  connectorInstanceId: string;
  countParams: unknown[];
  countWhere: string;
  effective: EffectiveFilter;
  expansions: ExpansionEntry[];
  fields: string[] | null;
  identity: RecordIdentity | null;
  limit: number;
  keyOrder: boolean;
  manifest: ConnectorManifest | null;
  manifestStream: ManifestStream | null;
  order: "asc" | "desc";
  placementMode?: PlacementMode;
  requestParams: QueryRequestParams;
  requestWarnings: unknown[];
  resolveOrder: PostgresRecordListOrder;
  stream: string;
}): Promise<{ pageRows: PgRow[]; response: RecordListResponse }> {
  let cursorPosition: JsonObject | null = after ?? null;
  if (after === undefined && requestParams.cursor) {
    cursorPosition = decodeCursor(requestParams.cursor);
    if (cursorPosition?.k !== "pg:records" || cursorPosition.order !== order) {
      const err: PgQueryError = new Error("Malformed cursor");
      err.code = "invalid_cursor";
      throw err;
    }
    if (keyOrder ? cursorPosition.key_order !== true : cursorPosition.key_order !== undefined) {
      const err: PgQueryError = new Error("Malformed cursor");
      err.code = "invalid_cursor";
      throw err;
    }
    if (placementMode) {
      requireCursorPlacement(cursorPosition, placementMode);
    } else if (cursorPosition.placementMode !== undefined) {
      const err: PgQueryError = new Error("Malformed cursor");
      err.code = "invalid_cursor";
      throw err;
    }
  }
  if (keyOrder && cursorPosition && typeof cursorPosition.primary_key_text !== "string") {
    const err: PgQueryError = new Error("Malformed cursor");
    err.code = "invalid_cursor";
    throw err;
  }
  // The seek selects rows strictly after a position in the ORDER BY below.
  // The null-cursor group comes after present rows in both directions (Core
  // §8 "Stable sort"), ordered by primary key. A page of a stream with a cursor
  // field reads the two groups one after the other (`readGroups`).
  const cmp = order === "asc" ? ">" : "<";
  // `emitted_at` is NOT NULL, so a stream ordered by it has no null group: the seek is one row comparison and the
  // order names no NULLS placement. Both read from `idx_pg_records_list_order` and stop after the page.
  function seekAfter(position: OrderPosition, params: unknown[], { cursorSql, primarySql }: PostgresRecordOrder): string {
    if (keyOrder) {
      params.push(position.primary_key_text);
      return ` AND ${primarySql} ${cmp} $${params.length}`;
    }
    params.push(position.cursor_value ?? null, position.primary_key_text);
    return ` AND (${cursorSql}, ${primarySql}) ${cmp} ($${params.length - 1}, $${params.length})`;
  }
  const dir = order === "asc" ? "ASC" : "DESC";
  // Person scope: the connection this read names is chosen by the route before the read runs.
  // `mountRsRecordsList` (server/routes/rs-read.ts) resolves the caller's connections from
  // `personScopeFromBearer(tokenInfo)`, and only the console's own owner bearer (`isTextBrowse`) reaches the
  // placed-time path. test/people-owner-bearer.test.ts lists it as each person on SQLite and PostgreSQL.
  // A nullable order (placement, or a stream's cursor field) reads the rows that have a value, then the rows that have
  // none, each by its own index. One statement for both would sort the whole stream for every page: descending with
  // the nulls last is an order no index here has. `readOrdered` below is the one statement for both groups and for an
  // order that is never null; `group` picks the rows with a value ("dated") or without ("undated").
  async function readGroups(client: PgClient, orderSql: PostgresRecordOrder, position: OrderPosition | null, rowLimit: number): Promise<{ rows: PgRow[] }> {
    const rows: PgRow[] = [];
    for (const dated of [true, false]) {
      if (dated && position && position.cursor_value == null) continue;
      if (!dated && placementMode === "emitted") continue;
      rows.push(...(await readOrdered(client, orderSql, position, rowLimit - rows.length, dated ? "dated" : "undated")).rows);
      if (rows.length === rowLimit) break;
    }
    return { rows };
  }

  async function readOrdered(
    client: PgClient,
    orderSql: PostgresRecordOrder,
    position: OrderPosition | null,
    rowLimit: number,
    group?: "dated" | "undated",
    // Opens a cursor over the ids of all the rows, in order, or reads the rows of these ids.
    ids?: "open" | unknown[]
  ): Promise<{ rows: PgRow[] }> {
    const { cursorSql, primarySql } = orderSql;
    const readsGroups = Boolean(placementMode) || !(keyOrder || cursorSql === "emitted_at");
    if (readsGroups && group === undefined) return readGroups(client, orderSql, position, rowLimit);
    const params: unknown[] = [...(browseParams ?? countParams)];
    let where = countWhere + (browseWhere ? ` AND ${browseWhere}` : "");
    let keySql = primarySql;
    let orderBy = keyOrder ? `${primarySql} ${dir}` : `${cursorSql} ${dir}, ${primarySql} ${dir}`;
    // A position with a UTC offset is the spelling that older versions stored. It is a place in the order only while
    // its row still has that spelling, so this read starts at the row itself and checks it.
    const startsAtRow = group === "dated" && !placementMode && hasOlderSpelling(position?.cursor_value);
    if (group === undefined) {
      if (position) where += seekAfter(position, params, orderSql);
    } else {
      const groupKeySql = placementMode ? "record_key" : primarySql;
      const dated = group === "dated";
      keySql = groupKeySql;
      where += ` AND ${cursorSql} IS ${dated ? "NOT " : ""}NULL`;
      if (dated && position?.cursor_value != null) {
        params.push(position.cursor_value, position.primary_key_text);
        where += ` AND (${cursorSql}, ${groupKeySql}) ${cmp}${startsAtRow ? "=" : ""} ($${params.length - 1}, $${params.length})`;
      } else if (!dated && position && position.cursor_value == null) {
        where += ` AND ${groupKeySql} ${cmp} $${params.push(position.primary_key_text)}`;
      }
      // `idx_pg_records_stream_cursor` serves the rows without a value only when the order names the cursor column too,
      // though it is NULL on every one of them. The undated rows of a placement have an index of their own on the key.
      orderBy = `${dated || !placementMode ? `${cursorSql} ${dir}, ` : ""}${groupKeySql} ${dir}`;
    }
    const opens = ids === "open";
    if (ids && !opens) where += ` AND id = ANY($${params.push(ids)}::bigint[])`;
    if (!opens) params.push(startsAtRow ? rowLimit + 1 : rowLimit);
    const columns = `record_key, record_json, emitted_at,
              ${clientFilter ? "record_json::text AS record_json_text," : ""}
              ${cursorSql} AS cursor_value,
              ${keySql} AS primary_key_text${placementMode === undefined ? "" : ", semantic_time <> '' AS has_event_time"}`;
    const read = `SELECT ${opens ? "id" : columns}
       FROM records
       ${where}
       ORDER BY ${orderBy}
       ${opens ? "" : `LIMIT $${params.length}`}`;
    const { rows } = await client.query(opens ? `DECLARE sorted_ids NO SCROLL CURSOR FOR ${read}` : read, params);
    if (startsAtRow && !opens) {
      const row = rows.shift();
      if (row?.cursor_value !== position?.cursor_value || row?.primary_key_text !== position?.primary_key_text) {
        throw orderChanged();
      }
    }
    return { rows };
  }

  /**
   * The rows after the page's start, in batches, when no index holds the order: the ids are sorted once, and each
   * batch reads its records by id. A read of each batch by its position would sort the whole stream every time.
   */
  async function* sortedOnce(client: PgClient, orderSql: PostgresRecordOrder): AsyncGenerator<PgRow[]> {
    // The value in a record is always read in UTC, so a position in another spelling is no place in this order.
    if (hasOlderSpelling(cursorPosition?.cursor_value)) throw orderChanged();
    for (const group of ["dated", "undated"] as const) {
      if (group === "dated" && cursorPosition && cursorPosition.cursor_value == null) continue;
      await readOrdered(client, orderSql, cursorPosition, 0, group, "open");
      for (;;) {
        const { rows } = await client.query(`FETCH ${CLIENT_FILTER_SCAN_BATCH} FROM sorted_ids`);
        const ids = rows.map((row) => row.id);
        if (ids.length > 0) yield (await readOrdered(client, orderSql, null, ids.length, group, ids)).rows;
        if (ids.length < CLIENT_FILTER_SCAN_BATCH) break;
      }
      await client.query("CLOSE sorted_ids");
    }
  }

  // A client filter is tested on the row the page serves. The scan stops once
  // it holds `limit + 1` matches or reaches the end of the stream, so a sparse
  // or empty match set still reads every visible row after the cursor.
  async function readPageRows(client: PgClient, orderSql: PostgresRecordOrder): Promise<PgRow[]> {
    if (!clientFilter) {
      return (await readOrdered(client, orderSql, cursorPosition, limit + 1)).rows;
    }
    const matches: PgRow[] = [];
    const keepMatches = (rows: PgRow[]) => {
      stopWhenAppHasGone();
      for (const row of rows) {
        if (matches.length <= limit && clientFilter(row.record_json_text)) {
          matches.push(row);
        }
      }
    };
    if (orderSql.sortsRecords) {
      for await (const rows of sortedOnce(client, orderSql)) {
        keepMatches(rows);
        if (matches.length > limit) break;
      }
      return matches;
    }
    let position: OrderPosition | null = cursorPosition;
    for (;;) {
      // Each batch continues after the last row the previous batch read.
      const batch = await readOrdered(client, orderSql, position, CLIENT_FILTER_SCAN_BATCH);
      keepMatches(batch.rows);
      position = batch.rows.at(-1) ?? null;
      if (matches.length > limit || batch.rows.length < CLIENT_FILTER_SCAN_BATCH || !position) {
        return matches;
      }
    }
  }
  const wantsCount = typeof requestParams.count === "string" && requestParams.count !== "none";
  const wantsWindow = typeof requestParams.window === "string" && requestParams.window !== "none";
  // The readiness check, page, count and window come from one snapshot. A repair can commit between any two
  // statements, and a filtered page may take several batch reads.
  const { countOutcome, rows, windowOutcome } = await withPostgresSnapshotRead(async (snapshot) => {
    const consoleDeadline = requestParams[RECORD_LIST_DEADLINE];
    const sortDeadline = performance.now() + unindexedListTimeoutMs();
    const readinessDeadline = Math.min(consoleDeadline ?? Infinity, sortDeadline);
    const orderSql = await resolveOrder(withinTimeLimit(snapshot, readinessDeadline, optionalListTookTooLong));
    const deadline = orderSql.sortsRecords ? readinessDeadline : (consoleDeadline ?? Infinity);
    const client = Number.isFinite(deadline)
      ? withinTimeLimit(snapshot, deadline, deadline === consoleDeadline ? optionalListTookTooLong : listTookTooLong)
      : snapshot;
    if (client === snapshot && orderSql.checkedStoredSort) {
      // An indexed page with no explicit deadline uses the normal session timeout.
      await snapshot.query("SET LOCAL statement_timeout = DEFAULT");
    }
    const pageRows = await readPageRows(client, orderSql);
    stopWhenAppHasGone();
    const counted =
      clientFilter && (wantsCount || wantsWindow)
        ? await narrowToClientFilterMatches(client, countWhere, countParams, clientFilter)
        : { params: countParams, where: countWhere };
    const count = await computePostgresGradedRecordCount({
      client,
      connectorInstanceId,
      countParams: counted.params,
      countWhere: counted.where,
      effective,
      requestParams,
      stream,
    });
    stopWhenAppHasGone();
    const window = await computePostgresRecordWindow({
      client,
      consentTimeField: manifestStream?.consent_time_field || null,
      countParams: counted.params,
      countWhere: counted.where,
      requestParams,
    });
    return { countOutcome: count, rows: pageRows, windowOutcome: window };
  });
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const responseRows = pageRows.map((row) => ({
    record_key: row.record_key,
    responseRecord: {
      ...responseRecord({ fields, identity, row, stream }),
      ...(placementMode && { placement: recordPlacement(
        row.cursor_value ?? null, row.has_event_time === true, placementMode === "emitted" ? "saved" : "added",
      ) }),
    },
  }));
  await hydratePostgresExpandedRelations({ connectorInstanceId, expansions, manifest, parentRows: responseRows });
  const response: RecordListResponse = {
    data: responseRows.map((entry) => entry.responseRecord),
    has_more: hasMore,
    object: "list",
  };
  if (hasMore && pageRows.length > 0) {
    const last = pageRows.at(-1);
    if (!last) {
      throw new Error("Postgres records page unexpectedly had no last row");
    }
    response.next_cursor = encodeCursor({
      cursor_value: last.cursor_value ?? null,
      k: "pg:records",
      order,
      ...(keyOrder && { key_order: true }),
      ...(placementMode && { placementMode }),
      primary_key_text: last.primary_key_text,
    });
  }
  if (countOutcome) {
    response.meta = mergeMetaCount(response.meta, countOutcome.count);
  }
  if (windowOutcome) {
    response.meta = mergeMetaWindow(response.meta, windowOutcome);
  }
  attachRequestWarningsToResponse(response, requestWarnings);
  return { pageRows, response };
}

interface PostgresRecordOrder {
  checkedStoredSort?: boolean;
  cursorSql: string;
  primarySql: string;
  /** The order comes from the value in each record, which no index holds. */
  sortsRecords: boolean;
}

type PostgresRecordListOrder = (client: StoredSortReadClient) => Promise<PostgresRecordOrder>;

interface PreparedPostgresRecordRead {
  compiledFilters: ReturnType<typeof compileRequestFilters>;
  connectorInstanceId: string;
  effective: EffectiveFilter;
  expansions: ExpansionEntry[];
  fields: string[] | null;
  identity: RecordIdentity | null;
  limit: number;
  keyOrder: boolean;
  manifestStream: ManifestStream | null;
  order: "asc" | "desc";
  requestWarnings: unknown[];
  resolveOrder: PostgresRecordListOrder;
}

// Validation and grant scoping shared by every list read of one connection.
async function preparePostgresRecordRead(
  storageTarget: StorageTarget,
  stream: string,
  grant: ConnectorGrant,
  requestParams: QueryRequestParams,
  manifest: ConnectorManifest | null,
  storedSortIsCurrent?: StoredSortCheck
): Promise<PreparedPostgresRecordRead> {
  const connectorId = resolveStorageConnectorId(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId ?? "");
  const streamGrant = getStreamGrant(grant, stream);
  const declaredStream = getManifestStream(manifest, stream);
  const manifestStream = orderedByGrant(declaredStream, streamGrant);
  const fields = fieldsFor(streamGrant, requestParams.fields, requiredFieldsFor(manifestStream));
  const effective = buildEffectiveFilter(
    streamGrant,
    {},
    requiredFieldsFor(manifestStream)
  ) as unknown as EffectiveFilter;
  effective.fields = fields;
  effective.eligibilityFields = changeEligibilityFields(streamGrant, fields);
  const compiledFilters = compileRequestFilters(requestParams.filter, streamGrant, manifestStream ?? {});
  const keyOrder = usesRecordKeyOrder(manifestStream, streamGrant);
  // A list can use stored values only when they all come from the field it follows: the declaration for an owner,
  // or the frozen field for an app. During a repair the stored values may still include those of an earlier field.
  const listField = frozenSortField(declaredStream, streamGrant);
  const resolveOrder: PostgresRecordListOrder = async (client) => {
    const canUseStoredSort = listField !== null && declaredStream?.cursor_field === listField;
    const checkedStoredSort = canUseStoredSort && storedSortIsCurrent !== undefined;
    const stored = canUseStoredSort
      && (checkedStoredSort ? await storedSortIsCurrent(client, connectorInstanceId, stream, listField) : !streamGrant.sort_field);
    const sortField = listField && !stored ? listField : null;
    return { ...recordOrderExpressions(manifestStream, keyOrder, sortField), checkedStoredSort, sortsRecords: sortField !== null };
  };

  // Canonical contract enforcement: `count` and `sort` go through the same
  // validation discipline as the SQLite reference path, regardless of
  // which kind of read we end up taking.
  // `sort` (sign-prefix over the advertised cursor field) controls
  // direction; legacy `order=` is honored only when `sort` is absent. If
  // both disagree we reject with `invalid_sort` rather than silently
  // picking one — the public-read contract forbids silent no-ops.
  //
  // Spec: openspec/changes/canonicalize-public-read-contract/specs/
  //       reference-implementation-architecture/spec.md
  //       (#"Sort", #"Counts").
  validateCountKind(requestParams.count);
  // Validate the `window` opt-in with the same strict discipline as `count`.
  // A valid `window=exact` produces `meta.window` to parity with SQLite via
  // computePostgresRecordWindow below.
  validateWindowKind(requestParams.window);
  const resolvedSort = validateCanonicalSort(requestParams.sort, manifestStream, streamGrant);
  const orderDirection = resolveListOrder(requestParams.order, resolvedSort);
  const order = orderDirection === "ASC" ? "asc" : "desc";
  const { limit, clamped: limitClamped, requested: requestedLimit } = clampRecordsPageLimit(requestParams.limit);
  const { warnings: requestWarnings } = resolveRequestConnectionId(requestParams);
  if (limitClamped && requestedLimit !== null) {
    requestWarnings.push(buildLimitClampedWarning(requestedLimit));
  }
  enforceConnectionNarrowing(requestParams, connectorInstanceId);
  const identity = await resolveRecordIdentityForBinding(connectorInstanceId, connectorId);

  // Resolve and validate expansions up front so misuse rejects before any
  // SQL runs. SQLite path does the same in records.ts#normalizeExpandRequest.
  const expansions = normalizeExpandRequest(
    requestParams as Parameters<typeof normalizeExpandRequest>[0],
    stream,
    grant,
    manifestStream as unknown as Parameters<typeof normalizeExpandRequest>[3],
    order === "asc" ? "ASC" : "DESC"
  );

  return {
    compiledFilters,
    connectorInstanceId,
    effective,
    expansions,
    fields,
    identity,
    limit,
    keyOrder,
    manifestStream,
    order,
    requestWarnings,
    resolveOrder,
  };
}

export async function postgresQueryRecords(
  storageTarget: StorageTarget,
  stream: string,
  grant: ConnectorGrant,
  requestParams: QueryRequestParams = {},
  manifest: ConnectorManifest | null = null,
  storedSortIsCurrent?: StoredSortCheck
): Promise<RecordListResponse> {
  assertManifestReadAuthority(manifest, stream, { actor: "internal" });
  const read = await preparePostgresRecordRead(storageTarget, stream, grant, requestParams, manifest, storedSortIsCurrent);
  return (await queryPostgresRecordList(read, stream, requestParams, manifest)).response;
}

async function queryPostgresRecordList(
  read: PreparedPostgresRecordRead,
  stream: string,
  requestParams: QueryRequestParams,
  manifest: ConnectorManifest | null,
  after?: JsonObject | null
): Promise<{ pageRows: PgRow[]; response: RecordListResponse }> {
  const {
    compiledFilters,
    connectorInstanceId,
    effective,
    expansions,
    fields,
    identity,
    limit,
    keyOrder,
    manifestStream,
    order,
    requestWarnings,
    resolveOrder,
  } = read;
  const params: unknown[] = [connectorInstanceId, stream];
  const whereParts = ["connector_instance_id = $1", "stream = $2", "deleted = FALSE"];
  appendGrantVisibilityClauses(whereParts, params, effective);
  let where = `WHERE ${whereParts.join(" AND ")}`;
  where += buildFilterClause(compiledFilters, requestParams.filter, params);
  // Client filters compare lossless JSON values, so they run in JS on the
  // row's own text rather than in SQL.
  const clientFilter = compiledFilters.some((filter) => filter.kind === "client")
    ? (recordJson: unknown) => passesRequestFilters(filterRecordData(recordJson), compiledFilters)
    : null;
  // Snapshot the filter-only WHERE clause / params for the graded-count
  // query. The count MUST reflect matching visible rows BEFORE pagination
  // or the cursor — matching the SQLite semantics in
  // `summarizeVisibleRecords` — so the cursor narrowing below is
  // intentionally excluded.
  const countWhere = where;
  const countParams = [...params];
  const browseWhere: string[] = [];
  if (browseTextRequested(requestParams)) appendPostgresBrowsePredicate(browseWhere, params, manifestStream, manifest?.streams ?? []);
  const placementMode = !keyOrder && browsePlacementRequested(requestParams) && after === undefined
    ? await postgresPlacementMode()
    : undefined;

  return await queryPostgresRecordPage({
    ...(after === undefined ? {} : { after }),
    clientFilter,
    connectorInstanceId,
    countParams,
    countWhere,
    ...(browseWhere.length > 0 && { browseWhere: browseWhere.join(" AND "), browseParams: params }),
    effective,
    expansions,
    fields,
    identity,
    limit,
    keyOrder,
    manifest,
    manifestStream,
    order,
    ...(placementMode && { placementMode }),
    requestParams,
    requestWarnings,
    resolveOrder: placementMode
      ? async () => ({ cursorSql: placementSqlFor(placementMode), primarySql: "primary_key_text", sortsRecords: false })
      : resolveOrder,
    stream,
  });
}

// ─── Multi-connection storage read: PostgreSQL engine ───────────────────────
//
// records.ts merges these per-connection reads into one list. Every function
// here takes and returns typed sort keys and window state, never a public
// cursor string. The record-page keys order only through postgresRankFanInKeys,
// which evaluates the same ORDER BY as the list query so text collation
// matches it exactly.

/** A PostgreSQL fan-in sort key: the list ORDER BY columns. */
interface PostgresFanInKey {
  cursor_value: string | null;
  primary_key_text: string;
}

function postgresFanInKey(value: unknown): PostgresFanInKey | null {
  if (!(value && typeof value === "object")) {
    return null;
  }
  const key = value as JsonObject;
  return {
    cursor_value: key.cursor_value === null || key.cursor_value === undefined ? null : String(key.cursor_value),
    primary_key_text: String(key.primary_key_text ?? ""),
  };
}

/** One connection's records page strictly after `after`, with each row's sort key. */
export async function postgresReadFanInRecordsPage(
  storageTarget: StorageTarget,
  stream: string,
  grant: ConnectorGrant,
  requestParams: QueryRequestParams,
  manifest: ConnectorManifest | null,
  after: unknown,
  storedSortIsCurrent?: StoredSortCheck
): Promise<{
  hasMore: boolean;
  meta?: unknown;
  rows: Array<{ key: PostgresFanInKey; record: ResponseRecord }>;
}> {
  const read = await preparePostgresRecordRead(storageTarget, stream, grant, requestParams, manifest, storedSortIsCurrent);
  const position = postgresFanInKey(after);
  const { pageRows, response } = await queryPostgresRecordList(
    read,
    stream,
    requestParams,
    manifest,
    position ? { cursor_value: position.cursor_value, primary_key_text: position.primary_key_text } : null
  );
  const data = response.data as ResponseRecord[];
  return {
    hasMore: !!response.has_more,
    meta: response.meta,
    rows: pageRows.map((row, index) => ({
      key: { cursor_value: row.cursor_value ?? null, primary_key_text: String(row.primary_key_text) },
      record: data[index] as ResponseRecord,
    })),
  };
}

/**
 * Start one connection's change window: check `since` against the stream's
 * history and return the reset generation and the current head, which becomes
 * the session horizon.
 */
export function postgresOpenFanInChangesWindow(
  connectorInstanceId: string,
  stream: string,
  start: ChangesStart,
  links: readonly LinkTarget[] | null = null
): Promise<{ epoch: string; head: number; heads?: Record<string, number> }> {
  return withPostgresSnapshotRead(async (client) => {
    const opened = await validatePostgresChangesWindow(client, connectorInstanceId, stream, { ...start, sessionMax: null });
    if (!links) {
      return opened;
    }
    return { ...opened, heads: targetHeads(links, start, await postgresTargetCounters(client, connectorInstanceId, links)) };
  });
}

async function postgresTargetCounters(
  client: PgClient,
  connectorInstanceId: string,
  links: readonly LinkTarget[]
): Promise<Map<string, StreamCounter>> {
  const { rows } = await client.query(
    "SELECT stream, max_version, changes_floor FROM version_counter WHERE connector_instance_id = $1 AND stream = ANY($2)",
    [connectorInstanceId, links.map(({ name }) => name)]
  );
  return new Map(
    rows.map((row) => [String(row.stream), { floor: Number(row.changes_floor), head: Number(row.max_version) }])
  );
}

const LINK_SCAN_ROWS = 2000;

/** The live records of a stream whose links are served in another form since the previous session (change-links.ts). */
async function postgresRelinkedKeys(
  client: PgClient,
  stream: string,
  window: ChangesWindow,
  links: readonly LinkTarget[] | null,
  { connectorInstanceId, effective }: PreparedPostgresRecordRead
): Promise<Set<string>> {
  const relinked = new Set<string>();
  const { targets } = window;
  if (!(links && targets && window.since > 0)) {
    return relinked;
  }
  const heads = targetHeads(links, window, await postgresTargetCounters(client, connectorInstanceId, links));
  const switched = new Map<string, Set<string>>();
  for (const link of links) {
    const from = targets[link.name] as number;
    // Up to where this session opened: the next one starts there and tells what switched since, once.
    const to = window.heads?.[link.name] ?? (heads[link.name] as number);
    if (from === to) {
      continue;
    }
    const { rows } = await client.query(
      `SELECT c.record_key, c.version, c.deleted, ${link.timeConstraint ? "c.record_json::text" : "NULL::text"} AS record_json
         FROM (SELECT DISTINCT record_key FROM record_changes
                WHERE connector_instance_id = $1 AND stream = $2 AND version > $3 AND version <= $5 LIMIT $4) k
         JOIN record_changes c
           ON c.connector_instance_id = $1 AND c.stream = $2 AND c.record_key = k.record_key AND c.version <= $5
          AND c.version >= COALESCE((SELECT MAX(p.version) FROM record_changes p
                                      WHERE p.connector_instance_id = $1 AND p.stream = $2
                                        AND p.record_key = k.record_key AND p.version <= $3), 0)`,
      [connectorInstanceId, link.name, from, LINK_LIMIT + 1, to]
    );
    const versions = rows.map((row) => ({
      deleted: row.deleted === true,
      json: typeof row.record_json === "string" ? row.record_json : null,
      key: String(row.record_key),
      version: Number(row.version),
    }));
    if (new Set(versions.map(({ key }) => key)).size > LINK_LIMIT) {
      throw linksExpired("too many linked records changed since the changes_since cursor");
    }
    const keys = switchedKeys(link, from, versions);
    if (keys.size > 0) {
      switched.set(link.name, keys);
    }
  }
  const fields = effective.eligibilityFields === undefined ? (effective.fields ?? null) : effective.eligibilityFields;
  for (let after: string | null = null, more = switched.size > 0; more; ) {
    const { rows } = await client.query(
      `SELECT record_key, CASE WHEN record_json::text LIKE '%"record_id"%' THEN record_json::text END AS record_json
         FROM records
        WHERE connector_instance_id = $1 AND stream = $2 AND NOT deleted
          AND ($3::text IS NULL OR record_key COLLATE "C" > $3)
        ORDER BY record_key COLLATE "C" LIMIT $4`,
      [connectorInstanceId, stream, after, LINK_SCAN_ROWS]
    );
    for (const row of rows) {
      if (linksToSwitched(projectFields(filterRecordData(row.record_json), fields), switched)) {
        relinked.add(String(row.record_key));
      }
    }
    if (relinked.size > LINK_LIMIT) {
      throw linksExpired("too many records link to records that changed since the changes_since cursor");
    }
    after = rows.length > 0 ? String(rows.at(-1)?.record_key) : null;
    more = rows.length === LINK_SCAN_ROWS;
  }
  return relinked;
}

/**
 * The next records of one change window, by canonical record key in code point order; `relinked` names records to
 * return although they need not have changed. A record changed after `since`
 * always has a current row newer than `since`, so `records` names every candidate; its state at the horizon is its
 * latest change at or below it. A session far behind the head walks the record keys (`idx_pg_records_key_order`). One
 * close to it finds the few changed records by version first; `OFFSET 0` keeps that scan apart from the sort.
 */
export function buildPostgresChangeCandidatesSql(
  connectorInstanceId: string,
  stream: string,
  order: "asc" | "desc",
  window: ChangesWindow,
  head: number,
  limit: number,
  relinked: ReadonlySet<string> = new Set()
): { params: unknown[]; sql: string } {
  const params: unknown[] = [connectorInstanceId, stream, window.since, window.max, window.retell ?? 0, limit];
  const key = 'record_key COLLATE "C"';
  let seek = "";
  if (window.after !== null) {
    params.push(window.after);
    seek = `${key} ${order === "asc" ? ">" : "<"} $7`;
  }
  let named = "version > $3";
  if (relinked.size > 0) {
    params.push([...relinked]);
    named = `(version > $3 OR record_key = ANY($${params.length}::text[]))`;
  }
  const changed = `SELECT record_key, version FROM records WHERE connector_instance_id = $1 AND stream = $2 AND ${named}`;
  const next =
    relinked.size > 0 || head - window.since <= NARROW_CHANGE_WINDOW
      ? `SELECT record_key, version FROM (${changed} OFFSET 0) r ${seek && `WHERE ${seek}`}`
      : `${changed} ${seek && `AND ${seek}`}`;
  const history = `FROM record_changes c
      WHERE c.connector_instance_id = $1 AND c.stream = $2 AND c.record_key = k.record_key`;
  const sql = `
    SELECT k.record_key,
           CASE WHEN k.version <= $4 THEN k.version
                ELSE (SELECT MAX(c.version) ${history} AND c.version > $3 AND c.version <= $4) END AS state_version,
           (k.version > $4 AND EXISTS (SELECT 1 ${history} AND c.version > $4 AND c.deleted)) AS withheld,
           EXISTS (SELECT 1 ${history} AND c.version > $3 AND c.version <= $5 AND c.deleted) AS retell
      FROM (${next} ORDER BY ${key} ${order} LIMIT $6) k
     ORDER BY k.record_key COLLATE "C" ${order}`;
  return { params, sql };
}

/**
 * One read of one connection's change window `(since, max]` by record key.
 * Inside one snapshot it re-checks the window (reset generation, pruned
 * history, head), reads at most `limits.budget` key-only candidates after
 * `window.after`, and hydrates only those.
 */
export async function postgresReadFanInChangesWindow(
  storageTarget: StorageTarget,
  stream: string,
  grant: ConnectorGrant,
  requestParams: QueryRequestParams,
  manifest: ConnectorManifest | null,
  window: ChangesWindow,
  limits: ChangesPageLimits
): Promise<ChangesWindowRead<ResponseRecord>> {
  const read = await preparePostgresRecordRead(storageTarget, stream, grant, requestParams, manifest);
  rejectFiltersWithChangesFeed(read.compiledFilters);
  const { connectorInstanceId } = read;
  const links = linkTargets(read.manifestStream, manifest?.streams ?? [], grant.streams, connectorInstanceId);
  // One REPEATABLE READ snapshot covers the epoch, counter/floor, candidates and every predecessor/current snapshot
  // lookup. Separate pool queries let a concurrent ingest prune a baseline and raise the floor between them: the
  // reader would then drop a tombstone yet return a token at the new floor, which stays valid and so never repairs
  // the loss.
  return await withPostgresSnapshotRead(async (client) => {
    const { head } = await validatePostgresChangesWindow(client, connectorInstanceId, stream, {
      ...window,
      sessionMax: window.max,
    });
    const relinked = await postgresRelinkedKeys(client, stream, window, links, read);
    const { params, sql } = buildPostgresChangeCandidatesSql(
      connectorInstanceId,
      stream,
      read.order,
      window,
      head,
      limits.budget,
      relinked
    );
    const candidates = (await client.query(sql, params)).rows as unknown as Array<{
      record_key: string;
      retell: boolean;
      state_version: number | string | null;
      withheld: boolean;
    }>;
    const page = changesWindowPage<ResponseRecord>(window, limits, head);
    for (const row of candidates) {
      const candidate = {
        key: row.record_key,
        retell: row.retell || relinked.has(row.record_key),
        // A relinked record need not have changed itself: its state is the one in force at the horizon.
        version: row.state_version === null ? (relinked.has(row.record_key) ? window.max : null) : Number(row.state_version),
        withheld: row.withheld,
      };
      const { version } = candidate;
      const record =
        version === null
          ? null
          : await visiblePostgresChange(client, { ...candidate, version }, stream, window.since, read);
      if (!page.offer(candidate, record)) {
        break;
      }
    }
    return page.finish(candidates.length);
  });
}

/**
 * The PostgreSQL fan-in comparator: ranks keys under the ORDER BY the records
 * page uses (cursor NULLS LAST, then primary_key_text), evaluated by
 * PostgreSQL so text collation matches the per-connection reads exactly. Equal keys get equal ranks; records.ts breaks
 * ties by connection.
 */
export async function postgresRankFanInKeys(
  keys: readonly unknown[],
  order: "ASC" | "DESC",
  keyOrder = false
): Promise<Array<{ key: number; value: number }>> {
  if (keys.length === 0) {
    return [];
  }
  const parsed = keys.map((key) => postgresFanInKey(key) ?? { cursor_value: null, primary_key_text: "" });
  const dir = order === "ASC" ? "ASC" : "DESC";
  const result = await postgresQuery(
    `SELECT (t.ord - 1)::int AS __rn,
            dense_rank() OVER (ORDER BY t.cursor_value ${dir} NULLS LAST)::int AS __value,
            dense_rank() OVER (ORDER BY t.cursor_value ${dir} NULLS LAST, ${keyOrder ? 't.primary_key_text COLLATE "C"' : "t.primary_key_text"} ${dir})::int AS __key
       FROM unnest($1::text[], $2::text[])
            WITH ORDINALITY AS t(cursor_value, primary_key_text, ord)`,
    [
      parsed.map((key) => key.cursor_value),
      parsed.map((key) => key.primary_key_text),
    ]
  );
  const ranks = new Array<{ key: number; value: number }>(keys.length);
  for (const row of result.rows as unknown as Array<{ __key: number; __rn: number; __value: number }>) {
    ranks[Number(row.__rn)] = { key: Number(row.__key), value: Number(row.__value) };
  }
  return ranks;
}

/** True for a sort value that this version stores in UTC, but that an older version stored with its offset. */
function hasOlderSpelling(sortValue: unknown): boolean {
  return typeof sortValue === "string" && utcSpelling(sortValue) !== sortValue;
}

/** A row's place in the list order: its sort value and primary key text. */
type OrderPosition = Pick<PgRow, "cursor_value" | "primary_key_text">;

/** Rows read per query while a client filter fills a page or counts matches, or an aggregate reads the stream. */
const CLIENT_FILTER_SCAN_BATCH = 500;

/**
 * Ends a read between two of its statements when the app that asked has closed its request, so that its connection
 * serves the next read. A statement that is already running ends first.
 */
function stopWhenAppHasGone(): void {
  appReadSignal()?.throwIfAborted();
}

type KeyedRow = QueryResultRow & { record_key: string };

/**
 * Visits every row of one snapshot, a page at a time. `readPage` reads the first `limit` rows after the key `after`,
 * in the order of `record_key`. Other requests get in between pages, and also within a page of large records. The
 * read stops when the app that asked has gone.
 */
export function postgresVisitInPages<Row extends KeyedRow>(
  readPage: (client: PoolClient, after: string | null, limit: number) => Promise<{ rows: Row[] }>,
  visit: (row: Row) => void
): Promise<void> {
  return withPostgresSnapshotRead(async (client) => {
    const turn = startReadTurn();
    let after: string | null = null;
    for (;;) {
      const { rows }: { rows: Row[] } = await readPage(client, after, CLIENT_FILTER_SCAN_BATCH);
      for (const row of rows) {
        visit(row);
        if (turn.isOver()) await turn.next();
      }
      const last = rows.at(-1);
      if (rows.length < CLIENT_FILTER_SCAN_BATCH || !last) return;
      after = last.record_key;
      stopWhenAppHasGone();
    }
  });
}

/**
 * Narrow `where` to the client-filter matches, for the count and window
 * queries only. A count needs every match, so this always reads every
 * visible row of the stream.
 */
async function narrowToClientFilterMatches(
  client: PgClient,
  where: string,
  params: unknown[],
  clientFilter: (recordJson: unknown) => boolean
): Promise<{ where: string; params: unknown[] }> {
  const keys: string[] = [];
  let after: string | null = null;
  for (;;) {
    stopWhenAppHasGone();
    const batchParams = [...params, after, CLIENT_FILTER_SCAN_BATCH];
    // Each keyset batch starts after the previous batch's terminal key.
    const batch = await client.query(
      `SELECT record_key, record_json::text AS record_json FROM records ${where}
         AND ($${batchParams.length - 1}::text IS NULL OR record_key > $${batchParams.length - 1})
       ORDER BY record_key LIMIT $${batchParams.length}`,
      batchParams
    );
    for (const row of batch.rows) {
      if (clientFilter(row.record_json)) {
        keys.push(row.record_key);
      }
    }
    const last = batch.rows.at(-1);
    if (batch.rows.length < CLIENT_FILTER_SCAN_BATCH || !last) {
      break;
    }
    after = last.record_key;
  }
  return { params: [...params, keys], where: `${where} AND record_key = ANY($${params.length + 1}::text[])` };
}

// Compute the bounded `meta.window` aggregate for the Postgres list path,
// mirroring computeRecordWindow in records.ts: `total` is the count of
// grant-visible rows under the same WHERE clause as the graded count, and
// `earliest_at`/`latest_at` are the min/max of the manifest's
// consent_time_field over those rows. Returns null when window is not
// requested. Closes the parity gap where the Postgres path omitted meta.window.
async function computePostgresRecordWindow({
  requestParams,
  countWhere,
  countParams,
  consentTimeField,
  client,
}: {
  requestParams: QueryRequestParams;
  countWhere: string;
  countParams: unknown[];
  consentTimeField: string | null;
  client: PgClient;
}): Promise<JsonObject | null> {
  const requested = typeof requestParams.window === "string" ? requestParams.window : null;
  if (!requested || requested === "none") {
    return null;
  }

  // total uses the identical grant-visible scope the count query uses.
  const totalResult = await client.query(`SELECT COUNT(*)::bigint AS total FROM records ${countWhere}`, countParams);
  const total = Number(totalResult.rows[0]?.total || 0);
  const window: JsonObject = { total };

  if (consentTimeField) {
    const ctExpr = postgresTopLevelJsonExpr(consentTimeField);
    // MIN/MAX must compare CHRONOLOGICALLY, not lexicographically. Plain text
    // MIN/MAX picks the wrong bound for non-UTC offsets (e.g. a "...T00:00-07:00"
    // string sorts before "...T06:00+00:00" textually but is later in time), and
    // a lexically-small non-date string (e.g. "-bad-date") would win MIN and
    // then fail to parse, silently dropping bounds. Cast to timestamptz so
    // Postgres orders by instant, and use pg_input_is_valid so unparseable rows
    // are skipped instead of aborting the query, mirroring the SQLite path's
    // per-row `Number.isNaN(...) ? continue` behavior. timestamptz results come
    // back UTC-normalized, so downstream new Date(...).toISOString() is correct.
    const validTimestamp = `pg_input_is_valid(${ctExpr}, 'timestamp with time zone')`;
    const boundsResult = await client.query(
      `SELECT MIN(${postgresInstantExpr(ctExpr)}) AS earliest, MAX(${postgresInstantExpr(ctExpr)}) AS latest
         FROM records ${countWhere}
        AND ${ctExpr} IS NOT NULL AND ${ctExpr} <> '' AND ${validTimestamp}`,
      countParams
    );
    const earliest = boundsResult.rows[0]?.earliest;
    const latest = boundsResult.rows[0]?.latest;
    if (
      (typeof earliest === "string" || earliest instanceof Date) &&
      (typeof latest === "string" || latest instanceof Date)
    ) {
      // Normalize to ISO 8601 UTC, matching the SQLite path's new Date(...) form.
      const earliestMs = earliest instanceof Date ? earliest.getTime() : new Date(earliest).getTime();
      const latestMs = latest instanceof Date ? latest.getTime() : new Date(latest).getTime();
      if (!(Number.isNaN(earliestMs) || Number.isNaN(latestMs))) {
        window.earliest_at = new Date(earliestMs).toISOString();
        window.latest_at = new Date(latestMs).toISOString();
      }
    }
  }
  return window;
}

/**
 * Compute the requested graded count for a Postgres-backed records list
 * response. Mirrors `computeGradedRecordCount` in records.ts:
 *
 *   - absent or `none`: return `null` (callers omit `meta.count`).
 *   - `exact`:     `{ count: { kind: 'exact', value } }`.
 *   - `estimated`: `{ count: { kind: 'exact', value } }` (silent upgrade).
 *
 * `count_downgraded` is reserved for the strict case where the server
 * actually returns a *lower* grade than requested. Returning a
 * higher-fidelity grade than asked for is not a downgrade, so this
 * helper does not emit a warning either.
 *
 * The count uses the filter-only WHERE clause (no cursor narrowing), so
 * the value reflects matching visible rows BEFORE pagination — matching
 * the SQLite semantics of `summarizeVisibleRecords` in records.ts.
 *
 * Spec: openspec/changes/canonicalize-public-read-contract design.md
 *       (#"Counts") and specs/reference-implementation-architecture/
 *       spec.md (#"Requested count is downgraded").
 */
function hasRequestFilters(requestParams: QueryRequestParams): boolean {
  const { filter } = requestParams;
  return !!filter && typeof filter === "object" && !Array.isArray(filter) && Object.keys(filter).length > 0;
}

async function readProjectedRecordCount({
  connectorInstanceId,
  stream,
  requestParams,
  effective,
  client,
}: {
  connectorInstanceId: string;
  stream: string;
  requestParams: QueryRequestParams;
  effective: EffectiveFilter;
  client: PgClient;
}): Promise<number | null> {
  if (hasRequestFilters(requestParams)) {
    return null;
  }
  if (effective.timeConstraint) {
    return null;
  }
  if (Array.isArray(effective.resources) && effective.resources.length > 0) {
    return null;
  }

  const result = await client.query(
    `SELECT record_count
       FROM retained_size_stream
      WHERE connector_instance_id = $1
        AND stream = $2
        AND dirty = 0`,
    [connectorInstanceId, stream]
  );
  const value = Number(result.rows[0]?.record_count);
  return Number.isFinite(value) ? value : null;
}

async function computePostgresGradedRecordCount({
  requestParams,
  countWhere,
  countParams,
  connectorInstanceId,
  stream,
  effective,
  client,
}: {
  requestParams: QueryRequestParams;
  countWhere: string;
  countParams: unknown[];
  connectorInstanceId: string;
  stream: string;
  effective: EffectiveFilter;
  client: PgClient;
}): Promise<{ count: { kind: "exact"; value: number } } | null> {
  const requested = typeof requestParams.count === "string" ? requestParams.count : null;
  if (!requested || requested === "none") {
    return null;
  }

  const projectedValue = await readProjectedRecordCount({
    client,
    connectorInstanceId,
    effective,
    requestParams,
    stream,
  });
  if (projectedValue !== null) {
    return { count: { kind: "exact", value: projectedValue } };
  }

  const result = await client.query(`SELECT COUNT(*)::bigint AS value FROM records ${countWhere}`, countParams);
  const value = Number(result.rows[0]?.value || 0);

  if (requested === "exact" || requested === "estimated") {
    return { count: { kind: "exact", value } };
  }
  return null;
}

/**
 * Attach a `meta.warnings[]` envelope to a public-read response only when
 * the runtime has non-empty structured warnings to surface. Mirrors
 * `attachRequestWarningsToResponse` in records.ts.
 */
function attachRequestWarningsToResponse(response: JsonObject, warnings: unknown[]): void {
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return;
  }
  const existingMeta: JsonObject | null =
    response.meta && typeof response.meta === "object" && !Array.isArray(response.meta)
      ? (response.meta as JsonObject)
      : null;
  const existingWarnings = existingMeta && Array.isArray(existingMeta.warnings) ? existingMeta.warnings : [];
  response.meta = {
    ...(existingMeta || {}),
    warnings: [...existingWarnings, ...warnings],
  };
}

export async function postgresGetRecord(
  storageTarget: StorageTarget,
  stream: string,
  recordId: string,
  grant: ConnectorGrant,
  manifest: ConnectorManifest | null = null,
  requestParams: QueryRequestParams = {}
): Promise<ResponseRecord> {
  assertManifestReadAuthority(manifest, stream, { actor: "internal" });
  const connectorId = resolveStorageConnectorId(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId ?? "");
  const streamGrant = getStreamGrant(grant, stream);
  const manifestStream = getManifestStream(manifest, stream);
  const fields = fieldsFor(streamGrant, null, requiredFieldsFor(manifestStream));
  const effective = buildEffectiveFilter(
    streamGrant,
    {},
    requiredFieldsFor(manifestStream)
  ) as unknown as EffectiveFilter;
  effective.fields = fields;
  const { warnings: requestWarnings } = resolveRequestConnectionId(requestParams);
  enforceConnectionNarrowing(requestParams, connectorInstanceId);
  // Single-record fetch does not support changes_since, so only validate
  // expansion request shape here.
  const expansions = normalizeExpandRequest(
    requestParams as Parameters<typeof normalizeExpandRequest>[0],
    stream,
    grant,
    manifestStream as unknown as Parameters<typeof normalizeExpandRequest>[3],
    "ASC"
  );
  const result = await postgresQuery(
    // `record_json_bytes` mirrors the same `octet_length(record_json::text)`
    // expression the retained-size top-N rebuild already uses
    // (retained-size-read-model.ts) — the `::text` cast is required because
    // `record_json` is `jsonb`; bare `octet_length(jsonb)` measures the
    // internal binary storage representation, not the JSON text length, and
    // would not be comparable to the SQLite `LENGTH(CAST(... AS BLOB))` byte
    // count. Single-row read: one scalar added to an existing point query,
    // not a second query.
    `SELECT record_key, record_json, emitted_at, octet_length(record_json::text) AS record_json_bytes
     FROM records
     WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3 AND deleted = FALSE`,
    [connectorInstanceId, stream, recordId]
  );
  const [row] = result.rows;
  if (!row) {
    const err: PgQueryError = new Error("Record not found");
    err.code = "not_found";
    throw err;
  }
  if (effective.resources && !effective.resources.includes(row.record_key)) {
    const err: PgQueryError = new Error("Record not found");
    err.code = "not_found";
    throw err;
  }
  if (effective.timeConstraint) {
    const rawData = filterRecordData(row.record_json);
    if (!passesTimeConstraint(rawData, effective.timeConstraint)) {
      const err: PgQueryError = new Error("Record not found");
      err.code = "not_found";
      throw err;
    }
  }
  const identity = await resolveRecordIdentityForBinding(connectorInstanceId, connectorId);
  const response = responseRecord({ fields, identity, row, stream });
  if (expansions.length) {
    await hydratePostgresExpandedRelations({
      connectorInstanceId,
      expansions,
      manifest,
      parentRows: [{ record_key: row.record_key, responseRecord: response }],
    });
  }
  attachRequestWarningsToResponse(response, requestWarnings);
  return response;
}

function assertPostgresFieldWindowAuthority(manifest: ConnectorManifest | null, stream: string): void {
  try {
    assertManifestReadAuthority(manifest, stream, { actor: "internal" });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      const queryError = error as PgQueryError;
      if (queryError.code === "stream_not_declared") {
        throw fieldWindowError(queryError.code, queryError.message, queryError.statusCode ?? 400);
      }
    }
    throw error;
  }
}

async function fetchPostgresFieldWindowRow({
  connectorInstanceId,
  timeConstraintField,
  fieldPath,
  recordId,
  selector,
  stream,
}: {
  connectorInstanceId: string;
  timeConstraintField: string | null;
  fieldPath: string;
  recordId: string;
  selector: WindowSelector;
  stream: string;
}): Promise<PgRow | undefined> {
  const query = selector.mode === "query" ? selector.query : null;
  const result = await postgresQuery(
    `WITH selected AS (
       SELECT record_key, jsonb_typeof(record_json -> $4::text) AS field_type,
              record_json ->> $4::text AS field_text,
              CASE WHEN $6::text IS NULL THEN NULL ELSE jsonb_typeof(record_json -> $6::text) END AS consent_time_type,
              CASE WHEN $6::text IS NULL THEN NULL ELSE record_json ->> $6::text END AS consent_time_value
       FROM records
       WHERE connector_instance_id = $1 AND stream = $2 AND record_key = $3 AND deleted = FALSE
       LIMIT 1
     ), positioned AS (
       SELECT record_key, field_type, field_text, consent_time_type,
              CASE WHEN field_type = 'string' THEN char_length(field_text) ELSE NULL END AS total_chars,
              CASE WHEN $5::text IS NOT NULL AND field_type = 'string'
                THEN strpos(lower(field_text), lower($5::text)) ELSE NULL END AS match_pos,
              consent_time_value
       FROM selected
     )
     SELECT record_key, field_type, total_chars,
            CASE WHEN field_type = 'string' AND ($5::text IS NULL OR match_pos > 0)
              THEN substring(field_text FROM CASE
                WHEN $5::text IS NOT NULL THEN greatest(1, match_pos - $7::integer)
                ELSE $8::integer END FOR $9::integer)
              ELSE NULL END AS window_text,
            match_pos, consent_time_type, consent_time_value
     FROM positioned`,
    [
      connectorInstanceId,
      stream,
      recordId,
      fieldPath,
      query,
      timeConstraintField,
      selector.mode === "query" ? (selector.before ?? 0) : 0,
      selector.mode === "query" ? 1 : selector.offset + 1,
      selector.limit,
    ]
  );
  return result.rows[0];
}

function assertPostgresFieldWindowRowVisible(row: PgRow, effective: EffectiveFilter): void {
  if (effective.resources && !effective.resources.includes(row.record_key)) {
    throw fieldWindowError("not_found", "Record not found", 404);
  }
  if (effective.timeConstraint) {
    if (row.consent_time_type !== "string") {
      throw fieldWindowError("not_found", "Record not found", 404);
    }
    const constraintData = { [effective.timeConstraint.field]: row.consent_time_value };
    if (!passesTimeConstraint(constraintData, effective.timeConstraint)) {
      throw fieldWindowError("not_found", "Record not found", 404);
    }
  }
}

export async function postgresGetRecordFieldWindow(
  storageTarget: StorageTarget,
  stream: string,
  recordId: string,
  fieldPath: string,
  grant: ConnectorGrant,
  manifest: ConnectorManifest | null = null,
  requestParams: QueryRequestParams = {}
): Promise<JsonObject> {
  assertPostgresFieldWindowAuthority(manifest, stream);
  assertFieldPath(fieldPath);
  const selector = normalizeWindowSelector(
    requestParams as Parameters<typeof normalizeWindowSelector>[0]
  ) as unknown as WindowSelector;

  const connectorId = resolveStorageConnectorId(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId ?? "");
  const streamGrant = getStreamGrant(grant, stream);
  const manifestStream = getManifestStream(manifest, stream);
  const effective = buildEffectiveFilter(
    streamGrant,
    {},
    requiredFieldsFor(manifestStream)
  ) as unknown as EffectiveFilter;

  assertFieldVisibleToGrant(fieldPath, effective.fields);

  const { warnings: requestWarnings } = resolveRequestConnectionId(requestParams);
  enforceConnectionNarrowing(requestParams, connectorInstanceId);

  const timeConstraintField = effective.timeConstraintField ?? null;
  const row = await fetchPostgresFieldWindowRow({
    connectorInstanceId,
    fieldPath,
    recordId,
    selector,
    stream,
    timeConstraintField,
  });
  if (!row) {
    throw fieldWindowError("not_found", "Record not found", 404);
  }

  assertPostgresFieldWindowRowVisible(row, effective);

  const fieldClass = classifyFieldType(row.field_type);
  assertReadableStringField(fieldPath, fieldClass, readableFieldNamesOfScope(effective.fields, manifestStream));
  const matchStart = selector.mode === "query" ? Number(row.match_pos) - 1 : null;
  if (selector.mode === "query" && (matchStart === null || !Number.isFinite(matchStart) || matchStart < 0)) {
    throw fieldWindowError("query_not_found", `q was not found in field '${fieldPath}'`, 404);
  }
  const queryMatchStart = matchStart ?? 0;
  const windowOffset =
    selector.mode === "query" ? Math.max(0, queryMatchStart - (selector.before ?? 0)) : selector.offset;

  const window = buildWindowEnvelope({
    limit: selector.limit,
    matchEndChars: selector.mode === "query" ? queryMatchStart + countChars(selector.query ?? "") : null,
    matchStartChars: selector.mode === "query" ? queryMatchStart : null,
    offset: windowOffset,
    text: row.window_text ?? "",
    totalChars: Number(row.total_chars ?? 0),
  });

  const warnings = [...requestWarnings];
  if (selector.limitClamped) {
    warnings.push({ code: "limit_clamped", message: `limit_chars clamped to ${selector.limit}`, param: "limit_chars" });
  }

  return {
    field_path: fieldPath,
    field_type: fieldClass,
    record_key: row.record_key,
    warnings,
    window,
  };
}

export async function postgresListAllStreams(storageTarget: StorageTarget): Promise<PgRow[]> {
  const connectorId = resolveStorageConnectorId(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId ?? "");
  // The kept counts (record-live-counts.ts) and one index entry per stream. Only a connection whose counts are not
  // trusted yet, as right after an update, is counted from its records; otherwise that half reads nothing.
  const result = await postgresQuery(
    `SELECT t.stream AS name, t.live_count::int AS record_count,
            (SELECT r.emitted_at FROM records r
              WHERE r.connector_instance_id = $1 AND r.stream = t.stream AND r.deleted = FALSE
              ORDER BY r.emitted_at DESC, r.primary_key_text DESC LIMIT 1) AS last_updated
     FROM (
       SELECT stream, SUM(n) AS live_count FROM (
         SELECT stream, live_count AS n FROM record_live_counts WHERE connector_instance_id = $1
         UNION ALL
         SELECT stream, delta FROM record_live_count_offsets WHERE connector_instance_id = $1
       ) u GROUP BY stream HAVING SUM(n) <> 0
     ) t
     WHERE EXISTS (SELECT 1 FROM record_live_count_seeds WHERE connector_instance_id = $1 AND seeded_at IS NOT NULL)
     UNION ALL
     SELECT stream, COUNT(*)::int, MAX(emitted_at)
     FROM records
     WHERE connector_instance_id = $1 AND deleted = FALSE
       AND NOT EXISTS (SELECT 1 FROM record_live_count_seeds WHERE connector_instance_id = $1 AND seeded_at IS NOT NULL)
     GROUP BY stream
     ORDER BY name`,
    [connectorInstanceId]
  );
  return result.rows;
}

export async function postgresListStreams(
  storageTarget: StorageTarget,
  grant: ConnectorGrant,
  manifest: ConnectorManifest | null = null
): Promise<JsonObject[]> {
  const declaredStreams = declaredGrantedStreams(manifest, grant, null);
  const connectorId = resolveStorageConnectorId(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId ?? "");
  const entries = declaredStreams.map((streamGrant) => ({
    streamGrant,
    effective: buildEffectiveFilter(streamGrant, {}) as unknown as EffectiveFilter,
  }));
  // Only unrestricted entries can use the connection-wide grouped summary.
  const rows = entries.some(({ effective }) => !effective.resources && !effective.timeConstraint)
    ? await postgresListAllStreams(storageTarget)
    : [];
  const byName = new Map(rows.map((row) => [row.name, row]));
  const summaries: JsonObject[] = [];
  await sequentially(entries, async ({ streamGrant, effective }) => {
    let stored = byName.get(streamGrant.name);
    if (effective.resources || effective.timeConstraint) {
      const params: unknown[] = [connectorInstanceId, streamGrant.name];
      const whereParts = ["connector_instance_id = $1", "stream = $2", "deleted = FALSE"];
      appendGrantVisibilityClauses(whereParts, params, effective);
      const result = await postgresQuery(
        `SELECT COUNT(*)::int AS record_count, MAX(emitted_at) AS last_updated
         FROM records WHERE ${whereParts.join(" AND ")}`,
        params
      );
      stored = result.rows[0];
    }
    summaries.push({
      last_updated: stored?.last_updated || null,
      name: streamGrant.name,
      object: "stream",
      record_count: stored?.record_count || 0,
    });
  });
  return summaries;
}

export function postgresDeleteAllRecords(
  scope: SystemScope,
  storageTarget: StorageTarget,
  stream: string,
  deleteFiles?: (client: PoolClient) => Promise<void>
): Promise<number> {
  const connectorId = resolveStorageConnectorId(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId ?? "");
  return withPostgresTransaction(
    async (client) => {
      // The file reclaim takes its turn before this transaction locks any records.
      await deleteFiles?.(client);
      const countResult = await client.query(
        `SELECT COUNT(*)::int AS count FROM records
       WHERE connector_instance_id = $1 AND stream = $2 AND deleted = FALSE`,
        [connectorInstanceId, stream]
      );
      const deletedRecordCount = Number(countResult.rows[0]?.count || 0);
      await advancePostgresRecordResetGenerationForStreams(client, connectorInstanceId, [stream]);
      await deletePostgresRecordTailForPair(scope, client, connectorInstanceId, stream);
      crashPoint("connector-teardown:before-commit");
      return deletedRecordCount;
    },
    { lockConnectorInstanceId: connectorInstanceId }
  );
}

/**
 * Advance `connector_instances.record_reset_generation` by the count of
 * distinct candidate streams that, BEFORE this reset's deletes run in the
 * same transaction, have either a `version_counter` row or a live
 * (non-deleted) canonical record. This is the union rule from
 * design.md's "Exact reset-safe record checkpoint": a stream whose counter
 * was already lost still counts if it has live records, so a subsequent
 * reset+reinsertion can never reproduce the earlier composite checkpoint.
 * A no-op reset (neither input present for any candidate) advances nothing.
 * Spec: openspec/changes/reconcile-active-summary-evidence/design.md
 */
async function advancePostgresRecordResetGenerationForStreams(
  client: PgClient,
  connectorInstanceId: string,
  streams: string[]
): Promise<void> {
  if (streams.length === 0) {
    return;
  }
  const countersResult = await client.query(
    "SELECT DISTINCT stream FROM version_counter WHERE connector_instance_id = $1 AND stream = ANY($2::text[])",
    [connectorInstanceId, streams]
  );
  const withCounter = new Set(
    countersResult.rows.map((row) => row.stream).filter((stream): stream is string => typeof stream === "string")
  );
  const remaining = streams.filter((stream) => !withCounter.has(stream));
  let withLiveRecord = new Set<string>();
  if (remaining.length > 0) {
    const liveResult = await client.query(
      `SELECT DISTINCT stream FROM records
        WHERE connector_instance_id = $1 AND stream = ANY($2::text[]) AND deleted = FALSE`,
      [connectorInstanceId, remaining]
    );
    withLiveRecord = new Set(
      liveResult.rows.map((row) => row.stream).filter((stream): stream is string => typeof stream === "string")
    );
  }
  const touchedCount = withCounter.size + withLiveRecord.size;
  if (touchedCount === 0) {
    return;
  }
  await client.query(
    "UPDATE connector_instances SET record_reset_generation = record_reset_generation + $1 WHERE connector_instance_id = $2",
    [touchedCount, connectorInstanceId]
  );
}

/**
 * Delete the durable record-tail rows for a single
 * `(connector_instance_id, stream)` pair: record_changes, records,
 * version_counter, and the lexical/semantic search tables scoped to that
 * stream. Mirrors the SQLite per-stream delete shape, which clears the
 * core record tables and lets the outer caller decide whether to also drop
 * blob_bindings (an owner reset does this in the same transaction,
 * connector invalidation in a separate recovery step).
 *
 * The pg pool's prepared-statement protocol rejects multi-statement
 * parameterized queries, so each DELETE is its own statement. The caller
 * shares one transactional client so the set is atomic.
 *
 * Stays inside the Postgres records boundary so raw SQL does not scatter
 * through higher layers (see design.md alternatives considered).
 */
async function deletePostgresRecordTailForPair(
  scope: SystemScope,
  client: PgClient,
  connectorInstanceId: string,
  stream: string
): Promise<void> {
  await forgetAllDeletionsPostgres(scope, client, connectorInstanceId, stream);
  await client.query("DELETE FROM record_changes WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
  await client.query(
    `DELETE FROM records WHERE connector_instance_id = $1 AND stream = $2 AND NOT ${OWNER_HELD_ROW_SQL}`,
    [connectorInstanceId, stream]
  );
  await client.query("DELETE FROM version_counter WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
  await client.query("DELETE FROM lexical_search_index WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
  await client.query("DELETE FROM lexical_search_meta WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
  await client.query(
    'DELETE FROM semantic_search_blob WHERE connector_instance_id = $1 AND scope_key COLLATE "C" >= $2 AND scope_key COLLATE "C" < $3',
    [connectorInstanceId, ...semanticScopeByteBounds(stream)],
  );
  await client.query("DELETE FROM semantic_search_meta WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
  await client.query("DELETE FROM semantic_search_backfill_progress WHERE connector_instance_id = $1 AND stream = $2", [
    connectorInstanceId,
    stream,
  ]);
}

interface BlobPersistArgs {
  connectorId: string;
  connectorInstanceId?: string | null;
  coordinatorOwnership?: ConnectorInstanceWriteOwnership | null;
  data: Buffer | Uint8Array | StagedBlob;
  jsonPath?: string;
  mimeType: string;
  recordKey: string;
  /**
   * See RecordIngestOptions.requireConnectionAdmission in server/records.ts
   * for the full rationale. Same opt-in contract: `postgresPersistContentAddressedBlob`
   * stays a connector-agnostic durable storage primitive for direct callers
   * (internal repair/backfill paths, tests) that write blobs without ever
   * enrolling a `connector_instances` row. Only the HTTP blob-write route
   * (server/index.ts's `persistContentAddressedBlob`) sets this true.
   */
  requireConnectionAdmission?: boolean;
  /** Add the blob's size to the stored figures inside the write's own transaction. Only the HTTP blob route does. */
  applyRetainedSize?: boolean;
  stream: string;
}

interface BlobPersistResult {
  binding_inserted: boolean;
  blob_id: string;
  /** This write stored the bytes (the blob did not exist before). */
  blob_inserted: boolean;
  /** The size delta committed with the blob; the caller must not add it again. */
  retained_size_applied: boolean;
  mime_type: string;
  sha256: string;
  size_bytes: number;
}

export function postgresPersistContentAddressedBlob({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
  mimeType,
  data,
  jsonPath,
  coordinatorOwnership = null,
  requireConnectionAdmission,
  applyRetainedSize,
}: BlobPersistArgs): Promise<BlobPersistResult> {
  const effectiveConnectorInstanceId = connectorInstanceId || resolveStorageConnectorInstanceId(null, connectorId);
  return withConnectorInstanceWrite(
    effectiveConnectorInstanceId,
    () =>
      postgresPersistContentAddressedBlobWithinFence({
        connectorId,
        connectorInstanceId: effectiveConnectorInstanceId,
        data,
        mimeType,
        recordKey,
        stream,
        ...(jsonPath ? { jsonPath } : {}),
        ...(requireConnectionAdmission ? { requireConnectionAdmission } : {}),
        ...(applyRetainedSize ? { applyRetainedSize } : {}),
      }),
    coordinatorOwnership ?? undefined,
    { phase: "ingest-blob", purpose: "record_save" }
  );
}

async function postgresPersistContentAddressedBlobWithinFence({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
  mimeType,
  data,
  jsonPath = "@record",
  requireConnectionAdmission,
  applyRetainedSize,
}: Omit<BlobPersistArgs, "coordinatorOwnership">): Promise<BlobPersistResult> {
  const effectiveConnectorInstanceId = connectorInstanceId || resolveStorageConnectorInstanceId(null, connectorId);
  const bytes = data instanceof Uint8Array ? data : null;
  const sha256 = data instanceof Uint8Array ? createHash("sha256").update(data).digest("hex") : data.sha256;
  const blobId = `blob_sha256_${sha256}`;
  const sizeBytes = data instanceof Uint8Array ? data.byteLength : data.sizeBytes;

  const row = await withPostgresTransaction(
    async (client) => {
      // Opt-in (default false), inside the SAME locked transaction as the
      // write below, mirroring `RecordIngestOptions.requireConnectionAdmission`
      // in server/records.ts: this function stays a connector-agnostic durable
      // storage primitive for direct callers (internal repair/backfill paths,
      // tests) that never enroll a `connector_instances` row. Only the HTTP
      // blob-write route sets this true. When set, re-checked here (not once
      // before the transaction) so the lock and the check are
      // atomic with respect to a concurrent delete — see
      // assertPostgresConnectorInstanceWritable's header for the general
      // rationale. See harden-connector-instance-write-fence-transaction-native.
      if (requireConnectionAdmission) {
        await assertPostgresConnectorInstanceWritable(client, effectiveConnectorInstanceId);
      }
      // A file for a record the owner deleted is not stored; the write is answered as if it were, so the sync goes on.
      if (await postgresOwnerDeleteHolds(client, effectiveConnectorInstanceId, stream, recordKey)) {
        return {
          binding_inserted: false,
          blob_id: blobId,
          blob_inserted: false,
          mime_type: mimeType,
          retained_size_applied: false,
          sha256,
          size_bytes: sizeBytes,
        };
      }
      const blobInsert = await client.query(
        `INSERT INTO blobs
         (blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (blob_id) DO NOTHING`,
        [blobId, connectorId, effectiveConnectorInstanceId, stream, recordKey, mimeType, sizeBytes, sha256, bytes]
      );
      if (blobInsert.rowCount && !(data instanceof Uint8Array)) {
        const published = await client.query(
          "UPDATE blob_uploads SET blob_id = $1, writer_until = 0 WHERE upload_id = $2 AND blob_id IS NULL AND writer_until > 0",
          [blobId, data.uploadId]
        );
        if (published.rowCount !== 1) throw new Error("Missing staged file");
      }
      const stored = await client.query("SELECT blob_id, mime_type, size_bytes, sha256 FROM blobs WHERE blob_id = $1", [
        blobId,
      ]);
      const [storedRow] = stored.rows;
      if (!storedRow) {
        // The INSERT above is ON CONFLICT DO NOTHING, so it no-ops when the row
        // already exists. Concurrent reclamation (`deleteUnreferencedBlobsPostgres`)
        // can then commit its delete between that no-op and this SELECT, leaving
        // no row to bind. That is the same reclaimed-during-publication race the
        // FK-violation handler below catches at the later binding window, and it
        // is equally retryable — re-running the publication re-inserts the bytes.
        // Reporting it as `api_error` (HTTP 500) would tell a caller a retry is
        // pointless, so classify it as the retryable 409 instead.
        throw Object.assign(new Error("Blob was reclaimed during publication; retry the upload."), {
          code: "blob_publication_conflict",
          statusCode: 409,
        });
      }
      if (storedRow.sha256 !== sha256 || Number(storedRow.size_bytes) !== sizeBytes) {
        // A row under this content-addressed id whose bytes disagree is a real
        // integrity fault, not a race: retrying cannot fix it.
        const err: PgQueryError = new Error("Blob storage collision");
        err.code = "api_error";
        throw err;
      }
      // json_path = '@record' marks this as a record-level attachment-style
      // binding (the blob belongs to the record as a whole). The
      // migrate-storage tool uses RFC 6901 JSON Pointers for field-level
      // extractions. See docs/reference/binary-content-invariant-design-brief.md §4.6.
      const binding = await client.query(
        `INSERT INTO blob_bindings (blob_id, connector_id, connector_instance_id, stream, record_key, json_path)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING
       RETURNING blob_id`,
        [blobId, connectorId, effectiveConnectorInstanceId, stream, recordKey, jsonPath]
      );
      const bindingInserted = (binding.rowCount ?? 0) > 0;
      const blobInserted = (blobInsert.rowCount ?? 0) > 0;
      const retainedSizeApplied = Boolean(applyRetainedSize) && bindingInserted;
      if (retainedSizeApplied) {
        await applyRetainedSizeDeltaWithin(client, {
          blobBytesDelta: sizeBytes,
          blobCountDelta: 1,
          blobOwnedBytesDelta: blobInserted ? sizeBytes : 0,
          connectorId,
          connectorInstanceId: effectiveConnectorInstanceId,
          stream,
        });
      }
      return {
        ...storedRow,
        binding_inserted: bindingInserted,
        blob_inserted: blobInserted,
        retained_size_applied: retainedSizeApplied,
      };
    },
    { lockConnectorInstanceId: effectiveConnectorInstanceId }
  ).catch((error: unknown) => {
    const queryError = error as { code?: string; constraint?: string } | null;
    if (queryError?.code === "23503" && queryError.constraint === "blob_bindings_blob_id_fkey") {
      throw Object.assign(new Error("Blob was reclaimed during publication; retry the upload.", { cause: error }), {
        code: "blob_publication_conflict",
        statusCode: 409,
      });
    }
    throw error;
  });

  return {
    binding_inserted: Boolean(row.binding_inserted),
    blob_id: blobId,
    blob_inserted: Boolean(row.blob_inserted),
    retained_size_applied: Boolean(row.retained_size_applied),
    mime_type: row.mime_type || mimeType,
    sha256,
    size_bytes: Number(row.size_bytes),
  };
}

export async function postgresLoadContentAddressedBlob(blobId: string): Promise<PgRow | null> {
  const result = await postgresQuery(
    `SELECT blob_id, connector_id, connector_instance_id, stream, record_key, mime_type, size_bytes, sha256,
            CASE WHEN size_bytes <= 8388608 THEN data END AS data,
            (SELECT upload_id FROM blob_uploads WHERE blob_id = blobs.blob_id) AS upload_id
     FROM blobs
     WHERE blob_id = $1`,
    [blobId]
  );
  return result.rows[0] || null;
}

/**
 * Read only the size of a content-addressed blob by primary key. Single
 * indexed point lookup — distinct from `postgresLoadContentAddressedBlob`,
 * which also returns the raw bytes; this is the lean lookup for decorating
 * a record's `blob_ref.size_bytes` without pulling the blob's bytes into
 * memory. Mirrors `blobsGetSizeById` (SQLite).
 */
export async function postgresLoadBlobSize(blobId: string): Promise<number | null> {
  const result = await postgresQuery("SELECT size_bytes FROM blobs WHERE blob_id = $1", [blobId]);
  const row = result.rows[0];
  return row && row.size_bytes !== undefined && row.size_bytes !== null ? Number(row.size_bytes) : null;
}

export async function postgresListBlobBindings(
  blobId: string,
  connectorInstanceId: string,
  after: { record_key: string; stream: string } | null,
  limit: number
): Promise<PgRow[]> {
  const result = await postgresQuery(
    `SELECT connector_id, connector_instance_id, stream, record_key
     FROM (
       SELECT connector_id, connector_instance_id, stream, record_key FROM blobs
        WHERE blob_id = $1 AND connector_instance_id = $2 AND (stream, record_key) > ($3, $4)
       UNION
       SELECT connector_id, connector_instance_id, stream, record_key FROM blob_bindings
        WHERE blob_id = $1 AND connector_instance_id = $2 AND (stream, record_key) > ($3, $4)
     ) bindings
     ORDER BY stream, record_key, connector_id
     LIMIT $5`,
    [blobId, connectorInstanceId, after?.stream ?? "", after?.record_key ?? "", limit]
  );
  return result.rows;
}

export async function postgresGetDatasetRecordsAggregate() {
  const result = await postgresQuery(`
    SELECT
      COUNT(*)::int AS record_count,
      COUNT(DISTINCT connector_instance_id)::int AS connector_count,
      COUNT(DISTINCT connector_instance_id || ':' || stream)::int AS stream_count,
      COALESCE(SUM(octet_length(record_json::text)), 0)::bigint AS record_json_bytes,
      MIN(emitted_at) AS earliest_ingested_at,
      MAX(emitted_at) AS latest_ingested_at
    FROM records
    WHERE deleted = FALSE
  `);
  const [row] = result.rows;
  return {
    connector_count: Number(row?.connector_count || 0),
    earliest_ingested_at: row?.earliest_ingested_at || null,
    latest_ingested_at: row?.latest_ingested_at || null,
    record_count: Number(row?.record_count || 0),
    record_json_bytes: Number(row?.record_json_bytes || 0),
    stream_count: Number(row?.stream_count || 0),
  };
}

export async function postgresGetDatasetRecordChangesBytes() {
  const result = await postgresQuery(`
    SELECT COALESCE(SUM(octet_length(record_json::text)), 0)::bigint AS record_changes_json_bytes
    FROM record_changes
  `);
  return Number(result.rows[0]?.record_changes_json_bytes || 0);
}

export async function postgresGetDatasetBlobBytes() {
  const result = await postgresQuery("SELECT COALESCE(SUM(size_bytes), 0)::bigint AS blob_bytes FROM blobs");
  return Number(result.rows[0]?.blob_bytes || 0);
}

async function postgresRecordTimeBoundsForManifestRow(
  row: PgRow,
  manifest: ConnectorManifest
): Promise<{ earliest: string | null; latest: string | null }> {
  let earliest: string | null = null;
  let latest: string | null = null;
  await (manifest.streams ?? []).reduce(async (previous, stream) => {
    await previous;
    const field = stream?.consent_time_field;
    const streamName = stream?.name;
    if (typeof field !== "string" || !field || typeof streamName !== "string") {
      return;
    }
    const result = await postgresQuery(
      `SELECT
         MIN(record_json ->> $1) AS min_time,
         MAX(record_json ->> $1) AS max_time
       FROM records
       WHERE connector_id = $2
         AND stream = $3
         AND deleted = FALSE
         AND record_json ? $1`,
      [field, row.connector_id, streamName]
    );
    const minTime = typeof result.rows[0]?.min_time === "string" ? result.rows[0].min_time : null;
    const maxTime = typeof result.rows[0]?.max_time === "string" ? result.rows[0].max_time : null;
    if (minTime && (earliest === null || minTime < earliest)) {
      earliest = minTime;
    }
    if (maxTime && (latest === null || maxTime > latest)) {
      latest = maxTime;
    }
  }, Promise.resolve());
  return { earliest, latest };
}

export async function postgresGetDatasetRecordTimeBounds() {
  const connectors = await postgresQuery(
    `SELECT connector_id, manifest
     FROM connectors
     ORDER BY connector_id`
  );

  let earliest: string | null = null;
  let latest: string | null = null;
  await connectors.rows.reduce(async (previous, row) => {
    await previous;
    const manifest = normalizeManifestRow(row);
    if (!Array.isArray(manifest?.streams)) {
      return;
    }
    const bounds = await postgresRecordTimeBoundsForManifestRow(row, manifest);
    const { earliest: nextEarliest, latest: nextLatest } = bounds;
    if (nextEarliest && (earliest === null || nextEarliest < earliest)) {
      earliest = nextEarliest;
    }
    if (nextLatest && (latest === null || nextLatest > latest)) {
      latest = nextLatest;
    }
  }, Promise.resolve());

  return { earliest, latest };
}

export async function postgresListDatasetTopConnectorCandidates() {
  const result = await postgresQuery(`
    SELECT connector_id, COUNT(*)::int AS record_count
    FROM records
    WHERE deleted = FALSE
    GROUP BY connector_id
    ORDER BY record_count DESC, connector_id ASC
  `);
  return result.rows.map((row) => ({
    connector_id: row.connector_id,
    record_count: Number(row.record_count || 0),
  }));
}
