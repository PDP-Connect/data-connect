// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { appendSqliteBrowsePredicate, browsePlacementRequested, browseTextRequested } from "./browse-content.ts";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { type FilterField, parseFilterRecordJson } from "./client-request-filters.ts";
/**
 * PDPP Resource Server — record storage and grant-enforced query
 */
import { crashPoint } from "./crash-point.ts";
import { assertSqliteConnectionOwnerMayWrite } from "./connector-instance-admission.ts";
import { getDb } from "./db.ts";
import { placementSqlFor } from "./explore-timeline-substrate.ts";
import { requireCursorPlacement, type PlacementMode } from "../operations/rs-explore-timeline/index.ts";
import { recordPlacement, type RecordPlacement } from "../vendor/display/src/record/record-placement.ts";
import { assertManifestReadAuthority, declaredGrantedStreams } from "./manifest-read-authority.ts";
import type { ComputedLexicalFields } from "./search.ts";
import type { ComputedSemanticEntries } from "./search-semantic.ts";

// Optional post-commit hook for outbound client event subscriptions. The
// hook is invoked after a `record_changes` row has been durably committed
// for an `ingestRecord` call. It is intentionally untyped here so the
// records module stays decoupled from the subscriptions store; the host
// adapter installs the real implementation in `startServer`.
let __clientEventEnqueueHook: ClientEventEnqueueHook | null = null;
let __recordIngestedObserverForTest: ((change: ClientEventChange) => void) | null = null;
export function setClientEventEnqueueHook(fn: unknown): void {
  __clientEventEnqueueHook = isClientEventEnqueueHook(fn) ? fn : null;
}
/** Observe a durable record ingest from a test without polling the database. */
export function __setRecordIngestedObserverForTest(observer: unknown): void {
  __recordIngestedObserverForTest = typeof observer === "function" ? (observer as (change: ClientEventChange) => void) : null;
}
function __invokeClientEventEnqueueHook(change: ClientEventChange): void {
  try {
    __recordIngestedObserverForTest?.(change);
  } catch {
    /* A test observer must not change the committed ingest result. */
  }
  if (!__clientEventEnqueueHook) {
    return;
  }
  try {
    Promise.resolve(__clientEventEnqueueHook(change)).catch(() => {
      /* surfaced via attempt log */
    });
  } catch {
    /* hook errors must not retroactively roll back ingest */
  }
}

import {
  allowUnboundedReadAcknowledged,
  type BindValue,
  exec,
  execReturningOne,
  getOne,
  iterate,
  iterateDynamicSqlAcknowledged,
  referenceQueries,
  transaction,
  writeTransaction,
} from "../lib/db.ts";
import { mapWithConcurrency } from "./concurrency.ts";
import {
  buildLimitClampedWarning,
  CANONICAL_WARNING_CODES,
  clampRecordsPageLimit,
  enforceConnectionNarrowing,
  resolveRequestConnectionId,
  validateConnectionAlias as validateConnectionAliasShared,
} from "./connection-id-request.ts";
import {
  AmbiguousConnectionError,
  listActiveBindingsForGrant,
  projectBindingForWire,
  resolveRecordIdentityForBinding,
  resolveRequestBindings,
} from "./connection-identity.ts";
import {
  StorageLockTimeoutError,
  connectorInstanceLockWaitMs,
  type ConnectorInstanceWriteOwnership,
  withConnectorInstanceWrite,
} from "./connector-instance-write-coordinator.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import {
  assertConnectorManifestStreamSubsetSync,
  lockConnectorManifestPublication,
} from "./connector-manifest-write-fence.ts";
import { markConnectorSummaryEvidenceDirty } from "./connector-summary-read-model.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "./owner-auth.ts";
import { type PersonScope, requirePersonScope, requireSystemScope, type SystemScope, systemScope } from "./person-scope.ts";
import { validateReadQueryKeys } from "./read-query-params.ts";
import {
  postgresDeleteAllRecords,
  deletePostgresRecordsWithinInstanceTransaction,
  postgresDeleteRecord,
  postgresGetDatasetBlobBytes,
  postgresGetDatasetRecordChangesBytes,
  postgresGetDatasetRecordsAggregate,
  postgresGetDatasetRecordTimeBounds,
  postgresGetRecord,
  postgresGetRecordFieldWindow,
  postgresIngestRecord,
  postgresListAllStreams,
  postgresListDatasetTopConnectorCandidates,
  postgresListStreams,
  postgresPrepareDeviceFinalRecords,
  postgresQueryRecords,
  postgresOpenFanInChangesWindow,
  postgresRankFanInKeys,
  postgresReadFanInChangesWindow,
  postgresReadFanInRecordsPage,
} from "./postgres-records.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "./postgres-storage.ts";
import {
  denseRanks,
  type FanInKeyRanker,
  type FanInLocalRows,
  type FanInRowKey,
  fanInHasMore,
  fanInResumeKeys,
  mergeFanInHeads,
  passOverBehindCursor,
} from "./records-fan-in-merge.ts";
import { issueRsCursor, type RsCursorKind, resolveRsCursor } from "./rs-opaque-cursors.ts";
import {
  assertExpansionInstanceAuthorized,
  assertNonEmptyJsonField,
  assertRecordIdentity,
  buildEffectiveFilter,
  type ExpandResult,
  invalidQueryError,
  normalizeExpandRequest,
  normalizePrimaryKey,
  parseIntegerValue,
  rejectExpandWithChangesFeed,
} from "./record-expand-helpers.ts";
import {
  assertFieldPath,
  assertFieldVisibleToGrant,
  assertReadableStringField,
  buildWindowEnvelope,
  classifyFieldType,
  fieldWindowError,
  normalizeWindowSelector,
  sqliteFieldJsonPath,
} from "./record-field-window.ts";
import {
  type CompiledFilter,
  compileRequestFilters,
  jsonPathForTopLevelField,
  passesRequestFilters,
  passesTimeConstraint,
  rejectFiltersWithChangesFeed,
  type TimeConstraint,
  parseDateValue as parseInstantValue,
  parseBoundInstantKeyBigInt,
} from "./record-filters.ts";
import { sqliteRecordJsonTextExpression } from "./relation-key-index-declarations.ts";
import {
  applyRetainedSizeDeltaWithin,
  applyRetainedSizeRecordDelta,
  markRetainedSizeTopRowsStale,
  markRetainedSizeStreamDirty,
} from "./retained-size-read-model.ts";
import { declaredRecordEventTimeField, semanticTimeForStorage, SEMANTIC_TIME_UNKNOWN } from "./semantic-time-coercion.ts";
import { createStorageBackend } from "./storage-backend.ts";
import {
  assertCurrentStorageGeneration,
  currentStorageGeneration,
  isCurrentStorageGeneration,
  StaleStorageGenerationError,
} from "./storage-generation.ts";
import {
  firstCopiedAtNow,
  getChangeHistoryLimit,
  nowIso,
  RecordIngestRunTerminalError,
  resolveStorageConnectorId,
  resolveStorageConnectorInstanceId,
} from "./storage-utils.ts";
import {
  ConnectorInstanceResolutionError,
  makeDefaultAccountConnectorInstanceId,
} from "./stores/connector-instance-store.ts";
import { grantFieldNames, readableFieldNamesOfScope, ungrantedFieldsError } from "./readable-fields.ts";
import { deleteSqliteBlobBindingsAndOrphans } from "./stores/blob-reclamation-store.ts";
import { getDefaultConnectorStateStore } from "./stores/connector-state-store.ts";
import { advanceSqliteDeviceIngestPrefix } from "./stores/device-exporter-store.ts";
import {
  markSearchIndexDirtyPostgres,
  markSearchIndexDirtySqlite,
  recordSearchIndexDirtyEvidence,
} from "./stores/search-index-dirty-store.ts";

export { resolveRecordIdentityForBinding } from "./connection-identity.ts";

// Search routes depend on auth, which in turn owns record routes. Index
// maintenance is a post-commit effect, so load these narrow write helpers at
// that boundary instead of creating a static route/import cycle.
const LEXICAL_INDEX_MODULE = "./search.ts";
const SEMANTIC_INDEX_MODULE = "./search-semantic.ts";
interface RecordIndexStreamIdentity {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
}

async function lexicalIndexDeleteByConnectorStream(
  scope: SystemScope,
  args: RecordIndexStreamIdentity
): Promise<void> {
  requireSystemScope(scope);
  await (await import(LEXICAL_INDEX_MODULE)).lexicalIndexDeleteByConnectorStream(scope, args);
}

async function semanticIndexDeleteByConnectorStream(
  scope: SystemScope,
  args: RecordIndexStreamIdentity
): Promise<void> {
  requireSystemScope(scope);
  await (await import(SEMANTIC_INDEX_MODULE)).semanticIndexDeleteByConnectorStream(scope, args);
}

type HookContext = Record<string, unknown>;
type RecordStorageTarget =
  | string
  | {
      connector_id?: string;
      connectorId?: string;
      connector_instance_id?: string;
      connectorInstanceId?: string;
    }
  | null
  | undefined;
type RecordData = Record<string, unknown>;
interface RecordEnvelope {
  data?: unknown;
  emitted_at?: string | null | undefined;
  key: unknown;
  op?: "delete" | "upsert";
  stream: string;
}
interface AttemptStreamFacts {
  consentTimeField?: string | null;
  cursorField?: string | null;
  eventTimeField?: string | null;
  lexicalFields?: string[];
  primaryKey?: string[];
  semanticFields?: string[];
}
interface AttemptContext {
  streams?: Record<string, AttemptStreamFacts>;
}
type DeviceReservation = Record<string, unknown> & { inputIndex: number };
interface RecordIngestOptions {
  attemptContext?: AttemptContext;
  coordinatorOwnership?: ConnectorInstanceWriteOwnership;
  deferIndexes?: boolean;
  deviceFinalInputIndex?: number;
  deviceReservation?: DeviceReservation;
  /**
   * Opt-in re-check, inside the SAME `withConnectorInstanceWrite` fence this
   * call already acquires, that the `connector_instances` row still exists
   * before writing. Closes the delete/write TOCTOU a bare fence does not
   * close on its own: the fence only serializes a delete against a write for
   * the SAME identity, it does not reject a write that acquires the fence
   * AFTER a delete already committed and removed the row (see
   * `assertConnectorInstanceWritable`). Opt-in (default false/omitted) so
   * `ingestRecord`/`ingestRecords` stay usable as a connector-agnostic
   * durable storage primitive by direct callers (tests, internal repair
   * paths) that never enroll a `connector_instances` row; HTTP routes that
   * admit an external caller after resolving a real connection set this
   * true.
   */
  requireConnectionAdmission?: boolean;
  /**
   * The run this write belongs to, when known. When present, the durable
   * mutation checks run_history for (runId, connectorInstanceId) inside the
   * same write transaction and refuses the write if the run is already
   * terminal — the runtime's own AbortSignal is a client-side socket-close
   * heuristic and cannot prevent a write already admitted into the
   * connector-instance write coordinator from committing after cancellation.
   * See harden-ingest-run-admission-fence.
   */
  runId?: string | null;
}
interface CurrentRecordRow {
  deleted: boolean | number;
  emitted_at: string | null;
  record_json: string | null;
  version: number;
}
interface VersionAllocationRow {
  max_version: number;
}
type DurableIngestOutcome =
  | { kind: "noop" }
  | { kind: "changed"; op: "delete" | "upsert"; selfHeal: boolean; version: number };
interface RecordIngestOutcome {
  accepted: boolean;
  changed: boolean;
  retainedSizeDelta?: {
    connectorId: string;
    connectorInstanceId: string;
    currentRecordJsonBytesDelta: number;
    recordCountDelta: number;
    recordHistoryCountDelta: number;
    recordHistoryJsonBytesDelta: number;
    stream: string;
  };
  /** The size delta committed with the write (PostgreSQL); it is not added again after the commit. */
  retainedSizeDeltaApplied?: boolean;
  self_healed?: boolean;
  version?: number;
}
type DeviceRecordPlanEntry = { inputIndex: number; record: RecordEnvelope } & Record<string, unknown>;

export type RecordIngestBatchOutcome = RecordIngestOutcome & {
  /**
   * Present when the durable write or its derived-index phase failed.
   * Structured (not a bare string) so a caller can distinguish a permanent
   * per-record data defect from a systemic/retryable storage failure without
   * ever matching on `.message` text — see `classifyIngestFailure`.
   */
  error?: ClassifiedIngestFailure;
};
type RecordIngestAfterRecord = (record: RecordEnvelope, outcome: RecordIngestBatchOutcome) => void | Promise<void>;
interface DeferredRecordIndex {
  index: number;
  record: RecordEnvelope;
  version: number;
}
interface IngestRecordsWithinCoordinatorResult {
  changedRecords: DeferredRecordIndex[];
  outcomes: RecordIngestBatchOutcome[];
}
interface JsonSchema {
  format?: string;
  properties?: Record<string, JsonSchema>;
  type?: string | string[];
  [key: string]: unknown;
}
interface ManifestStream {
  consent_time_field?: string;
  cursor_field?: string;
  name?: string;
  primary_key?: unknown;
  query?: {
    aggregations?: Record<string, unknown> | null;
    expand?: Array<{ default_limit?: unknown; max_limit?: unknown; name: string }>;
    range_filters?: Record<string, string[]>;
    search?: { lexical_fields?: string[]; semantic_fields?: string[] };
  };
  relationships?: Array<{ cardinality: string; name: string; stream: string }>;
  schema?: JsonSchema & { required?: string[] };
}
type RequestParams = Record<string, unknown>;
interface StreamGrant {
  filter_fields?: Record<string, FilterField>;
  connection_id?: string;
  fields?: string[] | null;
  instance_ids?: string[];
  resources?: string[];
  time_constraint?: TimeConstraint | null;
}
interface EffectiveReadScope {
  fields: string[] | null;
  resources: string[] | null;
  timeConstraint: TimeConstraint | null;
  timeConstraintField: string | null;
}
interface StoredRecordRow {
  __fk?: unknown;
  emitted_at: string;
  record_json: string;
  // Only populated by `recordsGetLiveRecordByKey` (the single-record-detail
  // point read). List/paginated queries against `StoredRecordRow` do not
  // select this column, so it is `undefined` there — never a fabricated `0`.
  record_json_bytes?: number;
  record_key: string;
}
interface VisibleRecordRow {
  emitted_at: string;
  placement?: RecordPlacement | null;
  rawData: RecordData;
  record_key: string;
  sortPosition: Required<LogicalPosition>;
}
interface FetchVisibleRecordsArgs {
  browsePlacement?: boolean;
  browseText?: boolean;
  compiledFilters?: readonly CompiledFilter[];
  connectorId: string;
  connectorInstanceId: string;
  cursorPosition: Required<LogicalPosition> | null;
  effective: EffectiveReadScope;
  limit: number;
  manifestStream: ManifestStream | null | undefined;
  manifestStreams: readonly unknown[];
  order: PageOrder;
  stream: string;
}
interface RecordIdentity {
  connectionId?: string;
  displayName?: string;
}
export interface ResponseRecord {
  connection_id?: string;
  connector_instance_id?: string;
  data?: RecordData;
  deleted?: boolean;
  deleted_at?: string | null;
  display_name?: string;
  emitted_at: string;
  expanded?: Record<string, unknown>;
  id: string;
  instance_id?: string;
  meta?: RecordResponseMeta;
  object: "record";
  placement?: RecordPlacement | null;
  // Logical byte length of this record's current `record_json` (SQLite:
  // LENGTH(CAST(record_json AS BLOB)); Postgres: octet_length(record_json)).
  // Only populated on the single-record-detail read path
  // (`getRecordAcrossBindings`/`postgresGetRecord`) — never on a list
  // response. `undefined`/absent, not `0`, when unmeasured.
  record_json_bytes?: number;
  // Why an owner tombstone left the result (Core: owner tombstones). The wire
  // shape strips it from client tombstones.
  removal?: "deleted" | "left_query";
  stream: string;
}
type EffectiveParentRow = VisibleRecordRow & { responseRecord: ResponseRecord };
interface ExpansionChildArgs {
  cardinality: string;
  childEffective: EffectiveReadScope;
  childManifestStream: ManifestStream | null | undefined;
  childStream: string;
  connectorId: string;
  connectorInstanceId: string;
  foreignKeyField: string;
  limit: number;
  parentKeys: string[];
}
interface SnapshotRow {
  deleted: boolean | number;
  deleted_at: string | null;
  emitted_at: string;
  record_json: string | null;
  version: number;
}
interface RecordSnapshot {
  data: RecordData | null;
  deleted: boolean;
  deleted_at: string | null;
  emitted_at: string;
  record_key: string;
  version: number;
}
interface ChangesSinceCursor {
  /**
   * `connector_instances.record_reset_generation` (decimal text) when the
   * token was issued. Absent on `beginning` and on tokens issued before the
   * epoch was added; an absent epoch is generation "0".
   */
  epoch?: string;
  kind?: "changes_since";
  version: number;
}
interface ReadGrant {
  streams: Array<StreamGrant & { name: string }>;
}
interface ReadManifest {
  streams?: ManifestStream[];
}
interface ListResponse {
  data: ResponseRecord[];
  has_more: boolean;
  meta?: RecordResponseMeta;
  next_changes_since?: string;
  next_cursor?: string;
  object: "list";
}
interface ChangeGroupRow {
  latest_version: number;
  record_key: string;
}
interface VersionCounterRow {
  changes_floor: number;
  max_version: number;
}
interface AggregateRecordRow {
  record_json: string;
  record_key: string;
}
interface CountMeta {
  kind: "exact";
  value: number;
}
interface WindowMeta {
  earliest_at?: string;
  latest_at?: string;
  total: number;
}
type RecordResponseMeta = Record<string, unknown> & { count?: CountMeta; warnings?: unknown[]; window?: WindowMeta };
interface AggregateGroup {
  count: number;
  key: unknown;
}
interface AggregateResponse {
  approximate: boolean;
  field: string | null;
  filtered_record_count: number;
  granularity: string | null;
  group_by: string | null;
  group_by_time: string | null;
  groups?: AggregateGroup[];
  limit?: number;
  meta?: RecordResponseMeta;
  metric: string;
  object: "aggregation";
  other_count?: number;
  stream: string;
  time_zone: string | null;
  value?: unknown;
}
interface RecordFieldWindowRow {
  consent_time_value: unknown;
  field_type: string | null;
  match_pos: number | null;
  record_key: string;
  total_chars: number | null;
  window_text: string | null;
}
interface StreamSummaryRow {
  last_updated: string | null;
  record_count: number;
  stream: string;
}
interface StreamNamespaceRow {
  connector_instance_id: string;
  stream: string;
}
interface CountRow {
  count: number;
  [key: string]: unknown;
}
interface ConnectionStreamRow {
  stream: string;
}
interface PostgresClient {
  query: <Row extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => Promise<{ rows: Row[] }>;
}
interface ConnectionStreamStore {
  listInstanceStreams: (connectorInstanceId: string) => Promise<readonly ConnectionStreamRow[]>;
}
interface ConnectionTeardown {
  connectorId: string;
  connectorInstanceId: string;
  deletedRecordCount: number;
  streams: readonly string[];
}
type WindowSelector =
  | { limit: number; limitClamped: boolean; mode: "offset"; offset: number }
  | {
      after: number;
      before: number;
      limit: number;
      limitClamped: boolean;
      mode: "query";
      offset: number;
      query: string;
    };
interface ReadBinding {
  connectorId: string;
  connectorInstanceId: string;
  displayName?: string | null;
}
interface ReadWarning {
  code?: string;
  detail?: unknown;
  message?: string;
  param?: string;
}
interface FanInOptions {
  // The authenticated caller (token kind, subject, client, grant) that fan-in
  // continuation tokens are bound to.
  cursorAuthority?: unknown;
  streamStore?: { listStreams: typeof listStreams };
  concurrency?: unknown;
  extraWarnings?: ReadWarning[];
  onInFlightChange?: unknown;
  resolveBindingsForStream?: (streamGrant: StreamGrant & { name: string }) => Promise<ReadBinding[]>;
}
interface FieldWindowResponse {
  field_path: string;
  field_type: string;
  record_key: string;
  warnings: ReadWarning[];
  window: Record<string, unknown>;
}
type AggregateResponseShape = Pick<
  AggregateResponse,
  "approximate" | "field" | "granularity" | "group_by" | "group_by_time" | "metric" | "time_zone"
>;
interface AggregateFoldContext {
  aggregateFieldSchema: JsonSchema | null;
  isScalarGroup: boolean;
  isTimeBucket: boolean;
  metric: string;
}
interface AggregateAccumulator {
  bestComparable: number | string | null;
  filteredRecordCount: number;
  mergedBuckets: Map<string, AggregateGroup>;
  mergedLimit: number | null;
  meta: RecordResponseMeta | null;
  responseShape: AggregateResponseShape | null;
  value: unknown;
}
interface DatasetAggregateRow {
  connector_count: number | string | bigint | null;
  earliest_ingested_at: string | null;
  latest_ingested_at: string | null;
  record_count: number | string | bigint | null;
  record_json_bytes: number | string | bigint | null;
  stream_count: number | string | bigint | null;
}
interface DatasetBytesRow {
  blob_bytes?: number | string | bigint | null;
  record_changes_json_bytes?: number | string | bigint | null;
}
interface DatasetConnectorRow {
  connector_id: string;
  record_count: number | string | bigint | null;
}
interface DatasetTimeBoundsRow {
  max_time: string | null;
  min_time: string | null;
}
interface RegisteredConnectorRow {
  connector_id: string;
  manifest: string;
}
interface ConnectorManifestRow {
  manifest: string | null;
}
type StoredManifest = ReadManifest & { connector_id?: unknown; connector_key?: unknown };
type CodedReadError = Error & {
  available_connections?: unknown[];
  code: string;
  param?: string;
  retry_with?: string;
};
interface StorageBinding {
  connector_id?: string;
  connector_instance_id?: string;
}
interface ReadRequestBindingsArgs {
  grant: ReadGrant | null;
  nativeProviderStorage?: boolean;
  ownerRead?: boolean;
  /** The person whose connections an owner read may span (server/person-scope.ts). */
  person: PersonScope;
  requestParams: RequestParams;
  storageBinding?: StorageBinding | null;
  streamName: string | null;
}
interface ReadRequestBinding {
  connectorId: string;
  connectorInstanceId: string;
  displayName?: string | null;
  [key: string]: unknown;
}
interface SyncStateOptions {
  allowedStreams?: Iterable<string> | null;
  grantId?: string | null;
}
interface StreamVisibleRow {
  emitted_at: string;
  record_json: string;
  record_key: string;
}
interface StreamListEntry {
  connection_id?: string;
  connector_instance_id?: string;
  display_name?: string;
  last_updated: string | null;
  name: string;
  object: "stream";
  record_count: number;
}
interface LogicalPosition {
  cursor_value?: unknown;
  primary_key?: unknown[];
}
type PageOrder = "ASC" | "DESC";
interface PaginationCursor {
  after_version?: number;
  cursor_value?: unknown;
  epoch?: unknown;
  order?: unknown;
  placementMode?: unknown;
  primary_key?: unknown;
  session?: unknown;
  session_max_version?: number;
  since_version?: number;
}
type FaultHook = (point: string, context: HookContext) => void;
type AsyncFaultHook = (point: string, context: HookContext) => Promise<void> | void;
type InFlightChange = (inFlight: number) => void;

function buildEffectiveReadScope(
  streamGrant: Parameters<typeof buildEffectiveFilter>[0],
  requestParams: Parameters<typeof buildEffectiveFilter>[1],
  requiredFields: string[] = []
): EffectiveReadScope {
  const effective = buildEffectiveFilter(streamGrant, requestParams, requiredFields);
  return {
    fields: Array.isArray(effective.fields)
      ? effective.fields.filter((field): field is string => typeof field === "string")
      : null,
    resources: Array.isArray(effective.resources)
      ? effective.resources.filter((resource): resource is string => typeof resource === "string")
      : null,
    timeConstraint: effective.timeConstraint,
    timeConstraintField: effective.timeConstraintField,
  };
}

interface IndexWorkWaiter {
  resolve: () => void;
  settled: boolean;
  timer: NodeJS.Timeout;
}
interface ClientEventChange {
  connectionId: string;
  connectorId: string;
  connectorInstanceId: string;
  emittedAt: string;
  stream: string;
  version: number | null;
}
type ClientEventEnqueueHook = (change: ClientEventChange) => Promise<void> | void;

function isClientEventEnqueueHook(value: unknown): value is ClientEventEnqueueHook {
  return typeof value === "function";
}

function isFaultHook(value: unknown): value is FaultHook {
  return typeof value === "function";
}

function isAsyncFaultHook(value: unknown): value is AsyncFaultHook {
  return typeof value === "function";
}

function isInFlightChange(value: unknown): value is InFlightChange {
  return typeof value === "function";
}

function isRecordData(value: unknown): value is RecordData {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNullish(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

function isResponseRecord(value: unknown): value is ResponseRecord {
  return (
    isRecordData(value) &&
    typeof value.id === "string" &&
    typeof value.emitted_at === "string" &&
    value.object === "record" &&
    typeof value.stream === "string"
  );
}

function requireResponseRecord(value: unknown): ResponseRecord {
  if (!isResponseRecord(value)) {
    throw new Error("[records] invalid record response from storage backend");
  }
  return value;
}

function isListResponse(value: unknown): value is ListResponse {
  return (
    isRecordData(value) &&
    Array.isArray(value.data) &&
    value.data.every(isResponseRecord) &&
    typeof value.has_more === "boolean" &&
    value.object === "list"
  );
}

function requireListResponse(value: unknown): ListResponse {
  if (!isListResponse(value)) {
    throw new Error("[records] invalid list response from storage backend");
  }
  return value;
}

function requireStreamList(value: unknown): StreamListEntry[] {
  if (!(Array.isArray(value) && value.every((entry) => isRecordData(entry) && typeof entry.name === "string"))) {
    throw new Error("[records] invalid stream-list response from storage backend");
  }
  return value as StreamListEntry[];
}

function parseStoredRecordData(recordJson: string): RecordData {
  const parsed: unknown = parseFilterRecordJson(recordJson);
  if (!isRecordData(parsed)) {
    throw new Error("[records] stored record_json must contain an object");
  }
  return parsed;
}

function asSqliteBindValue(value: unknown): BindValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  throw invalidQueryError("Malformed cursor", "invalid_cursor");
}

function codedError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function normalizeFieldWindowSelector(requestParams: RequestParams): WindowSelector {
  const raw = normalizeWindowSelector(requestParams);
  if (!isRecordData(raw) || typeof raw.mode !== "string" || typeof raw.limit !== "number") {
    throw new Error("[records] invalid field window selector");
  }
  if (raw.mode === "offset" && typeof raw.offset === "number" && typeof raw.limitClamped === "boolean") {
    return { limit: raw.limit, limitClamped: raw.limitClamped, mode: "offset", offset: raw.offset };
  }
  if (
    raw.mode === "query" &&
    typeof raw.query === "string" &&
    typeof raw.before === "number" &&
    typeof raw.after === "number" &&
    typeof raw.offset === "number" &&
    typeof raw.limitClamped === "boolean"
  ) {
    return {
      after: raw.after,
      before: raw.before,
      limit: raw.limit,
      limitClamped: raw.limitClamped,
      mode: "query",
      offset: raw.offset,
      query: raw.query,
    };
  }
  throw new Error("[records] invalid field window selector");
}

function isChangedRecordIngestOutcome(
  outcome: RecordIngestOutcome
): outcome is RecordIngestOutcome & { changed: true } {
  return outcome.changed;
}

function connectorIdForStorageTarget(storageTarget: RecordStorageTarget): string {
  const connectorId = resolveStorageConnectorId(storageTarget);
  if (connectorId) {
    return connectorId;
  }
  const error = new Error("connector_id is required for connector sync state.") as Error & { code?: string };
  error.code = "invalid_connector_id";
  throw error;
}
const FAN_IN_READ_CONCURRENCY = 8;
const DEFAULT_INDEX_WORK_LIMIT = 4;
const DEFAULT_INDEX_WORK_QUEUE_LIMIT = 32;
const DEFAULT_INDEX_WORK_ACQUIRE_DEADLINE_MS = 30_000;
// Each record's durable write is a synchronous better-sqlite3 transaction
// (writeTransaction in lib/db.ts); the batch loop below has no other await
// that yields to libuv between records. Without a periodic yield, a large
// batch runs as one uninterrupted event-loop turn and starves every other
// request on the process (readiness/heartbeat/enroll included) for the
// whole batch's synchronous duration. Yielding on a wall-time budget (not a
// fixed record count) keeps the worst-case starvation window bounded
// regardless of per-record cost, which varies with payload size and index
// fan-out. Matches the yieldImmediate() cadence already used per-page in
// search.ts/search-semantic.ts backfills.
//
// 1ms was chosen from a 5-run-per-config local benchmark (8k and 20k
// records/batch): setImmediate's own overhead is small enough that yielding
// this often costs no measurable ingest throughput (+4.0% median wall time
// at 20k records vs. never yielding, well inside run-to-run noise) while
// cutting worst-case starvation of a concurrent lightweight request from
// >2000ms to <20ms at the same scale. Wider budgets (5/10/50ms) traded
// materially worse worst-case latency for no measurable throughput gain.
const INGEST_BATCH_YIELD_BUDGET_MS = 1;

export class RecordIndexAdmissionError extends Error {
  code: string;
  constructor() {
    super("record index work is saturated");
    this.name = "RecordIndexAdmissionError";
    this.code = "record_index_busy";
  }
}

/**
 * Bounded allowlist of `.code` values this module KNOWS represent a
 * permanent, per-record data defect — the same input will fail identically
 * on every retry (a malformed primary key, a schema-invalid field shape).
 * Deliberately NOT a denylist and NOT message-string matching: an error code
 * this module has never seen (a raw SQLite/Postgres driver error, a future
 * typed error class, a bare `Error`/`TypeError` with no `.code`) falls to the
 * SYSTEMIC default in `classifyIngestFailure` below. That default direction
 * is load-bearing: misclassifying an unknown failure as "permanent" is
 * exactly the silent-data-loss shape this classifier exists to close (a real
 * storage/coordination failure would be reported as an ordinary rejected
 * record and never retried). Misclassifying a genuine permanent failure as
 * "systemic" only costs a harmless retry that fails again identically — safe
 * by construction, not a correctness bug.
 */
const PERMANENT_INGEST_FAILURE_CODES: ReadonlySet<string> = new Set([
  "connector_instance_not_found",
  "connector_instance_not_writable",
  "invalid_record_identity",
]);

export interface ClassifiedIngestFailure {
  code: string;
  message: string;
  retryable: boolean;
}

/**
 * The console level an ingest write failure is logged at.
 *
 * Exported as its own function rather than left as an inline ternary so the
 * RULE is directly testable. A test that asserts `classified.retryable` only
 * proves the classifier — it passes with the level split reverted, which is a
 * test that mirrors the contract instead of pinning it.
 */
export function ingestFailureLogLevel(classified: ClassifiedIngestFailure): "error" | "warn" {
  return classified.retryable ? "warn" : "error";
}

/**
 * Classify a thrown ingest-write error as PERMANENT (per-record data defect,
 * `retryable: false`) or SYSTEMIC (storage/coordination failure, or unknown,
 * `retryable: true`) by its own typed `.code` field ONLY — never by matching
 * `.message` text, which drifts silently as messages are edited. See
 * `PERMANENT_INGEST_FAILURE_CODES` for why "unknown" defaults to systemic.
 */
export function classifyIngestFailure(err: unknown): ClassifiedIngestFailure {
  const message = err instanceof Error ? err.message : String(err);
  const codeField = (err as { code?: unknown } | null)?.code;
  const code = typeof codeField === "string" ? codeField : null;
  if (code && PERMANENT_INGEST_FAILURE_CODES.has(code)) {
    return { code, message, retryable: false };
  }
  return { code: code || "ingest_storage_error", message, retryable: true };
}

// Admission accounting is GENERATION-SCOPED (one bucket per
// server/storage-generation.ts generation), not a single shared counter.
// Rationale: a deferred index job captures its storage generation at
// schedule time (scheduleRecordIndexMaintenance/runDeferredRecordIndexes)
// and can still be legitimately computing when storage closes/reinitializes
// underneath it (the fence makes it skip touching the NEW generation's
// storage, but it does not — and must not — instantly stop; it drains on
// its own). If admission accounting were one shared counter, that draining
// old-generation job's eventual release() would decrement the NEW
// generation's count, permitting oversubscription of the new generation's
// concurrency policy purely because an unrelated old job happened to finish
// around then — a cross-generation corruption bug, not a fix. Keying by
// generation means an old bucket drains independently to zero and is simply
// left as a small, self-contained, garbage-collectable entry; the current
// generation's bucket is never written to by any other generation's
// acquire/release calls.
interface IndexWorkGenerationState {
  active: number;
  readonly waiters: IndexWorkWaiter[];
}
const indexWorkByGeneration = new Map<number, IndexWorkGenerationState>();

function indexWorkStateFor(generation: number): IndexWorkGenerationState {
  let state = indexWorkByGeneration.get(generation);
  if (!state) {
    state = { active: 0, waiters: [] };
    indexWorkByGeneration.set(generation, state);
  }
  return state;
}

function configuredIndexWorkLimit() {
  const parsed = Number.parseInt(process.env.PDPP_INGEST_INDEX_WORK_LIMIT || "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 8) : DEFAULT_INDEX_WORK_LIMIT;
}

function configuredIndexWorkQueueLimit() {
  const parsed = Number.parseInt(process.env.PDPP_INGEST_INDEX_WORK_QUEUE_LIMIT || "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_INDEX_WORK_QUEUE_LIMIT;
}

function configuredIndexWorkAcquireDeadlineMs() {
  const parsed = Number.parseInt(process.env.PDPP_INGEST_INDEX_WORK_ACQUIRE_DEADLINE_MS || "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_INDEX_WORK_ACQUIRE_DEADLINE_MS;
}

function removeIndexWorkWaiter(state: IndexWorkGenerationState, waiter: IndexWorkWaiter): void {
  const index = state.waiters.indexOf(waiter);
  if (index >= 0) {
    state.waiters.splice(index, 1);
  }
}

// Shared cleanup predicate for a generation's admission bucket: drop it
// only when it is genuinely idle (nothing acquired, nothing queued) AND it
// is not the current generation (the current generation's bucket is kept
// around for reuse, not recreated on every call). Called from BOTH
// releaseIndexWork (the normal "job finished" path) and
// dropIndexWorkStateIfIdleAndStale (LAND review finding #2: a rejected or
// timed-out acquisition attempt never reaches releaseIndexWork at all,
// since withIndexWork's try/finally only wraps the operation AFTER
// `await acquireIndexWork(...)` returns -- a throw from acquireIndexWork
// itself propagates before that finally block exists. Without this second
// call site, a stale generation whose only admission attempts were ALL
// rejected/timed-out would never have its bucket cleaned up, silently
// contradicting the "old-generation buckets never revisited... drop them"
// invariant documented below).
function dropIndexWorkStateIfIdleAndStale(generation: number): void {
  const state = indexWorkByGeneration.get(generation);
  if (state && state.active === 0 && state.waiters.length === 0 && generation !== currentStorageGeneration()) {
    indexWorkByGeneration.delete(generation);
  }
}

async function acquireIndexWork(generation: number): Promise<void> {
  const state = indexWorkStateFor(generation);
  if (state.active < configuredIndexWorkLimit() && state.waiters.length === 0) {
    state.active += 1;
    return;
  }
  if (state.waiters.length >= configuredIndexWorkQueueLimit()) {
    // Immediate rejection: this generation's bucket was just created (or
    // already existed) but this attempt never became a waiter and never
    // incremented `active`, so it never reaches releaseIndexWork's cleanup.
    // Clean up here instead if the bucket turns out to be idle and stale.
    dropIndexWorkStateIfIdleAndStale(generation);
    throw new RecordIndexAdmissionError();
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const waiter: IndexWorkWaiter = {
        resolve: () => {
          if (waiter.settled) {
            return;
          }
          waiter.settled = true;
          clearTimeout(waiter.timer);
          resolve();
        },
        settled: false,
        timer: setTimeout(() => {
          if (waiter.settled) {
            return;
          }
          waiter.settled = true;
          removeIndexWorkWaiter(state, waiter);
          reject(new RecordIndexAdmissionError());
        }, configuredIndexWorkAcquireDeadlineMs()),
      };
      state.waiters.push(waiter);
    });
  } catch (err) {
    // Waiter-timeout rejection: removeIndexWorkWaiter already ran inside
    // the timer callback above, so by the time this catch runs the waiter
    // is gone from state.waiters. If that was the bucket's last trace of
    // activity (no other waiter, nothing ever acquired against this
    // generation), it is now idle and stale -- clean it up here since this
    // rejection also never reaches releaseIndexWork.
    dropIndexWorkStateIfIdleAndStale(generation);
    throw err;
  }
}

function releaseIndexWork(generation: number): void {
  const state = indexWorkByGeneration.get(generation);
  if (!state) {
    return;
  }
  while (state.waiters.length > 0) {
    const next = state.waiters.shift();
    if (!next || next.settled) {
      continue;
    }
    next.resolve();
    return;
  }
  state.active = Math.max(0, state.active - 1);
  // Old-generation buckets are never revisited once idle (no future
  // acquire will target them: schedule-time generation capture only ever
  // points at generations that already existed at capture time). Drop them
  // so this map cannot grow across a long-running process's history of
  // restarts/reinits.
  dropIndexWorkStateIfIdleAndStale(generation);
}

/**
 * Thrown by `withIndexWork` when the storage generation changed while a job
 * was queued on the index-work admission semaphore. This is NOT a caller-
 * visible error: every call site that can run against a stale generation
 * (the deferred/fire-and-forget paths) catches it as a normal "storage
 * generation changed" drop, identical in effect to the earlier top-of-job
 * generation check -- this is the SAME fence, re-asserted at the true last
 * gate before any storage touch, because a job can pass the earlier check
 * and then queue behind another generation's held admission permit for an
 * arbitrarily long time before actually running its operation.
 */
async function withIndexWork<T>(operation: () => Promise<T>, generation = currentStorageGeneration()): Promise<T> {
  await acquireIndexWork(generation);
  try {
    // Re-assert the fence immediately before touching storage: acquiring
    // the semaphore can itself have waited an arbitrary amount of time
    // (queued behind another generation's held permit), during which
    // storage may have closed/reinitialized. This is the LAST gate, not a
    // duplicate of the schedule-time check — that check only proves the
    // generation was current at schedule time, not at the moment this job
    // actually gets to run its operation.
    if (generation !== currentStorageGeneration()) {
      throw new StaleStorageGenerationError();
    }
    return await operation();
  } finally {
    releaseIndexWork(generation);
  }
}

// Index work is derived state. Keep it ordered for one connector instance so
// a newer record writer cannot race an older batch's lexical/semantic repair,
// but do not make that derived queue another connector-instance writer fence.
// A batch schedules its work before releasing the authoritative fence and
// supplies a start barrier, so later batches cannot overtake it while blobs
// remain free to acquire the writer fence.
const connectorInstanceIndexTails = new Map<string, Promise<void>>();

function enqueueConnectorInstanceIndexWork(
  connectorInstanceId: string,
  operation: () => Promise<void>,
  startAfter?: Promise<void>
): Promise<void> {
  const previous = connectorInstanceIndexTails.get(connectorInstanceId) ?? Promise.resolve();
  const next = previous.then(async () => {
    if (startAfter) {
      await startAfter;
    }
    await operation();
  });
  let tail: Promise<void>;
  tail = next.then(
    () => {
      if (connectorInstanceIndexTails.get(connectorInstanceId) === tail) {
        connectorInstanceIndexTails.delete(connectorInstanceId);
      }
    },
    () => {
      if (connectorInstanceIndexTails.get(connectorInstanceId) === tail) {
        connectorInstanceIndexTails.delete(connectorInstanceId);
      }
    }
  );
  connectorInstanceIndexTails.set(connectorInstanceId, tail);
  return next;
}

/**
 * Reports ONLY the current storage generation's admission bucket. An old
 * generation's still-draining bucket (see the generation-scoped accounting
 * comment above `indexWorkByGeneration`) is deliberately invisible here: it
 * is neither this process's current concurrency policy nor a leak, just a
 * prior epoch's own work finishing on its own.
 */
export function recordIndexWorkStatsForTests(): { active: number; queued: number } {
  const state = indexWorkByGeneration.get(currentStorageGeneration());
  return { active: state?.active ?? 0, queued: state?.waiters.length ?? 0 };
}

/** Test-only: inspect an ARBITRARY generation's bucket, not just the current one. */
export function recordIndexWorkStatsForGenerationForTests(generation: number): { active: number; queued: number } {
  const state = indexWorkByGeneration.get(generation);
  return { active: state?.active ?? 0, queued: state?.waiters.length ?? 0 };
}

/**
 * Test-only: whether a generation's admission bucket exists in the Map at
 * all (distinct from "exists but active:0, queued:0" -- see LAND review
 * finding #2, a bucket that only ever saw rejected/timed-out acquisitions
 * must still be removable, not merely quiescent).
 */
export function recordIndexWorkGenerationBucketExistsForTests(generation: number): boolean {
  return indexWorkByGeneration.has(generation);
}

export function withRecordIndexWorkForTests<T>(operation: () => Promise<T>): Promise<T> {
  return withIndexWork(operation);
}

/**
 * Thrown by `drainConnectorInstanceIndexWork` when the deferred lane does
 * not reach quiescence within the deadline. Deliberately NOT a silent
 * false-success: a caller that got this must not proceed as though the lane
 * drained -- see the two call sites (CLI shutdown, test barriers) for what
 * "not draining" means for each.
 */
export class ConnectorInstanceIndexWorkDrainTimeoutError extends Error {
  readonly pendingConnectorInstanceCount: number;
  constructor(pendingConnectorInstanceCount: number, timeoutMs: number) {
    super(
      `deferred index work did not drain within ${timeoutMs}ms: ${pendingConnectorInstanceCount} connector instance(s) still have in-flight/queued work`
    );
    this.name = "ConnectorInstanceIndexWorkDrainTimeoutError";
    this.pendingConnectorInstanceCount = pendingConnectorInstanceCount;
  }
}

/**
 * Deterministic settlement barrier for the deferred per-connector-instance
 * index lane (`enqueueConnectorInstanceIndexWork`'s tail chain). Awaits
 * every in-flight/queued tail to quiescence -- looping because draining a
 * snapshot of tails can itself let a new record's deferred job get enqueued
 * before that snapshot settles, which would otherwise leave a fresh tail
 * unobserved.
 *
 * Throws `ConnectorInstanceIndexWorkDrainTimeoutError` if the lane has not
 * reached quiescence by `timeoutMs` -- returning normally on timeout would
 * let a caller (shutdown, a test assertion) proceed as though every job had
 * settled when one is still genuinely in flight, which is exactly the false
 * confidence this barrier exists to rule out. Never rejects for any OTHER
 * reason: each enqueued operation (fire-and-forget index maintenance)
 * already swallows its own operation failure internally, so a tail promise
 * rejecting here would only ever be enqueueConnectorInstanceIndexWork's own
 * bookkeeping, which this function does not propagate.
 *
 * This is the primitive BOTH shutdown (closeDb must not run out from under
 * an in-flight job's storage handle -- the "[db] No database is open"
 * defect) and tests (asserting on lexical/semantic content after a write)
 * need: a real barrier owned by the scheduler, not a counter poll.
 */
export async function drainConnectorInstanceIndexWork(timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tails = Array.from(connectorInstanceIndexTails.values());
    if (tails.length === 0) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new ConnectorInstanceIndexWorkDrainTimeoutError(tails.length, timeoutMs);
    }
    // Each loop iteration awaits a bounded race between "every tail
    // currently in the snapshot settles" and "the remaining deadline
    // elapses," THEN re-snapshots the tails map -- a newly-enqueued tail
    // (another record's deferred job scheduled while this round was
    // waiting) is only visible on the NEXT iteration's fresh snapshot, so
    // the loop cannot be replaced by a single non-looping await over one
    // upfront collection. The round-boundary timer is cleared in BOTH race
    // outcomes (not just left to expire): an uncleared ref'ed setTimeout
    // keeps the event loop alive for its full remaining duration even after
    // Promise.allSettled already won the race, which would retain the
    // process for up to `timeoutMs` on every successful drain -- including
    // a near-instant one.
    // biome-ignore lint/performance/noAwaitInLoops: Each round's wait depends on the PRIOR round's tail snapshot; collapsing to Promise.all over one upfront snapshot would miss tails enqueued mid-drain.
    await new Promise<void>((resolve) => {
      let settled = false;
      const timer = setTimeout(
        () => {
          if (settled) {
            return;
          }
          settled = true;
          resolve();
        },
        Math.max(0, deadline - Date.now())
      );
      Promise.allSettled(tails).then(() => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** Test-only alias, named for the call sites that only ever run in tests. */
export function drainConnectorInstanceIndexWorkForTests(timeoutMs?: number): Promise<void> {
  return drainConnectorInstanceIndexWork(timeoutMs);
}

/**
 * Device-exporter entry point onto the SAME per-connector-instance ordered
 * index lane every other writer uses (`scheduleRecordIndexMaintenance` for
 * direct upsert/delete, `runDeferredRecordIndexes` for HTTP batches). This is
 * NOT merely a queue for throughput — the lane's strict FIFO processing (one
 * job's operation fully completes, including its actual index write, before
 * the next job's operation even starts) is what makes "the LAST job to
 * enqueue publishes the index" equivalent to "the index reflects the CURRENT
 * durable row," with no separate version check needed: every writer enqueues
 * its own index job synchronously, immediately after its OWN durable commit,
 * and durable commits for the same key are themselves strictly ordered by
 * the connector-instance write fence (in-process key gate; on Postgres, the
 * per-record `pg_advisory_xact_lock`) — so enqueue order always matches
 * commit order. A device-exporter batch that instead ran
 * `maintainRecordIndexes` inline, decoupled from this lane, could publish a
 * STALE snapshot after a same-instance direct writer's own (correctly
 * lane-ordered) publication already ran, corrupting the derived index
 * relative to the winning durable record — this closes that gap. Callers may
 * await the returned promise when derived state must be ready before their
 * response, or fire-and-forget it when durable acknowledgement is the
 * contract; the latter leaves the write-time dirty scope for reconcile. See
 * harden-connector-instance-write-fence-transaction-native.
 */
export function enqueueDeviceIndexMaintenance(
  connectorInstanceId: string,
  operation: () => Promise<void>
): Promise<void> {
  return enqueueConnectorInstanceIndexWork(connectorInstanceId, operation);
}

/**
 * Test-only: enqueue an arbitrary operation onto the SAME per-connector-
 * instance tail chain `drainConnectorInstanceIndexWork` reads, so a test can
 * hold a tail open indefinitely (a controlled stand-in for a genuinely stuck
 * deferred index job) and prove the barrier's own timeout contract.
 */
export function enqueueConnectorInstanceIndexWorkForTests(
  connectorInstanceId: string,
  operation: () => Promise<void>
): Promise<void> {
  return enqueueConnectorInstanceIndexWork(connectorInstanceId, operation);
}

/** Test-only: hold an index-work permit under an EXPLICIT (possibly stale) generation. */
export function withRecordIndexWorkForGenerationForTests<T>(
  generation: number,
  operation: () => Promise<T>
): Promise<T> {
  return withIndexWork(operation, generation);
}

function fanInReadConcurrency(opts: { concurrency?: unknown } | null | undefined): number {
  const requested = Number(opts?.concurrency);
  return Number.isFinite(requested) && requested > 0
    ? Math.min(Math.floor(requested), FAN_IN_READ_CONCURRENCY)
    : FAN_IN_READ_CONCURRENCY;
}

function fanInMapOptions(opts: { onInFlightChange?: unknown } | null | undefined): {
  onInFlightChange?: InFlightChange;
} {
  return isInFlightChange(opts?.onInFlightChange) ? { onInFlightChange: opts.onInFlightChange } : {};
}

function byteLength(value: unknown): number {
  return value === null ? 0 : Buffer.byteLength(String(value));
}

function recordCountDelta(op: "delete" | "upsert", current: CurrentRecordRow | null): number {
  if (op === "delete") {
    return -1;
  }
  if (!current) {
    return 1;
  }
  return current.deleted ? 1 : 0;
}

function writeRecordChange({
  connectorId,
  connectorInstanceId,
  current,
  effectiveEmittedAt,
  nextVersion,
  op,
  recordJson,
  recordKey,
  semanticTime,
  stream,
}: {
  connectorId: string;
  connectorInstanceId: string;
  current: CurrentRecordRow | null;
  effectiveEmittedAt: string;
  nextVersion: number;
  op: "delete" | "upsert";
  recordJson: string | null;
  recordKey: string;
  semanticTime: string;
  stream: string;
}): void {
  if (op === "delete") {
    exec(referenceQueries.recordsIngestMarkRecordDeleted, [
      effectiveEmittedAt,
      nextVersion,
      connectorInstanceId,
      stream,
      recordKey,
    ]);
    exec(referenceQueries.recordsIngestInsertRecordChangeDeleted, [
      connectorId,
      connectorInstanceId,
      stream,
      recordKey,
      nextVersion,
      current?.record_json ?? null,
      effectiveEmittedAt,
      effectiveEmittedAt,
    ]);
    return;
  }
  exec(referenceQueries.recordsIngestUpsertRecord, [
    connectorId,
    connectorInstanceId,
    stream,
    recordKey,
    recordJson,
    effectiveEmittedAt,
    nextVersion,
    semanticTime,
    // first_copied_at is this server's clock at the first copy, never the envelope's emitted_at.
    firstCopiedAtNow(effectiveEmittedAt),
  ]);
  exec(referenceQueries.recordsIngestInsertRecordChangeUpsert, [
    connectorId,
    connectorInstanceId,
    stream,
    recordKey,
    nextVersion,
    recordJson,
    effectiveEmittedAt,
  ]);
}

// The retained-size delta accounting MUST count/sum exactly the rows the prune
// DELETE will remove. Both helpers therefore carry the SAME anchor- and
// baseline-preserving clauses as `recordsIngestPruneRecordChanges` (see
// queries/records/ingest/prune-record-changes.sql); each takes the horizon
// twice. If these predicates ever diverge, the retained-size read model would
// over-report pruned bytes/rows for keys whose anchor or baseline we keep.
// Kept in lockstep on purpose.
const PRUNE_ANCHOR_PRESERVE_CLAUSE = `
  AND NOT EXISTS (
    SELECT 1
      FROM records r
     WHERE r.connector_instance_id = record_changes.connector_instance_id
       AND r.stream = record_changes.stream
       AND r.record_key = record_changes.record_key
       AND r.version = record_changes.version
  )
  AND EXISTS (
    SELECT 1 FROM record_changes n
     WHERE n.connector_instance_id = record_changes.connector_instance_id
       AND n.stream = record_changes.stream
       AND n.record_key = record_changes.record_key
       AND n.version > record_changes.version
       AND n.version <= ?
  )`;

function getPrunedRecordChangeJsonBytes(connectorInstanceId: string, stream: string, versionBefore: number): number {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) AS bytes
         FROM record_changes
        WHERE connector_instance_id = ?
          AND stream = ?
          AND version <= ?${PRUNE_ANCHOR_PRESERVE_CLAUSE}`
    )
    .get(connectorInstanceId, stream, versionBefore, versionBefore);
  return Number(row?.bytes || 0);
}

function getPrunedRecordChangeCount(connectorInstanceId: string, stream: string, versionBefore: number): number {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS count
         FROM record_changes
        WHERE connector_instance_id = ?
          AND stream = ?
          AND version <= ?${PRUNE_ANCHOR_PRESERVE_CLAUSE}`
    )
    .get(connectorInstanceId, stream, versionBefore, versionBefore);
  return Number(row?.count || 0);
}

/**
 * Encode a compound key to its canonical string form (minified JSON array or plain string)
 */
export function encodeKey(key: unknown): string {
  if (Array.isArray(key)) {
    return JSON.stringify(key);
  }
  return String(key);
}

/**
 * Decode a canonical key string back to string|string[]
 */
export function decodeKey(keyStr: string): string | string[] {
  try {
    const parsed = JSON.parse(keyStr);
    if (Array.isArray(parsed)) {
      return parsed;
    }
    return keyStr;
  } catch {
    return keyStr;
  }
}

// Test-only fault injection. Production callers never set these. Tests can
// install a hook via `__setIngestFaultHookForTest` /
// `__setDeleteFaultHookForTest` to throw between durable mutation steps and
// prove the surrounding transaction rolls the whole unit back. The hooks
// are invoked at well-named points inside the durable mutation transaction;
// if unset, they are no-ops. Ingest and direct-delete have separate hooks so
// each test pins the path it actually exercises.
let ingestFaultHook: FaultHook | null = null;
let deleteFaultHook: FaultHook | null = null;
let recordIndexFaultHook: FaultHook | null = null;
let sqliteRecordSortBackfillPhaseHook: AsyncFaultHook | null = null;
let indexPublishPhaseHook: AsyncFaultHook | null = null;
let admissionPreCheckPhaseHook: AsyncFaultHook | null = null;

export function __setIngestFaultHookForTest(hook: unknown): void {
  ingestFaultHook = isFaultHook(hook) ? hook : null;
}

export function __setDeleteFaultHookForTest(hook: unknown): void {
  deleteFaultHook = isFaultHook(hook) ? hook : null;
}

// Test-only fault seam for the post-commit derived phases. It is deliberately
// independent from the durable transaction hook above: a derived failure must
// leave the authoritative row and device reservation cursor available to
// repair on the same-identity retry.
export function __setRecordIndexFaultHookForTest(hook: unknown): void {
  recordIndexFaultHook = isFaultHook(hook) ? hook : null;
}

/**
 * Async pause seam at the exact boundary `maintainRecordIndexesWithinPermit`
 * crosses from "expensive/unlocked compute done" to "the short version-gated
 * publish transaction is about to open." Lets a test suspend an OLDER
 * writer's publish here (after its own embedding/lexical compute finished,
 * mirroring a slow provider call) while a NEWER writer's publish runs to
 * completion, then resume — the adversarial interleaving the version-CAS
 * exists to close. Fires with `{ connectorInstanceId, expectedVersion, op,
 * recordKey, stream }` at point `"before-publish-transaction"`.
 */
export function __setIndexPublishPhaseHookForTest(hook: unknown): void {
  indexPublishPhaseHook = isAsyncFaultHook(hook) ? hook : null;
}

async function maybeIndexPublishPhase(point: string, context: HookContext): Promise<void> {
  await indexPublishPhaseHook?.(point, context);
}

/** Test-only seam for deterministic manifest registration ordering. */
export function __setSqliteRecordSortBackfillPhaseHookForTest(hook: unknown): void {
  sqliteRecordSortBackfillPhaseHook = isAsyncFaultHook(hook) ? hook : null;
}

/**
 * Async pause seam at the exact boundary `ingestRecord` crosses from "the
 * pre-transaction `assertConnectorInstanceWritable` early-exit check passed"
 * to "the durable write transaction is about to open." This is the genuine
 * async gap a revoke (or delete) can land in: `withConnectorInstanceWrite`
 * provides no atomicity between this check and the transaction, and
 * `updateStatus` shares no lock with the ingest fence. Lets a test suspend a
 * writer here, commit a concurrent revoke, then resume — proving the
 * IN-TRANSACTION re-check (not this pre-check) is what actually closes the
 * race. Fires with `{ connectorInstanceId }` at point
 * `"after-admission-pre-check"`.
 */
export function __setAdmissionPreCheckPhaseHookForTest(hook: unknown): void {
  admissionPreCheckPhaseHook = isAsyncFaultHook(hook) ? hook : null;
}

async function maybeAfterAdmissionPreCheckPhase(point: string, context: HookContext): Promise<void> {
  await admissionPreCheckPhaseHook?.(point, context);
}

async function maybeSqliteRecordSortBackfillPhaseForTest(point: string, context: HookContext): Promise<void> {
  await sqliteRecordSortBackfillPhaseHook?.(point, context);
}

function maybeFault(point: string, ctx: HookContext): void {
  if (ingestFaultHook) {
    ingestFaultHook(point, ctx);
  }
}

function maybeDeleteFault(point: string, ctx: HookContext): void {
  if (deleteFaultHook) {
    deleteFaultHook(point, ctx);
  }
}

function maybeRecordIndexFault(point: string, ctx: HookContext): void {
  if (recordIndexFaultHook) {
    recordIndexFaultHook(point, ctx);
  }
}

/**
 * A record/blob write must be refused for a `connector_instance_id` whose
 * `connector_instances` row is gone, OR whose row exists but is `revoked` —
 * closing a delete/write and a revoke/write TOCTOU the coordinator fence's
 * mutual exclusion alone does not close: the fence only serializes a
 * delete/revoke against a write for the SAME identity, it does not reject a
 * write that acquires the fence AFTER a delete or revoke already committed.
 * Neither the SQLite nor the Postgres schema declares a foreign key from
 * `records`/`record_changes`/`blobs`/`blob_bindings` to `connector_instances`,
 * so without the existence half of this check a post-delete write silently
 * resurrects a live `records` row for a tombstoned, no-longer-existent
 * connection; without the status half, a post-revoke write silently lands
 * for a connection the owner explicitly stopped.
 *
 * `active` and `draft` both admit writes — `draft` is the pre-activation
 * state a static-secret connection's first successful ingest must itself be
 * able to reach (activateDraft flips draft -> active only AFTER a write
 * succeeds). `paused` is deliberately left unaffected: it is a
 * scheduler/refresh-run policy signal, not a per-write admission gate, and
 * narrowing it without evidence a fresh defect exists there is out of scope
 * for this fix.
 *
 * `ingestRecord`/`ingestRecords` stay a connector-agnostic durable storage
 * primitive for direct callers by default (internal repair paths, and
 * dozens of existing tests that ingest without ever enrolling a
 * `connector_instances` row) — this check is opted into ONLY via
 * `RecordIngestOptions.requireConnectionAdmission`. Owner HTTP ingest
 * (server/routes/rs-mutation.ts) and device-exporter ingest
 * (server/routes/ref-device-exporters.ts) both opt in on EVERY record, not
 * once per batch. Source-webhook ingest (server/routes/source-webhooks.ts)
 * is deliberately NOT wired to this check: it is connector-id-only generic
 * ingest with no per-connection admission concept at that layer, so it is
 * out of scope for this fix.
 *
 * THIS async function is only the cheap pre-check both backends run BEFORE
 * their durable write transaction opens — an early exit for the common case,
 * not the correctness guarantee. It cannot close the TOCTOU on its own: it
 * is a separate `await` from the write transaction, so a revoke committed in
 * the gap between this check passing and the transaction opening would slip
 * through undetected. The AUTHORITATIVE, race-closing check runs INSIDE each
 * backend's own durable write transaction, using the SAME
 * `assertConnectorInstanceStatusWritable` predicate this function also
 * calls: `assertPostgresConnectorInstanceWritable` (postgres-records.ts,
 * called with the transaction's own client, inside the transaction-scoped
 * advisory lock) and `assertSqliteConnectorInstanceWritableWithinTransaction`
 * (this file, called from inside `writeTransaction` — no `await` between
 * that read and the write it gates, so SQLite's single-writer connection
 * makes it atomic with the mutation). `persistContentAddressedBlob`
 * (blob writes, server/index.ts) is fenced the same way: no pre-check at the
 * `withConnectorInstanceWrite` level (that fence is in-process only and, on
 * Postgres, ends before the advisory lock is even acquired), only the
 * in-transaction call on each backend's own write path.
 *
 * Reuses `ConnectorInstanceResolutionError`'s `connector_instance_not_found`
 * code for a missing row — the same typed outcome `deleteConnection`'s own
 * ownership check raises — so callers already handling that code (e.g. a
 * route's `handleError` mapping to 404) require no new branch. A revoked row
 * raises the distinct `connector_instance_not_writable` code, since the row
 * DOES exist and conflating the two would misreport a revoke as a delete.
 * See harden-connector-instance-write-fence-transaction-native.
 */
/**
 * Pure predicate shared by every writability check on every backend, so the
 * status→error-code mapping can only ever drift in one place. `status: null`
 * means "no row" (existence check already failed upstream of this call);
 * everything else is the row's own `connector_instances.status`.
 */
function assertConnectorInstanceStatusWritable(status: string | null, connectorInstanceId: string): void {
  if (status === null) {
    throw new ConnectorInstanceResolutionError(
      "connector_instance_not_found",
      `Connector instance '${connectorInstanceId}' does not exist; it may have been deleted concurrently with this write.`,
      { connectorInstanceId }
    );
  }
  if (status === "revoked") {
    throw new ConnectorInstanceResolutionError(
      "connector_instance_not_writable",
      `Connector instance '${connectorInstanceId}' is revoked; it may have been revoked concurrently with this write.`,
      { connectorInstanceId }
    );
  }
}

export async function assertConnectorInstanceWritable(connectorInstanceId: string): Promise<void> {
  const status = isPostgresStorageBackend()
    ? ((
        await postgresQuery<{ status: string }>(
          "SELECT status FROM connector_instances WHERE connector_instance_id = $1",
          [connectorInstanceId]
        )
      ).rows[0]?.status ?? null)
    : ((getOne(referenceQueries.connectorInstancesGetById, [connectorInstanceId]) as { status?: string } | null)
        ?.status ?? null);
  assertConnectorInstanceStatusWritable(status, connectorInstanceId);
}

/**
 * SQLite in-transaction re-check, mirroring `assertSqliteRunStillAdmitted`'s
 * exact shape and rationale: the pre-transaction `assertConnectorInstanceWritable`
 * check above closes nothing on its own — it is a separate `await` from the
 * durable write's own `writeTransaction`, so a revoke (`updateStatus`, which
 * is NOT wrapped in `withConnectorInstanceWrite` and shares no lock with the
 * ingest fence) can commit in the gap between the pre-check passing and the
 * write transaction opening. SQLite's single-writer connection makes THIS
 * check atomic with the mutation it guards, because both run inside the SAME
 * synchronous transaction callback — there is no `await` between this read
 * and the write it gates. Must be called from inside the durable write
 * transaction, never before it. See
 * harden-connector-instance-write-fence-transaction-native.
 */
export function assertSqliteConnectorInstanceWritableWithinTransaction(connectorInstanceId: string): void {
  const status =
    (getOne(referenceQueries.connectorInstancesGetById, [connectorInstanceId]) as { status?: string } | null)?.status ??
    null;
  assertConnectorInstanceStatusWritable(status, connectorInstanceId);
  assertSqliteConnectionOwnerMayWrite(getDb(), connectorInstanceId);
}

/**
 * Ingest a RECORD envelope (owner-authenticated).
 *
 * Atomicity: durable record mutation — current-state read, no-op decision,
 * atomic version allocation (`recordsIngestAllocateNextVersion` upserts
 * `version_counter` and returns the freshly-allocated `max_version` in one
 * statement), live `records` mutation, `record_changes` append, and history
 * pruning — runs inside one explicit SQLite `BEGIN IMMEDIATE` write
 * transaction (`writeTransaction`). The write lock is acquired at
 * transaction start so concurrent same-stream ingests serialize on the
 * read, not on the first write. The atomic allocator collapses the prior
 * read-then-write pattern so per-`(connector_id, stream)` versions are
 * unique under any writer model — including future PostgreSQL-compatible
 * adapters that do not rely on SQLite's serial writer guarantee. Lexical
 * and semantic index maintenance run after the durable commit and are
 * deliberately *not* part of the atomic unit; an index-maintenance failure
 * must not roll back the durable record write.
 *
 * Spec: openspec/changes/harden-record-version-allocation-atomicity/specs/
 *       reference-implementation-architecture/spec.md
 */
export async function ingestRecord(
  storageTarget: RecordStorageTarget,
  record: RecordEnvelope,
  options: RecordIngestOptions = {}
): Promise<RecordIngestOutcome> {
  const coordinationConnectorId = connectorIdForStorageTarget(storageTarget);
  const coordinationInstanceId = resolveStorageConnectorInstanceId(storageTarget, coordinationConnectorId);
  return await withConnectorInstanceWrite(
    coordinationInstanceId,
    async (coordinatorOwnership) => {
      if (options.requireConnectionAdmission) {
        await assertConnectorInstanceWritable(coordinationInstanceId);
        await maybeAfterAdmissionPreCheckPhase("after-admission-pre-check", {
          connectorInstanceId: coordinationInstanceId,
        });
      }
      return ingestRecordWithinCoordinator(storageTarget, record, { ...options, coordinatorOwnership });
    },
    options.coordinatorOwnership,
    { phase: "ingest-record", purpose: "record_save" }
  );
}

/**
 * Ingest one HTTP batch, EACH RECORD under its own short-lived
 * connector-instance fence — never one fence held for the whole batch.
 *
 * Ordering (record N+1 never starts before record N, and its `afterRecord`,
 * finish) comes from this function's own sequential `for` loop, not from
 * holding a lease: the loop already awaits each record before starting the
 * next, so no external lock is needed to enforce that order. `afterRecord`
 * runs between two independently-acquired-and-released fences — it is
 * never inside any lifecycle critical section (in-process key gate on
 * either backend, or the Postgres transaction-scoped advisory lock) — so a
 * slow `afterRecord` cannot make an UNRELATED same-instance writer (e.g. a
 * concurrent blob upload) queue behind the whole batch's duration. Derived
 * index work is serialized on a separate per-instance lane after the LAST
 * record's fence releases, so embedding and index latency still cannot
 * starve blob writers.
 *
 * This closes the exact live-incident shape (GroupMe run_1786382625843_1,
 * GitHub run_1786382759095): a batch/afterRecord no longer holds ANY
 * exclusion mechanism — Postgres advisory lock, in-process key gate, or
 * admission slot — for longer than one record's own durable unit of work.
 * See harden-connector-instance-write-fence-transaction-native.
 */
export async function ingestRecords(
  storageTarget: RecordStorageTarget,
  records: readonly RecordEnvelope[],
  afterRecord?: RecordIngestAfterRecord,
  options: Pick<RecordIngestOptions, "requireConnectionAdmission" | "runId"> = {}
): Promise<RecordIngestBatchOutcome[]> {
  const coordinationConnectorId = connectorIdForStorageTarget(storageTarget);
  const coordinationInstanceId = resolveStorageConnectorInstanceId(storageTarget, coordinationConnectorId);
  let releaseFence: (() => void) | undefined;
  const fenceReleasedPromise = new Promise<void>((resolve) => {
    releaseFence = resolve;
  });
  try {
    const batch = await ingestRecordsWithinCoordinator(
      storageTarget,
      records,
      afterRecord,
      options.runId,
      options.requireConnectionAdmission
    );
    if (batch.changedRecords.length > 0) {
      // Fire-and-forget: the HTTP batch ack must not await derived index
      // work (see the single-record path's identical reasoning at
      // scheduleRecordIndexMaintenance). Every changed record's stream
      // already got its scope marked dirty inside its own commit
      // transaction (ingestSqliteRecord/postgresIngestRecord run with
      // deferIndexes: true below, which skips ONLY the inline
      // maintainRecordIndexes call, never the durable dirty mark), so a
      // crash here still converges via the reconcile sweep. `void`
      // intentionally detaches this from the batch's own outcome array:
      // derived-index failure must never retroactively flip an
      // already-accepted outcome (see runDeferredRecordIndexes header).
      // Storage-lifecycle fence: captured NOW, at schedule time -- see
      // scheduleRecordIndexMaintenance's identical reasoning.
      const scheduledGeneration = currentStorageGeneration();
      enqueueConnectorInstanceIndexWork(
        coordinationInstanceId,
        () => runDeferredRecordIndexes(storageTarget, batch, scheduledGeneration),
        fenceReleasedPromise
      ).catch(() => {
        // runDeferredRecordIndexes already catches every per-record
        // failure internally; this only guards against the enclosing
        // promise chain itself (e.g. enqueueConnectorInstanceIndexWork's
        // own bookkeeping) ever rejecting unobserved.
      });
    }
    releaseFence?.();
    return batch.outcomes;
  } finally {
    releaseFence?.();
  }
}

// Record maintenance acts on an already authorized connection, not on behalf of a signed-in person.
const RECORD_MAINTENANCE_SCOPE = systemScope("maintain record generations and derived search rows under a connection fence");

/**
 * Runs each changed record's derived index maintenance. A failure is
 * deliberately NOT surfaced back onto `batch.outcomes`: those outcomes were
 * already returned to the HTTP caller as accepted durable writes by the
 * time this runs (invariant: accepted durable records are never
 * retroactively rejected by derived-index failure). Each affected scope's
 * dirty flag was already set inside its own record's commit transaction;
 * this function records structured failure evidence (I6) on that same row
 * rather than only a console.warn line, and leaves the flag set for the
 * bounded reconcile sweep to retry.
 */
async function runDeferredRecordIndexes(
  storageTarget: RecordStorageTarget,
  batch: IngestRecordsWithinCoordinatorResult,
  scheduledGeneration: number
): Promise<void> {
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  // Group neighboring delete work before each upsert. Do not reorder upserts
  // or move them past deletes: the ordered lane can also carry a startup proof.
  type Work = Array<(typeof batch.changedRecords)[number]>;
  const units: Work[] = [];
  const pendingDeletes = new Map<string, Work>();
  const flushDeletes = () => {
    for (const chunk of pendingDeletes.values()) units.push(chunk);
    pendingDeletes.clear();
  };
  for (const entry of batch.changedRecords) {
    if (!isPostgresStorageBackend() || entry.record.op !== "delete" || !Number.isSafeInteger(entry.version)) {
      flushDeletes();
      units.push([entry]);
      continue;
    }
    const stream = entry.record.stream;
    const chunk = pendingDeletes.get(stream) ?? [];
    chunk.push(entry);
    if (chunk.length >= 500) {
      units.push(chunk);
      pendingDeletes.delete(stream);
    } else {
      pendingDeletes.set(stream, chunk);
    }
  }
  flushDeletes();
  for (const unit of units) {
    const { record, version } = unit[0]!;
    const { stream } = record;
    // Storage-lifecycle fence (server/storage-generation.ts), re-checked per
    // record: if storage closed/reinitialized partway through this batch's
    // deferred work, stop touching it immediately rather than continuing
    // against a generation this job was never scheduled against. Every
    // remaining record's scope is still durably marked dirty from its own
    // commit transaction, so the new generation's reconcile still converges
    // them.
    if (!isCurrentStorageGeneration(scheduledGeneration)) {
      console.warn(
        `[records] dropping remaining deferred batch index maintenance for ${connectorInstanceId}: storage generation changed since scheduling (crash/restart-safe by design)`
      );
      return;
    }
    try {
      // biome-ignore lint/performance/noAwaitInLoops: One connector instance's derived index repairs are intentionally ordered.
      await withIndexWork(async () => {
        if (unit.length === 1) {
          return maintainRecordIndexesWithinPermit(RECORD_MAINTENANCE_SCOPE, storageTarget, record, version, {}, scheduledGeneration);
        }
        const { postgresDeleteCurrentDerivedRows } = await import("./postgres-search.ts");
        const candidates = unit.map(({ record: item, version: plannedVersion }) => {
          const recordKey = encodeKey(item.key);
          maybeRecordIndexFault("after-lexical-index", { connectorId, connectorInstanceId, finalInputIndex: null, recordKey, stream });
          maybeRecordIndexFault("after-semantic-index", { connectorId, connectorInstanceId, finalInputIndex: null, recordKey, stream });
          return { recordKey, version: plannedVersion };
        });
        for (const candidate of candidates) {
          await maybeIndexPublishPhase("before-publish-transaction", {
            connectorInstanceId, expectedVersion: candidate.version, op: "delete", recordKey: candidate.recordKey, stream,
          });
        }
        return withPostgresTransaction(async (client) => {
          assertCurrentStorageGeneration(scheduledGeneration);
          await lockConnectorManifestPublication(client, connectorId);
          await postgresDeleteCurrentDerivedRows(RECORD_MAINTENANCE_SCOPE, client, connectorInstanceId, stream, candidates);
        }, { lockConnectorInstanceId: connectorInstanceId });
      }, scheduledGeneration);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isCurrentStorageGeneration(scheduledGeneration)) {
        await recordSearchIndexDirtyEvidence({ connectorInstanceId, stream }, message).catch(() => {
          // Evidence write is itself best-effort; never mask the original failure.
        });
      }
      console.warn(
        `[records] deferred batch index maintenance failed for ${connectorInstanceId}/${stream}, scope stays dirty for the reconcile sweep: ${message}`
      );
    }
  }
}

/**
 * Pure decision for whether the batch loop below should yield before moving
 * to the next record. Kept independent of `setImmediate`/timing side
 * effects so it can be unit-tested directly (see
 * ingest-batch-yield-decision.test.ts).
 *
 * SQLite only: `ingestSqliteRecord`'s durable write is a fully synchronous
 * better-sqlite3 transaction with no libuv yield of its own (the mechanism
 * this fix addresses). `ingestPostgresRecord` already performs multiple
 * real `await client.query(...)` round-trips per record — genuine I/O that
 * already yields to the event loop — so an explicit yield there is pure
 * unnecessary scheduler-hop overhead with no starvation to fix.
 *
 * Never on the last record: no further batch work follows it before the
 * function returns, so yielding there buys nothing.
 */
export function shouldYieldBeforeNextIngestRecord(args: {
  backendIsSqlite: boolean;
  isLastRecord: boolean;
  lastYieldAt: number;
  now: number;
}): boolean {
  if (!args.backendIsSqlite || args.isLastRecord) {
    return false;
  }
  return args.now - args.lastYieldAt >= INGEST_BATCH_YIELD_BUDGET_MS;
}

/**
 * Thin async wrapper around `shouldYieldBeforeNextIngestRecord` — isolates
 * the actual `setImmediate` side effect from the pure decision above so the
 * decision itself stays unit-testable without timing.
 */
async function yieldIfIngestBatchRecordDecidesTo(args: {
  backendIsSqlite: boolean;
  isLastRecord: boolean;
  lastYieldAt: number;
}): Promise<number> {
  const now = performance.now();
  if (!shouldYieldBeforeNextIngestRecord({ ...args, now })) {
    return args.lastYieldAt;
  }
  await yieldImmediate();
  return performance.now();
}

async function ingestRecordsWithinCoordinator(
  storageTarget: RecordStorageTarget,
  records: readonly RecordEnvelope[],
  afterRecord?: RecordIngestAfterRecord,
  runId?: string | null,
  requireConnectionAdmission?: boolean
): Promise<IngestRecordsWithinCoordinatorResult> {
  const outcomes: Array<RecordIngestBatchOutcome | undefined> = new Array(records.length);
  const changedRecords: DeferredRecordIndex[] = [];
  const loggingConnectorId = connectorIdForStorageTarget(storageTarget);
  const loggingConnectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, loggingConnectorId);
  const perRecordOptions: RecordIngestOptions = {
    deferIndexes: true,
    // Re-verified inside EVERY record's own durable write transaction on
    // BOTH backends (Postgres: postgresIngestRecord's requireConnectionAdmission
    // handling, inside the transaction-scoped advisory lock; SQLite:
    // assertSqliteConnectorInstanceWritableWithinTransaction, inside
    // writeTransaction), not once before the loop: neither backend holds
    // any lock across the whole batch, so only a per-record, in-transaction
    // check closes the delete-or-revoke/write TOCTOU for every record, not
    // just the first.
    ...(requireConnectionAdmission ? { requireConnectionAdmission } : {}),
    ...(runId ? { runId } : {}),
  };
  // Computed once per batch, not per record: the storage backend cannot
  // change mid-batch, and this decides whether the explicit yield below
  // applies at all (SQLite only — see shouldYieldBeforeNextIngestRecord).
  const backendIsSqlite = !isPostgresStorageBackend();
  let lastYieldAt = performance.now();
  const lastIndex = records.length - 1;

  for (const [index, record] of records.entries()) {
    let outcome: RecordIngestBatchOutcome;
    try {
      // `ingestRecord`, NOT a shared batch-held `coordinatorOwnership`: each
      // record acquires and releases its OWN short-lived connector-instance
      // fence (in-process key gate, admission slot, and — on Postgres —
      // its own transaction-scoped advisory lock). The `for` loop's own
      // sequential `await` is what preserves per-request ordering; no
      // lease needs to be held across records for that. This is what keeps
      // an unrelated same-instance writer (e.g. a concurrent blob upload)
      // from queuing behind the WHOLE batch's duration — see
      // harden-connector-instance-write-fence-transaction-native.
      // biome-ignore lint/performance/noAwaitInLoops: Durable version allocation and same-instance state transitions are intentionally ordered.
      outcome = await ingestRecord(storageTarget, record, perRecordOptions);
      if (outcome.accepted && outcome.changed && typeof outcome.version === "number") {
        changedRecords.push({ index, record, version: outcome.version });
      }
    } catch (err) {
      const classified = classifyIngestFailure(err);
      outcome = {
        accepted: false,
        changed: false,
        error: classified,
      };
      // Server-log-only: classified.message can carry raw driver detail (SQL
      // fragments, bound parameters — see classifyIngestFailure's header),
      // which is why RecordsIngestSystemicFailureError deliberately drops it
      // from the HTTP response and the persisted mutation.rejected event (see
      // rs-ingest-systemic-failure-redaction.test.ts). Without this line the
      // real cause of a systemic/retryable ingest failure was previously
      // visible NOWHERE — not the client response (redacted by design), not
      // the server log (no statement existed here at all) — leaving every
      // 503 ingest_batch_storage_error undiagnosable from stored evidence.
      //
      // LEVEL follows retryability, because the two say different things to
      // whoever is reading. A retryable write (`connector_instance_busy` —
      // writer admission saturated) is BACKPRESSURE the runtime handles by
      // itself: bounded retry, then success. Logging that at `error` produced
      // 59 of 82 error lines in a two-hour production window, all from one
      // connection, none of them an outcome anyone needed to act on. Ordinary
      // operation printed as failure is the same defect class as a source row
      // naming a remedy the system will not perform — it teaches the reader to
      // discount the channel, so the one line that IS a real failure gets
      // skimmed past with the other fifty-eight.
      //
      // Non-retryable keeps `error`: nothing else will fix it, and the comment
      // above explains why the detail must appear here at all.
      const logIngestFailure = ingestFailureLogLevel(classified) === "warn" ? console.warn : console.error;
      logIngestFailure(
        `[records] ingest write failed connector_instance_id=${loggingConnectorInstanceId} run_id=${runId ?? "unknown"} ` +
          `stream=${record.stream} code=${classified.code} retryable=${classified.retryable}: ${classified.message}`
      );
    }
    if (afterRecord && outcome.accepted) {
      try {
        // The callback is part of the per-record completion boundary. It must
        // finish before the next record enters storage so host-side provenance
        // and similar effects preserve the established store->effect order.
        await afterRecord(record, outcome);
      } catch (err) {
        const classified = classifyIngestFailure(err);
        outcome = {
          accepted: false,
          changed: false,
          error: classified,
        };
        // Same server-log-only rationale as the write-failure branch above.
        console.error(
          `[records] ingest afterRecord failed connector_instance_id=${loggingConnectorInstanceId} run_id=${runId ?? "unknown"} ` +
            `stream=${record.stream} code=${classified.code} retryable=${classified.retryable}: ${classified.message}`
        );
      }
    }
    outcomes[index] = outcome;
    lastYieldAt = await yieldIfIngestBatchRecordDecidesTo({
      backendIsSqlite,
      isLastRecord: index === lastIndex,
      lastYieldAt,
    });
  }

  return {
    changedRecords,
    outcomes: outcomes.map(
      (outcome) =>
        outcome ?? {
          accepted: false,
          changed: false,
          error: { code: "ingest_storage_error", message: "ingest batch did not produce a result", retryable: true },
        }
    ),
  };
}

function ingestRecordWithinCoordinator(
  storageTarget: RecordStorageTarget,
  record: RecordEnvelope,
  options: RecordIngestOptions
): Promise<RecordIngestOutcome> {
  if (isPostgresStorageBackend()) {
    return ingestPostgresRecord(storageTarget, record, options);
  }

  return ingestSqliteRecord(storageTarget, record, options);
}

function toPostgresRecordInput(record: RecordEnvelope): {
  data?: RecordData;
  emitted_at?: string;
  key: unknown;
  op?: "delete" | "upsert";
  stream: string;
} {
  if (record.data !== undefined && record.data !== null && !isRecordData(record.data)) {
    throw new TypeError("Postgres record data must be an object when present");
  }
  if (record.emitted_at !== undefined && record.emitted_at !== null && typeof record.emitted_at !== "string") {
    throw new TypeError("Postgres record emitted_at must be a string when present");
  }
  return {
    key: record.key,
    stream: record.stream,
    ...(isRecordData(record.data) ? { data: record.data } : {}),
    ...(typeof record.emitted_at === "string" ? { emitted_at: record.emitted_at } : {}),
    ...(record.op ? { op: record.op } : {}),
  };
}

function toPostgresAttemptContext(context: AttemptContext | undefined) {
  if (!context?.streams) {
    return;
  }
  const streams: Record<
    string,
    { consentTimeField?: string | null; cursorField?: string | null; eventTimeField?: string | null; primaryKey?: string[] }
  > = {};
  for (const [stream, facts] of Object.entries(context.streams)) {
    streams[stream] = {
      ...(facts.consentTimeField === undefined ? {} : { consentTimeField: facts.consentTimeField }),
      ...(facts.cursorField === undefined ? {} : { cursorField: facts.cursorField }),
      ...(facts.eventTimeField === undefined ? {} : { eventTimeField: facts.eventTimeField }),
      ...(facts.primaryKey === undefined ? {} : { primaryKey: facts.primaryKey }),
    };
  }
  return { streams };
}

function toPostgresIngestOptions(options: RecordIngestOptions) {
  const attemptContext = toPostgresAttemptContext(options.attemptContext);
  return {
    ...(attemptContext ? { attemptContext } : {}),
    ...(options.deviceReservation ? { deviceReservation: options.deviceReservation } : {}),
    ...(options.requireConnectionAdmission ? { requireConnectionAdmission: options.requireConnectionAdmission } : {}),
    ...(options.runId ? { runId: options.runId } : {}),
  };
}

function isRetainedSizeDelta(value: unknown): value is NonNullable<RecordIngestOutcome["retainedSizeDelta"]> {
  if (!isRecordData(value)) {
    return false;
  }
  return (
    typeof value.connectorId === "string" &&
    typeof value.connectorInstanceId === "string" &&
    typeof value.currentRecordJsonBytesDelta === "number" &&
    typeof value.recordCountDelta === "number" &&
    typeof value.recordHistoryCountDelta === "number" &&
    typeof value.recordHistoryJsonBytesDelta === "number" &&
    typeof value.stream === "string"
  );
}

function toRecordIngestOutcome(outcome: {
  accepted: boolean;
  changed: boolean;
  retainedSizeDelta?: RecordData;
  retainedSizeDeltaApplied?: boolean;
  self_healed?: boolean;
  version?: number;
}): RecordIngestOutcome {
  return {
    accepted: outcome.accepted,
    changed: outcome.changed,
    ...(isRetainedSizeDelta(outcome.retainedSizeDelta) ? { retainedSizeDelta: outcome.retainedSizeDelta } : {}),
    ...(outcome.retainedSizeDeltaApplied ? { retainedSizeDeltaApplied: true } : {}),
    ...(typeof outcome.self_healed === "boolean" ? { self_healed: outcome.self_healed } : {}),
    ...(typeof outcome.version === "number" ? { version: outcome.version } : {}),
  };
}

async function ingestPostgresRecord(
  storageTarget: RecordStorageTarget,
  record: RecordEnvelope,
  options: RecordIngestOptions
): Promise<RecordIngestOutcome> {
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  const outcome = toRecordIngestOutcome(
    await postgresIngestRecord(storageTarget, toPostgresRecordInput(record), toPostgresIngestOptions(options))
  );
  if (isChangedRecordIngestOutcome(outcome)) {
    const { stream } = record;
    // The write's size delta, or the mark that says it is missing, committed with the record.
    await markRetainedSizeTopRowsStale("record delta changed retained-size ordering");
    // Colocated with the retained-size delta: a changed record write moved
    // this connection's count/stream evidence, so the maintained
    // connector-summary read model for this exact connection is now stale.
    // Scoped marker (instance id is known); best-effort and a no-op until the
    // read model is warmed, so it cannot fail the durable ingest.
    await markConnectorSummaryEvidenceDirty({
      connectorInstanceId,
      reason: "record ingest changed connection count/stream evidence",
    });
    // Fire-and-forget, same reasoning as ingestSqliteRecord: this scope's
    // dirty flag (written inside postgresIngestRecord's own transaction) is
    // what makes it safe not to await this before returning the ack.
    if (!options.deferIndexes && typeof outcome.version === "number") {
      scheduleRecordIndexMaintenance(connectorInstanceId, stream, storageTarget, record, outcome.version, options);
    }
    __invokeClientEventEnqueueHook({
      connectionId: connectorInstanceId,
      connectorId,
      connectorInstanceId,
      emittedAt: record.emitted_at ?? nowIso(),
      stream,
      version: outcome.version ?? null,
    });
  }
  return outcome;
}

interface UnchangedUpsertResolution {
  kind: "noop" | "self_heal";
}

function resolveUnchangedUpsert(
  connectorInstanceId: string,
  stream: string,
  recordKey: string,
  currentVersion: number,
  semanticTime: string,
  hasAttemptContext: boolean
): UnchangedUpsertResolution {
  const anchor = getOne<{ present: number }>(referenceQueries.recordsIngestGetRecordChangeAnchor, [
    connectorInstanceId,
    stream,
    recordKey,
    currentVersion,
  ]);
  if (anchor) {
    if (hasAttemptContext) {
      exec(referenceQueries.recordsIngestRepairCurrentDerivedFacts, [
        semanticTime,
        connectorInstanceId,
        stream,
        recordKey,
      ]);
    }
    return { kind: "noop" };
  }
  return { kind: "self_heal" };
}

interface HistoryPruneDeltas {
  prunedBytesForDelta: number;
  prunedRowsForDelta: number;
}

interface IngestDeltaArgs {
  connectorId: string;
  connectorInstanceId: string;
  current: CurrentRecordRow | null;
  insertedChangeJsonBytes: number;
  op: "upsert" | "delete";
  prunedBytesForDelta: number;
  prunedRowsForDelta: number;
  recordJson: string | null;
  stream: string;
}

function applyIngestRecordDeltas({
  connectorId,
  connectorInstanceId,
  stream,
  op,
  current,
  recordJson,
  insertedChangeJsonBytes,
  prunedBytesForDelta,
  prunedRowsForDelta,
}: IngestDeltaArgs): void {
  const countDelta = recordCountDelta(op, current);
  const jsonBytesDelta =
    op === "delete"
      ? -byteLength(current?.record_json)
      : byteLength(recordJson) - (current && !current.deleted ? byteLength(current.record_json) : 0);
  applyRetainedSizeRecordDelta({
    connectorId,
    connectorInstanceId,
    currentRecordJsonBytesDelta: jsonBytesDelta,
    recordCountDelta: countDelta,
    recordHistoryCountDelta: 1 - prunedRowsForDelta,
    recordHistoryJsonBytesDelta: insertedChangeJsonBytes - prunedBytesForDelta,
    stream,
  });
}

function pruneRecordChangeHistory(
  connectorInstanceId: string,
  stream: string,
  nextVersion: number,
  changeHistoryLimit: number
): HistoryPruneDeltas {
  if (changeHistoryLimit <= 0) {
    return { prunedBytesForDelta: 0, prunedRowsForDelta: 0 };
  }
  const cutoff = nextVersion - changeHistoryLimit;
  const prunedBytesForDelta = getPrunedRecordChangeJsonBytes(connectorInstanceId, stream, cutoff);
  const prunedRowsForDelta = getPrunedRecordChangeCount(connectorInstanceId, stream, cutoff);
  // Pruning keeps an anchor per live key plus each key's newest row at or below
  // the horizon, so every cursor at or above the horizon can still be
  // reconstructed. MIN(version) in record_changes cannot say that (a cold
  // anchor pins it near 1), so record the horizon durably, in the transaction
  // that removes the rows. Cursors below it return cursor_expired.
  if (cutoff > 0) {
    getDb()
      .prepare(
        `UPDATE version_counter SET changes_floor = MAX(changes_floor, ?)
          WHERE connector_instance_id = ? AND stream = ?`
      )
      .run(cutoff, connectorInstanceId, stream);
  }
  exec(referenceQueries.recordsIngestPruneRecordChanges, [connectorInstanceId, stream, cutoff, cutoff]);
  return { prunedBytesForDelta, prunedRowsForDelta };
}

// Run-admission fence: SQLite's single writer connection makes this
// read-then-write atomic with run_history's terminal write (both go through
// the same synchronous handle — see run-history-writer.ts header). Fails
// CLOSED: a caller that supplies a runId is asserting run-bound ingestion,
// and runtime/index.ts always awaits the run.started spine write (which
// durably inserts this row with status='running') before spawning the child
// that could ever call flushBatch — so a genuine run-bound write is
// guaranteed to find its row. A missing row for a supplied runId means the
// id is spoofed, mistyped, or belongs to a run this process never started;
// none of those should be admitted. Must be called from inside the durable
// write transaction so no other write can land between this check and the
// mutation it guards. See harden-ingest-run-admission-fence.
function assertSqliteRunStillAdmitted(runId: string | null | undefined, connectorInstanceId: string): void {
  if (!runId) {
    return;
  }
  const runStatus = getOne<{ status: string }>(referenceQueries.controllerGetRunHistoryStatusForRun, [
    runId,
    connectorInstanceId,
  ]);
  if (runStatus?.status !== "running") {
    throw new RecordIngestRunTerminalError(runId);
  }
}

async function ingestSqliteRecord(
  storageTarget: RecordStorageTarget,
  record: RecordEnvelope,
  options: RecordIngestOptions
): Promise<RecordIngestOutcome> {
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  const { stream, key, data, emitted_at, op = "upsert" } = record;
  const recordKey = encodeKey(key);
  const recordJson = data ? JSON.stringify(data) : null;

  // Validate record identity against the manifest-declared primary_key. The
  // record `key` is the ordered tuple of primary-key field values; each
  // declared field present in `data` must equal its position in `key`. This
  // covers non-`id` single keys (e.g. ["account_number"]) and compound keys
  // (e.g. ["account_id", "txn_id"]), not just `data.id`. When the manifest is
  // unavailable we fall back to the legacy `data.id` check so identity is never
  // silently unvalidated for the common `["id"]` case.
  const attemptStreamFacts = options.attemptContext?.streams?.[stream] ?? null;
  if (options.attemptContext) {
    assertRecordIdentity(attemptStreamFacts?.primaryKey ?? [], key, data);
  } else {
    validateRecordIdentity({ connectorId, data, key, stream });
  }

  const effectiveEmittedAt = emitted_at || nowIso();
  // SEMANTIC time (when the thing happened) for the Explore merged-timeline sort.
  // Resolved from the manifest consent_time_field/cursor_field of `data`,
  // epoch-aware, or SEMANTIC_TIME_UNKNOWN when the record carries no real date.
  // Only meaningful for upserts (a delete keeps the row's existing
  // semantic_time); computed unconditionally for a simpler, branch-free bind
  // below — the delete path does not write it.
  const semanticTime =
    op === "delete" ? SEMANTIC_TIME_UNKNOWN : computeIngestSemanticTime(connectorId, stream, data, attemptStreamFacts);
  const changeHistoryLimit = getChangeHistoryLimit();

  // Durable mutation unit: returns the operation outcome so derived index
  // maintenance can run *after* the commit succeeds.
  crashPoint("ingest:before-write-transaction");
  const outcome = writeTransaction<DurableIngestOutcome>(() => {
    assertSqliteRunStillAdmitted(options.runId, connectorInstanceId);
    if (options.requireConnectionAdmission) {
      assertSqliteConnectorInstanceWritableWithinTransaction(connectorInstanceId);
    }
    const finishDurableOutcome = (value: DurableIngestOutcome): DurableIngestOutcome => {
      if (options.deviceReservation) {
        advanceSqliteDeviceIngestPrefix(options.deviceReservation, options.deviceReservation.inputIndex);
      }
      return value;
    };
    const current = getOne<CurrentRecordRow>(referenceQueries.recordsIngestGetCurrentRecordState, [
      connectorInstanceId,
      stream,
      recordKey,
    ]);

    if (op === "delete" && (!current || current.deleted)) {
      return finishDurableOutcome({ kind: "noop" });
    }

    // Self-heal of an unanchored current row. An unchanged reingest is
    // normally a no-op (suppressing it is what keeps re-sent identical
    // payloads from churning the version space). But history pruning by
    // stream-global version cutoff can remove the only retained
    // `record_changes` row for a still-current, unchanged record: a cold
    // key whose anchor falls below the retention horizon while a hot key
    // churns the stream forward. The current `records` row then has no
    // provenance anchor — the exact orphan/unresolved_pruned class the
    // operator repair tool refuses to reconstruct from the DB alone.
    //
    // The ingest path is in a stronger epistemic position than that
    // offline tool: the source just re-sent the authoritative payload and
    // it is byte-identical to the current row, so the current projection is
    // proven correct. We re-anchor it by appending a fresh change row at a
    // NEW stream version (not the stale existing version, which would land
    // below the prune horizon and be re-pruned on the very next changed
    // write). The downstream changed-write delta math is already correct
    // for an unchanged payload at a new version: the record-count and
    // current-bytes deltas are zero, and only one history row is appended.
    const wouldBeUnchangedUpsert = op !== "delete" && current && !current.deleted && current.record_json === recordJson;
    // Anchor present → genuine no-op. Anchor missing → fall through to
    // the changed-write path below to re-anchor the current row.
    if (wouldBeUnchangedUpsert) {
      const unchanged = resolveUnchangedUpsert(
        connectorInstanceId,
        stream,
        recordKey,
        current.version,
        semanticTime,
        Boolean(options.attemptContext)
      );
      if (unchanged.kind === "noop") {
        return finishDurableOutcome({ kind: "noop" });
      }
    }
    const selfHeal = Boolean(wouldBeUnchangedUpsert);

    const allocated = execReturningOne<VersionAllocationRow>(referenceQueries.recordsIngestAllocateNextVersion, [
      connectorId,
      connectorInstanceId,
      stream,
      connectorInstanceId,
      stream,
      connectorInstanceId,
      stream,
    ]);
    const nextVersion = allocated.max_version;

    maybeFault("after-version-allocation", { connectorId, connectorInstanceId, nextVersion, recordKey, stream });
    crashPoint("ingest:after-version-allocation");

    writeRecordChange({
      connectorId,
      connectorInstanceId,
      current,
      effectiveEmittedAt,
      nextVersion,
      op,
      recordJson,
      recordKey,
      semanticTime,
      stream,
    });
    maybeFault("after-records-mutation", { connectorId, connectorInstanceId, nextVersion, op, recordKey, stream });

    maybeFault("after-record-changes-append", { connectorId, connectorInstanceId, nextVersion, op, recordKey, stream });
    crashPoint("ingest:after-record-write");

    // Scope-keyed dirty mark, inside the SAME transaction as the record
    // mutation above: this scope's lexical/semantic index may now be stale,
    // and unlike the best-effort connector-summary marker below, this flag
    // has no independent future re-trigger if the scope receives no further
    // writes -- so the mark must be atomic with the write, not best-effort
    // after it. See server/stores/search-index-dirty-store.ts.
    markSearchIndexDirtySqlite({ connectorId, connectorInstanceId, stream }, nowIso(), false);
    crashPoint("ingest:after-dirty-mark");

    const insertedChangeJsonBytes = byteLength(op === "delete" ? current?.record_json : recordJson);
    const { prunedBytesForDelta, prunedRowsForDelta } = pruneRecordChangeHistory(
      connectorInstanceId,
      stream,
      nextVersion,
      changeHistoryLimit
    );
    applyIngestRecordDeltas({
      connectorId,
      connectorInstanceId,
      current,
      insertedChangeJsonBytes,
      op,
      prunedBytesForDelta,
      prunedRowsForDelta,
      recordJson,
      stream,
    });

    crashPoint("ingest:before-commit");
    return finishDurableOutcome({ kind: "changed", op, selfHeal, version: nextVersion });
  });
  crashPoint("ingest:after-commit-before-ack");

  if (outcome.kind === "noop") {
    return { accepted: true, changed: false };
  }

  // Derived index maintenance is scheduled after the durable commit but is
  // NOT awaited here: the HTTP ack must not block on lexical/semantic index
  // latency. This stays safe against a crash before the scheduled work runs
  // because the scope-dirty flag (written inside the transaction above) is
  // the durable fact that survives the crash -- the bounded reconcile sweep
  // and read-time self-heal both check it. See scheduleRecordIndexMaintenance
  // and server/stores/search-index-dirty-store.ts.
  if (!options.deferIndexes) {
    scheduleRecordIndexMaintenance(connectorInstanceId, stream, storageTarget, record, outcome.version, options);
  }

  // Colocated with the retained-size delta applied in the committed
  // transaction above: a changed record write moved this connection's
  // count/stream evidence, so the maintained connector-summary read model for
  // this exact connection is now stale. Scoped marker (instance id is known);
  // best-effort and a no-op until the read model is warmed, so a marker miss
  // cannot fail or retroactively roll back the durable record mutation.
  await markConnectorSummaryEvidenceDirty({
    connectorInstanceId,
    reason: "record ingest changed connection count/stream evidence",
  });

  // After-commit notification for client event subscriptions. Failures
  // here MUST NOT retroactively roll back the durable record mutation.
  __invokeClientEventEnqueueHook({
    connectionId: connectorInstanceId,
    connectorId,
    connectorInstanceId,
    emittedAt: effectiveEmittedAt,
    stream,
    version: outcome.version,
  });

  // `self_healed` flags the case where the incoming payload was unchanged
  // but the current row's provenance anchor was missing and had to be
  // re-appended at a new version. It is purely additive — existing callers
  // key off `changed` / `accepted` — and lets operators/tests distinguish a
  // re-anchor from an ordinary content change.
  const result: RecordIngestOutcome = {
    accepted: true,
    changed: true,
    version: outcome.version,
  };
  if (outcome.selfHeal) {
    result.self_healed = true;
  }
  return result;
}

/**
 * Repair lexical and semantic derived state for an already committed record.
 * `expectedVersion` MUST be the durable `records.version` this `record`/its
 * `data` snapshot was read or committed at — every derived-index write below
 * is gated on that version still being current at publish time (see
 * `maintainRecordIndexesWithinPermit`'s header). Callers holding an instance
 * fence may invoke this after a committed durable phase or to repair a no-op
 * replay, as long as they pass that replay's own current version, not a
 * stale one.
 */
export async function maintainRecordIndexes(
  storageTarget: RecordStorageTarget,
  record: RecordEnvelope,
  expectedVersion: number,
  options: RecordIngestOptions = {},
  generation: number = currentStorageGeneration()
): Promise<void> {
  return await withIndexWork(
    () => maintainRecordIndexesWithinPermit(RECORD_MAINTENANCE_SCOPE, storageTarget, record, expectedVersion, options, generation),
    generation
  );
}

/**
 * Ack-independent index maintenance: schedules `maintainRecordIndexes` on
 * the connector instance's ordered derived-work lane (never awaited by the
 * HTTP ack path) and, on failure, records structured evidence on this
 * scope's dirty row (I6) instead of only a console.warn line. Deliberately
 * does NOT clear the scope-dirty flag on success: this call only proves ONE
 * record's own maintenance succeeded, not that the whole
 * (connector_instance_id, stream) scope is back in sync (another
 * in-flight/failed record could still be dirty) -- clearing the flag is the
 * bounded reconcile's job (reconcileSearchIndexDirtyScope), which re-checks
 * the whole scope with the existing exact-comparison drift-checks before
 * clearing.
 */
function scheduleRecordIndexMaintenance(
  connectorInstanceId: string,
  stream: string,
  storageTarget: RecordStorageTarget,
  record: RecordEnvelope,
  version: number,
  options: RecordIngestOptions,
  startAfter?: Promise<void>
): Promise<void> {
  // Storage-lifecycle fence (server/storage-generation.ts): captured NOW,
  // while the durable write that just committed is still the current
  // generation. If storage is closed/reinitialized (test teardown, a
  // future controlled-shutdown-then-restart-in-process path) before this
  // deferred work actually runs, the generation check below drops the job
  // instead of touching whatever storage handle/pool is current by then.
  // The scope's dirty flag (already durably written inside that same
  // committed transaction) is the fact the NEW generation's own startup
  // reconcile picks up -- this job's disappearance is not a correctness
  // gap, it is the fence doing its job.
  const scheduledGeneration = currentStorageGeneration();
  return enqueueConnectorInstanceIndexWork(
    connectorInstanceId,
    async () => {
      if (!isCurrentStorageGeneration(scheduledGeneration)) {
        console.warn(
          `[records] dropping deferred index maintenance for ${connectorInstanceId}/${stream}: storage generation changed since scheduling (crash/restart-safe by design; the scope-dirty flag converges on the new generation's reconcile)`
        );
        return;
      }
      try {
        await maintainRecordIndexes(
          storageTarget,
          record,
          version,
          options.attemptContext ? { attemptContext: options.attemptContext } : {},
          scheduledGeneration
        );
      } catch (err) {
        // Deliberately swallowed here: this call is fire-and-forget from the
        // HTTP ack path, so an unobserved rejection would surface as an
        // unhandled-rejection process warning, not a caller-visible
        // failure. The scope's dirty flag (already 1 from the durable
        // write) is left as-is; structured evidence lands on that same row
        // so an operator/reconcile pass can see WHY, not just THAT it
        // failed.
        const message = err instanceof Error ? err.message : String(err);
        // Re-check the fence: the failure itself may BE storage having
        // closed mid-flight, in which case writing failure evidence would
        // touch a different generation's table under the same scope key.
        if (isCurrentStorageGeneration(scheduledGeneration)) {
          await recordSearchIndexDirtyEvidence({ connectorInstanceId, stream }, message).catch(() => {
            // Evidence write is itself best-effort; never let it mask the
            // original failure or throw out of a fire-and-forget lane.
          });
        }
        console.warn(
          `[records] deferred index maintenance failed for ${connectorInstanceId}/${stream}, scope stays dirty for the reconcile sweep: ${message}`
        );
      }
    },
    startAfter
  );
}

/**
 * Resolve the final collapsed keys from the authoritative current projection
 * before repairing derived state. A processing retry can reacquire the
 * instance fence after another writer changed the same key; using the batch's
 * old payload here would make a successful retry regress search state while
 * leaving the durable row newer.
 *
 * This seam also repairs manifest-derived durable facts without allocating a
 * version or emitting a record-change notification. The caller normally
 * already owns the instance fence; the reentrant ownership argument keeps the
 * helper safe for direct callers as well.
 */
export async function prepareDeviceFinalRecords(
  storageTarget: RecordStorageTarget,
  plan: DeviceRecordPlanEntry[],
  attemptContext: AttemptContext | undefined,
  durablePrefixCount = 0,
  coordinatorOwnership?: ConnectorInstanceWriteOwnership
) {
  // No fence acquisition at all when there is nothing to repair: a
  // first-attempt (non-retried) batch has every plan entry's inputIndex >=
  // durablePrefixCount, so prepareDeviceFinalRecordsWithinCoordinator would
  // immediately no-op anyway (see its own `skipped.length === 0` check
  // below). Checking here, before acquiring, keeps a first-attempt batch
  // from taking an extra connector-instance fence acquisition for work it
  // was always going to skip.
  if (plan.every((entry) => entry.inputIndex >= durablePrefixCount)) {
    return [...plan];
  }
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  return await withConnectorInstanceWrite(
    connectorInstanceId,
    () => prepareDeviceFinalRecordsWithinCoordinator(storageTarget, plan, attemptContext, durablePrefixCount),
    coordinatorOwnership,
    { phase: "device-final-records", purpose: "record_save" }
  );
}

function authoritativeFinalRecord(
  entry: DeviceRecordPlanEntry,
  current: CurrentRecordRow | null
): DeviceRecordPlanEntry {
  const input = entry.record;
  // `current.version` becomes this entry's `expectedVersion` for derived-index
  // publication: a repair rereads the row fresh, so the version it carries IS
  // the version the repaired `data`/`op` snapshot below was read at. When no
  // row exists at all, there is nothing to gate a delete-publish against (no
  // durable row was ever the basis for this entry); `version` is left
  // undefined and the final index-maintenance step treats that as "already
  // absent, no gated repair possible or needed."
  if (!current || current.deleted) {
    return {
      ...entry,
      record: { ...input, data: {}, op: "delete" },
      version: current?.version,
    };
  }
  let data = current.record_json;
  if (typeof data === "string") {
    data = JSON.parse(data);
  }
  return {
    ...entry,
    record: {
      ...input,
      data,
      emitted_at: current.emitted_at ?? input.emitted_at,
      op: "upsert",
    },
    version: current.version,
  };
}

function toPostgresDevicePlanEntry(entry: DeviceRecordPlanEntry) {
  return { ...entry, record: toPostgresRecordInput(entry.record) };
}

function toDeviceRecordPlanEntry(entry: { inputIndex?: unknown; record: RecordEnvelope } & Record<string, unknown>) {
  if (typeof entry.inputIndex !== "number") {
    throw new TypeError("Postgres device record plan entry is missing inputIndex");
  }
  return { ...entry, inputIndex: entry.inputIndex, record: entry.record } satisfies DeviceRecordPlanEntry;
}

async function prepareDeviceFinalRecordsWithinCoordinator(
  storageTarget: RecordStorageTarget,
  plan: DeviceRecordPlanEntry[],
  attemptContext: AttemptContext | undefined,
  durablePrefixCount: number
): Promise<DeviceRecordPlanEntry[]> {
  // finalDeviceRecordPlan owns duplicate-key collapse. Fresh keys whose last
  // input index is in the just-replayed durable suffix are authoritative by
  // construction; only skipped final keys need a reread after another writer
  // could have changed the row between attempts.
  const skipped = plan.filter((entry) => entry.inputIndex < durablePrefixCount);
  if (skipped.length === 0) {
    return [...plan];
  }
  if (isPostgresStorageBackend()) {
    const repaired = await postgresPrepareDeviceFinalRecords(
      storageTarget,
      skipped.map(toPostgresDevicePlanEntry),
      toPostgresAttemptContext(attemptContext)
    );
    const repairedByIndex = new Map(repaired.map(toDeviceRecordPlanEntry).map((entry) => [entry.inputIndex, entry]));
    return plan.map((entry) => repairedByIndex.get(entry.inputIndex) ?? entry);
  }

  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  return writeTransaction(() => {
    const repairedByIndex = new Map<number, DeviceRecordPlanEntry>();
    for (const entry of skipped) {
      const input = entry.record;
      const recordKey = encodeKey(input.key);
      const current = getOne<CurrentRecordRow>(referenceQueries.recordsIngestGetCurrentRecordState, [
        connectorInstanceId,
        input.stream,
        recordKey,
      ]);
      const resolved = authoritativeFinalRecord(entry, current);
      if (current && !current.deleted) {
        const facts = attemptContext?.streams?.[input.stream] ?? null;
        const semanticTime = computeIngestSemanticTime(connectorId, input.stream, resolved.record.data, facts);
        exec(referenceQueries.recordsIngestRepairCurrentDerivedFacts, [
          semanticTime,
          connectorInstanceId,
          input.stream,
          recordKey,
        ]);
      }
      repairedByIndex.set(entry.inputIndex, resolved);
    }
    return plan.map((entry) => repairedByIndex.get(entry.inputIndex) ?? entry);
  });
}

/**
 * The version-CAS guard: an upsert publish is only current for a LIVE row
 * at `expectedVersion`; a delete publish is only current for a TOMBSTONED
 * row at `expectedVersion`. Version alone is a unique, monotonic-per-mutation
 * token — `deleted` is written atomically WITH `version` in every durable
 * mutation, so in principle "current version == expectedVersion" already
 * implies "current deleted state matches whatever THAT mutation set." This
 * explicit check makes that invariant load-bearing in the guard itself
 * rather than an implicit property callers must never violate. Shared by
 * both backend branches of `maintainRecordIndexesWithinPermit` — only the
 * row-shape normalization differs (Postgres returns `version` as
 * string|number and `deleted` as boolean; SQLite returns `version` as
 * number and `deleted` as boolean|number). See
 * harden-connector-instance-write-fence-transaction-native.
 */
function isRecordStillCurrent(
  current: { version: number | string; deleted: boolean | number } | null | undefined,
  expectedVersion: number,
  op: "upsert" | "delete"
): boolean {
  return (
    current !== null &&
    current !== undefined &&
    Number(current.version) === expectedVersion &&
    Boolean(current.deleted) === (op === "delete")
  );
}

/**
 * Publishes lexical AND semantic derived state for one record inside ONE
 * short atomic transaction, gated on a SINGLE re-read of `records.version`
 * still equalling `expectedVersion` at the moment that transaction commits.
 * `expectedVersion` MUST be the version this specific `record`/`data`
 * snapshot was durably committed at or computed from — passing a stale or
 * synthetic version defeats the guard.
 *
 * Both index families are re-checked and written against the SAME version
 * read, inside the SAME transaction/critical section — never as two
 * independently-gated publishes. Two separately-gated CAS transactions
 * would each individually be correct in isolation, but a newer write's own
 * publish could complete in the window BETWEEN them, leaving lexical and
 * semantic pointing at two different versions of the same record (mixed
 * derived state) even though neither transaction was individually
 * incorrect. This is the ONLY correctness mechanism against the
 * stale-overwrite race (an older write's derived-index publish finishing
 * after a newer write's own publish already landed): scheduling order —
 * which lane a caller enqueues onto, FIFO or otherwise — is irrelevant to
 * correctness here and must not be relied on as a substitute. A caller MAY
 * still use a lane for throughput/scheduling reasons (e.g. keeping slow
 * embedding work off an unrelated writer's critical path); this function's
 * own single CAS is what makes that safe regardless of enqueue/completion
 * order.
 *
 * Sequence: expensive/unlocked compute first (lexical field extraction,
 * `embedDocumentWithAdmission`) — see `computeLexicalFields`/
 * `computeSemanticEntries` — THEN one short transaction that re-reads
 * `records.version`/`deleted` once and, only if still current, applies both
 * families' already-computed writes together before releasing. No provider
 * I/O or embedding call ever runs inside that transaction. A stale caller
 * (current version has already moved past `expectedVersion`) silently
 * no-ops — a newer writer's own publish is authoritative.
 */
async function maintainRecordIndexesWithinPermit(
  system: SystemScope,
  storageTarget: RecordStorageTarget,
  record: RecordEnvelope,
  expectedVersion: number,
  options: RecordIngestOptions,
  generation: number
): Promise<void> {
  requireSystemScope(system);
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  const { stream, key, data, op = "upsert" } = record;
  const recordKey = encodeKey(key);
  const attemptFacts = options.attemptContext?.streams?.[stream] ?? null;

  const lexicalModule = await import(LEXICAL_INDEX_MODULE);
  const semanticModule = await import(SEMANTIC_INDEX_MODULE);

  let computedLexical: ComputedLexicalFields | null = null;
  let computedSemantic: ComputedSemanticEntries | null = null;
  if (op === "delete") {
    // No compute phase for a delete — the fault-hook points still fire at
    // the same conceptual boundary (after each family's "work," before the
    // atomic transaction), preserving existing tests' fault-injection shape.
    maybeRecordIndexFault("after-lexical-index", {
      connectorId,
      connectorInstanceId,
      finalInputIndex: options.deviceFinalInputIndex ?? null,
      recordKey,
      stream,
    });
    maybeRecordIndexFault("after-semantic-index", {
      connectorId,
      connectorInstanceId,
      finalInputIndex: options.deviceFinalInputIndex ?? null,
      recordKey,
      stream,
    });
  } else {
    // Expensive/unlocked compute — must complete BEFORE the transaction
    // below. Neither call touches any table.
    computedLexical = await lexicalModule.computeLexicalFields({
      connectorId,
      data,
      declaredFields: options.attemptContext ? (attemptFacts?.lexicalFields ?? []) : undefined,
      stream,
    });
    maybeRecordIndexFault("after-lexical-index", {
      connectorId,
      connectorInstanceId,
      finalInputIndex: options.deviceFinalInputIndex ?? null,
      recordKey,
      stream,
    });
    computedSemantic = await semanticModule.computeSemanticEntries({
      connectorId,
      connectorInstanceId,
      data,
      declaredFields: options.attemptContext ? (attemptFacts?.semanticFields ?? []) : undefined,
      generation,
      recordKey,
      stream,
    });
    maybeRecordIndexFault("after-semantic-index", {
      connectorId,
      connectorInstanceId,
      finalInputIndex: options.deviceFinalInputIndex ?? null,
      recordKey,
      stream,
    });
  }

  await maybeIndexPublishPhase("before-publish-transaction", {
    connectorInstanceId,
    expectedVersion,
    op,
    recordKey,
    stream,
  });

  // withIndexWork checked the generation before this operation started, but the
  // compute awaits above can span a storage close and re-init. The version check
  // below cannot tell the new database from the old one: the same key can sit at
  // the same version there with different content.
  if (isPostgresStorageBackend()) {
    return withPostgresTransaction(
      async (client) => {
        assertCurrentStorageGeneration(generation);
        // Match repair's instance -> publication -> derived DML order, including deletes.
        await lockConnectorManifestPublication(client, connectorId);
        // Reuse the existing locked read to capture an exact next prefix.
        // The ordered lane can publish that prefix even if later, distinct
        // canonical records committed already; startup still sees their debt.
        const current = await client.query<{
          version: string;
          deleted: boolean;
          verifiedVersion: string | null;
          verifiedDirtyRevision: string | null;
          scopeVersion: string | null;
          scopeDirtyRevision: string | null;
        }>(
          `SELECT r.version::text AS version, r.deleted, carry.*
             FROM records r
             LEFT JOIN LATERAL (
               SELECT r.version::text AS "verifiedVersion",
                      (m.verified_dirty_revision + 1)::text AS "verifiedDirtyRevision",
                      v.max_version::text AS "scopeVersion", d.revision::text AS "scopeDirtyRevision"
                 FROM semantic_search_meta m
                 JOIN version_counter v USING (connector_instance_id, stream)
                 JOIN search_index_dirty d USING (connector_instance_id, stream)
                WHERE $4::boolean AND m.connector_instance_id = r.connector_instance_id AND m.stream = r.stream
                  AND m.verified_through_version = r.version - 1
                  AND m.verified_dirty_revision >= 0 AND m.verified_dirty_revision < d.revision
                  AND v.max_version >= r.version AND d.needs_full_check = 0
                  AND d.revision - m.verified_dirty_revision = v.max_version - m.verified_through_version
                  AND NOT EXISTS (SELECT 1 FROM semantic_search_backfill_progress s
                                  WHERE s.connector_instance_id = r.connector_instance_id AND s.stream = r.stream)
                FOR UPDATE OF m
             ) carry ON TRUE
            WHERE r.connector_instance_id = $1 AND r.stream = $2 AND r.record_key = $3
            FOR UPDATE OF r`,
          [connectorInstanceId, stream, recordKey, op !== "delete" && !!computedSemantic && Number.isSafeInteger(expectedVersion)]
        );
        const selected = current.rows[0];
        if (!isRecordStillCurrent(selected, expectedVersion, op)) {
          return;
        }
        const startupProof = selected?.verifiedVersion === String(expectedVersion) &&
          selected.verifiedDirtyRevision !== null && selected.scopeVersion !== null && selected.scopeDirtyRevision !== null
          ? {
              verifiedVersion: selected.verifiedVersion,
              verifiedDirtyRevision: selected.verifiedDirtyRevision,
              scopeVersion: selected.scopeVersion,
              scopeDirtyRevision: selected.scopeDirtyRevision,
            }
          : undefined;
        if (op === "delete") {
          await lexicalModule.applyLexicalDeleteWithClient(client, { connectorInstanceId, recordKey, stream });
          await semanticModule.applySemanticDeleteWithClient(client, { connectorInstanceId, recordKey, stream });
          return;
        }
        // Defer projection publish while a teardown marker is pending:
        // same-generation rows published now would be deleted by the
        // teardown fence. The scope-dirty mark written atomically with
        // the record schedules the rebuild once the marker clears.
        const pendingTeardown = await client.query<{ record_identity_pending_teardown: string | null }>(
          "SELECT record_identity_pending_teardown FROM connector_instances WHERE connector_instance_id = $1",
          [connectorInstanceId]
        );
        if (pendingTeardown.rows[0]?.record_identity_pending_teardown != null) {
          return;
        }
        if (computedLexical) {
          await lexicalModule.applyLexicalFieldsWithClient(client, {
            computed: computedLexical,
            connectorId,
            connectorInstanceId,
            recordKey,
            stream,
          });
        }
        if (computedSemantic) {
          await semanticModule.applySemanticEntriesWithClient(client, {
            computed: computedSemantic,
            connectorId,
            connectorInstanceId,
            recordKey,
            stream,
            startupProof,
          });
        }
      },
      { lockConnectorInstanceId: connectorInstanceId }
    );
  }

  assertCurrentStorageGeneration(generation);
  return writeTransaction(() => {
    const current = getOne<CurrentRecordRow>(referenceQueries.recordsIngestGetCurrentRecordState, [
      connectorInstanceId,
      stream,
      recordKey,
    ]);
    if (!isRecordStillCurrent(current, expectedVersion, op)) {
      return;
    }
    if (op === "delete") {
      lexicalModule.applyLexicalDeleteSync({ connectorInstanceId, recordKey, stream });
      semanticModule.applySemanticDeleteSync({ connectorId, connectorInstanceId, recordKey, stream });
      return;
    }
    // Defer projection publish while a teardown marker is pending (see
    // the Postgres branch); the atomic dirty mark schedules the rebuild.
    const pendingTeardown = getDb().prepare(
      "SELECT record_identity_pending_teardown FROM connector_instances WHERE connector_instance_id = ?"
    ).get(connectorInstanceId) as { record_identity_pending_teardown: string | null } | undefined;
    if (pendingTeardown?.record_identity_pending_teardown != null) {
      return;
    }
    if (computedLexical) {
      lexicalModule.applyLexicalFieldsSync({
        computed: computedLexical,
        connectorId,
        connectorInstanceId,
        recordKey,
        stream,
      });
    }
    if (computedSemantic) {
      semanticModule.applySemanticEntriesSync({
        computed: computedSemantic,
        connectorId,
        connectorInstanceId,
        recordKey,
        stream,
      });
    }
  });
}

/**
 * Apply field projection to a record's data object
 */
function projectFields(data: RecordData, fields: string[] | undefined): RecordData {
  if (!fields) {
    return data;
  }
  const result: RecordData = {};
  for (const f of fields) {
    if (f in data) {
      result[f] = data[f];
    }
  }
  return result;
}

// Canonical graded-count vocabulary. Spec:
//   openspec/changes/canonicalize-public-read-contract design.md ("Counts")
//   reference-contract `CountKindSchema`
const SUPPORTED_COUNT_KINDS = new Set(["none", "estimated", "exact"]);

// Canonical bounded-window opt-in vocabulary. `meta.window` is opt-in via the
// `window` query parameter, mirroring the `count` opt-in discipline: absence,
// empty, or `none` omits `meta.window`; `exact` requests the bounded aggregate
// over the filtered, grant-scoped corpus. Any other value is a typed
// invalid-query error. Spec:
//   openspec/changes/complete-explorer-slvp-ideal/specs/
//   reference-implementation-architecture/spec.md
//   (#"The record-list read MAY expose bounded window aggregate metadata")
const SUPPORTED_WINDOW_KINDS = new Set(["none", "exact"]);

/**
 * Re-export the canonical alias contract helpers so existing imports from
 * `./records.js` continue to work. The single source of truth is
 * `./connection-id-request.js`, which records.js, postgres-records.js, and
 * future read-path runtime share without duplication.
 */
export { CONNECTION_ALIAS_DEPRECATED_WARNING_CODE, resolveRequestConnectionId } from "./connection-id-request.ts";
export const validateConnectionAlias = validateConnectionAliasShared;
const SUPPORTED_AGGREGATE_METRICS = new Set(["count", "sum", "min", "max", "count_distinct"]);
const MAX_AGGREGATE_GROUP_LIMIT = 100;
const DEFAULT_AGGREGATE_GROUP_LIMIT = 10;
// Calendar `date_trunc` granularity set for `group_by_time` (weeks start
// Monday). See openspec/changes/add-aggregate-time-buckets-and-distinct.
const SUPPORTED_AGGREGATE_GRANULARITIES = new Set(["minute", "hour", "day", "week", "month", "quarter", "year"]);

function getFieldSchema(manifestStream: ManifestStream | null | undefined, field: string): JsonSchema | null {
  return manifestStream?.schema?.properties?.[field] || null;
}

/**
 * JSON Schema allows `type` to be either a string (`"string"`) or an array
 * (`["string", "null"]`). For cursor-field parity checks and filter
 * validation/coercion we care about the underlying non-null type(s).
 * Returns a Set of type names with `"null"` stripped out. An empty set means
 * "type not declared". A size-1 set represents a cleanly-typed scalar
 * (possibly nullable); callers that need a single type should bail otherwise.
 */
function nonNullSchemaTypes(schema: JsonSchema | null | undefined): Set<string> {
  const raw = schema?.type;
  if (raw === null) {
    return new Set();
  }
  const list = Array.isArray(raw) ? raw : [raw];
  return new Set(list.filter((t): t is string => typeof t === "string" && t !== "null"));
}

const AGGREGATE_SCALAR_SCHEMA_TYPES = new Set(["boolean", "integer", "number", "string"]);

function isScalarAggregateSchema(fieldSchema: JsonSchema | null | undefined): boolean {
  const types = nonNullSchemaTypes(fieldSchema);
  if (types.size !== 1) {
    return false;
  }
  const [only] = types;
  return only !== undefined && AGGREGATE_SCALAR_SCHEMA_TYPES.has(only);
}

function isNumericAggregateSchema(fieldSchema: JsonSchema | null | undefined): boolean {
  const types = nonNullSchemaTypes(fieldSchema);
  return types.size === 1 && (types.has("integer") || types.has("number"));
}

function isMinMaxAggregateSchema(fieldSchema: JsonSchema | null | undefined): boolean {
  const types = nonNullSchemaTypes(fieldSchema);
  if (types.size !== 1) {
    return false;
  }
  if (types.has("integer") || types.has("number")) {
    return true;
  }
  return types.has("string") && (fieldSchema?.format === "date" || fieldSchema?.format === "date-time");
}

function parseNumberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseDateValue(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function coerceComparableValue(
  value: unknown,
  fieldSchema: JsonSchema | null | undefined,
  { strict = false }: { strict?: boolean } = {}
): number | string | null {
  if (value === null) {
    return null;
  }

  // Branch on the non-null component of the declared type so that nullable
  // scalar schemas (`["integer", "null"]` etc.) coerce the same way as their
  // bare counterparts. An ambiguous `type` (e.g. `["string","integer"]`)
  // falls through to string coercion — that matches pre-nullable behavior
  // for any schema we wouldn't have accepted as range-queryable anyway.
  const types = nonNullSchemaTypes(fieldSchema);
  const only = types.size === 1 ? [...types][0] : null;

  if (only === "integer") {
    return coerceStrictOrNull(parseIntegerValue(value), strict, `Invalid integer value for '${String(value)}'`);
  }

  if (only === "number") {
    return coerceStrictOrNull(parseNumberValue(value), strict, `Invalid number value for '${String(value)}'`);
  }

  if (only === "string" && (fieldSchema?.format === "date" || fieldSchema?.format === "date-time")) {
    return coerceStrictOrNull(parseInstantValue(value), strict, `Invalid date value for '${String(value)}'`);
  }

  return String(value);
}

// Return a parsed scalar, or in strict mode raise `invalid_query` when parsing
// failed (parsed == null). Non-strict callers get null and route the value to
// their own fallback.
function coerceStrictOrNull<T>(parsed: T | null, strict: boolean, message: string): T | null {
  if (parsed === null && strict) {
    throw invalidQueryError(message);
  }
  return parsed;
}

// --- group_by_time calendar bucketing --------------------------------------
//
// The in-process aggregate floor computes time buckets with calendar
// `date_trunc` semantics (weeks start Monday) in the effective IANA zone,
// using `Intl.DateTimeFormat` so day/week/month/quarter/year boundaries
// respect the zone and DST without a SQL round trip. Bucket keys are ISO
// strings: a date (`YYYY-MM-DD`) for day/week/month/quarter/year, and a
// minute/hour timestamp with seconds and the bucket's UTC offset
// (`YYYY-MM-DDTHH:MM:00-05:00`) for the sub-day units. The offset keeps the
// repeated wall-clock hour of a DST fall-back in two distinct buckets (the same
// disambiguation as Elasticsearch `key_as_string` and Postgres `timestamptz`).
// See openspec/changes/add-aggregate-time-buckets-and-distinct.

export function resolveAggregateTimeZone(rawZone: unknown): string {
  if (!rawZone) {
    return "UTC";
  }
  if (typeof rawZone !== "string") {
    throw invalidQueryError(`Unknown time_zone: '${String(rawZone)}'`);
  }
  // Intl.DateTimeFormat throws RangeError for unknown IANA zones; resolvedOptions()
  // consumes the instance so it is not flagged as unused.
  let resolvedZone: string | undefined;
  try {
    resolvedZone = new Intl.DateTimeFormat("en-US", { timeZone: rawZone }).resolvedOptions().timeZone;
  } catch {
    // RangeError from Intl — fall through to domain error below.
  }
  if (!resolvedZone) {
    throw invalidQueryError(`Unknown time_zone: '${rawZone}'`);
  }
  return rawZone;
}

// Decompose an absolute instant into wall-clock parts for the given IANA zone.
function zonedParts(
  epochMs: number,
  timeZone: string
): {
  day: number;
  hour: number;
  minute: number;
  month: number;
  second: number;
  year: number;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
    minute: "2-digit",
    month: "2-digit",
    second: "2-digit",
    timeZone,
    year: "numeric",
  });
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const p of fmt.formatToParts(new Date(epochMs))) {
    if (p.type !== "literal") {
      parts[p.type] = p.value;
    }
  }
  // `Intl` emits hour "24" at midnight in some engines; normalize to 0.
  const hour = parts.hour === "24" ? 0 : Number(parts.hour);
  return {
    day: Number(parts.day),
    hour,
    minute: Number(parts.minute),
    month: Number(parts.month),
    second: Number(parts.second),
    year: Number(parts.year),
  };
}

// ISO day-of-week (1 = Monday .. 7 = Sunday) for a Y/M/D in proleptic
// Gregorian terms. Used to snap weeks to a Monday start.
function isoDayOfWeek(year: number, month: number, day: number): number {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0=Sun
  return dow === 0 ? 7 : dow;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

// UTC offset (`+HH:MM` / `-HH:MM`) of `timeZone` at the instant `epochMs`,
// derived from the zone's wall-clock parts so it needs no extra Intl surface.
function zonedOffsetSuffix(epochMs: number, timeZone: string, parts = zonedParts(epochMs, timeZone)): string {
  const { year, month, day, hour, minute, second } = parts;
  const wallAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsetMinutes = Math.round((wallAsUtcMs - Math.floor(epochMs / 1000) * 1000) / 60_000);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/**
 * Calendar-truncate the instant `value` to the start of its `granularity`
 * bucket in `timeZone`, returning a stable ISO key string. Returns `null`
 * when the value is null or unparseable so the caller can route it to the
 * single null bucket.
 */
export function bucketStartForGranularity(value: unknown, granularity: string, timeZone: string): string | null {
  const epochMs = parseDateValue(value);
  if (epochMs === null) {
    return null;
  }
  const local = zonedParts(epochMs, timeZone);
  const { year, month, day, hour, minute, second } = local;
  const offsetSuffix = () => zonedOffsetSuffix(epochMs, timeZone, local);

  switch (granularity) {
    case "minute":
      return `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:00${offsetSuffix()}`;
    case "hour": {
      const suffix = offsetSuffix();
      const wholeSecond = Math.floor(epochMs / 1000);
      let start = wholeSecond - minute * 60 - second;
      if (zonedOffsetSuffix(start * 1000, timeZone) !== suffix) {
        // A partial-hour transition can make HH:00 with this offset imaginary.
        // Find where this offset actually starts between HH:00 and the record.
        let end = wholeSecond;
        while (end - start > 1) {
          const middle = start + Math.floor((end - start) / 2);
          if (zonedOffsetSuffix(middle * 1000, timeZone) === suffix) end = middle;
          else start = middle;
        }
        const boundary = zonedParts(end * 1000, timeZone);
        return `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(boundary.minute)}:${pad2(boundary.second)}${suffix}`;
      }
      return `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:00:00${suffix}`;
    }
    case "day":
      return `${year}-${pad2(month)}-${pad2(day)}`;
    case "week": {
      // Snap back to Monday in the zone's wall-clock calendar.
      const offset = isoDayOfWeek(year, month, day) - 1;
      const monday = new Date(Date.UTC(year, month - 1, day - offset));
      return `${monday.getUTCFullYear()}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())}`;
    }
    case "month":
      return `${year}-${pad2(month)}-01`;
    case "quarter": {
      const quarterStartMonth = month - ((month - 1) % 3);
      return `${year}-${pad2(quarterStartMonth)}-01`;
    }
    case "year":
      return `${year}-01-01`;
    default:
      return null;
  }
}

/**
 * Compare two values under the semantics of a declared field schema, used by
 * the in-memory fallback sort/seek path. Mirrors the old JS comparator: numeric
 * compare for integer/number (and date-coerced), `localeCompare` for strings,
 * with null values sorted after present values (the seek builder handles the
 * missing-bucket toggle separately).
 */
function compareComparableValues(left: unknown, right: unknown, fieldSchema: JsonSchema | null): number {
  const l = coerceComparableValue(left, fieldSchema);
  const r = coerceComparableValue(right, fieldSchema);
  if (typeof l === "number" && typeof r === "number") {
    return l - r;
  }
  return String(l ?? "").localeCompare(String(r ?? ""));
}

/**
 * (cursor_value, primary_key) → (cursor_value, primary_key) comparison with
 * the manifest-declared schema types. `order === 'ASC'` produces ascending
 * order, `'DESC'` descending. Missing cursor values (null/'') bucket last in
 * both directions (Core §8 "Stable sort") — matches the SQL path's
 * missing-flag ASC key.
 */
function compareLogicalPositions(
  left: LogicalPosition | null | undefined,
  right: LogicalPosition | null | undefined,
  manifestStream: ManifestStream | null | undefined,
  order: PageOrder
): number {
  const direction = order === "ASC" ? 1 : -1;

  const cursorCmp = compareCursorField(left, right, manifestStream, direction);
  if (cursorCmp !== 0) {
    return cursorCmp;
  }

  const primaryKeyFields = normalizePrimaryKey(manifestStream?.primary_key);
  for (let i = 0; i < primaryKeyFields.length; i += 1) {
    const field = primaryKeyFields[i];
    if (!field) {
      continue;
    }
    const fieldSchema = getFieldSchema(manifestStream, field);
    const cmp = compareComparableValues(left?.primary_key?.[i], right?.primary_key?.[i], fieldSchema);
    if (cmp !== 0) {
      return cmp * direction;
    }
  }
  return 0;
}

// Order two logical positions by the stream's cursor_field alone. Returns a
// direction-applied comparison, or 0 to defer to the primary-key tiebreak
// (no cursor_field declared, or both values equal/present-and-equal). A missing
// cursor value sorts after a present one in both directions.
// A cursor value counts as "missing" when null/undefined or the empty string,
// matching the SQL missing-value bucket.
function isMissingCursorValue(value: unknown): boolean {
  return value === null || value === "";
}

function compareCursorField(
  left: LogicalPosition | null | undefined,
  right: LogicalPosition | null | undefined,
  manifestStream: ManifestStream | null | undefined,
  direction: number
): number {
  const cursorField = manifestStream?.cursor_field || null;
  if (!cursorField) {
    return 0;
  }

  const leftMissing = isMissingCursorValue(left?.cursor_value);
  const rightMissing = isMissingCursorValue(right?.cursor_value);
  if (leftMissing !== rightMissing) {
    return leftMissing ? 1 : -1;
  }
  if (!(leftMissing || rightMissing)) {
    const fieldSchema = getFieldSchema(manifestStream, cursorField);
    const cmp = compareComparableValues(left?.cursor_value, right?.cursor_value, fieldSchema);
    if (cmp !== 0) {
      return cmp * direction;
    }
  }
  return 0;
}

function buildRecordSortPosition(
  rawData: RecordData | null | undefined,
  recordKey: string,
  manifestStream: ManifestStream | null | undefined
): Required<LogicalPosition> {
  const primaryKeyFields = normalizePrimaryKey(manifestStream?.primary_key);
  const decodedKey = decodeKey(recordKey);
  const decodedKeyParts = Array.isArray(decodedKey) ? decodedKey : [decodedKey];
  const primaryKey = primaryKeyFields.map((field, index) => {
    if (rawData?.[field] !== undefined) {
      return rawData[field];
    }
    const fallback = decodedKeyParts[index] ?? null;
    return fallback !== null && isNumericFieldSchema(getFieldSchema(manifestStream, field))
      ? Number(fallback)
      : fallback;
  });

  return {
    cursor_value: manifestStream?.cursor_field ? (rawData?.[manifestStream.cursor_field] ?? null) : null,
    primary_key: primaryKey,
  };
}

function parsePageOrder(rawOrder: unknown): PageOrder {
  if (isNullish(rawOrder) || rawOrder === "") {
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
 * and the legacy `order` parameter.
 *
 * Canonical `sort` wins: `sort=-emitted_at` is DESC, `sort=emitted_at` is
 * ASC. Legacy `order` is honored only when `sort` is absent. If both are
 * sent and disagree, we reject with `invalid_sort` rather than silently
 * picking one — this is the strict-validation discipline the contract
 * requires for sort behavior.
 */
function resolveListOrder(rawOrder: unknown, resolvedSort: { direction: PageOrder } | null | undefined): PageOrder {
  if (resolvedSort) {
    if (!isNullish(rawOrder) && rawOrder !== "") {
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

function normalizePaginationCursor(
  cursor: PaginationCursor | null | undefined,
  order: PageOrder
): LogicalPosition | null {
  if (!cursor) {
    return null;
  }
  if (cursor.session !== "records") {
    throw invalidQueryError("Malformed cursor", "invalid_cursor");
  }
  if (!Array.isArray(cursor.primary_key)) {
    throw invalidQueryError("Malformed cursor", "invalid_cursor");
  }
  if (cursor.order !== order) {
    throw invalidQueryError("Cursor order does not match request order", "invalid_cursor");
  }
  return {
    cursor_value: cursor.cursor_value ?? null,
    primary_key: cursor.primary_key,
  };
}

function validateTopLevelQueryParams(
  requestParams: RequestParams,
  manifestStream: ManifestStream | null = null
): { direction: PageOrder; field: string } | null {
  validateReadQueryKeys("records", requestParams);
  validateConnectionAlias(requestParams);
  validateCountKind(requestParams.count);
  validateWindowKind(requestParams.window);
  return validateCanonicalSort(requestParams.sort, manifestStream);
}

/**
 * Validate the requested count grade against the canonical
 * `none|estimated|exact` vocabulary. Absent / empty values pass through;
 * the server applies `none` as the default. Spec:
 *   openspec/changes/canonicalize-public-read-contract/specs/
 *   reference-implementation-architecture/spec.md (#"Counts are opt-in
 *   and cost-graded").
 */
function validateCountKind(value: unknown): void {
  if (isNullish(value) || value === "") {
    return;
  }
  if (typeof value !== "string" || !SUPPORTED_COUNT_KINDS.has(value)) {
    throw invalidQueryError(`count must be one of: ${[...SUPPORTED_COUNT_KINDS].join(", ")}`);
  }
}

/**
 * Validate the requested `window` grade against the canonical
 * `none|exact` vocabulary. Absent / empty / `none` values pass through; the
 * server omits `meta.window` for those. `exact` requests the bounded
 * aggregate. Any other value is a typed invalid-query error, mirroring the
 * strict-validation discipline used for `count`. Spec:
 *   openspec/changes/complete-explorer-slvp-ideal/specs/
 *   reference-implementation-architecture/spec.md
 *   (#"The record-list read MAY expose bounded window aggregate metadata").
 */
function validateWindowKind(value: unknown): void {
  if (isNullish(value) || value === "") {
    return;
  }
  if (typeof value !== "string" || !SUPPORTED_WINDOW_KINDS.has(value)) {
    throw invalidQueryError(`window must be one of: ${[...SUPPORTED_WINDOW_KINDS].join(", ")}`);
  }
}

function rejectListOnlyParamsForChangesFeed(requestParams: RequestParams): void {
  const unsupported: string[] = [];
  for (const key of ["sort", "count", "order", "window"]) {
    if (!isNullish(requestParams[key]) && requestParams[key] !== "") {
      unsupported.push(key);
    }
  }
  if (!unsupported.length) {
    return;
  }
  throw invalidQueryError(
    `${unsupported.join(", ")} ${unsupported.length === 1 ? "is" : "are"} not supported with changes_since`,
    "invalid_request"
  );
}

/**
 * Validate the canonical `sort` parameter against the manifest stream's
 * declared cursor field, and return the resolved direction the runtime
 * will apply.
 *
 * The wire vocabulary is sign-prefix CSV (`sort=-emitted_at`). Today the
 * reference runtime supports ordering by the stream's declared cursor
 * field only, so any other field is rejected with a typed `invalid_sort`
 * error. The sign prefix MUST control direction: `sort=field` is asc,
 * `sort=-field` is desc — silently ignoring the sign would amount to
 * accepting `sort` as a no-op, which the canonical contract forbids.
 *
 * Returns `null` when no `sort` is supplied, or
 *   `{ field: <cursor_field>, direction: 'ASC' | 'DESC' }`
 * when a single-field sort matches the advertised cursor field. Multi-key
 * sort (`sort=-emitted_at,name`) is not yet implemented; if a caller
 * supplies more than one entry that all happen to be the same advertised
 * field, we still resolve to its direction. Anything else is rejected.
 *
 * Conformance: every advertised sort field MUST be enforced by the
 * runtime. The reference runtime advertises only the cursor field as
 * sortable via `/v1/schema` (see operations/rs-schema-get); this helper
 * rejects all other fields rather than silently no-oping.
 *
 * Spec: openspec/changes/canonicalize-public-read-contract design.md
 *       (#"Sort").
 */
function validateCanonicalSort(
  value: unknown,
  manifestStream: ManifestStream | null | undefined
): { direction: PageOrder; field: string } | null {
  if (isNullish(value) || value === "") {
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
  const cursorField = manifestStream?.cursor_field || null;
  const sortableFields = cursorField ? new Set([cursorField]) : new Set<string>();
  let resolved: { direction: PageOrder; field: string } | null = null;
  for (const entry of entries) {
    const parsed = resolveSortEntry(entry, sortableFields);
    if (resolved && resolved.direction !== parsed.direction) {
      throw sortValidationError(`Conflicting sort directions for field '${parsed.field}'`);
    }
    resolved = parsed;
  }
  return resolved;
}

// Build an `invalid_sort` query error tagged with `param = 'sort'`.
function sortValidationError(message: string): Error & { code: string; param: string } {
  return Object.assign(invalidQueryError(message, "invalid_sort"), { param: "sort" });
}

// Parse one canonical-sort entry (`field` or `-field`) into {field, direction},
// enforcing that the field is advertised as sortable. Throws a tagged
// `invalid_sort` error otherwise.
function resolveSortEntry(entry: string, sortableFields: Set<string>): { direction: PageOrder; field: string } {
  const direction = entry.startsWith("-") ? "DESC" : "ASC";
  const field = direction === "DESC" ? entry.slice(1) : entry;
  if (!field) {
    throw sortValidationError("Empty sort field");
  }
  if (sortableFields.size === 0 || !sortableFields.has(field)) {
    throw sortValidationError(
      `Sort field '${field}' is not advertised as sortable; check /v1/schema for the canonical sort vocabulary.`
    );
  }
  return { direction, field };
}

function validateTopLevelAggregateParams(requestParams: RequestParams): void {
  validateReadQueryKeys("aggregate", requestParams);
  validateConnectionAlias(requestParams);
}

function normalizeAggregateMetric(value: unknown): string {
  const metric = String(value || "").trim();
  if (!SUPPORTED_AGGREGATE_METRICS.has(metric)) {
    throw invalidQueryError("metric must be one of count, sum, min, max, count_distinct");
  }
  return metric;
}

function normalizeAggregateLimit(value: unknown, grouped: boolean): number | null {
  if (!grouped) {
    if (!isNullish(value)) {
      throw invalidQueryError("limit is only supported with group_by or group_by_time");
    }
    return null;
  }
  if (isNullish(value) || value === "") {
    return DEFAULT_AGGREGATE_GROUP_LIMIT;
  }
  if (Array.isArray(value) || (typeof value === "object" && value !== null)) {
    throw invalidQueryError("limit must be an integer");
  }
  const limit = Number.parseInt(String(value), 10);
  if (
    !Number.isInteger(limit) ||
    String(limit) !== String(value).trim() ||
    limit < 1 ||
    limit > MAX_AGGREGATE_GROUP_LIMIT
  ) {
    throw invalidQueryError(`limit must be an integer between 1 and ${MAX_AGGREGATE_GROUP_LIMIT}`);
  }
  return limit;
}

function getDeclaredAggregateFields(manifestStream: ManifestStream | null | undefined, kind: string): string[] {
  const fields = manifestStream?.query?.aggregations?.[kind];
  return Array.isArray(fields) ? fields : [];
}

function requireDeclaredAggregate(
  manifestStream: ManifestStream | null | undefined,
  kind: string,
  field: string
): void {
  if (!getDeclaredAggregateFields(manifestStream, kind).includes(field)) {
    throw invalidQueryError(`Aggregation ${kind} is not declared for '${field}'`);
  }
}

function requireAggregateFieldGranted(streamGrant: StreamGrant, field: string): void {
  if (streamGrant.fields && !streamGrant.fields.includes(field)) {
    throw invalidQueryError(`Aggregation field '${field}' not in grant`, "field_not_granted");
  }
}

function validateAggregateMetricField({
  field,
  grouped,
  manifestStream,
  metric,
  streamGrant,
}: {
  field: string | null;
  grouped: boolean;
  manifestStream: ManifestStream | null | undefined;
  metric: string;
  streamGrant: StreamGrant;
}): void {
  if (metric === "count") {
    validateCountAggregateField(field, manifestStream);
    return;
  }
  if (metric === "count_distinct") {
    validateDistinctAggregateField(field, grouped, manifestStream, streamGrant);
    return;
  }
  if (grouped) {
    throw invalidQueryError(
      `${metric} does not support grouping; group_by and group_by_time are only valid with metric=count`
    );
  }
  if (!field) {
    throw invalidQueryError(`field is required for ${metric}`);
  }
  const fieldSchema = getFieldSchema(manifestStream, field);
  if (!fieldSchema) {
    throw invalidQueryError(`Unknown field: ${field}`, "unknown_field");
  }
  requireAggregateFieldGranted(streamGrant, field);
  requireDeclaredAggregate(manifestStream, metric, field);
  if (metric === "sum" && !isNumericAggregateSchema(fieldSchema)) {
    throw invalidQueryError(`Aggregation sum requires a numeric field; '${field}' is not numeric`);
  }
  if ((metric === "min" || metric === "max") && !isMinMaxAggregateSchema(fieldSchema)) {
    throw invalidQueryError(
      `Aggregation ${metric} requires a numeric, date, or date-time field; '${field}' is not supported`
    );
  }
}

function validateCountAggregateField(field: string | null, manifestStream: ManifestStream | null | undefined): void {
  if (field) {
    throw invalidQueryError("field is not supported for count");
  }
  if (manifestStream?.query?.aggregations?.count !== true) {
    throw invalidQueryError(`Count aggregation is not declared for stream '${manifestStream?.name || ""}'`);
  }
}

function validateDistinctAggregateField(
  field: string | null,
  grouped: boolean,
  manifestStream: ManifestStream | null | undefined,
  streamGrant: StreamGrant
): void {
  if (grouped) {
    throw invalidQueryError("count_distinct does not support grouping; omit group_by and group_by_time");
  }
  if (!field) {
    throw invalidQueryError("field is required for count_distinct");
  }
  const fieldSchema = getFieldSchema(manifestStream, field);
  if (!fieldSchema) {
    throw invalidQueryError(`Unknown field: ${field}`, "unknown_field");
  }
  requireAggregateFieldGranted(streamGrant, field);
  requireDeclaredAggregate(manifestStream, "count_distinct", field);
  if (!isScalarAggregateSchema(fieldSchema)) {
    throw invalidQueryError(`count_distinct requires a scalar field; '${field}' is not scalar`);
  }
}

function validateAggregateGrouping(
  metric: string,
  groupBy: string | null,
  groupByTime: string | null,
  manifestStream: ManifestStream | null | undefined,
  streamGrant: StreamGrant
): void {
  if (groupBy) {
    const schema = getFieldSchema(manifestStream, groupBy);
    if (!schema) {
      throw invalidQueryError(`Unknown field: ${groupBy}`, "unknown_field");
    }
    requireAggregateFieldGranted(streamGrant, groupBy);
    requireDeclaredAggregate(manifestStream, "group_by", groupBy);
    if (!isScalarAggregateSchema(schema)) {
      throw invalidQueryError(`Grouped counts require a scalar field; '${groupBy}' is not scalar`);
    }
  }
  if (!groupByTime) {
    return;
  }
  if (metric !== "count") {
    throw invalidQueryError("group_by_time is only valid with metric=count");
  }
  const schema = getFieldSchema(manifestStream, groupByTime);
  if (!schema) {
    throw invalidQueryError(`Unknown field: ${groupByTime}`, "unknown_field");
  }
  requireAggregateFieldGranted(streamGrant, groupByTime);
  requireDeclaredAggregate(manifestStream, "group_by_time", groupByTime);
  if (!isMinMaxAggregateSchema(schema) || nonNullSchemaTypes(schema).has("string") === false) {
    throw invalidQueryError(`group_by_time requires a date or date-time field; '${groupByTime}' is not supported`);
  }
}

function resolveAggregateTimeGrouping(
  groupByTime: string | null,
  granularityRaw: string | null,
  timeZoneRaw: string | null
): { granularity: string | null; timeZone: string | null } {
  if (!groupByTime) {
    if (granularityRaw) {
      throw invalidQueryError("granularity is only supported with group_by_time");
    }
    if (timeZoneRaw) {
      throw invalidQueryError("time_zone is only supported with group_by_time");
    }
    return { granularity: null, timeZone: null };
  }
  if (!granularityRaw) {
    throw invalidQueryError("granularity is required when group_by_time is present");
  }
  if (!SUPPORTED_AGGREGATE_GRANULARITIES.has(granularityRaw)) {
    throw invalidQueryError(`granularity must be one of ${[...SUPPORTED_AGGREGATE_GRANULARITIES].join(", ")}`);
  }
  return { granularity: granularityRaw, timeZone: resolveAggregateTimeZone(timeZoneRaw) };
}

// Like the other read parameters, an optional aggregate dimension is absent
// when null, undefined or "". Any other value must be a nonblank string:
// String() would read a repeated parameter such as ["day"] as "day".
function parseOptionalAggregateDimension(value: unknown, name: string): string | null {
  if (isNullish(value) || value === "") {
    return null;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw invalidQueryError(`${name} must be a nonblank string`);
  }
  return value.trim();
}

function normalizeAggregateRequest(
  requestParams: RequestParams,
  streamGrant: StreamGrant,
  manifestStream: ManifestStream | null | undefined
) {
  validateTopLevelAggregateParams(requestParams);

  const aggregations = manifestStream?.query?.aggregations;
  if (!aggregations || typeof aggregations !== "object" || Array.isArray(aggregations)) {
    throw invalidQueryError(`Aggregations are not declared for stream '${manifestStream?.name || ""}'`);
  }

  const metric = normalizeAggregateMetric(requestParams.metric);
  const field = parseOptionalAggregateDimension(requestParams.field, "field");
  const groupBy = parseOptionalAggregateDimension(requestParams.group_by, "group_by");
  const groupByTime = parseOptionalAggregateDimension(requestParams.group_by_time, "group_by_time");
  const granularityRaw = parseOptionalAggregateDimension(requestParams.granularity, "granularity");
  const timeZoneRaw = parseOptionalAggregateDimension(requestParams.time_zone, "time_zone");

  // Exactly one grouping dimension in v1: group_by XOR group_by_time.
  if (groupBy && groupByTime) {
    throw invalidQueryError("group_by and group_by_time cannot be combined; choose one grouping dimension");
  }
  const grouped = Boolean(groupBy || groupByTime);
  const limit = normalizeAggregateLimit(requestParams.limit, grouped);

  const { granularity, timeZone } = resolveAggregateTimeGrouping(groupByTime, granularityRaw, timeZoneRaw);

  validateAggregateMetricField({ field, grouped, manifestStream, metric, streamGrant });

  validateAggregateGrouping(metric, groupBy, groupByTime, manifestStream, streamGrant);

  return { field, granularity, groupBy, groupByTime, limit, metric, timeZone };
}

function jsonExtractExpr(field: string): string {
  return sqliteTopLevelJsonExpr(field);
}

function sqliteTopLevelJsonExpr(field: string): string {
  assertNonEmptyJsonField(field, "json_extract");
  return sqliteRecordJsonTextExpression(field);
}

/** A grant bound as its instant key; a `since` rounds up to the next millisecond, an `until` is cut. */
function requireBoundKey(bound: string, rounding: "down" | "up"): bigint {
  const key = parseBoundInstantKeyBigInt(bound, rounding);
  if (key === null) {
    throw Object.assign(new Error("Grant time_constraint is malformed"), { code: "grant_invalid" });
  }
  return key;
}

function appendSqliteGrantTimeConstraint(
  whereParts: string[],
  whereBinds: BindValue[],
  effective: EffectiveReadScope,
  placeholder: (index: number) => string = () => "?",
): void {
  const constraint = effective.timeConstraint;
  if (!constraint) {
    return;
  }

  const timeExpr = sqliteTopLevelJsonExpr(constraint.field);
  const path = jsonPathForTopLevelField(constraint.field).replace(/'/g, "''");
  // Compared as instant keys, read by the shared reader (see `pdpp_instant_key` in db.ts), the way Postgres reads them.
  const instantExpr = `pdpp_instant_key(${timeExpr}, ${constraint.type ? `'${constraint.type}'` : "NULL"})`;
  whereParts.push(`json_type(record_json, '${path}') IN ('text', 'integer', 'real')`);
  whereParts.push(`${instantExpr} IS NOT NULL`);
  if (constraint.since !== undefined) {
    whereParts.push(`${instantExpr} >= ${placeholder(whereBinds.push(requireBoundKey(constraint.since, "up")))}`);
  }
  if (constraint.until !== undefined) {
    whereParts.push(`${instantExpr} < ${placeholder(whereBinds.push(requireBoundKey(constraint.until, "down")))}`);
  }
}

export function appendSqliteGrantVisibilityClauses(
  whereParts: string[],
  whereBinds: BindValue[],
  effective: EffectiveReadScope,
  placeholder: (index: number) => string = () => "?",
): void {
  appendSqliteGrantTimeConstraint(whereParts, whereBinds, effective, placeholder);
  if (effective.resources && effective.resources.length > 0) {
    const placeholders = effective.resources.map((resource) => placeholder(whereBinds.push(resource)));
    whereParts.push(`record_key IN (${placeholders.join(", ")})`);
  }
}

/**
 * SQLite pagination uses numeric scalar order and BINARY (UTF-8 byte) text
 * order. Missing cursor values sort last in both directions. The shared
 * `sqliteRecordOrder` terms also drive its seeks and fan-in comparator.
 *
 * SQL pushdown supports numeric and ISO date/date-time cursor schemas.
 * Other cursor shapes retain the existing in-memory logical comparator.
 * That path uses localeCompare for strings; BINARY and localeCompare are
 * distinct collations, including for ASCII strings.
 */
function classifyCursorFieldSqlSupport(manifestStream: ManifestStream | null | undefined): {
  reason: string | null;
  supported: boolean;
} {
  const field = manifestStream?.cursor_field;
  if (!field) {
    return { reason: null, supported: true };
  }
  const schema = getFieldSchema(manifestStream, field);
  if (!schema) {
    return {
      reason: `cursor_field '${field}' not in schema.properties`,
      supported: false,
    };
  }
  const types = nonNullSchemaTypes(schema);
  const numeric = types.size === 1 && (types.has("integer") || types.has("number"));
  const isoDate =
    types.size === 1 && types.has("string") && (schema.format === "date" || schema.format === "date-time");
  if (numeric || isoDate) {
    return { reason: null, supported: true };
  }
  const typeLabel = JSON.stringify(schema.type);
  return {
    reason:
      `cursor_field '${field}' has schema type ${typeLabel}${schema.format ? ` format '${schema.format}'` : ""}; ` +
      "SQL-layer sort is only supported for numeric or ISO date/date-time cursor_fields " +
      "(nullable variants allowed). Repair the manifest, or let the reference " +
      "fallback handle it in-memory (logged at first use).",
    supported: false,
  };
}

// Streams we've already logged a fallback for, so we don't flood stderr.
const _sqlFallbackLoggedStreams = new Set();
function logSqlFallbackOnce(connectorId: string, stream: string, reason: string): void {
  const key = `${connectorId}::${stream}`;
  if (_sqlFallbackLoggedStreams.has(key)) {
    return;
  }
  _sqlFallbackLoggedStreams.add(key);
  console.warn(`[records] stream ${connectorId}/${stream} using in-memory pagination fallback: ${reason}`);
}

// SQLite list-order invariant. SQL ordering, continuation and fan-in ranking
// all consume these same terms: missing bucket, normalized cursor, full typed
// primary key, then (for changes) encoded identity as a final tie-break.
function sqliteRecordOrder(
  manifestStream: ManifestStream | null | undefined,
  order: PageOrder,
  source: "changes" | "records" = "records"
) {
  const fields = normalizePrimaryKey(manifestStream?.primary_key);
  if (!fields.length) {
    throw new Error("[records] manifest primary_key is required");
  }
  const tupleKey = "CASE WHEN json_valid(record_key) THEN json_type(record_key) = 'array' ELSE 0 END";
  const primaryKeyColumns = fields.map((field, index) => {
    // decodeKey accepts scalar and array envelopes even for a single field.
    const scalarKey = index === 0 ? "record_key" : "NULL";
    let key = `CASE WHEN (${tupleKey}) THEN json_extract(record_key, '$[${index}]') ELSE ${scalarKey} END`;
    if (isNumericFieldSchema(getFieldSchema(manifestStream, field))) {
      key = `CAST(${key} AS NUMERIC)`;
    }
    const path = jsonPathForTopLevelField(field).replace(/'/g, "''");
    // Match buildRecordSortPosition: omitted fields use the envelope key;
    // explicit JSON null remains null. Tombstones always use the key.
    return `CASE WHEN deleted = 1 OR json_type(record_json, '${path}') IS NULL THEN ${key} ELSE ${jsonExtractExpr(field)} END`;
  });
  const terms: Array<{
    sql: string;
    order: PageOrder;
    value: (position: SqlitePosition | null | undefined) => unknown;
  }> = [];
  if (manifestStream?.cursor_field) {
    const cursor = source === "changes" ? "__cv" : jsonExtractExpr(manifestStream.cursor_field);
    const missing = `(${cursor} IS NULL OR ${cursor} = '')`;
    terms.push(
      {
        sql: `CASE WHEN ${missing} THEN 1 ELSE 0 END`,
        order: "ASC",
        value: (position) => (isMissingCursorValue(position?.cursor_value ?? null) ? 1 : 0),
      },
      {
        sql: `CASE WHEN ${missing} THEN NULL ELSE ${cursor} END`,
        order,
        value: (position) => (isMissingCursorValue(position?.cursor_value ?? null) ? null : position?.cursor_value),
      }
    );
  }
  primaryKeyColumns.forEach((column, index) => {
    terms.push({
      sql: source === "changes" ? `__pk_${index}` : column,
      order,
      value: (position) => position?.primary_key?.[index] ?? null,
    });
  });
  if (source === "changes") {
    terms.push({ sql: "record_key", order, value: (position) => position?.record_key ?? null });
  }
  return {
    primaryKeyColumns,
    orderByParts: terms.map((term) => `${term.sql} ${term.order}`),
    compare(left: SqlitePosition | null | undefined, right: SqlitePosition | null | undefined): number {
      for (const term of terms) {
        const cmp = compareSqliteSqlValues(term.value(left), term.value(right));
        if (cmp) {
          return cmp * (term.order === "ASC" ? 1 : -1);
        }
      }
      return 0;
    },
    seek(position: SqlitePosition): { binds: BindValue[]; sql: string } {
      const binds: BindValue[] = [];
      const branches = terms.map((term, index) => {
        const equal = terms.slice(0, index).map((prefix) => {
          binds.push(asSqliteBindValue(prefix.value(position)));
          return `${prefix.sql} IS ?`;
        });
        const value = asSqliteBindValue(term.value(position));
        let later: string;
        if (value === null) {
          later = term.order === "ASC" ? `${term.sql} IS NOT NULL` : "0";
        } else {
          binds.push(value);
          later = term.order === "ASC" ? `${term.sql} > ?` : `(${term.sql} < ? OR ${term.sql} IS NULL)`;
        }
        return `(${[...equal, later].join(" AND ")})`;
      });
      return { binds, sql: `AND (${branches.join(" OR ")})` };
    },
  };
}

/**
 * Streaming, SQL-pushdown variant of `fetchVisibleRecordRows` used by the
 * primary `/v1/streams/:stream/records` handler (not expansion — see
 * `hydrateExpandedRelations`, slated for slice 2 of the memory-pressure
 * change).
 *
 * Contract:
 *   - Access-control filters (time_constraint, resources) are applied in SQL.
 *   - ORDER BY uses the shared SQLite sort terms.
 *   - Cursor-based seek is applied in SQL; no result is materialized for
 *     rows before the cursor.
 *   - Request-side filters (compiledFilters) are kept in JS per the spec;
 *     the streaming loop yields up to `limit + 1` post-filter visible rows,
 *     reading in batches of `sqlBatchSize` from the driver iterator.
 *
 * Returns `{rows, hasMore}` where `rows` is at most `limit` post-filter
 * visible rows in SQL-sort-order, already carrying `rawData` + `sortPosition`
 * to match the shape `queryRecords` expects.
 */

/**
 * In-memory fallback used when a stream's `cursor_field` is not SQL-safe.
 * Loads the visible connector/stream records with access-control pushdown in
 * SQL (WHERE only; no ORDER BY / LIMIT), then sorts and seeks in JS using
 * `compareLogicalPositions`.
 *
 * Trade-offs vs the SQL path:
 *   - Memory: one pass over all visible records for the stream; acceptable for
 *     the reference but not for very large streams. The registration-time
 *     guardrail + manifest repairs are expected to keep this path rare.
 *   - Correctness: exact parity with the old JS comparator, including
 *     `localeCompare` on plain strings, which is what the SQL path bails on.
 */
function fetchVisibleRecordRowsInMemory({
  connectorInstanceId,
  browseText,
  stream,
  effective,
  manifestStream,
  manifestStreams,
  compiledFilters = [],
  cursorPosition,
  limit,
  order,
}: FetchVisibleRecordsArgs): { hasMore: boolean; rows: VisibleRecordRow[]; scanned: number } {
  // Access-control pushdown: keep the same WHERE shape the SQL path uses, just
  // without ORDER BY / LIMIT / cursor-seek.
  const whereParts = ["connector_instance_id = ?", "stream = ?", "deleted = 0"];
  const whereBinds = [connectorInstanceId, stream];
  appendSqliteGrantVisibilityClauses(whereParts, whereBinds, effective);

  if (browseText) appendSqliteBrowsePredicate(whereParts, whereBinds, manifestStream, manifestStreams);

  const sql = `
    SELECT record_key, record_json, emitted_at
    FROM records
    WHERE ${whereParts.join(" AND ")}
  `;

  // REVIEWED-DYNAMIC: in-memory fallback for streams whose cursor_field is
  // not SQL-safe; WHERE clause varies with grant time_range / resources;
  // intentionally no LIMIT — JS sort/seek needs the full visible set.
  const visible: VisibleRecordRow[] = [];
  for (const row of iterateDynamicSqlAcknowledged<StoredRecordRow>(sql, whereBinds)) {
    const rawData = parseStoredRecordData(row.record_json);
    if (compiledFilters.length && !passesRequestFilters(rawData, compiledFilters)) {
      continue;
    }
    visible.push({
      emitted_at: row.emitted_at,
      rawData,
      record_key: row.record_key,
      sortPosition: buildRecordSortPosition(rawData, row.record_key, manifestStream),
    });
  }

  visible.sort((left, right) => compareLogicalPositions(left.sortPosition, right.sortPosition, manifestStream, order));

  const afterCursor = cursorPosition
    ? visible.filter((row) => compareLogicalPositions(row.sortPosition, cursorPosition, manifestStream, order) > 0)
    : visible;

  const hasMore = afterCursor.length > limit;
  const rows = hasMore ? afterCursor.slice(0, limit) : afterCursor;
  return { hasMore, rows, scanned: visible.length };
}

interface PaginatedSqlParts {
  orderByParts: string[];
  seekBinds: BindValue[];
  seekSql: string;
  selectParts: string[];
  whereBinds: BindValue[];
  whereParts: string[];
}

function buildPaginatedSqlParts(
  connectorInstanceId: string,
  stream: string,
  manifestStream: ManifestStream | null | undefined,
  effective: EffectiveReadScope,
  cursorPosition: Required<LogicalPosition> | null,
  order: PageOrder
): PaginatedSqlParts {
  const ordering = sqliteRecordOrder(manifestStream, order);
  const selectParts = ["record_key", "record_json", "emitted_at"];

  const { whereBinds, whereParts } = sqliteRecordPageScope(connectorInstanceId, stream, effective);

  let seekSql = "";
  const seekBinds: BindValue[] = [];
  if (cursorPosition) {
    const seek = ordering.seek(cursorPosition);
    seekSql = seek.sql;
    seekBinds.push(...seek.binds);
  }

  return { orderByParts: ordering.orderByParts, seekBinds, seekSql, selectParts, whereBinds, whereParts };
}

function sqliteRecordPageScope(connectorInstanceId: string, stream: string, effective: EffectiveReadScope) {
  const whereParts = ["connector_instance_id = ?", "stream = ?", "deleted = 0"];
  const whereBinds: BindValue[] = [connectorInstanceId, stream];
  appendSqliteGrantVisibilityClauses(whereParts, whereBinds, effective);
  return { whereBinds, whereParts };
}

/**
 * One read of the page statement: what it selects, how it orders and seeks, and how a stored row becomes a page row.
 * An ordinary page is one pass. Placement order is two: the dated rows, then the undated ones, so each keyset uses its
 * own index; the undated group always comes last.
 */
interface SqlitePagePass {
  orderByParts: string[];
  rowOf(row: StoredRecordRow & { has_event_time?: number; placement_at?: string | null }, rawData: RecordData): VisibleRecordRow;
  seekBinds: BindValue[];
  seekSql: string;
  selectParts: string[];
}

function placementPasses(cursorPosition: Required<LogicalPosition> | null, order: PageOrder): SqlitePagePass[] {
  const expression = placementSqlFor("placed");
  const cmp = order === "ASC" ? ">" : "<";
  const key = cursorPosition?.primary_key[0];
  const at = cursorPosition?.cursor_value;
  const passes: SqlitePagePass[] = [];
  for (const dated of [true, false]) {
    if (dated && cursorPosition && at === null) continue;
    const seek = dated && typeof at === "string" && typeof key === "string"
      ? { clause: `AND (${expression}, record_key) ${cmp} (?, ?)`, binds: [at, key] }
      : !dated && at === null && typeof key === "string"
        ? { clause: `AND record_key ${cmp} ?`, binds: [key] }
        : { clause: "", binds: [] };
    passes.push({
      orderByParts: dated ? [`${expression} ${order}`, `record_key ${order}`] : [`record_key ${order}`],
      rowOf: (row, rawData) => ({
        emitted_at: row.emitted_at,
        placement: recordPlacement(row.placement_at ?? null, Boolean(row.has_event_time)),
        rawData,
        record_key: row.record_key,
        sortPosition: { cursor_value: row.placement_at ?? null, primary_key: [row.record_key] },
      }),
      seekBinds: seek.binds,
      seekSql: `AND ${expression} IS ${dated ? "NOT " : ""}NULL ${seek.clause}`,
      selectParts: ["record_key", "record_json", "emitted_at", `${expression} AS placement_at`, "semantic_time <> '' AS has_event_time"],
    });
  }
  return passes;
}

// Person scope: the connection this read names is chosen by the route before the read runs.
// `mountRsRecordsList` (server/routes/rs-read.ts) resolves the caller's connections from
// `personScopeFromBearer(tokenInfo)`, and only the console's own owner bearer (`isTextBrowse`) reaches the
// placed-time path. test/people-owner-bearer.test.ts lists it as each person on SQLite and PostgreSQL.
function fetchVisibleRecordRowsPaginated(args: FetchVisibleRecordsArgs): { hasMore: boolean; rows: VisibleRecordRow[]; scanned: number } {
  const {
    connectorId, connectorInstanceId, browsePlacement, browseText, stream, effective, manifestStream,
    manifestStreams, compiledFilters = [], cursorPosition, limit, order,
  } = args;
  // Graceful per-stream fallback for manifests whose cursor_field is not
  // compatible with the SQL sort path. Registration-time validation catches
  // this for freshly-registered connectors (see auth.js), but stale DB rows
  // predating the guardrail can still slip through — this keeps assistant-
  // critical browsing working rather than 500-ing. Placement order does not
  // sort by the cursor field, so it never needs the fallback.
  const sqlSupport = classifyCursorFieldSqlSupport(manifestStream);
  if (!(browsePlacement || sqlSupport.supported)) {
    logSqlFallbackOnce(connectorId, stream, sqlSupport.reason ?? "unsupported cursor field");
    return fetchVisibleRecordRowsInMemory({
      browseText: browseText === true,
      compiledFilters,
      connectorId,
      connectorInstanceId,
      cursorPosition,
      effective,
      limit,
      manifestStream,
      manifestStreams,
      order,
      stream,
    });
  }

  const paginated = browsePlacement
    ? undefined
    : buildPaginatedSqlParts(connectorInstanceId, stream, manifestStream, effective, cursorPosition, order);
  const { whereBinds, whereParts } = paginated ?? sqliteRecordPageScope(connectorInstanceId, stream, effective);
  const passes: SqlitePagePass[] = paginated
    ? [{
        orderByParts: paginated.orderByParts,
        rowOf: (row, rawData) => ({
          emitted_at: row.emitted_at,
          rawData,
          record_key: row.record_key,
          sortPosition: buildRecordSortPosition(rawData, row.record_key, manifestStream),
        }),
        seekBinds: paginated.seekBinds,
        seekSql: paginated.seekSql,
        selectParts: paginated.selectParts,
      }]
    : placementPasses(cursorPosition, order);

  if (browseText) appendSqliteBrowsePredicate(whereParts, whereBinds, manifestStream, manifestStreams);

  // --- SQL LIMIT strategy ---
  // Request filters run in JS after SQL, so a fixed SQL window could end
  // before the page fills and report has_more=false while matches remain.
  // With request filters, read without a limit: iterate() streams rows and
  // the loop stops after `limit + 1` matches. SQLite treats LIMIT -1 as none.
  const hasRequestFilters = compiledFilters && compiledFilters.length > 0;

  const collected: VisibleRecordRow[] = [];
  let scanned = 0;

  for (const pass of passes) {
    const sql = `
      SELECT ${pass.selectParts.join(", ")}
      FROM records
      WHERE ${whereParts.join(" AND ")} ${pass.seekSql}
      ORDER BY ${pass.orderByParts.join(", ")}
      LIMIT ?
    `;
    const sqlLimit = hasRequestFilters ? -1 : limit + 1 - collected.length;

    // REVIEWED-DYNAMIC: WHERE clause varies with grant time_range / resources
    // / cursor seek; SQL composed in JS as today; LIMIT N+1 included.
    for (const row of iterateDynamicSqlAcknowledged<StoredRecordRow & { has_event_time?: number; placement_at?: string | null }>(
      sql, [...whereBinds, ...pass.seekBinds, sqlLimit]
    )) {
      scanned += 1;
      const rawData = parseStoredRecordData(row.record_json);
      if (compiledFilters.length && !passesRequestFilters(rawData, compiledFilters)) {
        continue;
      }
      collected.push(pass.rowOf(row, rawData));
      if (collected.length > limit) {
        break;
      }
    }
    if (collected.length > limit) break;
  }

  const hasMore = collected.length > limit;
  const rows = hasMore ? collected.slice(0, limit) : collected;

  return { hasMore, rows, scanned };
}

function buildResponseRecord(
  stream: string,
  row: VisibleRecordRow,
  effective: EffectiveReadScope,
  identity: RecordIdentity | null = null
): ResponseRecord {
  const record: ResponseRecord = {
    data: projectFields(row.rawData, effective.fields ?? undefined),
    emitted_at: row.emitted_at,
    id: row.record_key,
    object: "record",
    ...(row.placement !== undefined && { placement: row.placement }),
    stream,
  };
  decorateRecordWithConnectionIdentity(record, identity);
  return record;
}

/**
 * Attach `connection_id` (canonical) and the deprecated `connector_instance_id`
 * alias to a response record when the runtime knows the binding without
 * guessing. `identity` is `null` (e.g. legacy callers) or
 * `{ connectionId, displayName? }`. Empty/missing values are skipped so we
 * never fabricate identity for pre-binding rows.
 *
 * Spec: openspec/changes/canonicalize-public-read-contract/specs/
 *       reference-implementation-architecture/spec.md
 *       (#"Records, search, and blob items SHALL carry canonical connection identity")
 */
function decorateRecordWithConnectionIdentity(record: ResponseRecord, identity: RecordIdentity | null): void {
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

function hydrateExpandedRelations({
  connectorId,
  connectorInstanceId,
  effectiveParentRows,
  expansions,
  manifest,
  childIdentity: childIdentityOverride = null,
}: {
  childIdentity?: RecordIdentity | null;
  connectorId: string;
  connectorInstanceId: string;
  effectiveParentRows: EffectiveParentRow[];
  expansions: ExpandResult[];
  manifest: { streams?: ManifestStream[] } | null | undefined;
}): void {
  if (!(expansions.length && effectiveParentRows.length)) {
    return;
  }

  for (const expansion of expansions) {
    assertExpansionInstanceAuthorized(expansion.childGrant, connectorInstanceId);
    const childManifestStream = manifest?.streams?.find((entry) => entry.name === expansion.relationship.stream);
    const childRequiredFields = childManifestStream?.schema?.required ?? [];
    const childEffective = buildEffectiveReadScope(expansion.childGrant, {}, childRequiredFields);

    const parentKeys = effectiveParentRows.map((row) => row.record_key);
    const foreignKeyField = expansion.relationship.foreign_key;
    if (typeof foreignKeyField !== "string") {
      throw invalidQueryError(`Expansion '${expansion.name}' has no foreign_key`, "invalid_expand");
    }
    const groupedChildren = fetchExpansionChildrenGroupedByForeignKey({
      cardinality: expansion.relationship.cardinality,
      childEffective,
      childManifestStream,
      childStream: expansion.relationship.stream,
      connectorId,
      connectorInstanceId,
      foreignKeyField,
      limit: expansion.limit,
      parentKeys,
    });

    // Expansion children belong to the same connector_instance_id as the
    // parent, so reuse the resolved record identity (including display_name)
    // rather than constructing a bare `{ connectionId }` shape.
    const childIdentity = childIdentityOverride || { connectionId: connectorInstanceId };
    for (const parentRow of effectiveParentRows) {
      assignExpansionToParentRow(parentRow, expansion, groupedChildren, childEffective, childIdentity);
    }
  }
}

/**
 * Hydrate one expansion onto a single parent row. Reads the parent's matched
 * children out of `groupedChildren`, then writes `expanded[expansion.name]` as
 * either a single record (`has_one`) or a bounded `list` object (`has_many`),
 * projecting each child through the child grant's `childEffective` filter.
 */
function assignExpansionToParentRow(
  parentRow: EffectiveParentRow,
  expansion: ExpandResult,
  groupedChildren: Map<string, VisibleRecordRow[]>,
  childEffective: EffectiveReadScope,
  childIdentity: RecordIdentity
): void {
  const matches = groupedChildren.get(parentRow.record_key) || [];
  if (!parentRow.responseRecord.expanded) {
    parentRow.responseRecord.expanded = {};
  }

  if (expansion.relationship.cardinality === "has_one") {
    const [first] = matches;
    parentRow.responseRecord.expanded[expansion.name] = first
      ? buildResponseRecord(expansion.relationship.stream, first, childEffective, childIdentity)
      : null;
    return;
  }

  parentRow.responseRecord.expanded[expansion.name] = {
    data: matches
      .slice(0, expansion.limit)
      .map((childRow) => buildResponseRecord(expansion.relationship.stream, childRow, childEffective, childIdentity)),
    has_more: matches.length > expansion.limit,
    object: "list",
  };
}

/**
 * Slice-2 replacement for the per-child full-scan. Builds one window-function
 * SQL query that:
 *   - narrows by `foreign_key IN (?, ?, ...)` to the current parent page,
 *   - applies the child grant's access-control filters (time_range, resources)
 *     in SQL,
 *   - assigns ROW_NUMBER() per foreign-key partition ordered by the child's
 *     manifest-declared (cursor_field, primary_key) basis,
 *   - clips the per-partition rank to (has_many: limit + 1) or (has_one: 1).
 *
 * Grant filtering stays in SQL: the child's time_range/resources come from
 * `childEffective` (derived from `expansion.childGrant`) and are pushed into
 * WHERE exactly as the primary path does.
 *
 * Returns a Map<encodedForeignKey, childRow[]> where each childRow carries the
 * `{record_key, rawData, emitted_at, sortPosition}` shape the caller expects
 * for `buildResponseRecord`.
 */
/**
 * In-memory fallback for `fetchExpansionChildrenGroupedByForeignKey`. Used
 * when the child stream's cursor_field is not SQL-safe. Same per-parent cap
 * semantics, but ordering + partitioning happen in JS.
 */
function fetchExpansionChildrenGroupedByForeignKeyInMemory({
  connectorInstanceId,
  childStream,
  childManifestStream,
  childEffective,
  foreignKeyField,
  parentKeys,
  cardinality,
  limit,
}: Omit<ExpansionChildArgs, "connectorId">): Map<string, VisibleRecordRow[]> {
  const result = new Map<string, VisibleRecordRow[]>();
  if (!parentKeys.length) {
    return result;
  }

  const primaryKeyFields = normalizePrimaryKey(childManifestStream?.primary_key);
  if (primaryKeyFields.length === 0) {
    throw new Error("[records] child stream manifest primary_key is required for expansion");
  }

  const whereParts = ["connector_instance_id = ?", "stream = ?", "deleted = 0"];
  const whereBinds = [connectorInstanceId, childStream];
  appendSqliteGrantTimeConstraint(whereParts, whereBinds, childEffective);
  if (childEffective.resources && childEffective.resources.length > 0) {
    const placeholders = childEffective.resources.map(() => "?").join(", ");
    whereParts.push(`record_key IN (${placeholders})`);
    whereBinds.push(...childEffective.resources);
  }
  const fkExpr = jsonExtractExpr(foreignKeyField);
  const parentPlaceholders = parentKeys.map(() => "?").join(", ");
  whereParts.push(`${fkExpr} IN (${parentPlaceholders})`);

  const sql = `
    SELECT record_key, record_json, emitted_at, ${fkExpr} AS __fk
    FROM records
    WHERE ${whereParts.join(" AND ")}
  `;

  // REVIEWED-DYNAMIC: in-memory expansion fallback for child streams whose
  // cursor_field is not SQL-safe; WHERE clause varies with child grant
  // time_constraint / resources and parent foreign-key IN-list; intentionally no
  // LIMIT — JS sort/per-parent slice needs the full visible child set for
  // the parent page.
  const rankBound = cardinality === "has_one" ? 1 : limit + 1;
  const buckets = new Map<string, VisibleRecordRow[]>();
  for (const row of iterateDynamicSqlAcknowledged<StoredRecordRow>(sql, [...whereBinds, ...parentKeys])) {
    const rawData = parseStoredRecordData(row.record_json);
    const relationKey = encodeKey(row.__fk);
    const childRow = {
      emitted_at: row.emitted_at,
      rawData,
      record_key: row.record_key,
      sortPosition: buildRecordSortPosition(rawData, row.record_key, childManifestStream),
    };
    if (!buckets.has(relationKey)) {
      buckets.set(relationKey, []);
    }
    buckets.get(relationKey)?.push(childRow);
  }
  for (const [relationKey, bucket] of buckets) {
    bucket.sort((l, r) => compareLogicalPositions(l.sortPosition, r.sortPosition, childManifestStream, "ASC"));
    result.set(relationKey, bucket.slice(0, rankBound));
  }
  return result;
}

function fetchExpansionChildrenGroupedByForeignKey({
  connectorId,
  connectorInstanceId,
  childStream,
  childManifestStream,
  childEffective,
  foreignKeyField,
  parentKeys,
  cardinality,
  limit,
}: ExpansionChildArgs): Map<string, VisibleRecordRow[]> {
  const result = new Map<string, VisibleRecordRow[]>();
  if (!parentKeys.length) {
    return result;
  }

  // If the child stream's cursor_field isn't SQL-safe, fall back to an
  // in-memory per-foreign-key group so the expansion still hydrates. Rare in
  // practice (expansion streams are typically the narrow, well-typed ones),
  // but keeps the whole read from failing over one badly-declared child.
  const childSqlSupport = classifyCursorFieldSqlSupport(childManifestStream);
  if (!childSqlSupport.supported) {
    logSqlFallbackOnce(connectorId, childStream, `expansion: ${childSqlSupport.reason}`);
    return fetchExpansionChildrenGroupedByForeignKeyInMemory({
      cardinality,
      childEffective,
      childManifestStream,
      childStream,
      connectorInstanceId,
      foreignKeyField,
      limit,
      parentKeys,
    });
  }

  const primaryKeyFields = normalizePrimaryKey(childManifestStream?.primary_key);
  if (primaryKeyFields.length === 0) {
    throw new Error("[records] child stream manifest primary_key is required for expansion");
  }
  if (primaryKeyFields.length > 1) {
    // Same reason as cursor seek: every stream in our corpus is ["id"].
    throw new Error("[records] expansion SQL pushdown is not implemented for multi-part child primary keys");
  }

  const fkExpr = jsonExtractExpr(foreignKeyField);
  const [primaryKeyField] = primaryKeyFields;
  if (!primaryKeyField) {
    throw new Error("[records] child stream manifest primary_key is required for expansion");
  }
  const pkExpr = jsonExtractExpr(primaryKeyField);
  const cursorField = childManifestStream?.cursor_field || null;

  const orderByParts: string[] = [];
  if (cursorField) {
    const cursorExpr = jsonExtractExpr(cursorField);
    orderByParts.push(`CASE WHEN ${cursorExpr} IS NULL OR ${cursorExpr} = '' THEN 1 ELSE 0 END ASC`);
    orderByParts.push(`${cursorExpr} ASC`);
  }
  orderByParts.push(`${pkExpr} ASC`);
  const orderBySql = orderByParts.join(", ");

  const whereParts = ["connector_instance_id = ?", "stream = ?", "deleted = 0"];
  const whereBinds = [connectorInstanceId, childStream];

  // time_constraint pushdown has the same shape as fetchVisibleRecordRowsPaginated.
  appendSqliteGrantTimeConstraint(whereParts, whereBinds, childEffective);

  // resources pushdown.
  if (childEffective.resources && childEffective.resources.length > 0) {
    const placeholders = childEffective.resources.map(() => "?").join(", ");
    whereParts.push(`record_key IN (${placeholders})`);
    whereBinds.push(...childEffective.resources);
  }

  // Parent foreign-key narrowing.
  const parentPlaceholders = parentKeys.map(() => "?").join(", ");
  whereParts.push(`${fkExpr} IN (${parentPlaceholders})`);

  // Per-partition cap.
  //   has_one: rn = 1 (take one per parent).
  //   has_many: rn <= limit + 1 (the +1 gives the caller a has_more signal).
  const rankBound = cardinality === "has_one" ? 1 : limit + 1;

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
    WHERE __rn <= ?
  `;

  // REVIEWED-DYNAMIC: SQL-pushdown expansion; WHERE clause varies with
  // child grant time_range / resources and parent foreign-key IN-list;
  // ORDER BY varies with the child manifest's cursor_field /
  // primary_key; per-partition rank bound (__rn <= ?) caps each parent's
  // child set instead of a top-level LIMIT.
  for (const row of iterateDynamicSqlAcknowledged<StoredRecordRow>(sql, [...whereBinds, ...parentKeys, rankBound])) {
    const rawData = parseStoredRecordData(row.record_json);
    const relationKey = encodeKey(row.__fk);
    const childRow = {
      emitted_at: row.emitted_at,
      rawData,
      record_key: row.record_key,
      sortPosition: buildRecordSortPosition(rawData, row.record_key, childManifestStream),
    };
    if (!result.has(relationKey)) {
      result.set(relationKey, []);
    }
    result.get(relationKey)?.push(childRow);
  }

  return result;
}

function isVisibleSnapshot(snapshot: RecordSnapshot | null, effective: EffectiveReadScope): boolean {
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

function parseChangesSinceCursor(str: string): ChangesSinceCursor | null {
  if (str === "beginning") {
    return { version: 0 };
  }
  const decoded = decodeCursor(str);
  if (!decoded) {
    return null;
  }
  if (!decoded.kind) {
    return typeof decoded.version === "number" && Number.isInteger(decoded.version)
      ? { version: decoded.version }
      : null;
  }
  if (decoded.kind !== "changes_since" || typeof decoded.version !== "number" || !Number.isInteger(decoded.version)) {
    return null;
  }
  if (decoded.epoch === undefined) {
    return { kind: "changes_since", version: decoded.version };
  }
  return typeof decoded.epoch === "string"
    ? { epoch: decoded.epoch, kind: "changes_since", version: decoded.version }
    : null;
}

// Self-teaching error message: when a caller passes something other than the
// two legal forms (the `beginning` bootstrap sentinel or a `next_changes_since`
// value returned by a prior changes-feed response), name both forms so the
// caller can correct the request without reading the spec. Common cold-start
// mistake: passing an ISO timestamp like `2024-01-01T00:00:00Z`.
const CHANGES_SINCE_MALFORMED_MESSAGE =
  "Malformed changes_since cursor; pass `beginning` to bootstrap or the `next_changes_since` value returned by a prior /v1/streams/{stream}/records response";

function parsePageCursor(str: string): PaginationCursor | null {
  const decoded = decodeCursor(str);
  if (!decoded) {
    return null;
  }
  if (decoded.kind !== "page" || typeof decoded.session !== "string") {
    return null;
  }
  return decoded;
}

function encodeRecordsPageCursor(position: LogicalPosition | null | undefined, order: PageOrder, placementMode?: PlacementMode): string {
  return encodeCursor({
    cursor_value: position?.cursor_value ?? null,
    kind: "page",
    order,
    ...(placementMode && { placementMode }),
    primary_key: position?.primary_key || [],
    session: "records",
  });
}

function encodeChangesPageCursor({
  sinceVersion,
  afterVersion,
  sessionMaxVersion,
  epoch,
}: {
  afterVersion: number;
  epoch: string;
  sessionMaxVersion: number;
  sinceVersion: number;
}): string {
  return encodeCursor({
    after_version: afterVersion,
    epoch,
    kind: "page",
    session: "changes",
    session_max_version: sessionMaxVersion,
    since_version: sinceVersion,
  });
}

function encodeChangesSinceCursor(version: number, epoch: string): string {
  return encodeCursor({ epoch, kind: "changes_since", version });
}

function getSnapshotAtVersion(
  connectorInstanceId: string,
  stream: string,
  recordKey: string,
  version: number
): RecordSnapshot | null {
  if (!Number.isInteger(version) || version < 0) {
    return null;
  }
  const row = getOne<SnapshotRow>(referenceQueries.recordsSnapshotsGetSnapshotAtVersion, [
    connectorInstanceId,
    stream,
    recordKey,
    version,
  ]);

  if (!row) {
    return null;
  }

  return {
    data: row.record_json ? parseStoredRecordData(row.record_json) : null,
    deleted: !!row.deleted,
    deleted_at: row.deleted_at,
    emitted_at: row.emitted_at,
    record_key: recordKey,
    version: row.version,
  };
}

/**
 * Persist explicit provenance for a rejected internal write against the
 * current manifest generation. It never writes a record: retained history is
 * diagnostic/dormant unless this independent signal says otherwise.
 *
 * PRE-EXISTING, OUT-OF-SCOPE COORDINATOR BYPASS: the Postgres branch below
 * never acquires the connector-instance write coordinator (no
 * `withConnectorInstanceWrite`/`lockConnectorInstanceId`) — it substitutes a
 * `SELECT ... FOR UPDATE` on the `connector_instances` row as its own
 * transaction-scoped exclusion. This predates
 * harden-connector-instance-write-fence-transaction-native and is
 * deliberately left as-is: this function writes only diagnostic evidence
 * (`manifest_write_violations`), never a durable record, so it was never
 * exposed to the batch/`afterRecord` bounded-wait defect this change fixes.
 * Its own `FOR UPDATE` row lock is transaction-scoped and auto-releasing,
 * the same category of primitive as `pg_advisory_xact_lock`, so it does not
 * share the defect either. The SQLite branch below DOES go through
 * `withConnectorInstanceWrite` — this asymmetry is pre-existing and out of
 * scope for this change, not newly introduced by it.
 */
export async function recordCurrentGenerationUndeclaredWrite(
  storageTarget: RecordStorageTarget,
  evidence: { provenance?: unknown; stream?: unknown } | null | undefined
) {
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  const stream = typeof evidence?.stream === "string" ? evidence.stream : "";
  const provenance = typeof evidence?.provenance === "string" ? evidence.provenance : "runtime_rejected_write";
  if (!(connectorInstanceId && stream)) {
    throw new Error("Current manifest violation evidence requires connection and stream");
  }
  const observedAt = nowIso();
  // `manifest_write_violations` is canonical source data. Its source-revision
  // trigger makes the disposable summary row a candidate; touching that row
  // here would let a projection fault reject the canonical provenance write.
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction(async (client) => {
      const current = await client.query(
        "SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = $1 FOR UPDATE",
        [connectorInstanceId]
      );
      if (current.rowCount === 0) {
        throw new Error("Current manifest violation evidence requires an existing connection");
      }
      const generation = Number(current.rows[0].manifest_generation ?? 0);
      await client.query(
        `INSERT INTO manifest_write_violations(connector_instance_id, stream, manifest_generation, provenance, observed_at)
       VALUES($1, $2, $3, $4, $5)
       ON CONFLICT(connector_instance_id, stream, manifest_generation) DO UPDATE
         SET provenance = EXCLUDED.provenance, observed_at = EXCLUDED.observed_at`,
        [connectorInstanceId, stream, generation, provenance, observedAt]
      );
    });
    return;
  }
  await withConnectorInstanceWrite(connectorInstanceId, () => {
    writeTransaction(() => {
      const current = getDb()
        .prepare("SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = ?")
        .get(connectorInstanceId);
      if (!current) {
        throw new Error("Current manifest violation evidence requires an existing connection");
      }
      const generation = Number(current.manifest_generation ?? 0);
      getDb()
        .prepare(
          `INSERT INTO manifest_write_violations(connector_instance_id, stream, manifest_generation, provenance, observed_at)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(connector_instance_id, stream, manifest_generation) DO UPDATE
           SET provenance = excluded.provenance, observed_at = excluded.observed_at`
        )
        .run(connectorInstanceId, stream, generation, provenance, observedAt);
    });
    return Promise.resolve();
  }, undefined, { purpose: "other" });
}

/** Decimal text so values beyond 2^53-1 survive; a missing connection reads as "0". */
function readRecordResetGeneration(connectorInstanceId: string): string {
  const row = getOne<{ reset_generation: string }>(referenceQueries.recordsDeleteGetRecordResetGeneration, [
    connectorInstanceId,
  ]);
  return String(row?.reset_generation ?? "0");
}

interface ValidatedChangeVersions {
  effectiveSessionMaxVersion: number;
  epoch: string;
  verifiedAfterVersion: number;
  verifiedSinceVersion: number;
}

function validateChangesSinceVersions(
  changesSince: ChangesSinceCursor | null,
  paginationCursor: PaginationCursor | null,
  connectorInstanceId: string,
  stream: string
): ValidatedChangeVersions {
  const changesCursor = paginationCursor?.session === "changes" ? paginationCursor : null;
  // Core "List records": a page cursor is bound to the query context of the first page, including its
  // `changes_since` token. An app that repeats the session's own token with the cursor it was given continues that
  // session (the cursor holds its position and frozen end). Any other pairing is refused rather than restarted.
  if (changesSince !== null && paginationCursor !== null) {
    const sameBookmark =
      changesCursor !== null &&
      changesCursor.since_version === changesSince.version &&
      (changesSince.version === 0 || (changesSince.epoch ?? "0") === (changesCursor.epoch ?? "0"));
    if (!sameBookmark) {
      throw codedError("Cursor does not belong to this changes_since session", "invalid_cursor");
    }
  }
  const sinceVersion = changesCursor?.since_version ?? changesSince?.version ?? null;
  const afterVersion = changesCursor?.after_version ?? changesSince?.version ?? null;
  const sessionMaxVersion = changesCursor?.session_max_version ?? null;

  if (
    typeof sinceVersion !== "number" ||
    !Number.isInteger(sinceVersion) ||
    typeof afterVersion !== "number" ||
    !Number.isInteger(afterVersion)
  ) {
    throw codedError(CHANGES_SINCE_MALFORMED_MESSAGE, "invalid_cursor");
  }

  // A bulk reset deletes the stream's records, history and version counter in
  // one transaction and advances the connection's reset generation in that
  // same transaction, so versions can be reissued afterwards. A token (or page
  // cursor) minted under an earlier generation names versions from a space
  // that no longer exists and must not be replayed against the new one.
  // `beginning` and version-0 tokens hold no consumer state and stay valid.
  const epoch = readRecordResetGeneration(connectorInstanceId);
  const tokenEpoch = changesCursor ? changesCursor.epoch : changesSince?.epoch;
  if (tokenEpoch !== undefined && typeof tokenEpoch !== "string") {
    throw codedError(CHANGES_SINCE_MALFORMED_MESSAGE, "invalid_cursor");
  }
  const tokenHoldsNoState = changesCursor === null && changesSince !== null && changesSince.version === 0;
  if (!tokenHoldsNoState && (tokenEpoch ?? "0") !== epoch) {
    throw codedError("changes_since cursor predates a stream reset; full re-sync required", "cursor_expired");
  }

  const vcRow = getOne<VersionCounterRow>(referenceQueries.recordsIngestGetVersionCounter, [
    connectorInstanceId,
    stream,
  ]);
  const currentMaxVersion = vcRow ? vcRow.max_version : 0;
  const effectiveSessionMaxVersion = changesCursor ? sessionMaxVersion : currentMaxVersion;
  if (typeof effectiveSessionMaxVersion !== "number" || !Number.isInteger(effectiveSessionMaxVersion)) {
    throw codedError(CHANGES_SINCE_MALFORMED_MESSAGE, "invalid_cursor");
  }

  // `changes_floor` is the horizon below which history was pruned or compacted:
  // a cursor at or above it can resolve every key's snapshot, one below it would
  // get its deletions silently suppressed. (MIN(version) cannot say so: a cold
  // key's anchor pins it near 1.) `beginning` needs no predecessor and stays
  // valid as the recovery request. A continued page is read at
  // `session_max_version`; once the horizon passes that snapshot the session
  // expires rather than serve an incomplete page.
  const changesFloor = vcRow?.changes_floor ?? 0;
  const belowFloor = sinceVersion > 0 && sinceVersion < changesFloor;
  const sessionSnapshotPruned = changesCursor !== null && effectiveSessionMaxVersion < changesFloor;
  if (belowFloor || sessionSnapshotPruned) {
    throw codedError("changes_since cursor predates pruned change history; full re-sync required", "cursor_expired");
  }
  // The counter only grows within a generation, so a token or page cursor past
  // the head names versions this database never issued, as after restoring an
  // older backup. Answering it would return an empty page and a token at the
  // older head, which cannot tell the client to drop what it learned after it.
  if (Math.max(sinceVersion, afterVersion, effectiveSessionMaxVersion) > currentMaxVersion) {
    throw codedError("changes_since cursor is ahead of the stream's history; full re-sync required", "cursor_expired");
  }

  return { effectiveSessionMaxVersion, epoch, verifiedAfterVersion: afterVersion, verifiedSinceVersion: sinceVersion };
}

function fetchChangeGroupBatch(
  connectorInstanceId: string,
  stream: string,
  pageAfterVersion: number,
  effectiveSessionMaxVersion: number,
  batchSize: number
): ChangeGroupRow[] {
  const changeGroups: ChangeGroupRow[] = [];
  for (const row of iterate<ChangeGroupRow>(referenceQueries.recordsSnapshotsListChangeGroups, [
    connectorInstanceId,
    stream,
    pageAfterVersion,
    effectiveSessionMaxVersion,
  ])) {
    changeGroups.push(row);
    if (changeGroups.length >= batchSize) {
      break;
    }
  }
  return changeGroups;
}

function collectVisibleChanges(
  connectorInstanceId: string,
  stream: string,
  verifiedSinceVersion: number,
  verifiedAfterVersion: number,
  effectiveSessionMaxVersion: number,
  effective: EffectiveReadScope,
  compiledFilters: CompiledFilter[],
  recordIdentity: RecordIdentity | null,
  limit: number
): Array<{ latestVersion: number; responseRecord: ResponseRecord }> {
  const visibleChanges: Array<{ latestVersion: number; responseRecord: ResponseRecord }> = [];
  let pageAfterVersion = verifiedAfterVersion;
  const batchSize = limit + 1;

  while (visibleChanges.length <= limit) {
    const changeGroups = fetchChangeGroupBatch(
      connectorInstanceId,
      stream,
      pageAfterVersion,
      effectiveSessionMaxVersion,
      batchSize
    );

    if (!changeGroups.length) {
      break;
    }

    for (const group of changeGroups) {
      const responseRecord = resolveChangeGroupRecord(
        group,
        connectorInstanceId,
        stream,
        verifiedSinceVersion,
        effective,
        compiledFilters,
        recordIdentity
      );
      if (responseRecord) {
        visibleChanges.push({ latestVersion: group.latest_version, responseRecord });
        if (visibleChanges.length > limit) {
          break;
        }
      }
    }

    if (visibleChanges.length > limit || changeGroups.length < batchSize) {
      break;
    }
    const lastChangeGroup = changeGroups.at(-1);
    if (!lastChangeGroup) {
      break;
    }
    pageAfterVersion = lastChangeGroup.latest_version;
  }

  return visibleChanges;
}

function resolveChangeGroupRecord(
  group: ChangeGroupRow,
  connectorInstanceId: string,
  stream: string,
  verifiedSinceVersion: number,
  effective: EffectiveReadScope,
  compiledFilters: CompiledFilter[],
  recordIdentity: RecordIdentity | null
): ResponseRecord | null {
  const previous = getSnapshotAtVersion(connectorInstanceId, stream, group.record_key, verifiedSinceVersion);
  const current = getSnapshotAtVersion(connectorInstanceId, stream, group.record_key, group.latest_version);

  const previousVisible = isVisibleSnapshot(previous, effective);
  const currentVisible = isVisibleSnapshot(current, effective);

  if (current?.deleted) {
    if (!(previousVisible && previous?.data && passesRequestFilters(previous.data, compiledFilters))) {
      return null;
    }
    const deletedRecord: ResponseRecord = {
      deleted: true,
      deleted_at: current.deleted_at,
      emitted_at: current.emitted_at,
      id: group.record_key,
      object: "record",
      removal: "deleted",
      stream,
    };
    decorateRecordWithConnectionIdentity(deletedRecord, recordIdentity);
    return deletedRecord;
  }

  if (!(currentVisible && current?.data && passesRequestFilters(current.data, compiledFilters))) {
    if (
      compiledFilters.some((filter) => filter.kind === "client") &&
      previousVisible &&
      previous?.data &&
      passesRequestFilters(previous.data, compiledFilters) &&
      current
    ) {
      const tombstone: ResponseRecord = {
        object: "record",
        stream,
        id: group.record_key,
        deleted: true,
        deleted_at: current.emitted_at,
        emitted_at: current.emitted_at,
      };
      decorateRecordWithConnectionIdentity(tombstone, recordIdentity);
      return tombstone;
    }
    return null;
  }

  const previousProjection =
    previousVisible && previous?.data && passesRequestFilters(previous.data, compiledFilters)
      ? projectFields(previous.data, effective.fields ?? undefined)
      : null;
  const currentProjection = projectFields(current.data, effective.fields ?? undefined);

  if (previousProjection && JSON.stringify(previousProjection) === JSON.stringify(currentProjection)) {
    return null;
  }

  const changeRecord: ResponseRecord = {
    data: currentProjection,
    emitted_at: current.emitted_at,
    id: group.record_key,
    object: "record",
    stream,
  };
  decorateRecordWithConnectionIdentity(changeRecord, recordIdentity);
  return changeRecord;
}

interface QueryRecordsChangesSinceArgs {
  changesSince: ChangesSinceCursor | null;
  compiledFilters: CompiledFilter[];
  connectorInstanceId: string;
  effective: EffectiveReadScope;
  limit: number;
  paginationCursor: PaginationCursor | null;
  recordIdentity: RecordIdentity | null;
  requestWarnings: ReadWarning[];
  stream: string;
}

/** One deferred transaction pins one read snapshot for the epoch, floor, groups and snapshot lookups. */
function queryRecordsChangesSince(args: QueryRecordsChangesSinceArgs): ListResponse {
  return transaction(() => readChangesSinceSnapshot(args));
}

function readChangesSinceSnapshot({
  changesSince,
  compiledFilters,
  connectorInstanceId,
  effective,
  limit,
  paginationCursor,
  recordIdentity,
  requestWarnings,
  stream,
}: QueryRecordsChangesSinceArgs): ListResponse {
  const { verifiedSinceVersion, verifiedAfterVersion, effectiveSessionMaxVersion, epoch } =
    validateChangesSinceVersions(changesSince, paginationCursor, connectorInstanceId, stream);

  const visibleChanges = collectVisibleChanges(
    connectorInstanceId,
    stream,
    verifiedSinceVersion,
    verifiedAfterVersion,
    effectiveSessionMaxVersion,
    effective,
    compiledFilters,
    recordIdentity,
    limit
  );

  const hasMore = visibleChanges.length > limit;
  const data = visibleChanges.slice(0, limit).map((change) => change.responseRecord);

  const response: ListResponse = {
    data,
    has_more: hasMore,
    object: "list",
  };

  if (hasMore && data.length) {
    const lastGroup = visibleChanges[limit - 1];
    if (!lastGroup) {
      throw new Error("[records] changes page has no terminal group");
    }
    response.next_cursor = encodeChangesPageCursor({
      afterVersion: lastGroup.latestVersion,
      epoch,
      sessionMaxVersion: effectiveSessionMaxVersion,
      sinceVersion: verifiedSinceVersion,
    });
  }

  // Core: only the terminal page hands out the next session's token. An earlier copy would skip the changes the
  // session has not yet returned.
  if (!hasMore) {
    response.next_changes_since = encodeChangesSinceCursor(effectiveSessionMaxVersion, epoch);
  }
  attachRequestWarningsToResponse(response, requestWarnings);
  return response;
}

interface PagedRecordsArgs {
  compiledFilters: CompiledFilter[];
  connectorId: string;
  connectorInstanceId: string;
  consentTimeField: string | undefined;
  effective: EffectiveReadScope;
  expansions: ReturnType<typeof normalizeExpandRequest>;
  limit: number;
  manifest: ReadManifest | null;
  manifestStream: ManifestStream;
  order: PageOrder;
  paginationCursor: PaginationCursor | null;
  recordIdentity: RecordIdentity | null;
  requestParams: RequestParams;
  requestWarnings: ReadWarning[];
  stream: string;
}

async function buildPagedRecordsResponse(args: PagedRecordsArgs): Promise<ListResponse> {
  return (await buildPagedRecordsPage(args)).response;
}

// One local records page plus the raw sort position of each returned row, in
// page order. Fan-in needs the positions to merge connections and resume each
// one after its last emitted row; they never reach the response.
async function buildPagedRecordsPage({
  compiledFilters,
  connectorId,
  connectorInstanceId,
  consentTimeField,
  effective,
  expansions,
  limit,
  manifest,
  manifestStream,
  order,
  paginationCursor,
  recordIdentity,
  requestParams,
  requestWarnings,
  stream,
}: PagedRecordsArgs): Promise<{
  positions: LogicalPosition[];
  response: ListResponse;
}> {
  const browsePlacement = browsePlacementRequested(requestParams);
  if (paginationCursor) {
    if (browsePlacement) requireCursorPlacement(paginationCursor, "placed");
    else if (paginationCursor.placementMode !== undefined) throw invalidQueryError("Malformed cursor", "invalid_cursor");
  }
  const cursorPosition = normalizePaginationCursor(paginationCursor, order);
  const { rows: pagedRows, hasMore } = fetchVisibleRecordRowsPaginated({
    browsePlacement,
    browseText: browseTextRequested(requestParams),
    compiledFilters,
    connectorId,
    connectorInstanceId,
    cursorPosition: cursorPosition
      ? { cursor_value: cursorPosition.cursor_value, primary_key: cursorPosition.primary_key ?? [] }
      : null,
    effective,
    limit,
    manifestStream,
    manifestStreams: manifest?.streams ?? [],
    order,
    stream,
  });
  const effectivePageRows = pagedRows.map((row) => ({
    ...row,
    responseRecord: buildResponseRecord(stream, row, effective, recordIdentity),
  }));

  await hydrateExpandedRelations({
    childIdentity: recordIdentity,
    connectorId,
    connectorInstanceId,
    effectiveParentRows: effectivePageRows,
    expansions,
    manifest: manifest?.streams ? { streams: manifest.streams } : null,
  });

  const data = effectivePageRows.map((row) => row.responseRecord);

  const response: ListResponse = {
    data,
    has_more: hasMore,
    object: "list",
  };

  if (hasMore && data.length) {
    const lastRow = effectivePageRows.at(-1);
    if (!lastRow) {
      throw new Error("[records] non-empty record page has no terminal row");
    }
    response.next_cursor = encodeRecordsPageCursor(lastRow.sortPosition, order, browsePlacement ? "placed" : undefined);
  }

  const countOutcome = computeGradedRecordCount({
    compiledFilters,
    connectorInstanceId,
    effective,
    requestParams,
    stream,
  });
  if (countOutcome) {
    response.meta = mergeMetaCount(response.meta, countOutcome.count);
  }

  const windowOutcome = computeRecordWindow({
    compiledFilters,
    connectorInstanceId,
    consentTimeField,
    effective,
    requestParams,
    stream,
  });
  if (windowOutcome) {
    response.meta = mergeMetaWindow(response.meta, windowOutcome);
  }

  attachRequestWarningsToResponse(response, requestWarnings);
  return {
    positions: effectivePageRows.map((row) => row.sortPosition),
    response,
  };
}

interface ValidatedQueryContext {
  changesSince: ChangesSinceCursor | null;
  compiledFilters: CompiledFilter[];
  connectorId: string;
  connectorInstanceId: string;
  consentTimeField: string | undefined;
  effective: EffectiveReadScope;
  expansions: ReturnType<typeof normalizeExpandRequest>;
  limit: number;
  mStream: ManifestStream;
  order: PageOrder;
  paginationCursor: PaginationCursor | null;
  requestWarnings: ReadWarning[];
}

function validateQueryCursors(
  requestParams: RequestParams,
  compiledFilters: readonly CompiledFilter[]
): { changesSince: ChangesSinceCursor | null; paginationCursor: PaginationCursor | null } {
  const changesSince =
    typeof requestParams.changes_since === "string" ? parseChangesSinceCursor(requestParams.changes_since) : null;
  const paginationCursor = typeof requestParams.cursor === "string" ? parsePageCursor(requestParams.cursor) : null;

  if (requestParams.changes_since && !changesSince) {
    throw codedError(CHANGES_SINCE_MALFORMED_MESSAGE, "invalid_cursor");
  }
  if (requestParams.cursor && !paginationCursor) {
    throw codedError("Malformed cursor", "invalid_cursor");
  }
  if (changesSince !== null || paginationCursor?.session === "changes") {
    rejectListOnlyParamsForChangesFeed(requestParams);
    rejectFiltersWithChangesFeed(compiledFilters);
  }
  return { changesSince, paginationCursor };
}

async function validateQueryRecordsRequest(
  storageTarget: RecordStorageTarget,
  stream: string,
  grant: ReadGrant,
  requestParams: RequestParams,
  manifest: ReadManifest | null
): Promise<ValidatedQueryContext & { recordIdentity: RecordIdentity | null }> {
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);

  const streamGrant = grant.streams.find((entry) => entry.name === stream);
  if (!streamGrant) {
    throw codedError(`Stream '${stream}' not in grant`, "grant_stream_not_allowed");
  }
  const mStream = manifest?.streams?.find((entry) => entry.name === stream) ?? null;
  if (!mStream) {
    throw codedError(`Stream '${stream}' is not declared by the manifest`, "invalid_stream");
  }
  const consentTimeField = mStream.consent_time_field;
  const requiredFields = mStream.schema?.required ?? [];
  const resolvedSort = validateTopLevelQueryParams(requestParams, mStream);
  const order = resolveListOrder(requestParams.order, resolvedSort);
  const { warnings: requestWarnings } = resolveRequestConnectionId(requestParams);
  enforceConnectionNarrowing(requestParams, connectorInstanceId);

  const recordIdentity = await resolveRecordIdentityForBinding(connectorInstanceId, connectorId);

  if (Array.isArray(requestParams.fields) && streamGrant.fields) {
    const refusal = ungrantedFieldsError(requestParams.fields, grantFieldNames(streamGrant));
    if (refusal) {
      throw refusal;
    }
  }

  const compiledFilters = compileRequestFilters(requestParams.filter, streamGrant, mStream);
  const effective = buildEffectiveReadScope(streamGrant, requestParams, requiredFields);
  rejectExpandWithChangesFeed(
    requestParams,
    !!requestParams.changes_since ||
      (typeof requestParams.cursor === "string" && parsePageCursor(requestParams.cursor)?.session === "changes")
  );
  const expansions = normalizeExpandRequest(requestParams, stream, grant, mStream, order);
  const { limit, clamped: limitClamped, requested: requestedLimit } = clampRecordsPageLimit(requestParams.limit);
  if (limitClamped && requestedLimit !== null) {
    requestWarnings.push(buildLimitClampedWarning(requestedLimit));
  }

  const { changesSince, paginationCursor } = validateQueryCursors(requestParams, compiledFilters);

  return {
    changesSince,
    compiledFilters,
    connectorId,
    connectorInstanceId,
    consentTimeField,
    effective,
    expansions,
    limit,
    mStream,
    order,
    paginationCursor,
    recordIdentity,
    requestWarnings,
  };
}

/**
 * Query records for a stream under grant enforcement
 */
export async function queryRecords(
  storageTarget: RecordStorageTarget,
  stream: string,
  grant: ReadGrant,
  requestParams: RequestParams = {},
  manifest: ReadManifest | null = null
): Promise<ListResponse> {
  assertManifestReadAuthority(manifest?.streams ? { streams: manifest.streams } : null, stream, { actor: "internal" });
  if (isPostgresStorageBackend()) {
    return requireListResponse(
      await Reflect.apply(postgresQueryRecords, undefined, [
        storageTarget,
        stream,
        grant,
        requestParams,
        manifest?.streams ? { streams: manifest.streams } : null,
      ])
    );
  }

  const ctx = await validateQueryRecordsRequest(storageTarget, stream, grant, requestParams, manifest);
  const { changesSince, paginationCursor } = ctx;

  if (changesSince !== null || paginationCursor?.session === "changes") {
    return queryRecordsChangesSince({
      changesSince: ctx.changesSince,
      compiledFilters: ctx.compiledFilters,
      connectorInstanceId: ctx.connectorInstanceId,
      effective: ctx.effective,
      limit: ctx.limit,
      paginationCursor: ctx.paginationCursor,
      recordIdentity: ctx.recordIdentity,
      requestWarnings: ctx.requestWarnings,
      stream,
    });
  }

  return buildPagedRecordsResponse({
    compiledFilters: ctx.compiledFilters,
    connectorId: ctx.connectorId,
    connectorInstanceId: ctx.connectorInstanceId,
    consentTimeField: ctx.consentTimeField,
    effective: ctx.effective,
    expansions: ctx.expansions,
    limit: ctx.limit,
    manifest,
    manifestStream: ctx.mStream,
    order: ctx.order,
    paginationCursor: ctx.paginationCursor,
    recordIdentity: ctx.recordIdentity,
    requestParams,
    requestWarnings: ctx.requestWarnings,
    stream,
  });
}

/**
 * Compute the requested graded count for a records list response.
 *
 * The canonical grades are `none`, `estimated`, and `exact`. This first
 * surface implements `exact` by scanning the same visible-row set the
 * records list would have scanned for the aggregate path (cheap on the
 * SQLite reference; future tranches can add planner-style estimates).
 *
 * Behavior:
 *   - `count` absent or `none`: return `null` (callers omit `meta.count`).
 *   - `count=exact`:     returns `{ count: { kind: 'exact', value } }`.
 *   - `count=estimated`: returns `{ count: { kind: 'exact', value } }`
 *     (silent upgrade). `count_downgraded` is reserved for the strict
 *     case where the server returned a *lower* grade than requested
 *     (e.g. `count=exact` -> delivered `estimated`/`none`). Returning a
 *     higher-fidelity value than asked for is not a downgrade, so the
 *     reference does not invent a warning for it.
 *
 * Spec: openspec/changes/canonicalize-public-read-contract design.md
 *       (#"Counts") and specs/reference-implementation-architecture/
 *       spec.md (#"Requested count is downgraded").
 */
function computeGradedRecordCount({
  requestParams,
  connectorInstanceId,
  stream,
  effective,
  compiledFilters,
}: {
  compiledFilters: readonly CompiledFilter[];
  connectorInstanceId: string;
  effective: EffectiveReadScope;
  requestParams: RequestParams;
  stream: string;
}): { count: CountMeta } | null {
  const requested = typeof requestParams.count === "string" ? requestParams.count : null;
  if (!requested || requested === "none") {
    return null;
  }

  const exactValue = countVisibleRecordsForStream({
    compiledFilters,
    connectorInstanceId,
    effective,
    stream,
  });

  if (requested === "exact" || requested === "estimated") {
    return { count: { kind: "exact", value: exactValue } };
  }

  return null;
}

/**
 * Scan visible records under the same grant + filter set the list path
 * uses and return the visible count. Mirrors `aggregateRecords` count
 * semantics so the two surfaces stay in lock-step.
 */
function countVisibleRecordsForStream({
  connectorInstanceId,
  stream,
  effective,
  compiledFilters,
}: {
  compiledFilters: readonly CompiledFilter[];
  connectorInstanceId: string;
  effective: EffectiveReadScope;
  stream: string;
}): number {
  if (isPostgresStorageBackend()) {
    // Postgres path falls back to scanning visible rows; postgres-records.js
    // owns the storage-specific count helper. For now records.ts's count
    // helper only handles the SQLite reference because the Postgres list
    // path runs entirely through postgres-records.js.
    return 0;
  }
  const rows = iterate<AggregateRecordRow>(referenceQueries.recordsAggregateIterateStreamRecordsForAggregation, [
    connectorInstanceId,
    stream,
  ]);
  let visibleCount = 0;
  for (const row of rows) {
    const rawData = parseStoredRecordData(row.record_json);
    if (effective.resources && !effective.resources.includes(row.record_key)) {
      continue;
    }
    if (!passesTimeConstraint(rawData, effective.timeConstraint)) {
      continue;
    }
    if (compiledFilters.length && !passesRequestFilters(rawData, compiledFilters)) {
      continue;
    }
    visibleCount += 1;
  }
  return visibleCount;
}

/**
 * Merge a `meta.count` payload into an existing response.meta, preserving
 * `warnings` and any other meta members. Returns the new meta object.
 */
function mergeMetaCount(existingMeta: RecordResponseMeta | undefined, count: CountMeta): RecordResponseMeta {
  const base =
    existingMeta && typeof existingMeta === "object" && !Array.isArray(existingMeta) ? { ...existingMeta } : {};
  base.count = count;
  return base;
}

/**
 * Merge a `meta.window` payload into an existing response.meta, preserving
 * `count`, `warnings`, and any other meta members. Returns the new meta
 * object.
 */
function mergeMetaWindow(existingMeta: RecordResponseMeta | undefined, window: WindowMeta): RecordResponseMeta {
  const base =
    existingMeta && typeof existingMeta === "object" && !Array.isArray(existingMeta) ? { ...existingMeta } : {};
  base.window = window;
  return base;
}

function isVisibleAggregateRow(
  row: AggregateRecordRow,
  rawData: RecordData,
  effective: EffectiveReadScope,
  compiledFilters: readonly CompiledFilter[]
): boolean {
  if (effective.resources && !effective.resources.includes(row.record_key)) {
    return false;
  }
  if (!passesTimeConstraint(rawData, effective.timeConstraint)) {
    return false;
  }
  return compiledFilters.length === 0 || passesRequestFilters(rawData, compiledFilters);
}

function recordWindowTime(value: unknown): number | null {
  if (value === null || value === "") {
    return null;
  }
  const ms = new Date(typeof value === "string" || typeof value === "number" ? value : String(value)).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Compute the bounded `meta.window` aggregate for a records list response,
 * when the request opted in via `window=exact`.
 *
 * The window describes the *whole filtered, grant-scoped corpus* — not the
 * paginated page — so `limit=1` still reports the full bounds. It reuses the
 * exact visible-row scan `countVisibleRecordsForStream` uses (same grant
 * resources, time-range, and compiled filters), so the two surfaces stay in
 * lock-step and we never duplicate grant/filter semantics on a divergent path.
 *
 * Timestamp source is the stream's logical `consent_time_field` — the same
 * field the grant time constraint filters on — never the storage ingest `emitted_at`.
 *
 * Honest-omission rules (never estimate; see spec scenario "Window metadata is
 * omitted rather than estimated"):
 *   - `window` absent / empty / `none`: return `null` (callers omit
 *     `meta.window`).
 *   - empty filtered corpus: `{ total: 0 }` with no timestamps.
 *   - stream declares no `consent_time_field`: `{ total: N }` with no
 *     timestamps (do NOT substitute `emitted_at`).
 *   - rows whose `consent_time_field` value is missing/unparseable are
 *     excluded from min/max; if every visible row lacks a parseable value,
 *     emit `{ total: N }` with no timestamps.
 *   - `earliest_at` and `latest_at` are emitted together or both omitted.
 *
 * Spec: openspec/changes/complete-explorer-slvp-ideal/specs/
 *       reference-implementation-architecture/spec.md.
 */
function computeRecordWindow({
  requestParams,
  connectorInstanceId,
  stream,
  effective,
  compiledFilters,
  consentTimeField,
}: {
  compiledFilters: readonly CompiledFilter[];
  connectorInstanceId: string;
  consentTimeField: string | null | undefined;
  effective: EffectiveReadScope;
  requestParams: RequestParams;
  stream: string;
}): WindowMeta | null {
  const requested = typeof requestParams.window === "string" ? requestParams.window : null;
  if (!requested || requested === "none") {
    return null;
  }

  if (isPostgresStorageBackend()) {
    // The Postgres list path runs entirely through postgres-records.js, which
    // owns its own (currently omitted) window computation. Guard here so a
    // SQLite-only helper never silently returns a zero window under Postgres.
    return null;
  }

  const rows = iterate<AggregateRecordRow>(referenceQueries.recordsAggregateIterateStreamRecordsForAggregation, [
    connectorInstanceId,
    stream,
  ]);

  let total = 0;
  let earliestMs: number | null = null;
  let latestMs: number | null = null;

  for (const row of rows) {
    const rawData = parseStoredRecordData(row.record_json);
    if (!isVisibleAggregateRow(row, rawData, effective, compiledFilters)) {
      continue;
    }

    total += 1;

    if (!consentTimeField) {
      continue;
    }
    const ms = recordWindowTime(rawData[consentTimeField]);
    if (ms === null) {
      continue;
    }
    if (earliestMs === null || ms < earliestMs) {
      earliestMs = ms;
    }
    if (latestMs === null || ms > latestMs) {
      latestMs = ms;
    }
  }

  const window: WindowMeta = { total };
  if (earliestMs !== null && latestMs !== null) {
    // Normalize to ISO 8601 UTC via the same `new Date(...)` parse the
    // time-range filter uses; `earliest_at`/`latest_at` are emitted together.
    window.earliest_at = new Date(earliestMs).toISOString();
    window.latest_at = new Date(latestMs).toISOString();
  }
  return window;
}

/**
 * Attach a `meta.warnings[]` envelope to a public-read response only when
 * the runtime has non-empty structured warnings to surface. Keeps the wire
 * shape backwards-compatible for the common no-warning case while opening
 * the canonical `meta.warnings` slot for deprecated-alias usage and any
 * future graded outcomes (skipped sources, count downgrade, etc.).
 *
 * Spec: openspec/changes/canonicalize-public-read-contract/specs/
 *       reference-implementation-architecture/spec.md
 */
function attachRequestWarningsToResponse(
  response: { meta?: RecordResponseMeta } | null | undefined,
  warnings: readonly unknown[] | null | undefined
): void {
  if (!response || typeof response !== "object") {
    return;
  }
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return;
  }
  const existingMeta =
    response.meta && typeof response.meta === "object" && !Array.isArray(response.meta) ? response.meta : null;
  const existingWarnings = existingMeta && Array.isArray(existingMeta.warnings) ? existingMeta.warnings : [];
  response.meta = {
    ...(existingMeta || {}),
    warnings: [...existingWarnings, ...warnings],
  };
}

export function listRowsForAggregation(connectorInstanceId: string, stream: string) {
  const backend = createStorageBackend();
  return backend.listRowsForAggregation({ connectorInstanceId, stream });
}

interface LocalAggregateAccumulator {
  bestComparable: number | string | null;
  bestValue: unknown;
  distinctValues: Set<string>;
  groups: Map<string, AggregateGroup>;
  sum: number;
  timeBuckets: Map<string, AggregateGroup>;
  visibleCount: number;
}

function accumulateGroupedAggregateRow(
  acc: LocalAggregateAccumulator,
  rawData: RecordData,
  request: ReturnType<typeof normalizeAggregateRequest>
): boolean {
  if (request.groupBy) {
    const value = rawData[request.groupBy] ?? null;
    const key = JSON.stringify(value);
    const group = acc.groups.get(key) || { count: 0, key: value };
    group.count += 1;
    acc.groups.set(key, group);
    return true;
  }
  if (!(request.groupByTime && request.granularity && request.timeZone)) {
    return false;
  }
  const key = bucketStartForGranularity(rawData[request.groupByTime] ?? null, request.granularity, request.timeZone);
  const mapKey = key === null ? "__null__" : key;
  const group = acc.timeBuckets.get(mapKey) || { count: 0, key };
  group.count += 1;
  acc.timeBuckets.set(mapKey, group);
  return true;
}

function accumulateAggregateRow(
  acc: LocalAggregateAccumulator,
  rawData: RecordData,
  request: ReturnType<typeof normalizeAggregateRequest>,
  fieldSchema: JsonSchema | null
): void {
  acc.visibleCount += 1;
  if (accumulateGroupedAggregateRow(acc, rawData, request)) {
    return;
  }
  if (!request.field) {
    return;
  }
  const value = rawData[request.field];
  if (request.metric === "count_distinct") {
    if (value !== null && value !== undefined) {
      acc.distinctValues.add(JSON.stringify(value));
    }
    return;
  }
  const comparable = coerceComparableValue(value, fieldSchema);
  if (request.metric === "sum") {
    if (typeof comparable === "number" && Number.isFinite(comparable)) {
      acc.sum += comparable;
    }
    return;
  }
  if ((request.metric === "min" || request.metric === "max") && comparable !== null) {
    const replace =
      acc.bestComparable === null ||
      (request.metric === "min" ? comparable < acc.bestComparable : comparable > acc.bestComparable);
    if (replace) {
      acc.bestComparable = comparable;
      acc.bestValue = value;
    }
  }
}

function applyAggregateGrouping(
  response: AggregateResponse,
  request: ReturnType<typeof normalizeAggregateRequest>,
  acc: LocalAggregateAccumulator
): boolean {
  const isScalarGroup = Boolean(request.groupBy);
  const groups = isScalarGroup ? acc.groups : acc.timeBuckets;
  if (!request.limit || (groups.size === 0 && !(request.groupBy || request.groupByTime))) {
    return false;
  }
  if (!(request.groupBy || request.groupByTime)) {
    return false;
  }
  const sorted = [...groups.values()].sort((left, right) => compareMergedBuckets(left, right, isScalarGroup));
  response.groups = sorted.slice(0, request.limit);
  response.limit = request.limit;
  response.other_count = sorted.slice(request.limit).reduce((total, group) => total + group.count, 0);
  return true;
}

function aggregateScalarValue(
  request: ReturnType<typeof normalizeAggregateRequest>,
  acc: LocalAggregateAccumulator
): unknown {
  if (request.metric === "count") {
    return acc.visibleCount;
  }
  if (request.metric === "count_distinct") {
    return acc.distinctValues.size;
  }
  if (request.metric === "sum") {
    return acc.sum;
  }
  return acc.bestValue;
}

/**
 * Aggregate records for one stream under the same grant and filter semantics
 * used by record listing. This first surface deliberately scans visible rows
 * in-process instead of adding aggregate indexes; it is a semantic floor.
 */
export async function aggregateRecords(
  storageTarget: RecordStorageTarget,
  stream: string,
  grant: ReadGrant,
  requestParams: RequestParams = {},
  manifest: ReadManifest | null = null
) {
  assertManifestReadAuthority(manifest?.streams ? { streams: manifest.streams } : null, stream, { actor: "internal" });
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);

  const streamGrant = grant.streams.find((entry) => entry.name === stream);
  if (!streamGrant) {
    throw codedError(`Stream '${stream}' not in grant`, "grant_stream_not_allowed");
  }

  const manifestStream = manifest?.streams?.find((entry) => entry.name === stream) ?? null;
  if (!manifestStream) {
    throw codedError(`Stream '${stream}' is not declared by the manifest`, "invalid_stream");
  }

  const aggregateRequest = normalizeAggregateRequest(requestParams, streamGrant, manifestStream);
  const { warnings: requestWarnings } = resolveRequestConnectionId(requestParams);
  enforceConnectionNarrowing(requestParams, connectorInstanceId);
  const compiledFilters = compileRequestFilters(requestParams.filter, streamGrant, manifestStream);
  const effective = buildEffectiveReadScope(streamGrant, {});

  const rows = await listRowsForAggregation(connectorInstanceId, stream);

  const acc: LocalAggregateAccumulator = {
    bestComparable: null,
    bestValue: null,
    distinctValues: new Set<string>(),
    groups: new Map<string, AggregateGroup>(),
    sum: 0,
    timeBuckets: new Map<string, AggregateGroup>(),
    visibleCount: 0,
  };
  const aggregateFieldSchema = aggregateRequest.field ? getFieldSchema(manifestStream, aggregateRequest.field) : null;

  for (const row of rows) {
    const rawData = parseStoredRecordData(row.record_json);
    if (effective.resources && !effective.resources.includes(row.record_key)) {
      continue;
    }
    if (!passesTimeConstraint(rawData, effective.timeConstraint)) {
      continue;
    }
    if (compiledFilters.length && !passesRequestFilters(rawData, compiledFilters)) {
      continue;
    }

    accumulateAggregateRow(acc, rawData, aggregateRequest, aggregateFieldSchema);
  }

  const response: AggregateResponse = {
    // The in-process floor is exact; only a future accelerated estimator
    // would flip this to true.
    approximate: false,
    field: aggregateRequest.field,
    filtered_record_count: acc.visibleCount,
    granularity: aggregateRequest.granularity,
    group_by: aggregateRequest.groupBy,
    // Additive time-bucket fields: null for non-time aggregations so the
    // payload stays backward-compatible.
    group_by_time: aggregateRequest.groupByTime,
    metric: aggregateRequest.metric,
    object: "aggregation",
    stream,
    time_zone: aggregateRequest.timeZone,
  };

  if (!applyAggregateGrouping(response, aggregateRequest, acc)) {
    response.value = aggregateScalarValue(aggregateRequest, acc);
  }

  attachRequestWarningsToResponse(response, requestWarnings);

  return response;
}

/**
 * Get a single record by key, under grant enforcement
 */
export async function getRecord(
  storageTarget: RecordStorageTarget,
  stream: string,
  recordId: string,
  grant: ReadGrant,
  manifest: ReadManifest | null = null,
  requestParams: RequestParams = {}
): Promise<ResponseRecord> {
  assertManifestReadAuthority(manifest?.streams ? { streams: manifest.streams } : null, stream, { actor: "internal" });
  if (isPostgresStorageBackend()) {
    return requireResponseRecord(
      await Reflect.apply(postgresGetRecord, undefined, [
        storageTarget,
        stream,
        recordId,
        grant,
        manifest?.streams ? { streams: manifest.streams } : null,
        requestParams,
      ])
    );
  }

  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);

  const streamGrant = grant.streams.find((s) => s.name === stream);
  if (!streamGrant) {
    throw codedError(`Stream '${stream}' not in grant`, "grant_stream_not_allowed");
  }

  const mStream = manifest?.streams?.find((s) => s.name === stream);

  const { warnings: requestWarnings } = resolveRequestConnectionId(requestParams);
  enforceConnectionNarrowing(requestParams, connectorInstanceId);

  const row = getOne<StoredRecordRow>(referenceQueries.recordsGetLiveRecordByKey, [
    connectorInstanceId,
    stream,
    recordId,
  ]);

  if (!row) {
    throw codedError("Record not found", "not_found");
  }

  const rawData = parseStoredRecordData(row.record_json);
  const requiredFields = mStream?.schema?.required || [];

  const effective = buildEffectiveReadScope(streamGrant, {}, requiredFields);
  if (effective.resources && !effective.resources.includes(row.record_key)) {
    throw codedError("Record not found", "not_found");
  }
  if (!passesTimeConstraint(rawData, effective.timeConstraint)) {
    throw codedError("Record not found", "not_found");
  }

  const recordIdentity = await resolveRecordIdentityForBinding(connectorInstanceId, connectorId);

  const responseRow: EffectiveParentRow = {
    emitted_at: row.emitted_at,
    rawData,
    record_key: row.record_key,
    responseRecord: buildResponseRecord(
      stream,
      {
        emitted_at: row.emitted_at,
        rawData,
        record_key: row.record_key,
        sortPosition: buildRecordSortPosition(rawData, row.record_key, mStream),
      },
      effective,
      recordIdentity
    ),
    sortPosition: buildRecordSortPosition(rawData, row.record_key, mStream),
  };

  // Single-row read, single scalar already selected by
  // `recordsGetLiveRecordByKey` (see queries/records/get-live-record-by-key.sql)
  // — not a second query. Attached directly to the already-built response
  // record rather than threaded through `VisibleRecordRow`/`buildResponseRecord`,
  // whose other call sites (list paging, expansion hydration) do not select
  // this column. `undefined` stays `undefined` here; the wire layer omits it
  // rather than fabricating `0`.
  if (typeof row.record_json_bytes === "number") {
    responseRow.responseRecord.record_json_bytes = row.record_json_bytes;
  }

  const expansions = normalizeExpandRequest(
    {
      expand:
        typeof requestParams.expand === "string" ||
        Array.isArray(requestParams.expand) ||
        isRecordData(requestParams.expand)
          ? requestParams.expand
          : null,
      expand_limit:
        typeof requestParams.expand_limit === "string" ||
        typeof requestParams.expand_limit === "number" ||
        isRecordData(requestParams.expand_limit)
          ? requestParams.expand_limit
          : null,
    },
    stream,
    grant,
    mStream ?? {},
    "ASC"
  );

  hydrateExpandedRelations({
    childIdentity: recordIdentity,
    connectorId,
    connectorInstanceId,
    effectiveParentRows: [responseRow],
    expansions,
    manifest,
  });

  attachRequestWarningsToResponse(responseRow.responseRecord, requestWarnings);
  return responseRow.responseRecord;
}

function assertFieldWindowManifestAuthority(manifest: ReadManifest | null, stream: string): void {
  try {
    assertManifestReadAuthority(manifest?.streams ? { streams: manifest.streams } : null, stream, {
      actor: "internal",
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "stream_not_declared") {
      const statusCode = "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : 404;
      throw fieldWindowError("stream_not_declared", error.message, statusCode);
    }
    throw error;
  }
}

function assertFieldWindowRecordVisible(
  row: RecordFieldWindowRow,
  effective: ReturnType<typeof buildEffectiveReadScope>
): void {
  if (effective.resources && !effective.resources.includes(row.record_key)) {
    throw fieldWindowError("not_found", "Record not found", 404);
  }
  if (effective.timeConstraint && effective.timeConstraintField) {
    const consentData = { [effective.timeConstraintField]: row.consent_time_value };
    if (!passesTimeConstraint(consentData, effective.timeConstraint)) {
      throw fieldWindowError("not_found", "Record not found", 404);
    }
  }
}

function buildFieldWindowBinds(
  fieldPathExpr: string,
  consentPathExpr: string | null,
  connectorInstanceId: string,
  stream: string,
  recordId: string,
  selector: ReturnType<typeof normalizeFieldWindowSelector>
): BindValue[] {
  const isQuery = selector.mode === "query";
  return [
    fieldPathExpr,
    fieldPathExpr,
    consentPathExpr,
    connectorInstanceId,
    stream,
    recordId,
    isQuery ? selector.query : null,
    isQuery ? selector.query : null,
    isQuery ? selector.query : null,
    isQuery ? selector.query : null,
    isQuery ? selector.before : 0,
    isQuery ? null : selector.offset + 1,
    selector.limit,
  ];
}

function resolveFieldWindowOffset(
  selector: ReturnType<typeof normalizeFieldWindowSelector>,
  fieldPath: string,
  matchPosRaw: unknown
): { matchStart: number | null; windowOffset: number } {
  if (selector.mode !== "query") {
    return { matchStart: null, windowOffset: selector.offset };
  }
  const matchStart = Number(matchPosRaw) - 1;
  if (!Number.isFinite(matchStart) || matchStart < 0) {
    throw fieldWindowError("query_not_found", `q was not found in field '${fieldPath}'`, 404);
  }
  return { matchStart, windowOffset: Math.max(0, matchStart - selector.before) };
}

export async function getRecordFieldWindow(
  storageTarget: RecordStorageTarget,
  stream: string,
  recordId: string,
  fieldPath: string,
  grant: ReadGrant,
  manifest: ReadManifest | null = null,
  requestParams: RequestParams = {}
) {
  assertFieldWindowManifestAuthority(manifest, stream);
  if (isPostgresStorageBackend()) {
    return await Reflect.apply(postgresGetRecordFieldWindow, undefined, [
      storageTarget,
      stream,
      recordId,
      fieldPath,
      grant,
      manifest,
      requestParams,
    ]);
  }

  assertFieldPath(fieldPath);
  const selector = normalizeFieldWindowSelector(requestParams);

  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);

  const streamGrant = grant.streams.find((s) => s.name === stream);
  if (!streamGrant) {
    throw fieldWindowError("grant_stream_not_allowed", `Stream '${stream}' not in grant`, 403);
  }

  const { warnings: requestWarnings } = resolveRequestConnectionId(requestParams);
  enforceConnectionNarrowing(requestParams, connectorInstanceId);

  const mStream = manifest?.streams?.find((s) => s.name === stream);
  const requiredFields = mStream?.schema?.required || [];
  const effective = buildEffectiveReadScope(streamGrant, {}, requiredFields);

  assertFieldVisibleToGrant(fieldPath, effective.fields);

  const fieldPathExpr = sqliteFieldJsonPath(fieldPath);
  const constraintPathExpr = effective.timeConstraintField ? sqliteFieldJsonPath(effective.timeConstraintField) : null;

  const row = getOne<RecordFieldWindowRow>(
    referenceQueries.recordsGetFieldWindow,
    buildFieldWindowBinds(fieldPathExpr, constraintPathExpr, connectorInstanceId, stream, recordId, selector)
  );

  if (!row) {
    throw fieldWindowError("not_found", "Record not found", 404);
  }

  assertFieldWindowRecordVisible(row, effective);

  const fieldClass = classifyFieldType(row.field_type);
  assertReadableStringField(fieldPath, fieldClass, readableFieldNamesOfScope(effective.fields, mStream));
  const { matchStart, windowOffset } = resolveFieldWindowOffset(selector, fieldPath, row.match_pos);

  const window = buildWindowEnvelope({
    limit: selector.limit,
    matchEndChars: selector.mode === "query" && matchStart !== null ? matchStart + selector.query.length : null,
    matchStartChars: matchStart,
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

/**
 * Delete a record (owner-authenticated).
 *
 * Atomicity: durable record mutation — current-state read, absent /
 * already-deleted no-op decision, atomic version allocation
 * (`recordsIngestAllocateNextVersion` upserts `version_counter` and returns
 * the freshly-allocated `max_version` in one statement), live `records`
 * delete-marker mutation, `record_changes` deleted-row append, and history
 * pruning — runs inside one explicit SQLite `BEGIN IMMEDIATE` write
 * transaction (`writeTransaction`). The write lock is acquired at
 * transaction start so concurrent writers (direct delete and ingest both
 * target the same per-`(connector_id, stream)` version state) serialize on
 * the read, not on the first write.
 *
 * Lexical and semantic index deletes run after the durable commit and are
 * deliberately *not* part of the atomic unit; an index-maintenance failure
 * must not roll back the durable record write.
 *
 * Spec: openspec/changes/harden-record-version-allocation-atomicity/specs/
 *       reference-implementation-architecture/spec.md
 */
export function deleteRecord(
  storageTarget: RecordStorageTarget,
  stream: string,
  recordId: string,
  coordinatorOwnership?: ConnectorInstanceWriteOwnership
) {
  const coordinationConnectorId = connectorIdForStorageTarget(storageTarget);
  const coordinationInstanceId = resolveStorageConnectorInstanceId(storageTarget, coordinationConnectorId);
  return withConnectorInstanceWrite(
    coordinationInstanceId,
    () => deleteRecordWithinCoordinator(storageTarget, stream, recordId),
    coordinatorOwnership, { purpose: "other" }
  );
}

async function deleteRecordWithinCoordinator(storageTarget: RecordStorageTarget, stream: string, recordId: string) {
  if (isPostgresStorageBackend()) {
    const outcome = await postgresDeleteRecord(storageTarget, stream, recordId);
    if (outcome.changed) {
      const connectorId = connectorIdForStorageTarget(storageTarget);
      const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
      if ("retainedSizeDeltaApplied" in outcome && outcome.retainedSizeDeltaApplied) {
        await markRetainedSizeTopRowsStale("record delta changed retained-size ordering");
      } else if ("retainedSizeDelta" in outcome && outcome.retainedSizeDelta) {
        await applyRetainedSizeRecordDelta(outcome.retainedSizeDelta);
      } else {
        await markRetainedSizeStreamDirty({ connectorInstanceId, stream });
      }
      // Colocated with the retained-size delta: a record delete moved this
      // connection's count/stream evidence, so its maintained connector-summary
      // read model is now stale. Scoped marker (instance id known); best-effort
      // and a no-op until the read model is warmed, so it cannot fail the
      // durable delete.
      await markConnectorSummaryEvidenceDirty({
        connectorInstanceId,
        reason: "record delete changed connection count/stream evidence",
      });
      if (typeof outcome.version === "number") {
        await maintainRecordIndexes(storageTarget, { key: decodeKey(recordId), op: "delete", stream }, outcome.version);
      }
    }
    return outcome;
  }

  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  const now = nowIso();
  const changeHistoryLimit = getChangeHistoryLimit();

  const outcome = writeTransaction<{ kind: "changed"; version: number } | { kind: "noop" }>(() => {
    const current = getOne<CurrentRecordRow>(referenceQueries.recordsIngestGetCurrentRecordState, [
      connectorInstanceId,
      stream,
      recordId,
    ]);
    if (!current || current.deleted) {
      return { kind: "noop" };
    }

    const allocated = execReturningOne<VersionAllocationRow>(referenceQueries.recordsIngestAllocateNextVersion, [
      connectorId,
      connectorInstanceId,
      stream,
      connectorInstanceId,
      stream,
      connectorInstanceId,
      stream,
    ]);
    const nextVersion = allocated.max_version;

    maybeDeleteFault("after-version-allocation", { connectorId, connectorInstanceId, nextVersion, recordId, stream });

    exec(referenceQueries.recordsIngestMarkRecordDeleted, [now, nextVersion, connectorInstanceId, stream, recordId]);

    maybeDeleteFault("after-records-mutation", { connectorId, connectorInstanceId, nextVersion, recordId, stream });

    exec(referenceQueries.recordsIngestInsertRecordChangeDeleted, [
      connectorId,
      connectorInstanceId,
      stream,
      recordId,
      nextVersion,
      current.record_json,
      now,
      now,
    ]);

    maybeDeleteFault("after-record-changes-append", {
      connectorId,
      connectorInstanceId,
      nextVersion,
      recordId,
      stream,
    });

    const { prunedBytesForDelta, prunedRowsForDelta } = pruneRecordChangeHistory(
      connectorInstanceId,
      stream,
      nextVersion,
      changeHistoryLimit
    );
    applyRetainedSizeRecordDelta({
      connectorId,
      connectorInstanceId,
      currentRecordJsonBytesDelta: -byteLength(current.record_json),
      recordCountDelta: -1,
      recordHistoryCountDelta: 1 - prunedRowsForDelta,
      recordHistoryJsonBytesDelta: byteLength(current.record_json) - prunedBytesForDelta,
      stream,
    });

    return { kind: "changed", version: nextVersion };
  });

  if (outcome.kind === "noop") {
    return 0;
  }

  // The durable delta (applied inside the committed transaction above) moved
  // this connection's count/stream evidence, so its maintained connector-summary
  // read model is now stale. Scoped marker (instance id known); best-effort and
  // a no-op until the read model is warmed, so it cannot fail the durable delete.
  await markConnectorSummaryEvidenceDirty({
    connectorInstanceId,
    reason: "record delete changed connection count/stream evidence",
  });

  // Derived index maintenance runs after the durable commit. Failures here
  // are not allowed to retroactively roll back the durable record mutation;
  // recovery is the search-index drift detector's job. Gated on
  // `outcome.version` (this delete's own durable version) so a same-instance
  // writer that races and lands a newer version for this key first is never
  // clobbered by this delete's publish landing late — see
  // `maintainRecordIndexesWithinPermit`'s header.
  await maintainRecordIndexes(storageTarget, { key: decodeKey(recordId), op: "delete", stream }, outcome.version);

  return 1;
}

export function listAllStreams(storageTarget: RecordStorageTarget) {
  if (isPostgresStorageBackend()) {
    return postgresListAllStreams(storageTarget);
  }

  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  // REVIEWED-BOUNDED: rows are one per (connector, stream) pair; a single
  // connector's manifest declares at most a few dozen streams, well under
  // the registry's @max_rows=256 cap on the records table read.
  const rows = allowUnboundedReadAcknowledged<StreamSummaryRow>(
    referenceQueries.recordsAggregateStreamsByConnectorInstance,
    [connectorId, connectorInstanceId]
  );

  return rows.map((row) => ({
    last_updated: row.last_updated || null,
    name: row.stream,
    object: "stream",
    record_count: row.record_count || 0,
  }));
}

/**
 * Delete all records for a connector+stream (owner-authenticated reference reset use)
 */
export function deleteAllRecords(
  storageTarget: RecordStorageTarget,
  stream: string,
  coordinatorOwnership?: ConnectorInstanceWriteOwnership
) {
  const coordinationConnectorId = connectorIdForStorageTarget(storageTarget);
  const coordinationInstanceId = resolveStorageConnectorInstanceId(storageTarget, coordinationConnectorId);
  return withConnectorInstanceWrite(
    coordinationInstanceId,
    () => deleteAllRecordsWithinCoordinator(storageTarget, stream),
    coordinatorOwnership, { purpose: "other" }
  );
}

/**
 * Advance `connector_instances.record_reset_generation` (SQLite) by the
 * count of distinct candidate streams that, BEFORE this reset's deletes run
 * in the SAME `writeTransaction`, have either a `version_counter` row or a
 * live (non-deleted) canonical record. Mirrors
 * `advancePostgresRecordResetGenerationForStreams` in `postgres-records.js`
 * — the union rule from design.md's "Exact reset-safe record checkpoint": a
 * stream whose counter was already lost still counts if it has live
 * records, so a subsequent reset+reinsertion can never reproduce the
 * earlier composite checkpoint. A no-op reset (neither input present for
 * any candidate) advances nothing. MUST be called before the tail deletes,
 * inside the caller's `writeTransaction`.
 * Spec: openspec/changes/reconcile-active-summary-evidence/design.md
 */
function advanceSqliteRecordResetGenerationForStreams(connectorInstanceId: string, streams: string[]): void {
  let touchedCount = 0;
  for (const stream of streams) {
    const hasCounter = Boolean(
      getOne(referenceQueries.recordsDeleteProbeVersionCounterRow, [connectorInstanceId, stream])
    );
    const hasLiveRecord =
      !hasCounter &&
      Boolean(getOne(referenceQueries.recordsDeleteProbeLiveCanonicalRecord, [connectorInstanceId, stream]));
    if (hasCounter || hasLiveRecord) {
      touchedCount += 1;
    }
  }
  if (touchedCount === 0) {
    return;
  }
  exec(referenceQueries.recordsDeleteAdvanceRecordResetGeneration, [touchedCount, connectorInstanceId]);
}

async function deleteAllRecordsWithinCoordinator(storageTarget: RecordStorageTarget, stream: string) {
  if (isPostgresStorageBackend()) {
    const deletedRecordCount = await postgresDeleteAllRecords(RECORD_MAINTENANCE_SCOPE, storageTarget, stream);
    const connectorId = connectorIdForStorageTarget(storageTarget);
    const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
    if (deletedRecordCount > 0) {
      await markRetainedSizeStreamDirty({ connectorInstanceId, stream });
      // Colocated with the retained-size delta: a bulk stream delete moved this
      // connection's count/stream evidence, so its maintained connector-summary
      // read model is now stale. Scoped marker (instance id known); best-effort.
      await markConnectorSummaryEvidenceDirty({
        connectorInstanceId,
        reason: "bulk stream record delete changed connection count/stream evidence",
      });
    }
    await lexicalIndexDeleteByConnectorStream(RECORD_MAINTENANCE_SCOPE, { connectorId, connectorInstanceId, stream });
    await semanticIndexDeleteByConnectorStream(RECORD_MAINTENANCE_SCOPE, { connectorId, connectorInstanceId, stream });
    return deletedRecordCount;
  }

  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  // Live rows only, counted inside the fenced write transaction over
  // exactly the stream being deleted — matching Postgres
  // `deleted = FALSE` inside its fence. Counting every row before the
  // transaction overstated soft-deleted rows and raced concurrent
  // soft-deletes/inserts.
  let deletedRecordCount = 0;
  writeTransaction(() => {
    deletedRecordCount =
      getOne<CountRow>(referenceQueries.recordsDeleteCountLiveRecordsByStream, [connectorInstanceId, stream])
        ?.count ?? 0;
    advanceSqliteRecordResetGenerationForStreams(connectorInstanceId, [stream]);
    exec(referenceQueries.recordsDeleteDeleteRecordsByStream, [connectorInstanceId, stream]);
    exec(referenceQueries.recordsDeleteDeleteRecordChangesByStream, [connectorInstanceId, stream]);
    exec(referenceQueries.recordsDeleteDeleteVersionCounterByStream, [connectorInstanceId, stream]);
  });
  if (deletedRecordCount > 0) {
    await markRetainedSizeStreamDirty({ connectorInstanceId, stream });
    // Colocated with the retained-size delta: a bulk stream delete moved this
    // connection's count/stream evidence, so its maintained connector-summary
    // read model is now stale. Scoped marker (instance id known); best-effort.
    await markConnectorSummaryEvidenceDirty({
      connectorInstanceId,
      reason: "bulk stream record delete changed connection count/stream evidence",
    });
  }
  await lexicalIndexDeleteByConnectorStream(RECORD_MAINTENANCE_SCOPE, { connectorId, connectorInstanceId, stream });
  await semanticIndexDeleteByConnectorStream(RECORD_MAINTENANCE_SCOPE, { connectorId, connectorInstanceId, stream });
  return deletedRecordCount;
}

/**
 * Delete every persisted record for a connector across all of its streams.
 *
 * Invoked by the polyfill manifest reconciliation loop when it flips a
 * connector's persisted manifest fingerprint. Records emitted under the
 * prior-shape manifest are not safe to advertise as fresh data under the
 * new manifest's declarations, so we drop them and let the next real
 * connector run repopulate. See
 * openspec/changes/reconcile-invalidates-stale-records/.
 *
 * Returns the number of records deleted plus the list of stream names
 * that had records, so the caller can produce an informative log line.
 */
/**
 * `instanceIdFilter`, when supplied, restricts deletion to EXACTLY those
 * connector_instance_ids -- every other instance of this connector type is
 * left untouched, including its records, version counters, and blob
 * bindings. Omitted (the default), this deletes for every instance of the
 * connector type, as before. Added so a per-instance-scoped caller (e.g. a
 * record-identity-generation reconcile that must only touch instances
 * still on an old generation) can reuse this function's per-instance-fenced
 * deletion machinery without inheriting its connector-wide blast radius.
 */
/** Cumulative committed-delete progress, shared across contention retries. */
export interface DeleteAllRecordsProgress {
  deletedCount: number;
  streams: string[];
  /** Marker deletedCount already banked per instance, so a retry sharing
   * this progress reports a banked marker count exactly once. */
  bankedMarkerCounts?: Record<string, number>;
}

function recordDeleteProgress(
  progress: DeleteAllRecordsProgress | undefined,
  deletedCount: number,
  streams: readonly string[]
): void {
  if (!progress) return;
  progress.deletedCount += deletedCount;
  for (const stream of streams) {
    if (!progress.streams.includes(stream)) progress.streams.push(stream);
  }
}

export async function deleteAllRecordsForConnector(
  connectorId: string,
  instanceIdFilter?: ReadonlySet<string>,
  progress?: DeleteAllRecordsProgress
) {
  if (typeof connectorId !== "string" || !connectorId) {
    return { deletedCount: progress?.deletedCount ?? 0, streams: progress?.streams ?? [] };
  }
  if (instanceIdFilter && instanceIdFilter.size === 0) {
    return { deletedCount: progress?.deletedCount ?? 0, streams: progress?.streams ?? [] };
  }
  const storageConnectorId = canonicalConnectorKey(connectorId) ?? connectorId;
  if (isPostgresStorageBackend()) {
    return postgresDeleteAllRecordsForConnector(RECORD_MAINTENANCE_SCOPE, storageConnectorId, instanceIdFilter, progress);
  }
  // Take exactly one instance fence at a time in stable id order.  The former
  // connector-wide transaction bypassed sibling instance coordination; this
  // keeps each instance's durable + derived teardown indivisible with respect
  // to direct/device writers without holding a lock for a second instance.
  const namespaceRowsUnfiltered = allowUnboundedReadAcknowledged<StreamNamespaceRow>(
    referenceQueries.recordsDeleteListInstanceStreamsByConnector,
    [storageConnectorId, storageConnectorId, storageConnectorId, storageConnectorId]
  );
  // Projection-only streams (record family already gone, lexical/semantic
  // rows left) and streams a previous interrupted teardown banked in its
  // pending-teardown marker must surface too, or their search rows survive
  // manifest invalidation and a retry never re-tears them down.
  const discoveredPairs = new Map<string, StreamNamespaceRow>();
  for (const row of [
    ...namespaceRowsUnfiltered,
    ...sqliteConnectorProjectionPairs(RECORD_MAINTENANCE_SCOPE, storageConnectorId),
    ...sqlitePendingTeardownPairs(RECORD_MAINTENANCE_SCOPE, storageConnectorId),
  ]) {
    discoveredPairs.set(`${row.connector_instance_id}\u0000${row.stream}`, row);
  }
  const allNamespaceRows = [...discoveredPairs.values()].sort(
    (a, b) =>
      a.connector_instance_id.localeCompare(b.connector_instance_id) || a.stream.localeCompare(b.stream)
  );
  const namespaceRows = instanceIdFilter
    ? allNamespaceRows.filter((row) => instanceIdFilter.has(row.connector_instance_id))
    : allNamespaceRows;
  // Counted inside each instance's fenced delete transaction below (live
  // rows only, matching Postgres `deleted = FALSE`), never before the
  // fence: a pre-fence count double-counts under concurrent invalidations.
  let deletedCount = 0;
  const streams = Array.from(new Set(namespaceRows.map((row) => row.stream)));
  const streamsByInstance = new Map<string, string[]>();
  for (const row of namespaceRows) {
    const entries = streamsByInstance.get(row.connector_instance_id) ?? [];
    entries.push(row.stream);
    streamsByInstance.set(row.connector_instance_id, entries);
  }
  for (const connectorInstanceId of sqliteWholeInstanceTeardownIds(RECORD_MAINTENANCE_SCOPE, storageConnectorId)) {
    if (instanceIdFilter && !instanceIdFilter.has(connectorInstanceId)) continue;
    if (!streamsByInstance.has(connectorInstanceId)) streamsByInstance.set(connectorInstanceId, []);
  }
  // Sequential, stop on first failure: mapWithConcurrency continues after
  // an error, so a sibling instance could complete in a crashed attempt
  // and its deleted count would be lost to the retry's banking.
  for (const connectorInstanceId of [...streamsByInstance.keys()].sort()) {
    // biome-ignore lint/performance/noAwaitInLoops: one instance fence at a time, stop on first failure.
    await withConnectorInstanceWrite(connectorInstanceId, async () => {
      const instanceStreams = streamsByInstance.get(connectorInstanceId);
      if (!instanceStreams) {
        return;
      }
      let instanceDeletedCount = 0;
      let teardownStreams = instanceStreams;
      let pendingMarker: string | null = null;
      let markerDeletedCount = 0;
      let expectedGeneration: number | null = null;
      // Load the sync projection-delete variants before the durable
      // delete: the dynamic imports are the only awaits, and they happen
      // outside the fenced chunk transactions below.
      const lexicalSync = (await import(LEXICAL_INDEX_MODULE)).lexicalIndexDeleteByConnectorStreamSync;
      const semanticSync = (await import(SEMANTIC_INDEX_MODULE)).semanticIndexDeleteByConnectorStreamSync;
      crashPoint("connector-teardown:before-durable-delete");
      writeTransaction(() => {
        // Capture any banked marker before the generation advance and
        // durable deletes below can disturb it; merged after the delete.
        const priorMarkerRow = sqliteReadPendingTeardownMarker(RECORD_MAINTENANCE_SCOPE, connectorInstanceId);
        // Sum live rows over exactly the streams this transaction
        // deletes. A whole-instance count would also count a stream a
        // concurrent ingest created after pre-fence discovery, which
        // this teardown does not delete.
        instanceDeletedCount = instanceStreams.reduce(
          (total, stream) =>
            total +
            (getOne<CountRow>(referenceQueries.recordsDeleteCountLiveRecordsByStream, [connectorInstanceId, stream])
              ?.count ?? 0),
          0
        );
        advanceSqliteRecordResetGenerationForStreams(connectorInstanceId, instanceStreams);
        for (const stream of instanceStreams) {
          exec(referenceQueries.recordsDeleteDeleteRecordsByStream, [connectorInstanceId, stream]);
          exec(referenceQueries.recordsDeleteDeleteRecordChangesByStream, [connectorInstanceId, stream]);
          exec(referenceQueries.recordsDeleteDeleteVersionCounterByStream, [connectorInstanceId, stream]);
          deleteSqliteBlobBindingsAndOrphans(connectorInstanceId, stream);
        }
        // Record the pending-teardown marker for the projection streams
        // INSIDE this durable transaction (merging any marker already
        // pending): if SQLITE_BUSY or a crash interrupts the projection
        // teardown below, the marker survives with the committed delete,
        // publish stays deferred, and a retry re-discovers these streams
        // from the marker even if some projection rows are already gone.
        const existingRow = priorMarkerRow;
        let existingMarker: PendingTeardown | null = null;
        let malformedMarker = false;
        try {
          existingMarker = parsePendingTeardown(existingRow?.record_identity_pending_teardown ?? null);
        } catch {
          malformedMarker = true;
          console.error(
            `Malformed pending-teardown marker for connector instance ${connectorInstanceId}; ` +
              "surfacing the instance for whole-instance projection teardown and replacing the marker"
          );
          existingMarker = null;
        }
        teardownStreams = [
          ...new Set([
            ...instanceStreams,
            ...(malformedMarker ? sqliteProjectionStreams(RECORD_MAINTENANCE_SCOPE, connectorInstanceId) : []),
            ...(existingMarker?.streams ?? []),
          ]),
        ];
        markerDeletedCount = (existingMarker?.deletedCount ?? 0) + instanceDeletedCount;
        pendingMarker = JSON.stringify({
          streams: teardownStreams,
          deletedCount: markerDeletedCount,
        });
        sqliteWritePendingTeardownMarker(RECORD_MAINTENANCE_SCOPE, connectorInstanceId, pendingMarker);
        expectedGeneration = sqliteReadRecordIdentityGeneration(
          RECORD_MAINTENANCE_SCOPE,
          connectorInstanceId,
          storageConnectorId
        );
        crashPoint("connector-teardown:before-commit");
      });
      // Banking is deferred until the fenced projection chunks, the
      // malformed-scope purge and marker retirement below have settled:
      // if a chunk finds a stale fence, a newer owner reports the marker
      // count, so this caller must report 0 for the instance (mirroring
      // the generation path) instead of double-counting across owners.
      // A failure before banking leaves the marker in place, and the
      // retry banks the marker total exactly once.
      crashPoint("connector-teardown:after-durable-delete");
      // Fenced projection teardown, mirroring the generation path: each
      // stream's lexical/semantic deletes run in ONE immediate write
      // transaction that re-reads the pending-teardown marker and
      // generation this teardown wrote. If another process retired or
      // replaced the marker (and a same-generation ingest then published
      // fresh search rows), the fence is stale: skip the remaining
      // deletes so fresh rows survive, and rearm search-dirty below.
      // No instance row means the marker could not be stored either;
      // there is no fence to check, so keep the pre-marker behaviour
      // (the helper returns true for a missing row).
      const sqliteFenceCurrent = () =>
        sqliteTeardownFenceCurrent(
          RECORD_MAINTENANCE_SCOPE,
          connectorInstanceId,
          storageConnectorId,
          pendingMarker,
          expectedGeneration
        );
      let staleFence = false;
      for (const stream of teardownStreams) {
        // biome-ignore lint/performance/noAwaitInLoops: dirty marks then a fenced chunk, in stable stream order.
        await markRetainedSizeStreamDirty({ connectorInstanceId, stream });
        crashPoint("connector-teardown:after-retained-dirty");
        // biome-ignore lint/performance/noAwaitInLoops: see above.
        await markConnectorSummaryEvidenceDirty({
          connectorInstanceId,
          reason: "bulk connector record delete changed connection count/stream evidence",
        });
        crashPoint("connector-teardown:after-summary-dirty");
        staleFence = writeTransaction(() => {
          if (!sqliteFenceCurrent()) return true;
          pendingTeardownChunkHookForTest?.({ backend: "sqlite", connectorInstanceId, stream });
          const target = { connectorId: storageConnectorId, connectorInstanceId, stream };
          lexicalSync(RECORD_MAINTENANCE_SCOPE, target);
          crashPoint("connector-teardown:after-lexical-delete");
          semanticSync(RECORD_MAINTENANCE_SCOPE, target);
          crashPoint("connector-teardown:after-semantic-delete");
          return false;
        });
        if (staleFence) break;
      }
      if (!staleFence) {
        // Purge vec/blob/rowid rows whose scope_key names no stream:
        // stream-prefix deletes can never match them, so delete them
        // by instance inside the same marker/generation fence.
        staleFence = writeTransaction(() => {
          if (!sqliteFenceCurrent()) return true;
          sqliteDeleteMalformedScopeKeyRows(RECORD_MAINTENANCE_SCOPE, connectorInstanceId);
          return false;
        });
      }
      if (staleFence) {
        // Skip + rearm: the marker's current owner redoes the teardown;
        // dirtying every teardown stream makes surviving/new records
        // rebuild any rows an earlier chunk of this pass removed.
        writeTransaction(() => {
          for (const stream of teardownStreams) {
            markSearchIndexDirtySqlite(
              { connectorId: storageConnectorId, connectorInstanceId, stream },
              new Date().toISOString()
            );
          }
        });
      }
      let retireStale = false;
      if (!staleFence && pendingMarker) {
        // Projections are gone: retire exactly the marker this teardown
        // wrote (a newer marker, if one replaced it, is left for its
        // owner) and rearm search-dirty atomically with the clear,
        // mirroring the generation path, so surviving/new records
        // rebuild their rows. The fence is re-read in the same
        // transaction; a stale fence rearms instead of clearing.
        const markerToClear = pendingMarker;
        retireStale = writeTransaction(() => {
          if (!sqliteFenceCurrent()) {
            for (const stream of teardownStreams) {
              markSearchIndexDirtySqlite(
                { connectorId: storageConnectorId, connectorInstanceId, stream },
                new Date().toISOString()
              );
            }
            return true;
          }
          if (sqliteRetirePendingTeardownMarker(RECORD_MAINTENANCE_SCOPE, connectorInstanceId, markerToClear)) {
            for (const stream of teardownStreams) {
              markSearchIndexDirtySqlite(
                { connectorId: storageConnectorId, connectorInstanceId, stream },
                new Date().toISOString()
              );
            }
          }
          return false;
        });
      }
      if (!staleFence && !retireStale) {
        // Fenced chunks, purge and retirement settled with this teardown
        // still the marker's owner: bank the full marker total (including
        // any count banked by an earlier crashed teardown) minus what
        // this progress already banked for the instance, then reset the
        // banked entry on retirement so a later teardown reusing this
        // progress with a smaller marker total still reports its deletes.
        const alreadyBanked = progress?.bankedMarkerCounts?.[connectorInstanceId] ?? 0;
        const bankedContribution = Math.max(0, markerDeletedCount - alreadyBanked);
        deletedCount += bankedContribution;
        recordDeleteProgress(progress, bankedContribution, instanceStreams);
        if (progress?.bankedMarkerCounts) delete progress.bankedMarkerCounts[connectorInstanceId];
      }
    }, undefined, { purpose: "other" });
  }
  crashPoint("connector-teardown:after-instances");
  return progress ? { deletedCount: progress.deletedCount, streams: progress.streams } : { deletedCount, streams };
}

// Postgres equivalent of `deleteAllRecordsForConnector`. The reconcile loop
// runs at every startup in Postgres deployments
// (`shouldAutoReconcilePolyfillManifests` defaults on for the postgres
// backend), so the connector-wide invalidation contract must reach Postgres
// records — not the empty/legacy rows in the SQLite shadow table — when the
// reference-fixture → polyfill fingerprint transition fires.
//
// Strategy: discover (connector_instance_id, stream) pairs from the
// authoritative postgres `records ∪ record_changes ∪ blob_bindings` set for
// this connector_id, count the live (deleted = FALSE) records to mirror the
// SQLite path's return-shape contract, then compose the per-stream
// `postgresDeleteAllRecords` helper once per pair (records, record_changes,
// version_counter, lexical/semantic search tables) and drop `blob_bindings`
// separately, mirroring the SQLite per-connector path's extra fourth delete
// vs. the per-stream owner-reset path.
async function postgresDeleteAllRecordsForConnector(
  system: SystemScope,
  connectorId: string,
  instanceIdFilter?: ReadonlySet<string>,
  progress?: DeleteAllRecordsProgress
) {
  requireSystemScope(system);
  // Union of (instance, stream) pairs across `records`, `record_changes`,
  // `blob_bindings`, AND `version_counter` so a stream that has only
  // history rows, only surviving blob bindings (records already pruned), or
  // ONLY a live version_counter row with zero live/history records is still
  // discovered. Sol P2.2: the union rule that governs
  // `advancePostgresRecordResetGenerationForStreams`'s CHECKPOINT semantics
  // is only correct if this DISCOVERY query surfaces every such pair in the
  // first place — a counter-only pair invisible here means the connector-
  // wide reset silently never resets its checkpoint or clears its counter.
  const pairsResult = await postgresQuery<StreamNamespaceRow>(
    `SELECT DISTINCT connector_instance_id, stream FROM (
       SELECT connector_instance_id, stream FROM records WHERE connector_id = $1
       UNION
       SELECT connector_instance_id, stream FROM record_changes WHERE connector_id = $1
       UNION
       SELECT connector_instance_id, stream FROM blob_bindings WHERE connector_id = $1
       UNION
       SELECT connector_instance_id, stream FROM version_counter WHERE connector_id = $1
       UNION
       SELECT connector_instance_id, stream FROM lexical_search_index WHERE connector_id = $1
       UNION
       SELECT connector_instance_id, stream FROM lexical_search_meta WHERE connector_id = $1
       UNION
       SELECT connector_instance_id, stream FROM semantic_search_meta WHERE connector_id = $1
       UNION
       SELECT connector_instance_id, stream FROM semantic_search_backfill_progress WHERE connector_id = $1
     ) AS t
     ORDER BY connector_instance_id, stream`,
    [connectorId]
  );
  // Projection-only streams whose only trace is a semantic blob scope_key,
  // plus streams banked in a pending-teardown marker by an interrupted
  // teardown, must surface as well (see the SQLite arm).
  const blobPairs = await postgresQuery<{ connector_instance_id: string; scope_key: string }>(
    "SELECT DISTINCT connector_instance_id, scope_key FROM semantic_search_blob WHERE connector_id = $1",
    [connectorId]
  );
  const markerRows = await postgresQuery<{
    connector_instance_id: string;
    record_identity_pending_teardown: string | null;
  }>(
    `SELECT connector_instance_id, record_identity_pending_teardown FROM connector_instances
      WHERE connector_id = $1 AND record_identity_pending_teardown IS NOT NULL`,
    [connectorId]
  );
  const discoveredPairs = new Map<string, StreamNamespaceRow>();
  const addPair = (connectorInstanceId: string, stream: string) => {
    discoveredPairs.set(`${connectorInstanceId}\u0000${stream}`, {
      connector_instance_id: connectorInstanceId,
      stream,
    });
  };
  for (const row of pairsResult.rows) addPair(row.connector_instance_id, row.stream);
  // Instances whose only trace is a malformed marker or a malformed
  // scope_key must still be visited for a whole-instance teardown:
  // dropping them would leave the marker (and its publish deferral) or
  // the orphaned semantic rows in place forever.
  const wholeInstanceTeardownIds = new Set<string>();
  for (const row of blobPairs.rows) {
    const stream = streamFromScopeKey(row.scope_key);
    if (stream) addPair(row.connector_instance_id, stream);
    else wholeInstanceTeardownIds.add(row.connector_instance_id);
  }
  for (const row of markerRows.rows) {
    try {
      for (const stream of parsePendingTeardown(row.record_identity_pending_teardown)?.streams ?? []) {
        addPair(row.connector_instance_id, stream);
      }
    } catch {
      wholeInstanceTeardownIds.add(row.connector_instance_id);
    }
  }
  const allNamespaceRows = [...discoveredPairs.values()].sort(
    (a, b) =>
      a.connector_instance_id.localeCompare(b.connector_instance_id) || a.stream.localeCompare(b.stream)
  );
  const namespaceRows = instanceIdFilter
    ? allNamespaceRows.filter((row) => instanceIdFilter.has(row.connector_instance_id))
    : allNamespaceRows;
  const streams = Array.from(new Set(namespaceRows.map((row) => row.stream)));

  // Counted inside each stream's fenced delete transaction
  // (postgresDeleteAllRecords returns it), never before the fence.
  let deletedCount = 0;

  const streamsByInstance = new Map<string, string[]>();
  for (const row of namespaceRows) {
    const entries = streamsByInstance.get(row.connector_instance_id) ?? [];
    entries.push(row.stream);
    streamsByInstance.set(row.connector_instance_id, entries);
  }
  for (const connectorInstanceId of wholeInstanceTeardownIds) {
    if (instanceIdFilter && !instanceIdFilter.has(connectorInstanceId)) continue;
    if (!streamsByInstance.has(connectorInstanceId)) streamsByInstance.set(connectorInstanceId, []);
  }
  // Sequential, stop on first failure (see SQLite arm): a sibling
  // completing after a crash would lose its count to retry banking.
  for (const connectorInstanceId of [...streamsByInstance.keys()].sort()) {
    // biome-ignore lint/performance/noAwaitInLoops: one instance fence at a time, stop on first failure.
    await withConnectorInstanceWrite(connectorInstanceId, async () => {
      const instanceStreams = streamsByInstance.get(connectorInstanceId);
      if (!instanceStreams) {
        return;
      }
      const projection = await import("./postgres-search.ts");
      let teardownStreams = instanceStreams;
      let pendingMarker: string | null = null;
      let expectedGeneration: number | null = null;
      let markerDeletedCount = 0;
      let instanceDeletedCount = 0;
      let staleFence = false;
      const fenceCurrent = async (client: {
        query: <T>(sql: string, params: unknown[]) => Promise<{ rows: T[] }>;
      }): Promise<boolean> => {
        if (!pendingMarker) return true;
        const current = await client.query<{
          record_identity_generation: number | string;
          record_identity_pending_teardown: string | null;
        }>(
          `SELECT record_identity_generation, record_identity_pending_teardown FROM connector_instances
            WHERE connector_instance_id = $1 AND connector_id = $2 FOR UPDATE`,
          [connectorInstanceId, connectorId]
        );
        const row = current.rows[0];
        return (
          row !== undefined &&
          row.record_identity_pending_teardown === pendingMarker &&
          (expectedGeneration === null || Number(row.record_identity_generation) === expectedGeneration)
        );
      };
      const rearmSearchDirty = async () => {
        await withPostgresTransaction(
          async (client) => {
            for (const stream of teardownStreams) {
              // biome-ignore lint/performance/noAwaitInLoops: same transaction, stable stream order.
              await markSearchIndexDirtyPostgres(
                client,
                { connectorInstanceId, connectorId, stream },
                new Date().toISOString()
              );
            }
          },
          { lockConnectorInstanceId: connectorInstanceId }
        );
      };
      // Write/merge the pending-teardown marker inside the SAME
      // transaction as the durable deletes (mirroring SQLite): a
      // committed marker therefore always means the durable delete
      // committed. Writing the marker in an earlier committed
      // transaction let a crash (or a concurrent generation reconcile)
      // leave a marker whose redo path cleared it as if the durable
      // delete had happened, stranding the records permanently.
      crashPoint("connector-teardown:before-durable-delete");
      await withPostgresTransaction(
        async (client) => {
          const current = await client.query<{
            record_identity_generation: number | string;
            record_identity_pending_teardown: string | null;
          }>(
            `SELECT record_identity_generation, record_identity_pending_teardown FROM connector_instances
              WHERE connector_instance_id = $1 AND connector_id = $2 FOR UPDATE`,
            [connectorInstanceId, connectorId]
          );
          const row = current.rows[0];
          let existingMarker: PendingTeardown | null = null;
          let malformedMarker = false;
          if (row) {
            expectedGeneration = Number(row.record_identity_generation);
            try {
              existingMarker = parsePendingTeardown(row.record_identity_pending_teardown);
            } catch {
              malformedMarker = true;
              console.error(
                `Malformed pending-teardown marker for connector instance ${connectorInstanceId}; ` +
                  "surfacing the instance for whole-instance projection teardown and replacing the marker"
              );
            }
          }
          const projectionStreams =
            malformedMarker || wholeInstanceTeardownIds.has(connectorInstanceId)
              ? await postgresProjectionStreams(
                  RECORD_MAINTENANCE_SCOPE,
                  (sql, params) => client.query(sql, params),
                  connectorInstanceId
                )
              : [];
          teardownStreams = [
            ...new Set([...instanceStreams, ...projectionStreams, ...(existingMarker?.streams ?? [])]),
          ];
          // Durable deletes for every teardown stream commit or roll
          // back together with the marker write below; the search
          // projections are deleted later in fenced chunks, not here,
          // so a stale fence can still skip them. With no instance row
          // there is nowhere to store a marker, but the durable rows
          // are still deleted (the pre-marker behaviour).
          instanceDeletedCount = 0;
          for (const stream of instanceStreams) {
            // biome-ignore lint/performance/noAwaitInLoops: one fenced transaction, stable stream order.
            instanceDeletedCount += await deletePostgresRecordsWithinInstanceTransaction(
              RECORD_MAINTENANCE_SCOPE,
              client,
              connectorInstanceId,
              stream,
              { deleteSearchProjections: false }
            );
          }
          markerDeletedCount = (existingMarker?.deletedCount ?? 0) + instanceDeletedCount;
          if (row) {
            pendingMarker = JSON.stringify({ streams: teardownStreams, deletedCount: markerDeletedCount });
            await client.query(
              "UPDATE connector_instances SET record_identity_pending_teardown = $1 WHERE connector_instance_id = $2",
              [pendingMarker, connectorInstanceId]
            );
          }
          crashPoint("connector-teardown:before-commit");
        },
        { lockConnectorInstanceId: connectorInstanceId }
      );
      // Banking is deferred until the blob loop, fenced projection
      // chunks, malformed-scope purge and marker retirement below have
      // settled (see the SQLite arm): a stale fence means a newer owner
      // reports the marker count, so this caller reports 0.
      crashPoint("connector-teardown:after-durable-delete");
      await mapWithConcurrency(instanceStreams, 1, async (stream) => {
        await withPostgresTransaction(
          async (client) => {
            const unbound = await client.query<{ blob_id: string }>(
              "DELETE FROM blob_bindings WHERE connector_instance_id = $1 AND stream = $2 RETURNING blob_id",
              [connectorInstanceId, stream]
            );
            // Reclaim blobs this delete just unbound, mirroring
            // `deleteConnectionRecordRowsPostgres` (and SQLite's
            // `delete-blobs-by-instance.sql`). Dropping the bindings above without
            // this left the `blobs` rows behind permanently — nothing else in the
            // codebase collects orphans, so those bytes were junk forever.
            //
            // Refcount-gated, NOT supersede-and-delete. `blobs` is globally
            // content-addressed (the insert conflicts on `blob_id` alone, with no
            // connector or instance in the conflict target), so identical bytes
            // from a sibling connection share ONE row; and the FK from
            // `blob_bindings` is ON DELETE CASCADE, so an ungated delete here
            // would silently destroy a live sibling's binding. `NOT EXISTS`
            // deletes only rows no binding still references. Scoped to the rows
            // THIS delete unbound (above), not to rows this instance uploaded:
            // content addressing means the last connection to release a shared
            // row is often not the one that created it.
            await applyStoredByDeltasPostgres(
              client,
              await deleteUnreferencedBlobsPostgres(
                client,
                unbound.rows.map((row) => row.blob_id)
              )
            );
          },
          { lockConnectorInstanceId: connectorInstanceId }
        );
        crashPoint("connector-teardown:after-blob-delete");
        await markRetainedSizeStreamDirty({ connectorInstanceId, stream });
        crashPoint("connector-teardown:after-retained-dirty");
        // Parity with the SQLite arm above: a connector-wide record delete
        // changes this connection's count/stream evidence and must mark the
        // connector-summary evidence row dirty too, not just retained-size.
        // Missing this left Postgres deployments relying solely on
        // `classifyCandidate`'s checkpoint/count backstops to notice the
        // change (bounded staleness until the next full reconcile pass, not
        // permanent — but a real, avoidable honesty gap).
        await markConnectorSummaryEvidenceDirty({
          connectorInstanceId,
          reason: "bulk connector record delete changed connection count/stream evidence",
        });
        crashPoint("connector-teardown:after-summary-dirty");
      });
      // Fenced projection chunks, mirroring the generation path: each
      // stream's deletes run in a transaction that re-reads marker and
      // generation; a stale fence skips the remaining deletes (fresh
      // rows from a later ingest survive) and rearms search-dirty.
      if (!staleFence) {
        for (const stream of teardownStreams) {
          // biome-ignore lint/performance/noAwaitInLoops: chunked fenced transactions, stable stream order.
          staleFence = await withPostgresTransaction(
            async (client) => {
              if (!(await fenceCurrent(client))) return true;
              if (pendingTeardownChunkHookForTest) {
                await pendingTeardownChunkHookForTest({ backend: "postgres", connectorInstanceId, stream });
              }
              const target = { connectorId, connectorInstanceId, stream };
              await projection.postgresLexicalIndexDeleteByConnectorStreamWithClient(
                RECORD_MAINTENANCE_SCOPE,
                client,
                target
              );
              crashPoint("connector-teardown:after-lexical-delete");
              await projection.postgresSemanticIndexDeleteByConnectorStreamWithClient(
                RECORD_MAINTENANCE_SCOPE,
                client,
                target
              );
              crashPoint("connector-teardown:after-semantic-delete");
              return false;
            },
            { lockConnectorInstanceId: connectorInstanceId }
          );
          if (staleFence) break;
        }
      }
      if (!staleFence) {
        // Purge semantic blob rows whose scope_key names no stream:
        // the stream-prefix deletes above can never match them, so
        // delete them by instance inside the same fence.
        staleFence = await withPostgresTransaction(
          async (client) => {
            if (!(await fenceCurrent(client))) return true;
            const blobKeys = await client.query<{ scope_key: string }>(
              "SELECT DISTINCT scope_key FROM semantic_search_blob WHERE connector_instance_id = $1",
              [connectorInstanceId]
            );
            for (const { scope_key } of blobKeys.rows) {
              if (streamFromScopeKey(String(scope_key))) continue;
              // biome-ignore lint/performance/noAwaitInLoops: same transaction.
              await client.query(
                "DELETE FROM semantic_search_blob WHERE connector_instance_id = $1 AND scope_key = $2",
                [connectorInstanceId, scope_key]
              );
            }
            return false;
          },
          { lockConnectorInstanceId: connectorInstanceId }
        );
      }
      let retiredStale = false;
      if (staleFence) {
        await rearmSearchDirty();
      } else if (pendingMarker) {
        const markerToClear = pendingMarker;
        retiredStale = await withPostgresTransaction(
          async (client) => {
            if (!(await fenceCurrent(client))) return true;
            await client.query(
              "UPDATE connector_instances SET record_identity_pending_teardown = NULL WHERE connector_instance_id = $1 AND record_identity_pending_teardown = $2",
              [connectorInstanceId, markerToClear]
            );
            for (const stream of teardownStreams) {
              // biome-ignore lint/performance/noAwaitInLoops: same transaction, stable stream order.
              await markSearchIndexDirtyPostgres(
                client,
                { connectorInstanceId, connectorId, stream },
                new Date().toISOString()
              );
            }
            return false;
          },
          { lockConnectorInstanceId: connectorInstanceId }
        );
        if (retiredStale) await rearmSearchDirty();
      }
      if (!staleFence && !retiredStale) {
        // Bank the marker total exactly once (see the SQLite arm), then
        // reset the banked entry on retirement so a later teardown
        // reusing this progress with a smaller total still reports.
        const bankedTotal = pendingMarker ? markerDeletedCount : instanceDeletedCount;
        const alreadyBanked = progress?.bankedMarkerCounts?.[connectorInstanceId] ?? 0;
        const bankedContribution = Math.max(0, bankedTotal - alreadyBanked);
        deletedCount += bankedContribution;
        recordDeleteProgress(progress, bankedContribution, instanceStreams);
        if (progress?.bankedMarkerCounts) delete progress.bankedMarkerCounts[connectorInstanceId];
      }
    }, undefined, { purpose: "other" });
  }
  crashPoint("connector-teardown:after-instances");

  return progress ? { deletedCount: progress.deletedCount, streams: progress.streams } : { deletedCount, streams };
}

/**
 * Reconcile exactly one instance under the writer fence. A retry can only
 * enter a fresh transaction; an already-current checkpoint never deletes.
 */
interface PendingTeardown { streams: string[]; deletedCount: number }
function parsePendingTeardown(raw: string | null): PendingTeardown | null {
  if (raw === null) return null;
  const invalid = () => new Error("Malformed pending record identity teardown marker");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (!value || typeof value !== "object") throw invalid();
  const { streams, deletedCount } = value as { streams?: unknown; deletedCount?: unknown };
  if (
    !Array.isArray(streams) ||
    !streams.every((entry): entry is string => typeof entry === "string" && entry.length > 0) ||
    typeof deletedCount !== "number" ||
    !Number.isSafeInteger(deletedCount) ||
    deletedCount < 0
  ) {
    throw invalid();
  }
  return { streams, deletedCount };
}

let pendingTeardownPauseHookForTest: (() => Promise<void>) | null = null;
/** Test seam: pause after the checkpoint commit, before projection teardown. */
export function __setPendingTeardownPauseHookForTest(hook: (() => Promise<void>) | null): void {
  // Test-only by construction: a production caller must not be able to stall
  // teardown while it holds the instance write fence.
  if (process.env.NODE_ENV === "production") return;
  pendingTeardownPauseHookForTest = hook;
}

/** One fenced per-stream teardown chunk, as seen by the test hook below. */
export interface PendingTeardownChunkForTest {
  backend: "postgres" | "sqlite";
  connectorInstanceId: string;
  stream: string;
}

let pendingTeardownChunkHookForTest:
  | ((chunk: PendingTeardownChunkForTest) => void | Promise<void>)
  | null = null;
/**
 * Test seam: invoked INSIDE each per-stream teardown chunk's fenced
 * transaction, after the fence re-read passes and before that stream's
 * projection deletes — so a test can contend from a second real database
 * connection and prove the chunk really holds its write/row lock (a later
 * change that drops the fence then fails that test instead of silently
 * reopening the stale-teardown race). Postgres awaits the hook, so the
 * transaction stays open until the hook's contention attempt settles
 * (release by event, never a timer). SQLite's chunk is a synchronous
 * `writeTransaction`, so the hook must contend synchronously there: a
 * returned promise is not awaited and does not hold the lock.
 */
export function __setPendingTeardownChunkHookForTest(
  hook: ((chunk: PendingTeardownChunkForTest) => void | Promise<void>) | null
): void {
  // Test-only by construction, like the pause hook above: inert in
  // production even if a caller somehow reaches the setter.
  if (process.env.NODE_ENV === "production") return;
  pendingTeardownChunkHookForTest = hook;
}

/** Stream named by a semantic scope_key (JSON [stream, field]), if any. */
function streamFromScopeKey(scopeKey: string): string | null {
  try {
    const parsed: unknown = JSON.parse(scopeKey);
    // Accept only the exact shape the stream-delete prefix range
    // (["<stream>", ...) actually covers: ["items"], ["items",123] and
    // ["items","f","extra"] sort outside that range, so classifying
    // them as a valid stream scope would leave them unpurged forever.
    // An empty field string is still inside the prefix range.
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      typeof parsed[1] === "string"
    ) {
      return parsed[0];
    }
  } catch {
    // A malformed scope_key names no stream; the meta/backfill unions
    // still cover every stream the semantic index tracks structurally.
  }
  return null;
}

async function postgresProjectionStreams(
  system: SystemScope,
  query: (sql: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>,
  connectorInstanceId: string
): Promise<string[]> {
  requireSystemScope(system);
  const rows = await query(
    `SELECT stream FROM lexical_search_index WHERE connector_instance_id = $1
      UNION SELECT stream FROM lexical_search_meta WHERE connector_instance_id = $1
      UNION SELECT stream FROM semantic_search_meta WHERE connector_instance_id = $1
      UNION SELECT stream FROM semantic_search_backfill_progress WHERE connector_instance_id = $1`,
    [connectorInstanceId]
  );
  const streams = new Set(rows.rows.map((row) => String(row.stream)));
  const blobs = await query(
    "SELECT DISTINCT scope_key FROM semantic_search_blob WHERE connector_instance_id = $1",
    [connectorInstanceId]
  );
  for (const { scope_key } of blobs.rows) {
    const stream = streamFromScopeKey(String(scope_key));
    if (stream) streams.add(stream);
  }
  return [...streams];
}

function sqliteVecTableExists(): boolean {
  return Boolean(
    getDb()
      .prepare("SELECT 1 AS one FROM sqlite_master WHERE type IN ('table', 'view') AND name = 'semantic_search_vec'")
      .get()
  );
}

/** SQLite mirror of postgresProjectionStreams: projection-only streams. */
function sqliteProjectionStreams(system: SystemScope, connectorInstanceId: string): string[] {
  requireSystemScope(system);
  const rows = getDb().prepare(
    `SELECT stream FROM lexical_search_index WHERE connector_instance_id = ?
      UNION SELECT stream FROM lexical_search_meta WHERE connector_instance_id = ?
      UNION SELECT stream FROM semantic_search_meta WHERE connector_instance_id = ?
      UNION SELECT stream FROM semantic_search_backfill_progress WHERE connector_instance_id = ?`
  ).all(connectorInstanceId, connectorInstanceId, connectorInstanceId, connectorInstanceId) as Array<{ stream: string }>;
  const streams = new Set(rows.map((row) => String(row.stream)));
  // Scope-key-only leftovers: blob rows, rowid sidecar rows, and vec rows
  // whose sidecar is already gone must all name their stream, or the
  // pending-teardown marker can retire with semantic rows left behind.
  const blobKeys = getDb().prepare(
    "SELECT DISTINCT scope_key FROM semantic_search_blob WHERE connector_instance_id = ?"
  ).all(connectorInstanceId) as Array<{ scope_key: string }>;
  const rowidKeys = getDb().prepare(
    "SELECT DISTINCT scope_key FROM semantic_search_rowid WHERE connector_instance_id = ?"
  ).all(connectorInstanceId) as Array<{ scope_key: string }>;
  const vecKeys = sqliteVecTableExists()
    ? (getDb().prepare(
        "SELECT DISTINCT scope_key FROM semantic_search_vec WHERE connector_instance_id = ?"
      ).all(connectorInstanceId) as Array<{ scope_key: string }>)
    : [];
  for (const { scope_key } of [...blobKeys, ...rowidKeys, ...vecKeys]) {
    const stream = streamFromScopeKey(String(scope_key));
    if (stream) streams.add(stream);
  }
  return [...streams];
}

/**
 * Every (instance, stream) pair with lexical/semantic projection rows for
 * a connector type, including projection-only streams whose record family
 * is already gone. Connector-wide counterpart of sqliteProjectionStreams.
 */
function sqliteConnectorProjectionPairs(system: SystemScope, connectorId: string): StreamNamespaceRow[] {
  requireSystemScope(system);
  const pairs = getDb().prepare(
    `SELECT connector_instance_id, stream FROM lexical_search_index WHERE connector_id = ?
      UNION SELECT connector_instance_id, stream FROM lexical_search_meta WHERE connector_id = ?
      UNION SELECT connector_instance_id, stream FROM semantic_search_meta WHERE connector_id = ?
      UNION SELECT connector_instance_id, stream FROM semantic_search_backfill_progress WHERE connector_id = ?`
  ).all(connectorId, connectorId, connectorId, connectorId) as StreamNamespaceRow[];
  const blobKeys = getDb().prepare(
    "SELECT DISTINCT connector_instance_id, scope_key FROM semantic_search_blob WHERE connector_id = ?"
  ).all(connectorId) as Array<{ connector_instance_id: string; scope_key: string }>;
  const rowidKeys = getDb().prepare(
    "SELECT DISTINCT connector_instance_id, scope_key FROM semantic_search_rowid WHERE connector_id = ?"
  ).all(connectorId) as Array<{ connector_instance_id: string; scope_key: string }>;
  const vecKeys = sqliteVecTableExists()
    ? (getDb().prepare(
        "SELECT DISTINCT connector_instance_id, scope_key FROM semantic_search_vec WHERE connector_id = ?"
      ).all(connectorId) as Array<{ connector_instance_id: string; scope_key: string }>)
    : [];
  for (const row of [...blobKeys, ...rowidKeys, ...vecKeys]) {
    const stream = streamFromScopeKey(String(row.scope_key));
    if (stream) pairs.push({ connector_instance_id: row.connector_instance_id, stream });
  }
  return pairs;
}

function sqliteReadRecordIdentityGeneration(
  system: SystemScope,
  connectorInstanceId: string,
  connectorId: string
): number | null {
  requireSystemScope(system);
  const row = getDb()
    .prepare(
      "SELECT record_identity_generation FROM connector_instances WHERE connector_instance_id = ? AND connector_id = ?"
    )
    .get(connectorInstanceId, connectorId) as { record_identity_generation: number } | undefined;
  return row?.record_identity_generation ?? null;
}
function sqliteTeardownFenceCurrent(
  system: SystemScope,
  connectorInstanceId: string,
  connectorId: string,
  pendingMarker: string | null,
  expectedGeneration: number | null
): boolean {
  requireSystemScope(system);
  const row = getDb()
    .prepare(
      "SELECT record_identity_generation, record_identity_pending_teardown FROM connector_instances WHERE connector_instance_id = ? AND connector_id = ?"
    )
    .get(connectorInstanceId, connectorId) as
    | { record_identity_generation: number; record_identity_pending_teardown: string | null }
    | undefined;
  if (!row) return true;
  return (
    row.record_identity_pending_teardown === pendingMarker &&
    (expectedGeneration === null || row.record_identity_generation === expectedGeneration)
  );
}
function sqliteReadPendingTeardownMarker(
  system: SystemScope,
  connectorInstanceId: string
): { record_identity_pending_teardown: string | null } | undefined {
  requireSystemScope(system);
  return getDb()
    .prepare("SELECT record_identity_pending_teardown FROM connector_instances WHERE connector_instance_id = ?")
    .get(connectorInstanceId) as { record_identity_pending_teardown: string | null } | undefined;
}

function sqliteWritePendingTeardownMarker(system: SystemScope, connectorInstanceId: string, marker: string): void {
  requireSystemScope(system);
  getDb()
    .prepare("UPDATE connector_instances SET record_identity_pending_teardown = ? WHERE connector_instance_id = ?")
    .run(marker, connectorInstanceId);
}

/** Clears exactly `marker`; a newer marker that replaced it is left for its owner. True when cleared. */
function sqliteRetirePendingTeardownMarker(system: SystemScope, connectorInstanceId: string, marker: string): boolean {
  requireSystemScope(system);
  return (
    getDb()
      .prepare(
        `UPDATE connector_instances SET record_identity_pending_teardown = NULL
          WHERE connector_instance_id = ? AND record_identity_pending_teardown = ?`
      )
      .run(connectorInstanceId, marker).changes === 1
  );
}

/** Instances needing whole-instance teardown: malformed marker or malformed scope_key only. */
function sqliteWholeInstanceTeardownIds(system: SystemScope, connectorId: string): string[] {
  requireSystemScope(system);
  const ids = new Set<string>();
  const markerRows = getDb().prepare(
    `SELECT connector_instance_id, record_identity_pending_teardown FROM connector_instances
      WHERE connector_id = ? AND record_identity_pending_teardown IS NOT NULL`
  ).all(connectorId) as Array<{ connector_instance_id: string; record_identity_pending_teardown: string | null }>;
  for (const row of markerRows) {
    try {
      parsePendingTeardown(row.record_identity_pending_teardown);
    } catch {
      ids.add(row.connector_instance_id);
    }
  }
  const keyRows = [
    ...(getDb().prepare("SELECT DISTINCT connector_instance_id, scope_key FROM semantic_search_blob WHERE connector_id = ?").all(connectorId) as Array<{ connector_instance_id: string; scope_key: string }>),
    ...(getDb().prepare("SELECT DISTINCT connector_instance_id, scope_key FROM semantic_search_rowid WHERE connector_id = ?").all(connectorId) as Array<{ connector_instance_id: string; scope_key: string }>),
    ...(sqliteVecTableExists()
      ? (getDb().prepare("SELECT DISTINCT connector_instance_id, scope_key FROM semantic_search_vec WHERE connector_id = ?").all(connectorId) as Array<{ connector_instance_id: string; scope_key: string }>)
      : []),
  ];
  for (const row of keyRows) {
    if (!streamFromScopeKey(String(row.scope_key))) ids.add(row.connector_instance_id);
  }
  return [...ids];
}
/** Delete this instance's vec/blob/rowid rows whose scope_key names no stream. Caller holds the fence. */
function sqliteDeleteMalformedScopeKeyRows(system: SystemScope, connectorInstanceId: string): void {
  requireSystemScope(system);
  const tables = ["semantic_search_blob", "semantic_search_rowid", ...(sqliteVecTableExists() ? ["semantic_search_vec"] : [])];
  for (const table of tables) {
    const keys = getDb().prepare(`SELECT DISTINCT scope_key FROM ${table} WHERE connector_instance_id = ?`).all(connectorInstanceId) as Array<{ scope_key: string }>;
    for (const { scope_key } of keys) {
      if (streamFromScopeKey(String(scope_key))) continue;
      getDb().prepare(`DELETE FROM ${table} WHERE connector_instance_id = ? AND scope_key = ?`).run(connectorInstanceId, scope_key);
    }
  }
}
/** (Instance, stream) pairs banked in pending-teardown markers. */
function sqlitePendingTeardownPairs(system: SystemScope, connectorId: string): StreamNamespaceRow[] {
  requireSystemScope(system);
  const rows = getDb().prepare(
    `SELECT connector_instance_id, record_identity_pending_teardown FROM connector_instances
      WHERE connector_id = ? AND record_identity_pending_teardown IS NOT NULL`
  ).all(connectorId) as Array<{
    connector_instance_id: string;
    record_identity_pending_teardown: string | null;
  }>;
  const pairs: StreamNamespaceRow[] = [];
  for (const row of rows) {
    try {
      for (const stream of parsePendingTeardown(row.record_identity_pending_teardown)?.streams ?? []) {
        pairs.push({ connector_instance_id: row.connector_instance_id, stream });
      }
    } catch {
      // A malformed marker names no recoverable streams.
    }
  }
  return pairs;
}

export function reconcileInstanceRecordIdentity(connectorId: string, connectorInstanceId: string, generation: number) {
  return reconcileRecordIdentityUnderScope(RECORD_MAINTENANCE_SCOPE, connectorId, connectorInstanceId, generation);
}

async function reconcileRecordIdentityUnderScope(
  scope: SystemScope, connectorId: string, connectorInstanceId: string, generation: number,
): Promise<{ advanced: boolean; instanceFound: boolean; deletedCount: number; streams: string[] }> {
  requireSystemScope(scope);
  const storageConnectorId = canonicalConnectorKey(connectorId) ?? connectorId;
  const postgres = isPostgresStorageBackend();
  let expectedMarker: string | null = null;
  let expectedGeneration: number | null = null;
  // Only the checkpoint runs under the instance write gate. Holding the
  // gate across the whole teardown would refuse same-generation ingest
  // for its full duration (and forever against the test pause seam);
  // after the checkpoint commit the pending marker defers projection
  // publish, Postgres chunks fence under the advisory lock, and SQLite
  // chunks re-acquire the gate per stream below.
  const result = await withConnectorInstanceWrite(connectorInstanceId, async () => {
    const unchanged = { advanced: false, instanceFound: true, deletedCount: 0, streams: [] as string[] };
    const missing = { ...unchanged, instanceFound: false };
    return postgres ? await withPostgresTransaction(async client => {
      const current = await client.query<{ record_identity_generation: number | string; record_identity_pending_teardown: string | null }>(
        `SELECT record_identity_generation, record_identity_pending_teardown FROM connector_instances
          WHERE connector_instance_id = $1 AND connector_id = $2 FOR UPDATE`,
        [connectorInstanceId, storageConnectorId]
      );
      const row = current.rows[0];
      if (!row) return missing;
      const pending = parsePendingTeardown(row.record_identity_pending_teardown);
      if (Number(row.record_identity_generation) >= generation) {
        if (pending) {
          expectedMarker = row.record_identity_pending_teardown;
          expectedGeneration = Number(row.record_identity_generation);
          // Union in projection streams: a marker written by an older
          // server may not list projection-only streams. Safe because
          // publish is deferred while the marker exists.
          const projectionStreams = await postgresProjectionStreams(
            scope,
            (sql, params) => client.query(sql, params as never[]),
            connectorInstanceId
          );
          const streams = [...new Set([...pending.streams, ...projectionStreams])];
          return { ...unchanged, deletedCount: pending.deletedCount, streams, pendingTeardown: true };
        }
        return unchanged;
      }
      const pairs = await client.query<{ stream: string }>(
        `SELECT stream FROM records WHERE connector_instance_id = $1
          UNION SELECT stream FROM record_changes WHERE connector_instance_id = $1
          UNION SELECT stream FROM version_counter WHERE connector_instance_id = $1
          UNION SELECT stream FROM blob_bindings WHERE connector_instance_id = $1
          ORDER BY stream`,
        [connectorInstanceId]
      );
      const streams = pairs.rows.map(pair => pair.stream);
      let deletedCount = 0;
      crashPoint("connector-teardown:before-durable-delete");
      for (const stream of streams) {
        // biome-ignore lint/performance/noAwaitInLoops: one fenced transaction, in stable stream order.
        deletedCount += await deletePostgresRecordsWithinInstanceTransaction(scope, client, connectorInstanceId, stream, { deleteSearchProjections: false });
      }
      const unbound = await client.query<{ blob_id: string }>(
        "DELETE FROM blob_bindings WHERE connector_instance_id = $1 RETURNING blob_id", [connectorInstanceId]
      );
      await applyStoredByDeltasPostgres(client, await deleteUnreferencedBlobsPostgres(client, unbound.rows.map(row => row.blob_id)));
      const projectionStreams = await postgresProjectionStreams(
        scope,
        (sql, params) => client.query(sql, params as never[]),
        connectorInstanceId
      );
      const teardownStreams = [...new Set([...streams, ...projectionStreams, ...(pending?.streams ?? [])])];
      expectedMarker = JSON.stringify({ streams: teardownStreams, deletedCount: (pending?.deletedCount ?? 0) + deletedCount });
      expectedGeneration = generation;
      await client.query(
        "UPDATE connector_instances SET record_identity_generation = $1, record_identity_pending_teardown = $3 WHERE connector_instance_id = $2 AND record_identity_generation < $1",
        [generation, connectorInstanceId, expectedMarker]
      );
      crashPoint("connector-teardown:before-commit");
      return { advanced: true, instanceFound: true, deletedCount: (pending?.deletedCount ?? 0) + deletedCount, streams: teardownStreams, pendingTeardown: true };
    }, { lockConnectorInstanceId: connectorInstanceId }) : writeTransaction(() => {
      const current = getDb().prepare(
        "SELECT record_identity_generation, record_identity_pending_teardown FROM connector_instances WHERE connector_instance_id = ? AND connector_id = ?"
      ).get(connectorInstanceId, storageConnectorId) as { record_identity_generation: number; record_identity_pending_teardown: string | null } | undefined;
      if (!current) return missing;
      const pending = parsePendingTeardown(current.record_identity_pending_teardown);
      if (current.record_identity_generation >= generation) {
        if (pending) {
          expectedMarker = current.record_identity_pending_teardown;
          expectedGeneration = current.record_identity_generation;
          // Union in projection streams for old markers (see Postgres).
          const streams = [...new Set([...pending.streams, ...sqliteProjectionStreams(scope, connectorInstanceId)])];
          return { ...unchanged, deletedCount: pending.deletedCount, streams, pendingTeardown: true };
        }
        return unchanged;
      }
      // Same union discovery as the Postgres checkpoint: a stream whose
      // live records were already pruned but which still has history, a
      // version counter, or blob bindings must surface, or its counter /
      // history / bindings survive and its reset generation never advances.
      const streams = (getDb().prepare(
        `SELECT stream FROM records WHERE connector_instance_id = ?
          UNION SELECT stream FROM record_changes WHERE connector_instance_id = ?
          UNION SELECT stream FROM version_counter WHERE connector_instance_id = ?
          UNION SELECT stream FROM blob_bindings WHERE connector_instance_id = ?
          ORDER BY stream`
      ).all(connectorInstanceId, connectorInstanceId, connectorInstanceId, connectorInstanceId) as Array<{ stream: string }>)
        .map(row => row.stream);
      // Live rows only, matching the Postgres checkpoint count.
      const deletedCount =
        getOne<CountRow>(referenceQueries.recordsDeleteCountLiveRecordsByInstance, [connectorInstanceId])?.count ?? 0;
      crashPoint("connector-teardown:before-durable-delete");
      advanceSqliteRecordResetGenerationForStreams(connectorInstanceId, streams);
      for (const stream of streams) {
        exec(referenceQueries.recordsDeleteDeleteRecordsByStream, [connectorInstanceId, stream]);
        exec(referenceQueries.recordsDeleteDeleteRecordChangesByStream, [connectorInstanceId, stream]);
        exec(referenceQueries.recordsDeleteDeleteVersionCounterByStream, [connectorInstanceId, stream]);
        deleteSqliteBlobBindingsAndOrphans(connectorInstanceId, stream);
      }
      exec(referenceQueries.connectorInstancesSetRecordIdentityGeneration, [generation, connectorInstanceId, generation]);
      const teardownStreams = [...new Set([...streams, ...sqliteProjectionStreams(scope, connectorInstanceId), ...(pending?.streams ?? [])])];
      expectedMarker = JSON.stringify({ streams: teardownStreams, deletedCount: (pending?.deletedCount ?? 0) + deletedCount });
      expectedGeneration = generation;
      getDb().prepare("UPDATE connector_instances SET record_identity_pending_teardown = ? WHERE connector_instance_id = ?").run(expectedMarker, connectorInstanceId);
      crashPoint("connector-teardown:before-commit");
      return { advanced: true, instanceFound: true, deletedCount: (pending?.deletedCount ?? 0) + deletedCount, streams: teardownStreams, pendingTeardown: true };
    });
  }, undefined, { purpose: "other" });
  return await (async () => {
    if (!result.advanced && !("pendingTeardown" in result && result.pendingTeardown)) return result;
    crashPoint("connector-teardown:after-checkpoint-commit");
    if (pendingTeardownPauseHookForTest) await pendingTeardownPauseHookForTest();
    // Rebuildable projections; the durable pending-teardown marker (written
    // in the checkpoint transaction) is cleared only after this succeeds,
    // so a crash/failure here is retried on the next reconcile/start.
    // Dirty markers are safe to write before the fence: they only schedule
    // rebuilds. Enumerate projection-only streams here too so they are
    // dirtied; the locked transaction below re-enumerates before deleting.
    // Enumerate once: the checkpoint marker already carries every
    // projection stream (redo unions the marker's streams with a fresh
    // projection enumeration for old markers), so neither dirty marking
    // nor the fence re-enumerates. Publish is deferred while the marker
    // exists, so no same-generation rows are written after the checkpoint.
    const dirtyStreams = result.streams;
    await mapWithConcurrency(dirtyStreams, 1, async stream => {
      await markRetainedSizeStreamDirty({ connectorInstanceId, stream });
      await markConnectorSummaryEvidenceDirty({ connectorInstanceId, reason: "record identity generation advanced" });
    });
    if (postgres) {
      // Fence: projection teardown and the marker clear happen in ONE
      // transaction under the per-instance advisory lock. Re-read the
      // marker and generation under the lock; if a newer generation has
      // superseded this teardown, skip the deletes and the clear so the
      // newer generation's search rows and marker survive.
      const projection = await import("./postgres-search.ts");
      // Chunked: one short fenced transaction per stream, so a large
      // instance never holds the advisory/row locks for the whole
      // teardown. The fence is re-checked in every chunk; a crash or a
      // stale fence mid-way leaves the marker for an idempotent redo.
      let stale = false;
      for (const stream of result.streams) {
        // biome-ignore lint/performance/noAwaitInLoops: chunked fenced transactions, in stable stream order.
        stale = await withPostgresTransaction(async client => {
          const current = await client.query<{ record_identity_generation: number | string; record_identity_pending_teardown: string | null }>(
            `SELECT record_identity_generation, record_identity_pending_teardown FROM connector_instances
              WHERE connector_instance_id = $1 AND connector_id = $2 FOR UPDATE`,
            [connectorInstanceId, storageConnectorId]
          );
          const row = current.rows[0];
          if (!row || row.record_identity_pending_teardown !== expectedMarker ||
              Number(row.record_identity_generation) !== expectedGeneration) {
            return true;
          }
          if (pendingTeardownChunkHookForTest) {
            await pendingTeardownChunkHookForTest({ backend: "postgres", connectorInstanceId, stream });
          }
          const target = { connectorId: storageConnectorId, connectorInstanceId, stream };
          // Purge persisted rows even when runtime embedding is switched off.
          await projection.postgresLexicalIndexDeleteByConnectorStreamWithClient(scope, client, target);
          crashPoint("connector-teardown:after-lexical-delete");
          await projection.postgresSemanticIndexDeleteByConnectorStreamWithClient(scope, client, target);
          crashPoint("connector-teardown:after-semantic-delete");
          return false;
        }, { lockConnectorInstanceId: connectorInstanceId });
        if (stale) break;
      }
      if (!stale) {
        // Purge semantic blob rows whose scope_key names no covered
        // stream shape, inside the same fence (mirroring the
        // connector-wide path): the stream-prefix deletes above can
        // never match them, and this must run even when no stream
        // chunk ran.
        stale = await withPostgresTransaction(async client => {
          const current = await client.query<{ record_identity_generation: number | string; record_identity_pending_teardown: string | null }>(
            `SELECT record_identity_generation, record_identity_pending_teardown FROM connector_instances
              WHERE connector_instance_id = $1 AND connector_id = $2 FOR UPDATE`,
            [connectorInstanceId, storageConnectorId]
          );
          const row = current.rows[0];
          if (!row || row.record_identity_pending_teardown !== expectedMarker ||
              Number(row.record_identity_generation) !== expectedGeneration) {
            return true;
          }
          const blobKeys = await client.query<{ scope_key: string }>(
            "SELECT DISTINCT scope_key FROM semantic_search_blob WHERE connector_instance_id = $1",
            [connectorInstanceId]
          );
          for (const { scope_key } of blobKeys.rows) {
            if (streamFromScopeKey(String(scope_key))) continue;
            // biome-ignore lint/performance/noAwaitInLoops: same transaction.
            await client.query(
              "DELETE FROM semantic_search_blob WHERE connector_instance_id = $1 AND scope_key = $2",
              [connectorInstanceId, scope_key]
            );
          }
          return false;
        }, { lockConnectorInstanceId: connectorInstanceId });
      }
      if (!stale) {
        stale = await withPostgresTransaction(async client => {
          const current = await client.query<{ record_identity_generation: number | string; record_identity_pending_teardown: string | null }>(
            `SELECT record_identity_generation, record_identity_pending_teardown FROM connector_instances
              WHERE connector_instance_id = $1 AND connector_id = $2 FOR UPDATE`,
            [connectorInstanceId, storageConnectorId]
          );
          const row = current.rows[0];
          if (!row || row.record_identity_pending_teardown !== expectedMarker ||
              Number(row.record_identity_generation) !== expectedGeneration) {
            return true;
          }
          await client.query(
            "UPDATE connector_instances SET record_identity_pending_teardown = NULL WHERE connector_instance_id = $1 AND record_identity_pending_teardown = $2",
            [connectorInstanceId, expectedMarker]
          );
          // Rearm search-dirty atomically with marker retirement: a
          // reconciler may have rebuilt (and consumed the dirty revision
          // for) rows this teardown then deleted, so surviving durable
          // records must be re-dirtied in this same transaction. The
          // revision bump also invalidates any in-flight reconciler clear.
          for (const stream of result.streams) {
            // biome-ignore lint/performance/noAwaitInLoops: same transaction, stable stream order.
            await markSearchIndexDirtyPostgres(
              client,
              { connectorInstanceId, connectorId: storageConnectorId, stream },
              new Date().toISOString()
            );
          }
          return false;
        }, { lockConnectorInstanceId: connectorInstanceId });
      }
      // Stale at any point: the newer marker's owner reports the count
      // when its teardown completes, so this pass must report 0 whether
      // it advanced the generation itself or was redoing a marker.
      if (stale) return { ...result, deletedCount: 0 };
      return result;
    }
    // SQLite fence, mirroring Postgres: fence re-read and the deletes it
    // guards run in ONE immediate write transaction with synchronous
    // statements, so another process cannot advance to a newer
    // generation (and rebuild its search rows) between the check and
    // the deletes — the in-process gate alone cannot stop that. On
    // mismatch skip the remaining deletes and the clear, and zero the
    // count whenever stale so the reconcile caller does not double-count.
    // Load the sync delete variants before opening any transaction: the
    // dynamic import is the only await, and it happens outside the fence.
    const lexicalSync = (await import(LEXICAL_INDEX_MODULE)).lexicalIndexDeleteByConnectorStreamSync;
    const semanticSync = (await import(SEMANTIC_INDEX_MODULE)).semanticIndexDeleteByConnectorStreamSync;
    const sqliteFenceCurrent = () => {
      const row = getDb().prepare(
        "SELECT record_identity_generation, record_identity_pending_teardown FROM connector_instances WHERE connector_instance_id = ? AND connector_id = ?"
      ).get(connectorInstanceId, storageConnectorId) as { record_identity_generation: number; record_identity_pending_teardown: string | null } | undefined;
      return row !== undefined && row.record_identity_pending_teardown === expectedMarker &&
        row.record_identity_generation === expectedGeneration;
    };
    let sqliteStale = false;
    for (const stream of result.streams) {
      // Re-acquire the gate per stream so same-process writers are
      // admitted between streams; cross-process atomicity comes from
      // the write transaction inside.
      // biome-ignore lint/performance/noAwaitInLoops: chunked fenced deletes, in stable stream order.
      sqliteStale = await withConnectorInstanceWrite(connectorInstanceId, async () =>
        writeTransaction(() => {
          if (!sqliteFenceCurrent()) return true;
          // Synchronous contention only (see the hook's doc): this call
          // runs while the immediate write transaction holds the lock.
          pendingTeardownChunkHookForTest?.({ backend: "sqlite", connectorInstanceId, stream });
          const target = { connectorId: storageConnectorId, connectorInstanceId, stream };
          lexicalSync(scope, target);
          crashPoint("connector-teardown:after-lexical-delete");
          semanticSync(scope, target);
          crashPoint("connector-teardown:after-semantic-delete");
          return false;
        }), undefined, { purpose: "other" });
      if (sqliteStale) break;
    }
    if (!sqliteStale) {
      // Malformed-scope purge inside the fence, mirroring Postgres
      // above; runs even when no stream chunk ran.
      sqliteStale = await withConnectorInstanceWrite(connectorInstanceId, async () =>
        writeTransaction(() => {
          if (!sqliteFenceCurrent()) return true;
          sqliteDeleteMalformedScopeKeyRows(scope, connectorInstanceId);
          return false;
        }), undefined, { purpose: "other" });
    }
    if (!sqliteStale) {
      sqliteStale = await withConnectorInstanceWrite(connectorInstanceId, async () =>
        // Fence check, marker retirement and search-dirty rearm in ONE
        // write transaction (mirrors Postgres): rows a reconciler
        // rebuilt during the pending teardown were deleted above, so
        // surviving records must be re-dirtied atomically with the
        // clear. The UPDATE matches the exact instance, connector,
        // generation and marker, so a coinciding marker from a newer
        // generation can never be cleared by this stale teardown.
        writeTransaction(() => {
          if (!sqliteFenceCurrent()) return true;
          const retired = getDb().prepare(
            `UPDATE connector_instances SET record_identity_pending_teardown = NULL
              WHERE connector_instance_id = ? AND connector_id = ?
                AND record_identity_generation = ? AND record_identity_pending_teardown = ?`
          ).run(connectorInstanceId, storageConnectorId, expectedGeneration, expectedMarker);
          if (retired.changes !== 1) return true;
          for (const stream of result.streams) {
            markSearchIndexDirtySqlite(
              { connectorId: storageConnectorId, connectorInstanceId, stream },
              new Date().toISOString()
            );
          }
          return false;
        }), undefined, { purpose: "other" });
    }
    if (sqliteStale) return { ...result, deletedCount: 0 };
    return result;
  })();
}

interface RecordIdentityGenerationRow {
  connector_instance_id: string;
  record_identity_generation: number | string;
  record_identity_pending_teardown?: string | null;
}

/**
 * Every instance's `record_identity_generation` checkpoint for a connector
 * type. Consumed by the generic (connector-agnostic) manifest reconcile
 * pass to decide, per instance, whether it is behind the shipped manifest's
 * declared `capabilities.record_identity.generation` — the reconcile code
 * itself never learns what "generation" means for any specific connector,
 * only that these are two integers to compare. See
 * `ensureRecordIdentityGenerationColumn` in db.ts for the column design.
 */
export function listRecordIdentityGenerationsByConnector(connectorId: string) {
  return listRecordIdentityGenerationsUnderScope(RECORD_MAINTENANCE_SCOPE, connectorId);
}

async function listRecordIdentityGenerationsUnderScope(
  scope: SystemScope, connectorId: string
): Promise<Array<{ connectorInstanceId: string; generation: number; pendingTeardown: boolean }>> {
  requireSystemScope(scope);
  const storageConnectorId = canonicalConnectorKey(connectorId) ?? connectorId;
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<RecordIdentityGenerationRow>(
      "SELECT connector_instance_id, record_identity_generation, record_identity_pending_teardown FROM connector_instances WHERE connector_id = $1 ORDER BY connector_instance_id ASC",
      [storageConnectorId]
    );
    return result.rows.map((row) => ({
      connectorInstanceId: row.connector_instance_id,
      generation: Number(row.record_identity_generation),
      pendingTeardown: row.record_identity_pending_teardown != null,
    }));
  }
  const rows = getDb().prepare(
    "SELECT connector_instance_id, record_identity_generation, record_identity_pending_teardown FROM connector_instances WHERE connector_id = ? ORDER BY connector_instance_id ASC"
  ).all(storageConnectorId) as RecordIdentityGenerationRow[];
  return rows.map((row) => ({
    connectorInstanceId: row.connector_instance_id,
    generation: Number(row.record_identity_generation),
    pendingTeardown: row.record_identity_pending_teardown != null,
  }));
}

/**
 * Set a single instance's `record_identity_generation` checkpoint to
 * `generation`. Called only AFTER that instance's records have been
 * successfully invalidated (or on first registration, when there is
 * nothing to invalidate) so the checkpoint always reflects what the
 * instance's data actually reflects.
 */
export async function setRecordIdentityGeneration(connectorInstanceId: string, generation: number): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      "UPDATE connector_instances SET record_identity_generation = $1 WHERE connector_instance_id = $2 AND record_identity_generation < $1",
      [generation, connectorInstanceId]
    );
    return;
  }
  exec(referenceQueries.connectorInstancesSetRecordIdentityGeneration, [generation, connectorInstanceId, generation]);
}

/**
 * Records-side building blocks for the owner-agent connection-delete cascade
 * (`add-owner-connection-delete-contract`), keyed STRICTLY on a single
 * connector_instance_id. Unlike `deleteAllRecords` (one stream) and
 * `deleteAllRecordsForConnector` (connector-WIDE, across sibling connections),
 * these erase every stream for exactly one connection and NEVER widen to
 * connector_id — deleting one connection leaves sibling connections of the same
 * connector type fully intact (invariant I1).
 *
 * The cascade is split into three explicit phases so the STORE can run the
 * source-of-truth row deletes in the SAME transaction as its own row/schedule/
 * device cleanup — making the whole durable cascade atomic (invariant I8),
 * not two independently-committed transactions:
 *
 *   1. enumerateConnectionStreams(target)            — pre-commit bounded read
 *   2. deleteConnectionRecordRows{Sqlite,Postgres}() — the record-family DELETEs,
 *      run INSIDE the store's transaction (no transaction of their own)
 *   3. teardownConnectionSearchProjection(...)       — post-commit projection
 *      teardown + dirty markers
 *
 * What phase 2 erases (all by connector_instance_id):
 *   - records, record_changes, version_counter   (the record + history spine)
 *   - blob_bindings, blobs                        (this connection's blobs)
 *   - connector_attention_records                 (open attention for it)
 *
 * What these helpers do NOT touch: connector_instances row, connector_schedules,
 * controller_active_runs, device_source_instances, spine_events, grants. The
 * store owns the row + schedule + device back-ref (now in the SAME transaction);
 * controller_active_runs is never erased (an in-flight run is REFUSED, not
 * deleted); the audit spine + grants are deliberately preserved.
 *
 * Transactionality (invariant I8): phase 2's record-family deletes carry NO
 * transaction of their own. The store calls them inside its single
 * `writeTransaction` / `withPostgresTransaction`, alongside the schedule +
 * device back-ref + connector_instances row deletes, so the ENTIRE
 * source-of-truth cascade commits or rolls back as one unit. A failure anywhere
 * in the cascade — record purge OR schedule/device/row cleanup — leaves the
 * connection fully intact: row present, data present, schedule present.
 *
 * Phase 3 (search indices) is a REBUILDABLE projection of `records` (the SQLite
 * semantic path maintains a vec0 rowid sidecar that a flat by-instance DELETE
 * cannot tear down correctly), so it is torn down per-stream AFTER the durable
 * commit through the proven stream-scoped helpers. A phase-3 failure after the
 * commit leaves orphaned index rows pointing at gone records — a derived-cache
 * inconsistency (the records are gone, so a lookup returns nothing), recoverable
 * by reindex, NOT a data-integrity loss and NOT a reason to report the committed
 * source-of-truth delete as failed. The durable delete is already committed.
 */

/**
 * Domain-local store for the connection-delete stream enumeration read.
 *
 * Selected once via `isPostgresStorageBackend()`. Each adapter performs the
 * dialect-specific DISTINCT-stream read verbatim and returns RAW rows (each
 * carrying a `stream` field); the caller owns the `.map((row) => row.stream)`
 * shaping so the two adapters stay thin and dialect-only.
 */
function createConnectionStreamStore(): ConnectionStreamStore {
  if (isPostgresStorageBackend()) {
    return {
      async listInstanceStreams(connectorInstanceId: string): Promise<readonly ConnectionStreamRow[]> {
        // Same union as the reconcile checkpoint, plus projection-only
        // streams: a stream whose records were pruned but which still has
        // history/counter/bindings or lexical/semantic rows must be
        // enumerated, or phase 3 never tears its search rows down.
        const streamRows = await postgresQuery<ConnectionStreamRow>(
          `SELECT stream FROM records WHERE connector_instance_id = $1
            UNION SELECT stream FROM record_changes WHERE connector_instance_id = $1
            UNION SELECT stream FROM version_counter WHERE connector_instance_id = $1
            UNION SELECT stream FROM blob_bindings WHERE connector_instance_id = $1
            ORDER BY stream ASC`,
          [connectorInstanceId]
        );
        const projectionStreams = await postgresProjectionStreams(
          RECORD_MAINTENANCE_SCOPE,
          (sql, params) => postgresQuery(sql, params as never[]),
          connectorInstanceId
        );
        const streams = [...new Set([...streamRows.rows.map((row) => row.stream), ...projectionStreams])].sort();
        return streams.map((stream) => ({ stream }));
      },
    };
  }
  return {
    listInstanceStreams(connectorInstanceId: string): Promise<readonly ConnectionStreamRow[]> {
      const streamRows = allowUnboundedReadAcknowledged<ConnectionStreamRow>(
        referenceQueries.recordsDeleteListStreamsByInstance,
        [connectorInstanceId, connectorInstanceId, connectorInstanceId, connectorInstanceId, connectorInstanceId, connectorInstanceId, connectorInstanceId, connectorInstanceId]
      );
      // Plus projection-only streams named only by scope_keys (blob /
      // rowid / vec), which the SQL union cannot decode.
      const streams = [
        ...new Set([
          ...streamRows.map((row) => row.stream),
          ...sqliteProjectionStreams(RECORD_MAINTENANCE_SCOPE, connectorInstanceId),
        ]),
      ].sort();
      return Promise.resolve(streams.map((stream) => ({ stream })));
    },
  };
}

/**
 * Phase 1: enumerate the (instance) streams so the post-commit search teardown
 * knows which (instance, stream) pairs to clear. Backend-aware bounded read.
 * Returns `{ connectorId, connectorInstanceId, streams }`.
 */
export async function enumerateConnectionStreams(storageTarget: RecordStorageTarget) {
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  const store = createConnectionStreamStore();
  const streamRows = await store.listInstanceStreams(connectorInstanceId);
  return { connectorId, connectorInstanceId, streams: streamRows.map((row) => row.stream) };
}

/**
 * Phase 2 (SQLite): erase the record-family + blobs + attention rows for one
 * connection. Runs INSIDE the caller's `writeTransaction` — it opens NO
 * transaction of its own, so it composes atomically with the store's schedule /
 * device / row deletes. Synchronous (better-sqlite3 idiom). Returns the deleted
 * record count.
 */
export function deleteConnectionRecordRowsSqlite(connectorInstanceId: string) {
  const countRow = getOne<CountRow>(referenceQueries.recordsDeleteCountRecordsByInstance, [connectorInstanceId]);
  const count = countRow?.count || 0;
  exec(referenceQueries.recordsDeleteDeleteRecordChangesByInstance, [connectorInstanceId]);
  exec(referenceQueries.recordsDeleteDeleteVersionCounterByInstance, [connectorInstanceId]);
  deleteSqliteBlobBindingsAndOrphans(connectorInstanceId);
  // A blob this connection stored that another still binds stays stored: hand it on, bytes first, so it is still
  // counted once (see hand-on-shared-blobs-by-instance.sql).
  exec(referenceQueries.recordsDeleteAddSharedBlobBytesToHeirsByInstance, [connectorInstanceId, connectorInstanceId]);
  exec(referenceQueries.recordsDeleteHandOnSharedBlobsByInstance, [connectorInstanceId]);
  exec(referenceQueries.recordsDeleteDeleteAttentionRecordsByInstance, [connectorInstanceId]);
  exec(referenceQueries.recordsDeleteDeleteRecordsByInstance, [connectorInstanceId]);
  return count;
}

/**
 * Reclaim only locked candidates, with a fresh reference snapshot per batch.
 *
 * `candidateBlobIds` is the set of blobs whose bindings THIS delete just removed,
 * captured by the caller's `DELETE ... RETURNING blob_id`. Candidates must be
 * keyed on that set rather than on `blobs.connector_instance_id`: `blobs` is
 * globally content-addressed, so the row records whichever connection uploaded
 * the bytes FIRST, not who still references them. When two connections publish
 * identical bytes they share one row owned by the first; deleting the second
 * leaves a row with zero bindings that an owner-scoped candidate query can
 * never see again, and nothing else in the codebase collects orphans. Keying on
 * the unbound set reclaims exactly the bytes this delete stranded, whoever
 * uploaded them.
 *
 * A connection delete also passes the blobs the connection stored (`blobs.connector_instance_id`), so one ordered
 * pass locks every blob the delete touches before the hand-on chooses heirs (see `deleteConnectionRecordRowsPostgres`).
 * Such a blob that no connection binds any more is an orphan and is reclaimed like the rest.
 *
 * A reclaimed blob leaves the stored-by figure (`blob_owned_bytes`) of the connection that holds it. The debit is
 * returned, and the caller applies it in this same transaction with `applyStoredByDeltasPostgres`: that connection may still be live (it stopped binding the blob earlier), and the server total and
 * its person's Storage page count what it holds. A holder that is not a person's live connection has no figure a
 * page reads, so it is left to the next full measurement.
 */
async function deleteUnreferencedBlobsPostgres(client: PostgresClient, candidateBlobIds: string[]): Promise<StoredByDeltas> {
  const released: StoredByDeltas = new Map();
  if (candidateBlobIds.length === 0) {
    return released;
  }
  // Deterministic lock order across concurrent connection deletes that unbind
  // an overlapping shared row: both take `blobs` rows in ascending blob_id.
  const orderedBlobIds = [...new Set(candidateBlobIds)].sort();
  // Match the store's admission budget even for caller-owned transactions that
  // did not acquire an instance advisory lock. SET LOCAL ends at COMMIT/ROLLBACK.
  await client.query(`SET LOCAL lock_timeout = '${connectorInstanceLockWaitMs()}ms'`);
  const batchSize = 256;
  let offset = 0;
  let hasMore = true;
  try {
    while (hasMore) {
      const batch = orderedBlobIds.slice(offset, offset + batchSize);
      if (batch.length === 0) {
        break;
      }
      // The FK takes KEY SHARE when a writer adds a binding. Wait here, then
      // check references in a NEW READ COMMITTED statement so committed writers
      // are visible. A single CTE would retain the stale statement snapshot.
      // Batches bound the rows locked per statement; locks remain transaction-wide.
      // biome-ignore lint/performance/noAwaitInLoops: each batch must lock and reclaim before the next one starts.
      const candidates = await client.query<{ blob_id: string }>(
        `SELECT blob_id FROM blobs
          WHERE blob_id = ANY($1::text[])
          ORDER BY blob_id FOR UPDATE`,
        [batch]
      );
      const blobIds = candidates.rows.map((row) => row.blob_id);
      if (blobIds.length > 0) {
        const reclaimed = await client.query<{ connector_id: string; connector_instance_id: string; size_bytes: string }>(
          `WITH reclaimed AS (
             DELETE FROM blobs
              WHERE blob_id = ANY($1::text[])
                AND NOT EXISTS (
                  SELECT 1 FROM blob_bindings WHERE blob_bindings.blob_id = blobs.blob_id
                )
             RETURNING connector_id, connector_instance_id, size_bytes
           )
           SELECT reclaimed.connector_id, reclaimed.connector_instance_id, reclaimed.size_bytes
             FROM reclaimed
             JOIN connector_instances ci ON ci.connector_instance_id = reclaimed.connector_instance_id
            WHERE ci.owner_subject_id IS NOT NULL`,
          [blobIds]
        );
        for (const row of reclaimed.rows) {
          addStoredByDelta(released, row.connector_instance_id, row.connector_id, -Number(row.size_bytes));
        }
      }
      offset += batchSize;
      hasMore = offset < orderedBlobIds.length;
    }
  } catch (err) {
    throw storageLockTimeoutFrom(err);
  }
  return released;
}

/** Changes to connections' stored-by figures (`blob_owned_bytes`), by connector_instance_id, applied together. */
type StoredByDeltas = Map<string, { connectorId: string; bytes: number }>;

function addStoredByDelta(deltas: StoredByDeltas, connectorInstanceId: string, connectorId: string, bytes: number): void {
  const entry = deltas.get(connectorInstanceId) ?? { connectorId, bytes: 0 };
  entry.bytes += bytes;
  deltas.set(connectorInstanceId, entry);
}

/**
 * Apply stored-by changes in ascending connector_instance_id, one row each, after every blob lock is held. Two deletes
 * that change the same connections' figures then lock those rows in the same order, so neither can hold one row while
 * waiting for a row the other holds.
 */
async function applyStoredByDeltasPostgres(client: PostgresClient, deltas: StoredByDeltas): Promise<void> {
  try {
    for (const connectorInstanceId of [...deltas.keys()].sort()) {
      const { connectorId, bytes } = deltas.get(connectorInstanceId) ?? { connectorId: "", bytes: 0 };
      if (bytes !== 0) {
        // biome-ignore lint/performance/noAwaitInLoops: one transaction client; each figure in order.
        await applyRetainedSizeDeltaWithin(client as unknown as Parameters<typeof applyRetainedSizeDeltaWithin>[0], {
          blobOwnedBytesDelta: bytes,
          connectorId,
          connectorInstanceId,
        });
      }
    }
  } catch (err) {
    throw storageLockTimeoutFrom(err);
  }
}

function storageLockTimeoutFrom(err: unknown): unknown {
  // A row lock on a shared blob or a size row, not the writer gate: it is not known to end, so it is never
  // `connector_instance_busy`.
  return (err as { code?: string } | null)?.code === "55P03" ? new StorageLockTimeoutError({ cause: err }) : err;
}

/**
 * PostgreSQL's hand-on of the blobs a deleted connection stored that another connection still binds (see
 * hand-on-shared-blobs-by-instance.sql for the rule). The reclaim before it has locked these blobs, and this runs as a
 * NEW READ COMMITTED statement, so it sees every delete it waited for: a connection deleted meanwhile no longer binds
 * the file and cannot be its heir. A new binding needs a key-share lock on its blob, so none lands until commit.
 * One statement, so one heir decision serves both the move of the blob's holder and the credit it returns for the
 * heir's stored-by figure: a person's connection before an ownerless one, then by connector_instance_id. The credit
 * is returned, not written, so the caller applies it with the reclaim's debits in one order. Only a person's
 * connection is credited, as only theirs are debited: an ownerless holder has no figure a page reads.
 */
const SHARED_BLOB_HAND_ON_POSTGRES_SQL = `WITH held AS (
     SELECT bl.blob_id, bl.size_bytes
       FROM blobs bl
      WHERE bl.connector_instance_id = $1
        AND EXISTS (SELECT 1 FROM blob_bindings b WHERE b.blob_id = bl.blob_id)
   ), heirs AS (
     SELECT held.blob_id, held.size_bytes, heir.connector_instance_id, heir.connector_id
       FROM held
      CROSS JOIN LATERAL (
        SELECT b.connector_instance_id, b.connector_id
          FROM blob_bindings b
          LEFT JOIN connector_instances ci ON ci.connector_instance_id = b.connector_instance_id
         WHERE b.blob_id = held.blob_id
         ORDER BY CASE WHEN ci.owner_subject_id IS NULL THEN 1 ELSE 0 END, b.connector_instance_id
         LIMIT 1
      ) heir
   ), moved AS (
     UPDATE blobs SET connector_instance_id = heirs.connector_instance_id, connector_id = heirs.connector_id
       FROM heirs
      WHERE blobs.blob_id = heirs.blob_id
     RETURNING blobs.connector_instance_id, blobs.connector_id, blobs.size_bytes
   )
   SELECT moved.connector_instance_id, moved.connector_id, SUM(moved.size_bytes) AS bytes
     FROM moved
     JOIN connector_instances ci ON ci.connector_instance_id = moved.connector_instance_id
    WHERE ci.owner_subject_id IS NOT NULL
    GROUP BY moved.connector_instance_id, moved.connector_id`;

/**
 * Phase 2 (Postgres): same as the SQLite arm, but binds against the explicit
 * transaction `client` the store opened, so the record-family deletes run in
 * the SAME BEGIN/COMMIT as the store's schedule / device / row deletes. Returns
 * the deleted record count.
 */
export async function deleteConnectionRecordRowsPostgres(client: PostgresClient, connectorInstanceId: string) {
  const countResult = await client.query<CountRow>(
    "SELECT COUNT(*)::int AS count FROM records WHERE connector_instance_id = $1",
    [connectorInstanceId]
  );
  const count = Number(countResult.rows[0]?.count || 0);
  await client.query("DELETE FROM record_changes WHERE connector_instance_id = $1", [connectorInstanceId]);
  await client.query("DELETE FROM version_counter WHERE connector_instance_id = $1", [connectorInstanceId]);
  // RETURNING captures the blobs this delete unbound. Reclamation must be keyed
  // on that set, not on `blobs.connector_instance_id` — see
  // `deleteUnreferencedBlobsPostgres`. The blobs this connection stored join it,
  // so the reclaim locks every blob the hand-on below may move in one ordered pass.
  const touched = await client.query<{ blob_id: string }>(
    `WITH unbound AS (DELETE FROM blob_bindings WHERE connector_instance_id = $1 RETURNING blob_id)
     SELECT blob_id FROM unbound
     UNION
     SELECT blob_id FROM blobs WHERE connector_instance_id = $1`,
    [connectorInstanceId]
  );
  const storedBy = await deleteUnreferencedBlobsPostgres(
    client,
    touched.rows.map((row) => row.blob_id)
  );
  // A shared blob this connection stored is handed on, as in the SQLite arm (SQLite's single writer cannot interleave
  // its statements). The reclaim above locked it; this fresh statement chooses each heir once, so the heir is a
  // connection that still binds the file once every delete it waited for has committed, and the source credited with
  // a file's bytes is the one that becomes its holder. The reclaim's debits and these credits are applied together,
  // in connector_instance_id order, after every blob lock is held.
  const credits = await client.query<{ bytes: string; connector_id: string; connector_instance_id: string }>(
    SHARED_BLOB_HAND_ON_POSTGRES_SQL,
    [connectorInstanceId]
  );
  for (const credit of credits.rows) {
    addStoredByDelta(storedBy, credit.connector_instance_id, credit.connector_id, Number(credit.bytes));
  }
  await applyStoredByDeltasPostgres(client, storedBy);
  await client.query("DELETE FROM connector_attention_records WHERE connector_instance_id = $1", [connectorInstanceId]);
  await client.query("DELETE FROM records WHERE connector_instance_id = $1", [connectorInstanceId]);
  return count;
}

/**
 * Phase 3: tear down the per-stream search-index projection AFTER the durable
 * cascade has committed, and mark the derived dashboard projections dirty. This
 * is a rebuildable derived-cache cleanup — it runs post-commit and its failure
 * does NOT mean the committed source-of-truth delete failed (see the cascade
 * doc above). Idempotent if a stream had no index.
 */
export async function teardownConnectionSearchProjection({
  connectorId,
  connectorInstanceId,
  streams,
}: ConnectionTeardown) {
  await mapWithConcurrency([...streams], 1, async (stream) => {
    await lexicalIndexDeleteByConnectorStream(RECORD_MAINTENANCE_SCOPE, { connectorId, connectorInstanceId, stream });
    await semanticIndexDeleteByConnectorStream(RECORD_MAINTENANCE_SCOPE, { connectorId, connectorInstanceId, stream });
  });
}

/**
 * List streams available under a grant, with record counts
 */
export async function listStreams(
  storageTarget: RecordStorageTarget,
  grant: ReadGrant,
  manifest: ReadManifest | null = null
): Promise<StreamListEntry[]> {
  // Authority is checked before either backend enumerates physical history. A granted stream the current manifest
  // no longer declares is left out; a grant with none left is a closed rejection, never an empty list.
  const declaredGrant = {
    ...grant,
    streams: declaredGrantedStreams(manifest?.streams ? { streams: manifest.streams } : null, grant, null),
  };
  if (isPostgresStorageBackend()) {
    return requireStreamList(
      await Reflect.apply(postgresListStreams, undefined, [storageTarget, declaredGrant, manifest])
    );
  }

  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  const result: StreamListEntry[] = [];

  for (const sg of declaredGrant.streams) {
    const rows = iterate<StreamVisibleRow>(referenceQueries.recordsListStreamVisibleCandidates, [
      connectorInstanceId,
      sg.name,
    ]);
    const effective = buildEffectiveReadScope(sg, {});
    let visibleCount = 0;
    let lastUpdated: string | null = null;

    for (const row of rows) {
      const rawData = parseStoredRecordData(row.record_json);
      if (!passesTimeConstraint(rawData, effective.timeConstraint)) {
        continue;
      }
      if (effective.resources && !effective.resources.includes(row.record_key)) {
        continue;
      }
      visibleCount += 1;
      if (!lastUpdated || row.emitted_at > lastUpdated) {
        lastUpdated = row.emitted_at;
      }
    }

    result.push({
      last_updated: lastUpdated,
      name: sg.name,
      object: "stream",
      record_count: visibleCount,
    });
  }

  return result;
}

// ─── Multi-binding fan-in helpers ──────────────────────────────────────────
//
// Closes the deferred runtime work tracked under
// `openspec/changes/expose-connection-identity-on-public-read/tasks.md`
// Section 3 / 4 / 6. These helpers wrap the existing per-binding storage
// primitives (`queryRecords`, `getRecord`, `listStreams`, `aggregateRecords`,
// `getBlob`-style flows) with the canonical (connection_id, stream)
// addressing rule from the public read contract:
//
//   - omitted `connection_id` SHALL fan in across the granted connections;
//   - exactly one matching connection SHALL be auto-selected;
//   - record/blob identifier ambiguity SHALL raise the typed
//     `ambiguous_connection` error with `available_connections`.
//
// The helpers stay deliberately thin: they iterate the existing per-binding
// SQL paths and union results so the storage layer does not need a new
// query shape. A future tranche can push fan-in into the SQL itself for
// pagination performance.

function buildBindingStorageTarget(connectorId: string, connectorInstanceId: string): RecordStorageTarget {
  return { connector_id: connectorId, connector_instance_id: connectorInstanceId };
}

function requireSingleBinding(bindings: readonly ReadBinding[]): ReadBinding {
  const [binding] = bindings;
  if (!binding) {
    throw codedError("No active connection is available under this grant.", "connection_not_found");
  }
  return binding;
}

// Identity key for a meta warning: two warnings collapse iff their code, param,
// message, and structured detail all match. Shared by the merge/append helpers
// so their dedup semantics stay in lockstep.
function warningDedupKey(w: ReadWarning): string {
  return `${w.code}|${w.param || ""}|${w.message || ""}|${JSON.stringify(w.detail || null)}`;
}

function mergeMetaWarnings(
  target: RecordResponseMeta | null,
  incoming: RecordResponseMeta | null | undefined
): RecordResponseMeta | null {
  if (!incoming) {
    return target;
  }
  const next: RecordResponseMeta = { ...(target || {}) };
  if (Array.isArray(incoming.warnings) && incoming.warnings.length) {
    const seen = new Set();
    const merged: ReadWarning[] = [];
    for (const w of [...(next.warnings || []), ...incoming.warnings]) {
      if (!isRecordData(w)) {
        continue;
      }
      const key = warningDedupKey(w);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push(w);
    }
    next.warnings = merged;
  }
  return next;
}

function appendUniqueWarning(meta: RecordResponseMeta | null, warning: ReadWarning): RecordResponseMeta {
  const next: RecordResponseMeta = { ...(meta || {}) };
  const existing = Array.isArray(next.warnings) ? next.warnings.filter(isRecordData) : [];
  const key = warningDedupKey(warning);
  for (const w of existing) {
    if (warningDedupKey(w) === key) {
      next.warnings = existing;
      return next;
    }
  }
  next.warnings = [...existing, warning];
  return next;
}

function ensureBindingsOrThrow(
  bindings: readonly ReadBinding[] | null | undefined,
  { connectorId, missingMessage }: { connectorId: string | undefined; missingMessage?: string }
): asserts bindings is readonly ReadBinding[] {
  if (!bindings || bindings.length === 0) {
    throw codedError(
      missingMessage || `No active connection is available for connector '${connectorId}'.`,
      "connection_not_found"
    );
  }
}

function projectReadBindingForWire(binding: ReadBinding) {
  return projectBindingForWire({
    connectorId: binding.connectorId,
    connectorInstanceId: binding.connectorInstanceId,
    displayName: binding.displayName ?? "",
  });
}

// Apply extra-warnings to a single-binding response in place. Used by both
// queryRecordsAcrossBindings and aggregateRecordsAcrossBindings when the
// binding list has exactly one entry.
function applyExtraWarningsToSingleResponse(
  response: { meta?: RecordResponseMeta },
  extraWarnings: ReadWarning[]
): void {
  if (!extraWarnings.length) {
    return;
  }
  let meta: RecordResponseMeta | null =
    response.meta && typeof response.meta === "object" && !Array.isArray(response.meta) ? { ...response.meta } : null;
  for (const w of extraWarnings) {
    meta = appendUniqueWarning(meta, w);
  }
  if (meta) {
    response.meta = meta;
  }
}

// Mutable accumulator for the multi-binding list fan-in.
interface FanInListAccumulator {
  countAllExact: boolean;
  countSum: number;
  meta: RecordResponseMeta | null;
  windowAllPresent: boolean;
  windowBoundsAllPresent: boolean;
  windowEarliestMs: number | null;
  windowLatestMs: number | null;
  windowTotalSum: number;
}

// Context for the list fan-in fold — the per-request flags that do not change
// between bindings.
interface FanInListContext {
  requestedCount: string | null;
  requestedWindow: string | null;
}

// Fold one binding's list metadata (warnings, count, window) into the fan-in
// accumulator. Mutates acc in place. The window merging rules mirror the count
// rules: all-or-omit, sum totals, global min/max for bounds — never emit a
// merged window if any binding omits it.
function foldListMeta(acc: FanInListAccumulator, meta: RecordResponseMeta | undefined, ctx: FanInListContext): void {
  acc.meta = mergeMetaWarnings(acc.meta, meta);
  if (acc.countAllExact && ctx.requestedCount) {
    const c = meta?.count;
    if (c && c.kind === "exact" && Number.isFinite(Number(c.value))) {
      acc.countSum += Number(c.value);
    } else {
      acc.countAllExact = false;
    }
  }
  if (acc.windowAllPresent && ctx.requestedWindow) {
    foldListWindowMeta(acc, meta);
  }
}

// Fold the window portion of one binding's metadata into the accumulator. Kept
// separate to keep foldListMeta's complexity budget below the limit.
function foldListWindowMeta(acc: FanInListAccumulator, meta: RecordResponseMeta | undefined): void {
  const w = meta?.window;
  if (!(w && Number.isFinite(Number(w.total)))) {
    acc.windowAllPresent = false;
    return;
  }
  acc.windowTotalSum += Number(w.total);
  const { earliest_at: earliestAt, latest_at: latestAt } = w;
  if (typeof earliestAt === "string" && typeof latestAt === "string") {
    const e = new Date(earliestAt).getTime();
    const l = new Date(latestAt).getTime();
    if (Number.isNaN(e) || Number.isNaN(l)) {
      acc.windowBoundsAllPresent = false;
    } else {
      if (acc.windowEarliestMs === null || e < acc.windowEarliestMs) {
        acc.windowEarliestMs = e;
      }
      if (acc.windowLatestMs === null || l > acc.windowLatestMs) {
        acc.windowLatestMs = l;
      }
    }
  } else {
    acc.windowBoundsAllPresent = false;
  }
}

// Apply the accumulated count result to meta, using downgrade warnings when
// any binding could not produce an exact count.
function finalizeFanInListCount(
  acc: FanInListAccumulator,
  requestedCount: string | null,
  meta: RecordResponseMeta | null
): RecordResponseMeta | null {
  if (!requestedCount || requestedCount === "none") {
    return meta;
  }
  if (acc.countAllExact) {
    return { ...(meta || {}), count: { kind: "exact", value: acc.countSum } };
  }
  return appendUniqueWarning(meta, {
    code: CANONICAL_WARNING_CODES.COUNT_DOWNGRADED,
    message:
      "Requested count grade could not be produced as a single value across multiple connections. Retry with `connection_id` to receive an exact per-connection count.",
    param: "count",
  });
}

// Apply the accumulated window result to meta.
function finalizeFanInListWindow(
  acc: FanInListAccumulator,
  requestedWindow: string | null,
  meta: RecordResponseMeta | null
): RecordResponseMeta | null {
  if (!requestedWindow || requestedWindow === "none" || !acc.windowAllPresent) {
    return meta;
  }
  const mergedWindow: WindowMeta = { total: acc.windowTotalSum };
  if (acc.windowBoundsAllPresent && acc.windowEarliestMs !== null && acc.windowLatestMs !== null) {
    mergedWindow.earliest_at = new Date(acc.windowEarliestMs).toISOString();
    mergedWindow.latest_at = new Date(acc.windowLatestMs).toISOString();
  }
  return { ...(meta || {}), window: mergedWindow };
}

// ─── Multi-connection read (PDPP Core §8 List records) ─────────────────────
//
// A grant may list several instance handles for one stream (Core §7
// StreamGrant `instance_ids`). The combined list must still honour `limit`,
// the `(cursor_field, primary_key)` order with missing cursor values last,
// `next_cursor` continuation, and `changes_since` sessions anchored to the
// horizon chosen on page 1.
//
// Two layers:
//
// (a) The storage read takes the canonical connection list and typed state
//     and returns rows and typed state: per-connection resume keys and the
//     last emitted row for record pages, per-connection frozen windows for
//     change sessions. Each engine supplies per-connection pages, change
//     windows and one comparator (FanInEngine); records-fan-in-merge.ts
//     merges them the same way for both engines. Nothing in this layer reads
//     or writes a public token.
//
// (b) The public read canonicalizes the authorized connections, turns the
//     request's `cursor` or `changes_since` into typed state, calls (a) under
//     one global limit, and seals the next state into an opaque token from
//     rs-opaque-cursors.ts. The token is bound to the caller's authority, the
//     stream grant, the connection set and (for page cursors) the query
//     shape: a token from another caller, query, connection set or token
//     space is `invalid_cursor`, and none is ever replayed against every
//     connection.
//
// Records pages: each connection's buffer is up to `limit` rows after its
// resume key. The state also holds the last emitted row; rows a concurrent
// write placed behind it are passed over (as a single-connection keyset
// cursor does) and the buffer is refilled before any head is chosen. These
// are live keysets: an emitted identity moved ahead may reappear, and an
// unread identity moved behind the cursor may be omitted.
//
// Change pages: each connection's window `(since, max]` is frozen on page 1
// and re-checked on every page exactly as a single-connection feed checks
// its own (reset generation, pruned history, head). Its buffer comes from one
// key-only query that seeks strictly after the connection's last consumed key
// and reads a bounded number of candidates; only those are hydrated. The
// terminal `next_changes_since` keeps one horizon per connection, so a
// lagging connection is never filtered by a sibling's version counter. The
// single-connection change feed is unchanged (version order; `order`
// rejected).

// ─── (a) Storage read ───────────────────────────────────────────────────────

// Refetches allowed when concurrent writes put a whole buffer behind the
// last emitted row; past this the connection blocks at its frontier instead.
const FAN_IN_REFILL_ROUNDS = 8;
// Candidates one connection may examine for one change page, and a soft
// payload budget per connection per page: the summed JSON.stringify length
// (UTF-16 code units, not response bytes) of the changes it contributes. The
// first change is always admitted, however large, so every page progresses.
const FAN_IN_CHANGE_EXAMINE_FLOOR = 64;
const FAN_IN_CHANGE_PAGE_CHARS = 8 * 1024 * 1024;

interface FanInWindowLimits {
  budget: number;
  payloadChars: number;
}

function fanInWindowLimits(take: number): FanInWindowLimits {
  return { budget: Math.max(FAN_IN_CHANGE_EXAMINE_FLOOR, 4 * (take + 1)), payloadChars: FAN_IN_CHANGE_PAGE_CHARS };
}

interface FanInReadObservation {
  binding: string;
  candidates: number;
  hydrated: number;
  phase: "changes";
}

let fanInReadObserver: ((observation: FanInReadObservation) => void) | null = null;

/** Test-only: observe the work each fan-in change page does per connection. */
export function __setFanInReadObserverForTest(observer: ((observation: FanInReadObservation) => void) | null): void {
  fanInReadObserver = observer;
}

/**
 * Record-page state: the sort key each connection resumes after (null before
 * its first row) and the last emitted row (null on page 1).
 */
interface FanInRecordsState {
  after: unknown[];
  at: FanInRowKey | null;
}

/**
 * Where a change session starts on one connection: version 0 for
 * `beginning`, else the horizon and reset generation the previous session
 * ended at.
 */
interface FanInChangesStart {
  epoch?: string;
  since: number;
}

/**
 * One connection's frozen change window `(since, max]` under reset generation
 * `epoch`, and the key of the last change consumed from it (null before the
 * first).
 */
interface FanInChangesWindow {
  after: unknown;
  epoch: string;
  max: number;
  since: number;
}

interface FanInLocalRecordsPage extends FanInLocalRows<ResponseRecord> {
  meta?: RecordResponseMeta;
}

interface FanInWindowRead extends FanInLocalRows<ResponseRecord> {
  candidates: number;
  examined: number;
}

/** One multi-connection read: the canonical connections and the per-connection query. */
interface FanInRead {
  bindings: readonly ReadBinding[];
  grant: ReadGrant;
  limit: number;
  manifest: ReadManifest | null;
  manifestStream: ManifestStream | null;
  opts: FanInOptions;
  order: PageOrder;
  // The caller's query without the connection selector, the public cursors
  // or `limit`.
  params: RequestParams;
  stream: string;
}

/**
 * What a storage engine supplies to a multi-connection read. Keys are the
 * engine's own sort positions; only `ranker` compares them.
 */
interface FanInEngine {
  openChangesWindow(
    binding: ReadBinding,
    stream: string,
    start: FanInChangesStart
  ): Promise<{ epoch: string; max: number }>;
  ranker(manifestStream: ManifestStream | null, source: "changes" | "records"): FanInKeyRanker;
  readChangesWindow(
    binding: ReadBinding,
    read: FanInRead,
    window: FanInChangesWindow,
    limits: FanInWindowLimits
  ): Promise<FanInWindowRead>;
  readRecordsPage(binding: ReadBinding, read: FanInRead, after: unknown): Promise<FanInLocalRecordsPage>;
}

const SQLITE_FAN_IN_ENGINE: FanInEngine = {
  openChangesWindow: (binding, stream, start) => Promise.resolve(openSqliteFanInChangesWindow(binding, stream, start)),
  ranker: sqliteFanInRanker,
  readChangesWindow: readSqliteFanInChangesWindow,
  readRecordsPage: readSqliteFanInRecordsPage,
};

// postgres-records.ts declares its own grant, manifest and record types; the
// shapes are the same at runtime.
const postgresFanInRecordsPage = postgresReadFanInRecordsPage as unknown as (
  target: RecordStorageTarget,
  stream: string,
  grant: ReadGrant,
  params: RequestParams,
  manifest: ReadManifest | null,
  after: unknown
) => Promise<FanInLocalRecordsPage>;
const postgresFanInChangesWindow = postgresReadFanInChangesWindow as unknown as (
  target: RecordStorageTarget,
  stream: string,
  grant: ReadGrant,
  params: RequestParams,
  manifest: ReadManifest | null,
  window: FanInChangesWindow,
  take: number,
  limits: FanInWindowLimits
) => Promise<FanInWindowRead>;

const POSTGRES_FAN_IN_ENGINE: FanInEngine = {
  openChangesWindow: (binding, stream, start) =>
    postgresOpenFanInChangesWindow(binding.connectorInstanceId, stream, start),
  ranker: () => postgresRankFanInKeys,
  readChangesWindow: (binding, read, window, limits) =>
    postgresFanInChangesWindow(
      buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId),
      read.stream,
      read.grant,
      { ...read.params, limit: read.limit },
      read.manifest,
      window,
      read.limit,
      limits
    ),
  readRecordsPage: (binding, read, after) =>
    postgresFanInRecordsPage(
      buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId),
      read.stream,
      read.grant,
      { ...read.params, limit: read.limit },
      read.manifest,
      after
    ),
};

function fanInEngine(): FanInEngine {
  return isPostgresStorageBackend() ? POSTGRES_FAN_IN_ENGINE : SQLITE_FAN_IN_ENGINE;
}

/**
 * One merged records page and the state to continue from. `metas` are the
 * connections' own page metadata (warnings, count, window) for the caller to
 * fold.
 */
async function readFanInRecords(
  read: FanInRead,
  state: FanInRecordsState | null
): Promise<{
  hasMore: boolean;
  metas: Array<RecordResponseMeta | undefined>;
  records: ResponseRecord[];
  state: FanInRecordsState;
}> {
  const engine = fanInEngine();
  const rankKeys = engine.ranker(read.manifestStream, "records");
  const after = state ? [...state.after] : read.bindings.map(() => null);
  const readPage = (index: number, position: unknown) =>
    engine.readRecordsPage(read.bindings[index] as ReadBinding, read, position);
  const concurrency = fanInReadConcurrency(read.opts);
  const mapOptions = fanInMapOptions(read.opts);

  let pages: FanInLocalRecordsPage[] = await mapWithConcurrency(
    read.bindings,
    concurrency,
    (_, index) => readPage(index, after[index] ?? null),
    mapOptions
  );
  const metas = pages.map((page) => page.meta);
  const at = state?.at ?? null;
  if (at) {
    pages = await mapWithConcurrency(
      pages,
      concurrency,
      async (page, index) => {
        const result = await passOverBehindCursor(
          page,
          index,
          at,
          (position) => readPage(index, position),
          rankKeys,
          read.order,
          FAN_IN_REFILL_ROUNDS
        );
        if (result.passed !== undefined) {
          after[index] = result.passed;
        }
        return result.page;
      },
      mapOptions
    );
  }

  const merged = await mergeFanInHeads(pages, read.limit, rankKeys, read.order);
  const last = merged.emitted.at(-1);
  return {
    hasMore: fanInHasMore(pages, merged.consumed),
    metas,
    records: merged.emitted.map(({ row }) => row.record),
    state: {
      after: fanInResumeKeys(pages, merged.consumed, after),
      at: last ? { binding: last.binding, key: last.row.key } : at,
    },
  };
}

/** Freeze every connection's change window before any change is read (Core §8). */
function openFanInChanges(read: FanInRead, starts: readonly FanInChangesStart[]): Promise<FanInChangesWindow[]> {
  const engine = fanInEngine();
  return mapWithConcurrency(
    read.bindings,
    fanInReadConcurrency(read.opts),
    async (binding, index) => {
      const start = starts[index] ?? { since: 0 };
      const { epoch, max } = await engine.openChangesWindow(binding, read.stream, start);
      return { after: null, epoch, max, since: start.since };
    },
    fanInMapOptions(read.opts)
  );
}

/**
 * One merged change page and the windows to continue from. When `hasMore`
 * is false the session has ended at each window's `max`.
 */
async function readFanInChanges(
  read: FanInRead,
  windows: readonly FanInChangesWindow[]
): Promise<{ hasMore: boolean; records: ResponseRecord[]; windows: FanInChangesWindow[] }> {
  const engine = fanInEngine();
  const limits = fanInWindowLimits(read.limit);
  const pages = await mapWithConcurrency(
    read.bindings,
    fanInReadConcurrency(read.opts),
    async (binding, index) => {
      const page = await engine.readChangesWindow(binding, read, windows[index] as FanInChangesWindow, limits);
      fanInReadObserver?.({
        binding: binding.connectorInstanceId,
        candidates: page.candidates,
        hydrated: page.examined,
        phase: "changes",
      });
      return page;
    },
    fanInMapOptions(read.opts)
  );
  const merged = await mergeFanInHeads(pages, read.limit, engine.ranker(read.manifestStream, "changes"), read.order);
  const resume = fanInResumeKeys(
    pages,
    merged.consumed,
    windows.map((window) => window.after)
  );
  return {
    hasMore: fanInHasMore(pages, merged.consumed),
    records: merged.emitted.map(({ row }) => row.record),
    windows: windows.map((window, index) => ({ ...window, after: resume[index] ?? null })),
  };
}

// ─── (a) SQLite engine ──────────────────────────────────────────────────────

async function readSqliteFanInRecordsPage(
  binding: ReadBinding,
  read: FanInRead,
  after: unknown
): Promise<FanInLocalRecordsPage> {
  const target = buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId);
  const ctx = await validateQueryRecordsRequest(
    target,
    read.stream,
    read.grant,
    { ...read.params, limit: read.limit },
    read.manifest
  );
  const position = after as LogicalPosition | null;
  const { positions, response } = await buildPagedRecordsPage({
    compiledFilters: ctx.compiledFilters,
    connectorId: ctx.connectorId,
    connectorInstanceId: ctx.connectorInstanceId,
    consentTimeField: ctx.consentTimeField,
    effective: ctx.effective,
    expansions: ctx.expansions,
    limit: ctx.limit,
    manifest: read.manifest,
    manifestStream: ctx.mStream,
    order: ctx.order,
    paginationCursor: position
      ? { cursor_value: position.cursor_value, order: ctx.order, primary_key: position.primary_key, session: "records" }
      : null,
    recordIdentity: ctx.recordIdentity,
    requestParams: { ...read.params, limit: read.limit },
    requestWarnings: ctx.requestWarnings,
    stream: read.stream,
  });
  return {
    hasMore: response.has_more,
    ...(response.meta ? { meta: response.meta } : {}),
    rows: response.data.map((record, index) => ({ key: positions[index] ?? null, record })),
  };
}

// Start one connection's change window, checking `since` exactly as a
// single-connection feed does; the current head becomes the horizon.
function openSqliteFanInChangesWindow(
  binding: ReadBinding,
  stream: string,
  start: FanInChangesStart
): { epoch: string; max: number } {
  return transaction(() => {
    const validated = validateChangesSinceVersions(
      { ...(start.epoch === undefined ? {} : { epoch: start.epoch }), kind: "changes_since", version: start.since },
      null,
      binding.connectorInstanceId,
      stream
    );
    return { epoch: validated.epoch, max: validated.effectiveSessionMaxVersion };
  });
}

/**
 * One connection's change window `(since, max]` in list order (Core §8
 * "Stable sort") instead of version order, read in one snapshot that first
 * re-checks the window as a continued single-connection page would.
 *
 * A changed record is placed by its state at the horizon `max`: the current
 * `records` row when it has not been written since the horizon, else its
 * latest `record_changes` row at or below the horizon. A tombstone has no
 * cursor value, so it sorts with the missing values; its primary key keeps the
 * declared type. One key-only query seeks strictly after `after` and fetches
 * at most `budget` candidates; only those are hydrated and checked for
 * eligibility. The returned `frontier` is the last candidate examined, so a
 * page cut short by the budget or the payload cap resumes after it.
 */
async function readSqliteFanInChangesWindow(
  binding: ReadBinding,
  read: FanInRead,
  window: FanInChangesWindow,
  limits: FanInWindowLimits
): Promise<FanInWindowRead> {
  const target = buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId);
  const ctx = await validateQueryRecordsRequest(
    target,
    read.stream,
    read.grant,
    { ...read.params, limit: read.limit },
    read.manifest
  );
  rejectFiltersWithChangesFeed(ctx.compiledFilters);
  const { compiledFilters, connectorInstanceId, effective, mStream, recordIdentity } = ctx;
  return transaction(() => {
    validateChangesSinceVersions(
      null,
      {
        after_version: window.since,
        epoch: window.epoch,
        session: "changes",
        session_max_version: window.max,
        since_version: window.since,
      },
      connectorInstanceId,
      read.stream
    );
    const { binds, sql } = buildSqliteChangeCandidatesSql(
      connectorInstanceId,
      read.stream,
      mStream,
      ctx.order,
      window,
      limits.budget
    );
    // REVIEWED-DYNAMIC: key-only candidate seek; ORDER BY mirrors the list
    // order and LIMIT bounds the rows read.
    const candidates = [...iterateDynamicSqlAcknowledged<SqliteChangeCandidateRow>(sql, binds)];
    const result: FanInWindowRead = {
      candidates: candidates.length,
      examined: 0,
      frontier: window.after,
      hasMore: false,
      rows: [],
    };
    let chars = 0;
    for (const candidate of candidates) {
      const key: SqliteChangeKey = {
        cursor_value: candidate.__cv ?? null,
        primary_key: normalizePrimaryKey(mStream.primary_key).map((_, index) => candidate[`__pk_${index}`]),
        record_key: candidate.record_key,
      };
      result.examined += 1;
      const record = resolveChangeGroupRecord(
        { latest_version: candidate.state_version, record_key: candidate.record_key },
        connectorInstanceId,
        read.stream,
        window.since,
        effective,
        compiledFilters,
        recordIdentity
      );
      if (record) {
        const size = JSON.stringify(record).length;
        if (result.rows.length === read.limit || (result.rows.length > 0 && chars + size > limits.payloadChars)) {
          result.hasMore = true;
          return result;
        }
        chars += size;
        result.rows.push({ key, record });
      }
      result.frontier = key;
    }
    result.hasMore = candidates.length >= limits.budget;
    return result;
  });
}

interface SqliteChangeCandidateRow {
  __cv?: unknown;
  [column: string]: unknown;
  record_key: string;
  state_version: number;
}

interface SqliteChangeKey {
  cursor_value: unknown;
  primary_key: unknown[];
  record_key: string;
}

function isNumericFieldSchema(fieldSchema: JsonSchema | null): boolean {
  const types = nonNullSchemaTypes(fieldSchema);
  return types.has("integer") || types.has("number");
}

// Key-only candidates of one change window in list order, strictly after
// `window.after`. Both halves expose the same columns: __cv (null for
// tombstones), __pk_N (all typed key parts, recovered from the encoded key
// when the row has no key value) and record_key as the final tie-break.
function buildSqliteChangeCandidatesSql(
  connectorInstanceId: string,
  stream: string,
  manifestStream: ManifestStream | null | undefined,
  order: PageOrder,
  window: FanInChangesWindow,
  limit: number
): { binds: BindValue[]; sql: string } {
  const cursorField = manifestStream?.cursor_field || null;
  const ordering = sqliteRecordOrder(manifestStream, order, "changes");
  const pkColumns = ordering.primaryKeyColumns.map((column, index) => `${column} AS __pk_${index}`);
  const cvExpr = cursorField ? `CASE WHEN deleted = 1 THEN NULL ELSE ${jsonExtractExpr(cursorField)} END` : "NULL";
  const columns = `record_key, version AS state_version, ${cvExpr} AS __cv, ${pkColumns.join(", ")}`;
  const current = `SELECT ${columns} FROM records
     WHERE connector_instance_id = ? AND stream = ? AND version > ? AND version <= ?`;
  const atHorizon = `SELECT ${columns} FROM record_changes AS c
     WHERE connector_instance_id = ? AND stream = ? AND version > ? AND version <= ?
       AND record_key IN (SELECT record_key FROM records WHERE connector_instance_id = ? AND stream = ? AND version > ?)
       AND version = (SELECT MAX(c2.version) FROM record_changes AS c2
                       WHERE c2.connector_instance_id = c.connector_instance_id AND c2.stream = c.stream
                         AND c2.record_key = c.record_key AND c2.version <= ?)`;
  const binds: BindValue[] = [
    connectorInstanceId,
    stream,
    window.since,
    window.max,
    connectorInstanceId,
    stream,
    window.since,
    window.max,
    connectorInstanceId,
    stream,
    window.max,
    window.max,
  ];
  const after = window.after as SqliteChangeKey | null;
  const seek = after ? ordering.seek(after) : { binds: [], sql: "" };
  binds.push(...seek.binds, limit);
  const sql = `
    SELECT * FROM (${current} UNION ALL ${atHorizon}) AS t
    WHERE 1 = 1 ${seek.sql}
    ORDER BY ${ordering.orderByParts.join(", ")}
    LIMIT ?`;
  return { binds, sql };
}

/**
 * Mirror of SQLite's ORDER BY over `json_extract` values: NULL, then numbers
 * (booleans are 0/1), then text in BINARY (UTF-8 byte) order.
 */
function compareSqliteSqlValues(left: unknown, right: unknown): number {
  const rank = (value: unknown) => {
    if (value === null || value === undefined) {
      return 0;
    }
    return typeof value === "number" || typeof value === "boolean" ? 1 : 2;
  };
  const leftRank = rank(left);
  const rightRank = rank(right);
  if (leftRank !== rightRank) {
    return leftRank - rightRank;
  }
  if (leftRank === 0) {
    return 0;
  }
  if (leftRank === 1) {
    return Number(left) - Number(right);
  }
  const text = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
  return Buffer.compare(Buffer.from(text(left)), Buffer.from(text(right)));
}

type SqlitePosition = LogicalPosition & { record_key?: string };

// The SQLite fan-in comparator: the order SQLite's own reader uses for this
// stream, i.e. the SQL ORDER BY mirror, or the in-memory fallback comparator
// for cursor fields the SQL path does not support. Change windows are always
// ordered in SQL.
function sqliteFanInRanker(manifestStream: ManifestStream | null, source: "changes" | "records"): FanInKeyRanker {
  const inSql = source === "changes" || classifyCursorFieldSqlSupport(manifestStream).supported;
  return (keys, order) => {
    const compare = inSql
      ? sqliteRecordOrder(manifestStream, order, source).compare
      : (left: SqlitePosition | null, right: SqlitePosition | null) =>
          compareLogicalPositions(left, right, manifestStream, order);
    return Promise.resolve(
      denseRanks(keys, (left, right) => compare(left as SqlitePosition | null, right as SqlitePosition | null))
    );
  };
}

// ─── (b) Public read ────────────────────────────────────────────────────────

// One canonical order for the binding set: deduplicated by connection id and
// sorted by it, independent of resolver order.
function canonicalFanInBindings(bindings: readonly ReadBinding[]): ReadBinding[] {
  const byId = new Map<string, ReadBinding>();
  for (const binding of bindings) {
    if (!byId.has(binding.connectorInstanceId)) {
      byId.set(binding.connectorInstanceId, binding);
    }
  }
  return [...byId.values()].sort((left, right) => {
    if (left.connectorInstanceId < right.connectorInstanceId) {
      return -1;
    }
    return left.connectorInstanceId > right.connectorInstanceId ? 1 : 0;
  });
}

function nonEmptyStringParam(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

// Per-connection request parameters: the caller's query shape without the
// connection selector, the public cursors, or `limit` (set per read).
function fanInBaseParams(requestParams: RequestParams): RequestParams {
  const base: RequestParams = { ...requestParams };
  for (const key of ["changes_since", "connection_id", "connector_instance_id", "cursor", "limit"]) {
    delete base[key];
  }
  return base;
}

interface FanInTokenScope {
  authority: unknown;
  bindings: string[];
  grant: unknown;
  stream: string;
}

function fanInTokenScope(
  bindings: readonly ReadBinding[],
  grant: ReadGrant,
  stream: string,
  opts: FanInOptions
): FanInTokenScope {
  return {
    authority: opts.cursorAuthority ?? null,
    bindings: bindings.map((binding) => binding.connectorInstanceId),
    grant: grant.streams.find((entry) => entry.name === stream) ?? null,
    stream,
  };
}

// The query a page cursor may continue: everything but the cursor, the page
// size and the sync token, with the order resolved.
function fanInQueryShape(requestParams: RequestParams, order: PageOrder): Record<string, unknown> {
  const shape: Record<string, unknown> = { ...fanInBaseParams(requestParams) };
  delete shape.order;
  delete shape.sort;
  shape.order = order;
  if (browseTextRequested(requestParams)) shape.consoleBrowseText = true;
  return shape;
}

function issueFanInToken(
  kind: RsCursorKind,
  scope: FanInTokenScope,
  query: Record<string, unknown> | null,
  state: Record<string, unknown>
): Promise<string> {
  return issueRsCursor({
    context: query ? { ...scope, query } : scope,
    internalCursor: JSON.stringify(state),
    kind,
    // Quota per caller and stream, so one stream's tokens never evict another's.
    scope: { authority: scope.authority, stream: scope.stream },
  });
}

function malformedFanInToken(): Error & { code: string } {
  return codedError("Malformed cursor", "invalid_cursor");
}

function parseFanInState(internalCursor: string): Record<string, unknown> {
  let state: unknown;
  try {
    state = JSON.parse(internalCursor);
  } catch {
    throw malformedFanInToken();
  }
  if (!isRecordData(state)) {
    throw malformedFanInToken();
  }
  return state;
}

async function resolveFanInPageToken(
  raw: string,
  scope: FanInTokenScope,
  query: Record<string, unknown>
): Promise<{ kind: RsCursorKind; state: Record<string, unknown> }> {
  const { internalCursor, kind } = await resolveRsCursor({
    accept: ["page", "changes_page"],
    context: { ...scope, query },
    param: "cursor",
    token: raw,
  });
  return { kind, state: parseFanInState(internalCursor) };
}

function decodeVersion(value: unknown): number {
  if (Number.isSafeInteger(value) && (value as number) >= 0) {
    return value as number;
  }
  throw malformedFanInToken();
}

function foreignChangesCursor(): Error {
  return codedError("Cursor does not belong to this changes_since session", "invalid_cursor");
}

function decodeEpoch(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  throw malformedFanInToken();
}

// A storage sort key carried in a token: an engine position object, or null
// before a connection's first row.
function decodeSortKey(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (isRecordData(value)) {
    return value;
  }
  throw malformedFanInToken();
}

// `beginning`, or a fan-in sync token issued for exactly this caller, grant
// and connection set, mapped to where each connection's session starts.
async function resolveFanInSince(raw: string, scope: FanInTokenScope): Promise<FanInChangesStart[]> {
  if (raw === "beginning") {
    return scope.bindings.map(() => ({ since: 0 }));
  }
  if (!raw.startsWith("pdc_")) {
    throw codedError(CHANGES_SINCE_MALFORMED_MESSAGE, "invalid_cursor");
  }
  const { internalCursor } = await resolveRsCursor({
    accept: ["changes_since"],
    context: scope,
    param: "changes_since",
    token: raw,
  });
  const { since } = parseFanInState(internalCursor);
  if (!(Array.isArray(since) && since.length === scope.bindings.length)) {
    throw malformedFanInToken();
  }
  return since.map((entry) => {
    if (!isRecordData(entry)) {
      throw malformedFanInToken();
    }
    return { epoch: decodeEpoch(entry.epoch), since: decodeVersion(entry.version) };
  });
}

function decodeRecordsState(state: Record<string, unknown>, bindingCount: number): FanInRecordsState {
  const { after, at } = state;
  if (!(Array.isArray(after) && after.length === bindingCount)) {
    throw malformedFanInToken();
  }
  const resume = after.map(decodeSortKey);
  if (at === null) {
    return { after: resume, at: null };
  }
  if (!(isRecordData(at) && Number.isSafeInteger(at.binding)) || (at.binding as number) < 0) {
    throw malformedFanInToken();
  }
  if ((at.binding as number) >= bindingCount) {
    throw malformedFanInToken();
  }
  return { after: resume, at: { binding: at.binding as number, key: decodeSortKey(at.key) } };
}

function decodeChangesState(state: Record<string, unknown>, bindingCount: number): FanInChangesWindow[] {
  const { windows } = state;
  if (!(Array.isArray(windows) && windows.length === bindingCount)) {
    throw malformedFanInToken();
  }
  return windows.map((entry) => {
    if (!isRecordData(entry)) {
      throw malformedFanInToken();
    }
    const since = decodeVersion(entry.since);
    const max = decodeVersion(entry.max);
    if (max < since) {
      throw malformedFanInToken();
    }
    return { after: decodeSortKey(entry.after), epoch: decodeEpoch(entry.epoch), max, since };
  });
}

function rejectUnsupportedChangesParams(requestParams: RequestParams): void {
  // `order` is a Core list parameter and applies to change sessions too (Core
  // §8). The owner-only list extras stay rejected, as on one connection.
  rejectListOnlyParamsForChangesFeed({ ...requestParams, order: undefined });
  rejectExpandWithChangesFeed(requestParams, true);
}

function fanInListAccumulator(requestedCount: string | null, requestedWindow: string | null): FanInListAccumulator {
  return {
    countAllExact: !!requestedCount && requestedCount !== "none",
    countSum: 0,
    meta: null,
    windowAllPresent: !!requestedWindow && requestedWindow !== "none",
    windowBoundsAllPresent: true,
    windowEarliestMs: null,
    windowLatestMs: null,
    windowTotalSum: 0,
  };
}

function withLimitAndExtraWarnings(
  meta: RecordResponseMeta | null,
  requestParams: RequestParams,
  extraWarnings: readonly ReadWarning[]
): RecordResponseMeta | null {
  let next = meta;
  const { clamped, requested } = clampRecordsPageLimit(requestParams.limit);
  if (clamped && requested !== null) {
    next = appendUniqueWarning(next, buildLimitClampedWarning(requested));
  }
  for (const warning of extraWarnings) {
    next = appendUniqueWarning(next, warning);
  }
  return next;
}

function attachFanInMeta(response: ListResponse, meta: RecordResponseMeta | null): ListResponse {
  if (meta && Object.keys(meta).length) {
    response.meta = meta;
  }
  return response;
}

interface FanInPublicRead {
  extraWarnings: readonly ReadWarning[];
  query: Record<string, unknown>;
  read: FanInRead;
  requestParams: RequestParams;
  scope: FanInTokenScope;
}

async function respondFanInRecords(pub: FanInPublicRead, state: FanInRecordsState | null): Promise<ListResponse> {
  const page = await readFanInRecords(pub.read, state);
  const requestedCount = typeof pub.requestParams.count === "string" ? pub.requestParams.count : null;
  const requestedWindow = typeof pub.requestParams.window === "string" ? pub.requestParams.window : null;
  const acc = fanInListAccumulator(requestedCount, requestedWindow);
  for (const meta of page.metas) {
    foldListMeta(acc, meta, { requestedCount, requestedWindow });
  }
  const response: ListResponse = { data: page.records, has_more: page.hasMore, object: "list" };
  if (page.hasMore) {
    response.next_cursor = await issueFanInToken("page", pub.scope, pub.query, {
      after: page.state.after,
      at: page.state.at,
    });
  }
  let meta = finalizeFanInListCount(acc, requestedCount, acc.meta);
  meta = finalizeFanInListWindow(acc, requestedWindow, meta);
  return attachFanInMeta(response, withLimitAndExtraWarnings(meta, pub.requestParams, pub.extraWarnings));
}

async function respondFanInChanges(
  pub: FanInPublicRead,
  windows: readonly FanInChangesWindow[]
): Promise<ListResponse> {
  const page = await readFanInChanges(pub.read, windows);
  const response: ListResponse = { data: page.records, has_more: page.hasMore, object: "list" };
  if (page.hasMore) {
    response.next_cursor = await issueFanInToken("changes_page", pub.scope, pub.query, { windows: page.windows });
  } else {
    // Only the terminal page hands out the next session's token: an earlier
    // copy would skip the changes this session has not yet returned.
    response.next_changes_since = await issueFanInToken("changes_since", pub.scope, null, {
      since: page.windows.map((window) => ({ epoch: window.epoch, version: window.max })),
    });
  }
  return attachFanInMeta(response, withLimitAndExtraWarnings(null, pub.requestParams, pub.extraWarnings));
}

/**
 * Fan-in records list across multiple bindings under one grant.
 *
 * Returns a canonical list envelope over the addressed bindings. Each record
 * carries `connection_id`, deprecated `connector_instance_id`, and
 * `display_name` when known — already wired by the per-binding readers.
 *
 * Under fan-in the combined list keeps the single-connection contract (see
 * "Multi-connection read" above): `limit` bounds the combined page, records
 * follow the backend's `(cursor_field, primary_key)` order with a connection
 * tie-break, `next_cursor` continues the traversal with only the Core
 * parameters, and `changes_since` sessions keep one horizon per connection.
 *
 * `meta.count` is summed across bindings only when every binding produced an
 * `exact` count over the same shape; if any binding omits or downgrades it,
 * the fan-in response drops `meta.count` and emits a `count_downgraded`
 * warning.
 */
export async function queryRecordsAcrossBindings(
  bindings: readonly ReadBinding[],
  stream: string,
  grant: ReadGrant,
  requestParams: RequestParams,
  manifest: ReadManifest | null,
  opts: FanInOptions = {}
): Promise<ListResponse> {
  assertManifestReadAuthority(manifest?.streams ? { streams: manifest.streams } : null, stream, { actor: "internal" });
  ensureBindingsOrThrow(bindings, {
    connectorId: bindings?.[0]?.connectorId,
    missingMessage: "No active connection is available under this grant.",
  });

  const extraWarnings = Array.isArray(opts.extraWarnings) ? opts.extraWarnings : [];
  const ordered = canonicalFanInBindings(bindings);

  if (ordered.length === 1) {
    const binding = requireSingleBinding(ordered);
    const single = await queryRecords(
      buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId),
      stream,
      grant,
      requestParams,
      manifest
    );
    applyExtraWarningsToSingleResponse(single, extraWarnings);
    return single;
  }

  const rawCursor = nonEmptyStringParam(requestParams.cursor);
  const changesSince = nonEmptyStringParam(requestParams.changes_since);
  const manifestStream = manifest?.streams?.find((entry) => entry.name === stream) ?? null;
  const order = resolveListOrder(requestParams.order, validateCanonicalSort(requestParams.sort, manifestStream));
  const scope = fanInTokenScope(ordered, grant, stream, opts);
  const pub: FanInPublicRead = {
    extraWarnings,
    query: fanInQueryShape(requestParams, order),
    read: {
      bindings: ordered,
      grant,
      // One global limit: it bounds the combined page and each buffer.
      limit: clampRecordsPageLimit(requestParams.limit).limit,
      manifest,
      manifestStream,
      opts,
      order,
      params: fanInBaseParams(requestParams),
      stream,
    },
    requestParams,
    scope,
  };
  if (changesSince && rawCursor) {
    // Core "List records": a page cursor is bound to the query context of the first page, including its
    // `changes_since` token. Repeating the session's own token beside its cursor continues the session; the same
    // bookmark means the same epoch and version for every connection, not the same spelling of the token.
    rejectUnsupportedChangesParams(requestParams);
    const starts = await resolveFanInSince(changesSince, scope);
    const { kind, state } = await resolveFanInPageToken(rawCursor, scope, pub.query);
    if (kind !== "changes_page") {
      throw foreignChangesCursor();
    }
    const windows = decodeChangesState(state, ordered.length);
    const sameBookmark = windows.every((window, index) => {
      const start = starts[index];
      return !!start && start.since === window.since && (start.since === 0 || (start.epoch ?? "0") === window.epoch);
    });
    if (!sameBookmark) {
      throw foreignChangesCursor();
    }
    return respondFanInChanges(pub, windows);
  }
  if (changesSince) {
    rejectUnsupportedChangesParams(requestParams);
    const starts = await resolveFanInSince(changesSince, scope);
    return respondFanInChanges(pub, await openFanInChanges(pub.read, starts));
  }
  if (!rawCursor) {
    return respondFanInRecords(pub, null);
  }
  const { kind, state } = await resolveFanInPageToken(rawCursor, scope, pub.query);
  if (kind === "changes_page") {
    rejectUnsupportedChangesParams(requestParams);
    return respondFanInChanges(pub, decodeChangesState(state, ordered.length));
  }
  return respondFanInRecords(pub, decodeRecordsState(state, ordered.length));
}

/**
 * Fan-in records detail across multiple bindings under one grant.
 *
 * Emits the typed `ambiguous_connection` error when the identifier resolves
 * to more than one binding. Returns the single record otherwise. Falls back
 * to a normal `not_found` when no binding holds the identifier.
 */
export async function getRecordAcrossBindings(
  bindings: readonly ReadBinding[],
  stream: string,
  recordId: string,
  grant: ReadGrant,
  manifest: ReadManifest | null,
  requestParams: RequestParams = {},
  opts: FanInOptions = {}
): Promise<ResponseRecord> {
  assertManifestReadAuthority(manifest?.streams ? { streams: manifest.streams } : null, stream, { actor: "internal" });
  ensureBindingsOrThrow(bindings, { connectorId: bindings?.[0]?.connectorId });

  const extraWarnings = Array.isArray(opts.extraWarnings) ? opts.extraWarnings : [];

  function applyExtraWarnings(record: ResponseRecord): ResponseRecord {
    if (!(record && extraWarnings.length)) {
      return record;
    }
    let meta: RecordResponseMeta | null =
      record.meta && typeof record.meta === "object" && !Array.isArray(record.meta) ? { ...record.meta } : null;
    for (const w of extraWarnings) {
      meta = appendUniqueWarning(meta, w);
    }
    if (meta) {
      record.meta = meta;
    }
    return record;
  }

  if (bindings.length === 1) {
    const single = await getRecord(
      buildBindingStorageTarget(
        requireSingleBinding(bindings).connectorId,
        requireSingleBinding(bindings).connectorInstanceId
      ),
      stream,
      recordId,
      grant,
      manifest,
      requestParams
    );
    return applyExtraWarnings(single);
  }

  const perBindingParams = { ...requestParams };
  perBindingParams.connection_id = undefined;
  perBindingParams.connector_instance_id = undefined;

  const bindingResults = await mapWithConcurrency(
    [...bindings],
    fanInReadConcurrency(opts),
    async (binding) => {
      const target = buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId);
      try {
        const record = await getRecord(target, stream, recordId, grant, manifest, perBindingParams);
        return { binding, record } as { binding: ReadBinding; record: ResponseRecord };
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code === "not_found") {
          return null;
        }
        throw err;
      }
    },
    fanInMapOptions(opts)
  );
  const matches = bindingResults.filter((m): m is { binding: ReadBinding; record: ResponseRecord } => m !== null);

  if (matches.length === 0) {
    throw codedError("Record not found", "not_found");
  }
  if (matches.length === 1) {
    const [match] = matches;
    if (!match) {
      throw codedError("Record not found", "not_found");
    }
    return applyExtraWarnings(match.record);
  }
  const candidates = matches
    .map(({ binding }) => projectReadBindingForWire(binding))
    .filter((binding): binding is NonNullable<typeof binding> => binding !== null);
  throw new AmbiguousConnectionError(
    `Record '${recordId}' is present under more than one connection. Retry with \`connection_id\`.`,
    candidates
  );
}

export async function getRecordFieldWindowAcrossBindings(
  bindings: readonly ReadBinding[],
  stream: string,
  recordId: string,
  fieldPath: string,
  grant: ReadGrant,
  manifest: ReadManifest | null,
  requestParams: RequestParams = {},
  opts: FanInOptions = {}
): Promise<FieldWindowResponse> {
  assertManifestReadAuthority(manifest?.streams ? { streams: manifest.streams } : null, stream, { actor: "internal" });
  ensureBindingsOrThrow(bindings, {
    connectorId: bindings?.[0]?.connectorId,
    missingMessage: "No active connection is available under this grant.",
  });

  const extraWarnings = Array.isArray(opts.extraWarnings) ? opts.extraWarnings : [];
  function applyExtraWarnings(result: FieldWindowResponse): FieldWindowResponse {
    if (!(result && extraWarnings.length)) {
      return result;
    }
    const existing = Array.isArray(result.warnings) ? result.warnings : [];
    result.warnings = [...existing, ...extraWarnings];
    return result;
  }

  if (bindings.length === 1) {
    const binding = requireSingleBinding(bindings);
    const single = await getRecordFieldWindow(
      buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId),
      stream,
      recordId,
      fieldPath,
      grant,
      manifest,
      requestParams
    );
    return applyExtraWarnings(single);
  }

  const perBindingParams = { ...requestParams };
  perBindingParams.connection_id = undefined;
  perBindingParams.connector_instance_id = undefined;

  const bindingResults = await mapWithConcurrency(
    [...bindings],
    fanInReadConcurrency(opts),
    async (binding) => {
      const target = buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId);
      try {
        const result = await Promise.resolve(
          getRecordFieldWindow(target, stream, recordId, fieldPath, grant, manifest, perBindingParams)
        );
        return { binding, result } as { binding: ReadBinding; result: FieldWindowResponse };
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code === "not_found") {
          return null;
        }
        throw err;
      }
    },
    fanInMapOptions(opts)
  );
  const matches = bindingResults.filter((m): m is { binding: ReadBinding; result: FieldWindowResponse } => m !== null);

  if (matches.length === 0) {
    throw fieldWindowError("not_found", "Record not found", 404);
  }
  if (matches.length === 1) {
    const [match] = matches;
    if (!match) {
      throw fieldWindowError("not_found", "Record not found", 404);
    }
    return applyExtraWarnings(match.result);
  }

  const candidates = matches
    .map(({ binding }) => projectReadBindingForWire(binding))
    .filter((binding): binding is NonNullable<typeof binding> => binding !== null);
  throw new AmbiguousConnectionError(
    `Record '${recordId}' is present under more than one connection. Retry with \`connection_id\`.`,
    candidates
  );
}

/**
 * Fan-in records aggregate across multiple bindings.
 *
 * The reference computes each binding with the same aggregate semantic floor
 * and only merges operations that are mathematically composable across
 * disjoint connection partitions.
 */
export async function aggregateRecordsAcrossBindings(
  bindings: readonly ReadBinding[],
  stream: string,
  grant: ReadGrant,
  requestParams: RequestParams,
  manifest: ReadManifest | null,
  opts: FanInOptions = {}
): Promise<AggregateResponse> {
  assertManifestReadAuthority(manifest?.streams ? { streams: manifest.streams } : null, stream, { actor: "internal" });
  ensureBindingsOrThrow(bindings, { connectorId: bindings?.[0]?.connectorId });

  const extraWarnings = Array.isArray(opts.extraWarnings) ? opts.extraWarnings : [];

  if (bindings.length === 1) {
    const binding = requireSingleBinding(bindings);
    const single = await aggregateRecords(
      buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId),
      stream,
      grant,
      requestParams,
      manifest
    );
    applyExtraWarningsToSingleResponse(single, extraWarnings);
    return single;
  }

  const perBindingParams = { ...requestParams };
  perBindingParams.connection_id = undefined;
  perBindingParams.connector_instance_id = undefined;

  // Exact count_distinct cannot be soundly merged from per-binding distinct
  // counts (summing would overcount values shared across connections). Rather
  // than silently return a wrong number, reject the cross-connection case and
  // tell the caller to scope with `connection_id`. This preserves the
  // semantic-floor contract: never diverge from the exact distinct meaning.
  if ((requestParams.metric || "") === "count_distinct") {
    throw invalidQueryError("count_distinct across multiple connections is not supported; scope with connection_id");
  }

  const isTimeBucket = typeof requestParams.group_by_time === "string" && requestParams.group_by_time.trim() !== "";
  const isScalarGroup = typeof requestParams.group_by === "string" && requestParams.group_by.trim() !== "";
  const metric = typeof requestParams.metric === "string" ? requestParams.metric : "count";
  const manifestStream = manifest?.streams?.find((entry) => entry.name === stream);
  const aggregateFieldSchema =
    typeof requestParams.field === "string" && manifestStream
      ? getFieldSchema(manifestStream, requestParams.field)
      : null;

  // Merge grouped buckets across disjoint bindings: counts in the same bucket
  // key are additive because each binding sees a disjoint record set.
  const acc: AggregateAccumulator = {
    bestComparable: null,
    filteredRecordCount: 0,
    mergedBuckets: new Map<string, AggregateGroup>(),
    mergedLimit: null,
    meta: null,
    responseShape: null,
    value: metric === "sum" || metric === "count" ? 0 : null,
  };
  const foldContext: AggregateFoldContext = {
    aggregateFieldSchema,
    isScalarGroup,
    isTimeBucket,
    metric: String(metric),
  };
  const results = await mapWithConcurrency(
    bindings,
    fanInReadConcurrency(opts),
    (binding) => {
      const target = buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId);
      return aggregateRecords(target, stream, grant, perBindingParams, manifest);
    },
    fanInMapOptions(opts)
  );

  for (const result of results) {
    foldBindingAggregate(acc, result, foldContext);
  }
  for (const w of extraWarnings) {
    acc.meta = appendUniqueWarning(acc.meta, w);
  }
  return buildAggregateResponse(acc, requestParams, stream, metric, isScalarGroup, isTimeBucket);
}

// Assemble the final AggregateResponse from the completed accumulator. Separated
// from aggregateRecordsAcrossBindings to keep that function's complexity in budget.
function buildAggregateResponse(
  acc: AggregateAccumulator,
  requestParams: RequestParams,
  stream: string,
  metric: string,
  isScalarGroup: boolean,
  isTimeBucket: boolean
): AggregateResponse {
  const { value, filteredRecordCount, meta, mergedBuckets, mergedLimit } = acc;
  let { responseShape } = acc;
  responseShape ||= {
    approximate: false,
    field: typeof requestParams.field === "string" ? requestParams.field : null,
    granularity: typeof requestParams.granularity === "string" ? requestParams.granularity : null,
    group_by: typeof requestParams.group_by === "string" ? requestParams.group_by : null,
    group_by_time: typeof requestParams.group_by_time === "string" ? requestParams.group_by_time : null,
    metric: String(metric),
    time_zone: null,
  };
  const response: AggregateResponse = {
    approximate: responseShape.approximate,
    field: responseShape.field,
    filtered_record_count: filteredRecordCount,
    granularity: responseShape.granularity,
    group_by: responseShape.group_by,
    group_by_time: responseShape.group_by_time,
    metric: responseShape.metric,
    object: "aggregation",
    stream,
    time_zone: responseShape.time_zone,
  };
  if (isScalarGroup || isTimeBucket) {
    const groupedResponse: AggregateResponse = {
      ...response,
      groups: [...mergedBuckets.values()]
        .sort((left, right) => compareMergedBuckets(left, right, isScalarGroup))
        .slice(0, mergedLimit ?? undefined),
    };
    if (mergedLimit !== null) {
      groupedResponse.limit = mergedLimit;
    }
    if (meta && Object.keys(meta).length) {
      groupedResponse.meta = meta;
    }
    return groupedResponse;
  }
  response.value = value;
  if (meta && Object.keys(meta).length) {
    response.meta = meta;
  }
  return response;
}

/**
 * Fold one binding's aggregate `result` into the cross-binding accumulator `acc`.
 * Mutates `acc` in place: captures the response shape from the first result, sums
 * `filtered_record_count`, merges meta warnings, and combines the metric value —
 * additive for grouped buckets and sum/count, min/max-comparable otherwise.
 * `ctx` carries the per-request invariants (metric, group flags, field schema).
 */
function foldBindingAggregate(acc: AggregateAccumulator, result: AggregateResponse, ctx: AggregateFoldContext): void {
  const { metric, isScalarGroup, isTimeBucket, aggregateFieldSchema } = ctx;
  if (!acc.responseShape) {
    acc.responseShape = captureAggregateResponseShape(result);
  }
  acc.filteredRecordCount += Number(result.filtered_record_count || 0);
  acc.meta = mergeMetaWarnings(acc.meta, result.meta);
  if ((isScalarGroup || isTimeBucket) && Array.isArray(result.groups)) {
    mergeGroupedBuckets(acc, result);
    return;
  }
  if (metric === "sum" || metric === "count") {
    acc.value = Number(acc.value ?? 0) + Number(result.value ?? 0);
    return;
  }
  if (metric === "min" || metric === "max") {
    mergeComparableMetric(acc, result, metric, aggregateFieldSchema);
  }
}

// Snapshot the response envelope (metric/field/grouping/granularity/zone) from
// the first binding's result; subsequent bindings share the same shape.
function captureAggregateResponseShape(result: AggregateResponse): AggregateResponseShape {
  return {
    approximate: result.approximate === true,
    field: result.field ?? null,
    granularity: result.granularity ?? null,
    group_by: result.group_by ?? null,
    group_by_time: result.group_by_time ?? null,
    metric: result.metric,
    time_zone: result.time_zone ?? null,
  };
}

// Add a binding's grouped buckets into the accumulator; counts for the same key
// are additive across disjoint bindings.
function mergeGroupedBuckets(acc: AggregateAccumulator, result: AggregateResponse): void {
  acc.mergedLimit = result.limit ?? acc.mergedLimit;
  for (const bucket of result.groups ?? []) {
    const mapKey = JSON.stringify(bucket.key ?? null);
    const entry = acc.mergedBuckets.get(mapKey) || { count: 0, key: bucket.key ?? null };
    entry.count += Number(bucket.count || 0);
    acc.mergedBuckets.set(mapKey, entry);
  }
}

// Fold a min/max binding value into the running best-comparable, keeping the
// original (uncoerced) value that won.
function mergeComparableMetric(
  acc: AggregateAccumulator,
  result: AggregateResponse,
  metric: "min" | "max",
  aggregateFieldSchema: JsonSchema | null
): void {
  const comparable = coerceComparableValue(result.value, aggregateFieldSchema);
  if (comparable === null) {
    return;
  }
  const shouldReplace =
    acc.bestComparable === null ||
    (metric === "min" ? comparable < acc.bestComparable : comparable > acc.bestComparable);
  if (shouldReplace) {
    acc.bestComparable = comparable;
    acc.value = result.value ?? null;
  }
}

/**
 * Order merged fan-in buckets. Scalar `group_by` sorts by descending count with
 * a stable JSON-key tiebreak; time buckets sort ascending by key with nulls
 * last. Extracted from `aggregateRecordsAcrossBindings` to keep the merge/assembly
 * body flat.
 */
function compareMergedBuckets(left: AggregateGroup, right: AggregateGroup, isScalarGroup: boolean): number {
  if (isScalarGroup) {
    const countCmp = right.count - left.count;
    if (countCmp !== 0) {
      return countCmp;
    }
    return JSON.stringify(left.key).localeCompare(JSON.stringify(right.key));
  }
  if (left.key === null) {
    return right.key === null ? 0 : 1;
  }
  if (right.key === null) {
    return -1;
  }
  // Offset-qualified sub-day keys do not sort chronologically as strings (after a
  // fall-back east of UTC the later hour carries the smaller offset), so order
  // time buckets by instant; date-only keys parse as UTC midnight and keep order.
  const timeCmp = Date.parse(String(left.key)) - Date.parse(String(right.key));
  if (timeCmp !== 0 && !Number.isNaN(timeCmp)) {
    return timeCmp;
  }
  return JSON.stringify(left.key).localeCompare(JSON.stringify(right.key));
}

function decorateStreamSummary(summary: StreamListEntry, binding: ReadBinding): StreamListEntry {
  const decorated = { ...summary };
  const wireBinding = projectReadBindingForWire(binding);
  if (wireBinding?.connection_id) {
    decorated.connection_id = wireBinding.connection_id;
    decorated.connector_instance_id = wireBinding.connection_id;
    const displayName = Reflect.get(wireBinding, "display_name");
    if (typeof displayName === "string" && displayName) {
      decorated.display_name = displayName;
    }
  }
  return decorated;
}

/**
 * Resolve authority per stream before reading storage, then enumerate each
 * connection once. Keep grant entries (including resource/time constraints)
 * intact and reconstruct stream-major, binding-major order after bounded I/O.
 */
export async function listStreamsByResolvedBindings(
  grant: ReadGrant,
  manifest: ReadManifest | null,
  resolveBindingsForStream: NonNullable<FanInOptions["resolveBindingsForStream"]>,
  opts: FanInOptions = {}
): Promise<StreamListEntry[]> {
  const namedGrants = grant.streams.filter((streamGrant) => streamGrant?.name);
  const resolved = await mapWithConcurrency(
    namedGrants,
    fanInReadConcurrency(opts),
    resolveBindingsForStream,
    fanInMapOptions(opts)
  );
  const groups = new Map<
    string,
    { binding: ReadBinding; streams: ReadGrant["streams"]; indices: number[] }
  >();
  for (const [index, streamGrant] of namedGrants.entries()) {
    for (const binding of resolved[index] ?? []) {
      let group = groups.get(binding.connectorInstanceId);
      if (!group) {
        group = { binding, streams: [], indices: [] };
        groups.set(binding.connectorInstanceId, group);
      }
      if (!group.indices.includes(index)) {
        group.streams.push(streamGrant);
        group.indices.push(index);
      }
    }
  }
  const perConnection = await mapWithConcurrency(
    [...groups.values()],
    fanInReadConcurrency(opts),
    async ({ binding, streams, indices }) => {
      const rows = await (opts.streamStore?.listStreams ?? listStreams)(
        buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId),
        { ...grant, streams },
        manifest
      );
      return {
        id: binding.connectorInstanceId,
        rows: new Map(indices.map((index, position) => [index, rows[position]])),
      };
    },
    fanInMapOptions(opts)
  );
  const byConnection = new Map(perConnection.map(({ id, rows }) => [id, rows]));
  return resolved.flatMap((bindings, index) =>
    (bindings ?? []).flatMap((binding) => {
      const summary = byConnection.get(binding.connectorInstanceId)?.get(index);
      return summary ? [decorateStreamSummary(summary, binding)] : [];
    })
  );
}

/**
 * Fan-in stream-list summaries across multiple bindings.
 *
 * Emits one entry per (stream, connection_id) so multi-connection
 * deployments can disambiguate. Single-binding deployments preserve the
 * pre-existing shape with `connection_id`/`display_name` populated from
 * the sole active binding.
 *
 * When the grant pins per-stream `connection_id`, those streams resolve
 * against the named binding(s) only; streams without the constraint fan
 * in across `defaultBindings`. The `resolveBindingsForStream` callback
 * lets the route adapter apply the same `(request connection_id, grant
 * per-stream connection_id)` rules per stream. When callers do not pass
 * a resolver, the helper falls back to using `defaultBindings` for every
 * stream (preserving the prior single-resolution behavior for callers
 * that do not need per-stream constraint accuracy).
 */
export async function listStreamsAcrossBindings(
  defaultBindings: readonly ReadBinding[],
  grant: ReadGrant,
  manifest: ReadManifest | null,
  opts: FanInOptions = {}
): Promise<StreamListEntry[]> {
  const declaredGrant = { ...grant, streams: declaredGrantedStreams(manifest, grant, null) };
  ensureBindingsOrThrow(defaultBindings, { connectorId: defaultBindings?.[0]?.connectorId });

  const resolveBindingsForStream =
    typeof opts.resolveBindingsForStream === "function" ? opts.resolveBindingsForStream : null;

  const summaries: StreamListEntry[] = [];

  // When no per-stream resolver is wired, fall back to the prior shape:
  // iterate every (binding, stream-in-grant) pair once.
  if (!resolveBindingsForStream) {
    const perBindingResults = await mapWithConcurrency(
      defaultBindings,
      fanInReadConcurrency(opts),
      async (binding) => {
        const target = buildBindingStorageTarget(binding.connectorId, binding.connectorInstanceId);
        const perBinding = await (opts.streamStore?.listStreams ?? listStreams)(target, declaredGrant, manifest);
        return perBinding.map((summary) => decorateStreamSummary(summary, binding));
      },
      fanInMapOptions(opts)
    );
    for (const perBinding of perBindingResults) {
      summaries.push(...perBinding);
    }
    return summaries;
  }

  return listStreamsByResolvedBindings(declaredGrant, manifest, resolveBindingsForStream, opts);
}

/**
 * Resolve the request's bindings for a public-read route.
 *
 * Returns `{ bindings, requestConnectionId, warnings }`. `bindings` carries
 * `{ connectorInstanceId, connectorId, displayName? }` entries the caller
 * should iterate. `warnings` contains the deprecated-alias warning when
 * the caller used `connector_instance_id` on the wire.
 *
 * Honors per-stream `grant.streams[].connection_id` when present; absent
 * constraint preserves cross-connection (fan-in) semantics.
 */
export async function resolveReadRequestBindings({
  person,
  storageBinding,
  grant,
  requestParams,
  streamName,
  nativeProviderStorage = false,
  ownerRead = false,
}: ReadRequestBindingsArgs) {
  // Canonicalize the storage binding's connector_id at the shared admission
  // boundary. A grant or owner storage binding may still carry the legacy
  // URL-shaped connector id (e.g. https://registry.pdpp.dev/connectors/gmail);
  // connector_instances and records are keyed by the canonical key (`gmail`),
  // so listActiveByConnector must look up under that same canonical key or it
  // returns zero rows and the read fails connection_not_found. This mirrors
  // getConnectorManifestRow, which already accepts the URL alias at the
  // boundary and resolves canonically. See canonicalize-connector-keys
  // Decision 1: storage bindings and grants key by connector_key.
  const { personId: ownerSubjectId } = requirePersonScope(person);
  const rawConnectorId = storageBinding?.connector_id || null;
  const connectorId = rawConnectorId ? (canonicalConnectorKey(rawConnectorId) ?? rawConnectorId) : null;
  if (nativeProviderStorage && connectorId) {
    const { connectionId } = resolveRequestConnectionId(requestParams);
    if (connectionId) {
      const err: CodedReadError = Object.assign(
        new Error("connection_id is not applicable to provider_native sources."),
        {
          code: "invalid_argument",
        }
      );
      err.param =
        typeof requestParams.connection_id === "string" && requestParams.connection_id
          ? "connection_id"
          : "connector_instance_id";
      throw err;
    }
    return {
      bindings: [
        {
          connectorId,
          connectorInstanceId:
            storageBinding?.connector_instance_id ||
            makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, connectorId),
          displayName: null,
        },
      ],
      requestConnectionId: null,
      warnings: [],
    };
  }

  const connectorInstanceIdHint = storageBinding?.connector_instance_id || null;
  const streamGrant = streamName ? (grant?.streams?.find((s) => s.name === streamName) ?? null) : null;
  const authorizedInstanceIds = ownerRead
    ? (await listActiveBindingsForGrant({ connectorId, ownerSubjectId })).map(
        (binding) => binding.connectorInstanceId
      )
    : streamName
      ? (streamGrant?.instance_ids ?? [])
      : [...new Set((grant?.streams ?? []).flatMap((s) => s.instance_ids ?? []))];
  const resolved = await resolveRequestBindings({
    authorizedInstanceIds,
    connectorId,
    connectorInstanceIdHint,
    ownerSubjectId,
    requestParams,
  });
  return {
    ...resolved,
    bindings: resolved.bindings.map(
      (binding): ReadRequestBinding => ({
        connectorId: binding.connectorId,
        connectorInstanceId: binding.connectorInstanceId,
        displayName: binding.displayName ?? null,
      })
    ),
  };
}

/**
 * Get/put sync state (Collection Profile, owner-authenticated).
 *
 * Persistence is delegated to the production `ConnectorStateStore`; this
 * function preserves the legacy signature (string | { connector_id }
 * storage target, `allowedStreams` accepts Set/array/null) so existing
 * route handlers and the runtime caller don't change shape.
 */
export function getSyncState(storageTarget: RecordStorageTarget, opts: SyncStateOptions = {}) {
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  const { grantId = null, allowedStreams = null } = opts;
  return getDefaultConnectorStateStore().getState({ connectorId, connectorInstanceId, grantId }, { allowedStreams });
}

export async function putSyncState(
  storageTarget: RecordStorageTarget,
  stateMap: Record<string, unknown>,
  opts: SyncStateOptions = {}
) {
  const connectorId = connectorIdForStorageTarget(storageTarget);
  const connectorInstanceId = resolveStorageConnectorInstanceId(storageTarget, connectorId);
  const { grantId = null, allowedStreams = null } = opts;
  const store = getDefaultConnectorStateStore();
  await store.putState({ connectorId, connectorInstanceId, grantId }, stateMap);
  return store.getState({ connectorId, connectorInstanceId, grantId }, { allowedStreams });
}

/**
 * Native capability inputs for the canonical `ref.dataset.summary` operation
 * (`reference-implementation/operations/ref-dataset-summary`). The operation
 * owns envelope assembly, `total_retained_bytes` derivation, top-connector
 * sort/limit, and the empty-corpus collapse rule; the helpers below are the
 * native dependency wiring the route hands in.
 *
 * Semantics preserved from the previous combined `getDatasetSummary`:
 * - `record_count`, `connector_count`, `stream_count`, and `record_json_bytes`
 *   count only live (non-soft-deleted) records — what normal reads would
 *   surface.
 * - `connector_count` is the legacy wire name for live configured
 *   connections (`connector_instance_id`); `stream_count` counts distinct
 *   `(connector_instance_id, stream)` observations in the live records table,
 *   not manifest-declared counts.
 * - `record_changes_json_bytes` sums the `record_changes` table — historical
 *   versions retained by design for change tracking. Included in
 *   `total_retained_bytes` because the substrate is honestly holding them.
 * - `blob_bytes` sums the whole `blobs` table (blobs are not soft-deleted).
 * - Byte fields use `LENGTH(CAST(... AS BLOB))` so multibyte JSON counts real
 *   bytes, not codepoints.
 * - `record_json_bytes` is an adapter-native operator diagnostic per
 *   `define-reference-operation-environments` contract correction (4); the
 *   operation preserves this and does not present it as a PDPP-stable metric.
 * - `earliest_record_time` / `latest_record_time` are real-world timestamps
 *   pulled from record payloads via each stream's manifest-declared
 *   `consent_time_field`. Streams without a `consent_time_field` don't
 *   contribute — only streams the manifest itself has named as temporally
 *   meaningful. All PDPP `consent_time_field`s observed in practice are
 *   ISO-lexicographically comparable strings (date or date-time), so the
 *   global min/max is honestly computed across connectors.
 * - `earliest_ingested_at` / `latest_ingested_at` are the substrate's own
 *   `emitted_at` bounds (when the runtime wrote the row). These are always
 *   available and useful for operator observability; they are *not* the real
 *   age of the data.
 */

/**
 * One-row aggregate over the live records substrate: counts and the
 * substrate's own ingest-time bounds. Coerces nullable / `BigInt`-shaped
 * SQLite outputs into the plain numbers the operation expects.
 */
export function getDatasetRecordsAggregate() {
  if (isPostgresStorageBackend()) {
    return postgresGetDatasetRecordsAggregate();
  }

  const recordAgg = getOne<DatasetAggregateRow>(referenceQueries.recordsDatasetGetRecordsAggregate);
  return {
    connector_count: Number(recordAgg?.connector_count || 0),
    earliest_ingested_at: typeof recordAgg?.earliest_ingested_at === "string" ? recordAgg.earliest_ingested_at : null,
    latest_ingested_at: typeof recordAgg?.latest_ingested_at === "string" ? recordAgg.latest_ingested_at : null,
    record_count: Number(recordAgg?.record_count || 0),
    record_json_bytes: Number(recordAgg?.record_json_bytes || 0),
    stream_count: Number(recordAgg?.stream_count || 0),
  };
}

/** Sum of `record_changes` JSON bytes (historical versions). */
export function getDatasetRecordChangesBytes() {
  if (isPostgresStorageBackend()) {
    return postgresGetDatasetRecordChangesBytes();
  }

  const changeAgg = getOne<DatasetBytesRow>(referenceQueries.recordsDatasetGetRecordChangesBytes);
  return Number(changeAgg?.record_changes_json_bytes || 0);
}

/** Sum of `blobs` table bytes. */
export function getDatasetBlobBytes(subjectId?: string) {
  const postgres = isPostgresStorageBackend();
  if (subjectId) {
    const owner = postgres ? "$1" : "?";
    const sql = `SELECT COALESCE(SUM(size_bytes), 0) AS blob_bytes FROM blobs
        WHERE connector_instance_id IN (
          SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ${owner}
        )`;
    if (postgres) {
      return postgresQuery<DatasetBytesRow>(sql, [subjectId]).then(({ rows }) => Number(rows.at(0)?.blob_bytes ?? 0));
    }
    return Number(getDb().prepare(sql).get<DatasetBytesRow>(subjectId)?.blob_bytes ?? 0);
  }
  if (postgres) {
    return postgresGetDatasetBlobBytes();
  }
  const blobAgg = getOne<DatasetBytesRow>(referenceQueries.recordsDatasetGetBlobBytes);
  return Number(blobAgg?.blob_bytes || 0);
}

/**
 * Real-world record-time bounds across streams the manifest declares as
 * temporally meaningful (`consent_time_field`). Exposed so the
 * `ref.dataset.summary` operation's `getRecordTimeBounds` dependency can
 * call it on the native side.
 */
export function getDatasetRecordTimeBounds() {
  if (isPostgresStorageBackend()) {
    return postgresGetDatasetRecordTimeBounds();
  }

  return getRealWorldTimeBounds();
}

/**
 * Candidate connectors for the top-N slot. The underlying SQL already orders
 * by `record_count DESC, connector_id ASC`, but the operation reapplies the
 * sort and limit so both adapters cannot drift. We collect every row here
 * (the connector corpus is small — tens of entries at most, well under the
 * registry's bounded-row cap) and let the operation own the limit.
 */
export function listDatasetTopConnectorCandidates() {
  if (isPostgresStorageBackend()) {
    return postgresListDatasetTopConnectorCandidates();
  }

  const candidates: Array<{ connector_id: string; record_count: number }> = [];
  for (const row of iterate<DatasetConnectorRow>(referenceQueries.recordsDatasetGetTopConnectorsByRecordCount)) {
    candidates.push({
      connector_id: row.connector_id,
      record_count: Number(row.record_count || 0),
    });
  }
  return candidates;
}

/**
 * Compute the real-world earliest/latest record timestamps across all streams
 * whose manifest declares a `consent_time_field`. Streams without that field
 * (workspace metadata, label dictionaries, etc.) don't contribute because the
 * manifest itself did not name them as temporally meaningful.
 *
 * This is O(streams_with_consent_time_field) queries — ~50 for the full
 * 10-connector corpus. Each query uses the existing
 * (connector_id, stream, record_key) index for the WHERE clause; the
 * `json_extract` MIN/MAX still scans rows, but only within one stream at a
 * time. Measured at ~210ms for the largest populated stream on a 772k-row DB.
 */
function recordTimeBoundsForManifest(
  connectorId: string,
  manifest: StoredManifest
): { earliest: string | null; latest: string | null } {
  let earliest: string | null = null;
  let latest: string | null = null;
  if (!Array.isArray(manifest.streams)) {
    return { earliest, latest };
  }
  for (const stream of manifest.streams) {
    const field = stream?.consent_time_field;
    const streamName = stream?.name;
    if (typeof field !== "string" || !field || typeof streamName !== "string") {
      continue;
    }
    const result = getOne<DatasetTimeBoundsRow>(referenceQueries.recordsDatasetGetStreamTimeBounds, [
      jsonPathForTopLevelField(field),
      jsonPathForTopLevelField(field),
      connectorId,
      streamName,
      null,
      null,
    ]);
    if (!result) {
      continue;
    }
    const minTime = typeof result.min_time === "string" ? result.min_time : null;
    const maxTime = typeof result.max_time === "string" ? result.max_time : null;
    if (minTime && (earliest === null || minTime < earliest)) {
      earliest = minTime;
    }
    if (maxTime && (latest === null || maxTime > latest)) {
      latest = maxTime;
    }
  }
  return { earliest, latest };
}

function getRealWorldTimeBounds() {
  // REVIEWED-BOUNDED: rows are one per registered connector; the corpus is
  // tens of connectors at most, well under the registry's @max_rows=256
  // cap on the connectors table.
  const connectors = allowUnboundedReadAcknowledged<RegisteredConnectorRow>(referenceQueries.listRegisteredConnectors);

  let earliest: string | null = null;
  let latest: string | null = null;

  for (const row of connectors) {
    let manifest: StoredManifest;
    try {
      manifest = JSON.parse(row.manifest);
    } catch {
      continue;
    }
    const bounds = recordTimeBoundsForManifest(row.connector_id, manifest);
    const { earliest: boundsEarliest, latest: boundsLatest } = bounds;
    if (boundsEarliest && (earliest === null || boundsEarliest < earliest)) {
      earliest = boundsEarliest;
    }
    if (boundsLatest && (latest === null || boundsLatest > latest)) {
      latest = boundsLatest;
    }
  }

  return { earliest, latest };
}

// Device attempts use their pinned declaration. Other ingest uses the
// registered stream. An absent event leaves first-copy placement to the reader.
function computeIngestSemanticTime(
  connectorId: string,
  streamName: string,
  data: unknown,
  attemptStreamFacts: AttemptStreamFacts | null = null
): string {
  if (!isRecordData(data)) {
    return SEMANTIC_TIME_UNKNOWN;
  }
  if (attemptStreamFacts) {
    return semanticTimeForStorage(data, attemptStreamFacts);
  }
  const row = getOne<ConnectorManifestRow>(referenceQueries.authConnectorsGetManifestById, [connectorId]);
  if (!row?.manifest) {
    return SEMANTIC_TIME_UNKNOWN;
  }
  let manifest: StoredManifest;
  try {
    manifest = JSON.parse(row.manifest);
  } catch {
    return SEMANTIC_TIME_UNKNOWN;
  }
  const stream = Array.isArray(manifest?.streams)
    ? manifest.streams.find((candidate) => candidate?.name === streamName)
    : null;
  return semanticTimeForStorage(data, {
    consentTimeField: stream?.consent_time_field,
    cursorField: stream?.cursor_field,
    eventTimeField: declaredRecordEventTimeField(stream),
  });
}

/**
 * Which already-stored `semantic_time` values a backfill pass is allowed to
 * rewrite.
 *
 *   - `"drift"` (default) preserves the historical registration behaviour:
 *     rewrite whenever the recomputed value differs from the stored one.
 *   - `"ingest-stamped"` is the conservative repair mode. It rewrites ONLY
 *     rows whose stored `semantic_time` is demonstrably not a semantic date:
 *     empty (already absence, so rewriting is a no-op or a genuine discovery)
 *     or exactly equal to `emitted_at`, which is the fingerprint of the ingest
 *     clock having been stamped in as if it were the owner's timeline position.
 *
 * The distinction matters because a real semantic date can legitimately differ
 * from what today's manifest would recompute (a provider corrected a field, a
 * stream's declared field changed meaning). Blindly recomputing history would
 * discard those. `"ingest-stamped"` cannot: a value equal to `emitted_at` to
 * the millisecond carries no information a recompute could destroy.
 */
export type SemanticTimeBackfillMode = "drift" | "ingest-stamped";

/**
 * Per-stream tally of one backfill pass, so a repair caller can PRINT what it
 * would change before changing anything. `toSemanticDate` and `toAbsence` are
 * the two honest outcomes: a real date recovered from the declared field, or
 * absence recorded where the payload carries no semantic date (including the
 * provider sentinels `coerceSemanticTimeValue` rejects).
 */
/** One intended `semantic_time` write, resolved but not yet applied. */
interface SemanticTimeRepairUpdate {
  readonly recordKey: string;
  readonly semanticTime: string;
}

export interface SemanticTimeBackfillStreamOutcome {
  readonly connectorInstanceId: string;
  readonly examined: number;
  readonly repairable: number;
  readonly stream: string;
  readonly toAbsence: number;
  readonly toSemanticDate: number;
}

/**
 * True when `stored` is a value the `"ingest-stamped"` repair mode is allowed
 * to overwrite. Absence is included so a row that is already correct-as-absent
 * stays eligible without changing (the caller still skips no-op writes), which
 * is what makes repeated runs idempotent.
 */
function isRepairableSemanticTime(stored: string | null, emittedAt: string | null): boolean {
  const current = stored ?? SEMANTIC_TIME_UNKNOWN;
  return current === SEMANTIC_TIME_UNKNOWN || (emittedAt !== null && current === emittedAt);
}

/**
 * Decide, for one stream's already-stored rows, which `semantic_time` values
 * this pass would rewrite and to what.
 *
 * Pure with respect to the database: it reads already-fetched rows and returns
 * the intended writes, so the dry-run preview and the real write are produced
 * by the same code rather than by an estimator that can drift from the writer.
 */
function planSemanticTimeRepairs(
  facts: SemanticTimeStreamFacts,
  rows: readonly unknown[],
  mode: SemanticTimeBackfillMode
): { repairable: number; toAbsence: number; toSemanticDate: number; updates: SemanticTimeRepairUpdate[] } {
  const updates: SemanticTimeRepairUpdate[] = [];
  let toAbsence = 0;
  let toSemanticDate = 0;
  let repairable = 0;
  for (const row of rows) {
    const currentSemanticTime = (row as { semantic_time: string | null }).semantic_time;
    const emittedAt = (row as { emitted_at: string | null }).emitted_at;
    if (mode === "ingest-stamped" && !isRepairableSemanticTime(currentSemanticTime, emittedAt)) {
      continue;
    }
    repairable += 1;
    const data = JSON.parse((row as { record_json: string }).record_json);
    const semanticTime = semanticTimeForStorage(data, facts);
    if (semanticTime === (currentSemanticTime ?? SEMANTIC_TIME_UNKNOWN)) {
      continue;
    }
    if (semanticTime === SEMANTIC_TIME_UNKNOWN) {
      toAbsence += 1;
    } else {
      toSemanticDate += 1;
    }
    updates.push({ recordKey: (row as { record_key: string }).record_key, semanticTime });
  }
  return { repairable, toAbsence, toSemanticDate, updates };
}


/** The manifest facts the semantic-time derivation reads for one declared stream. */
export interface SemanticTimeStreamFacts {
  readonly consentTimeField: string | null;
  readonly cursorField: string | null;
  readonly eventTimeField?: string | null | undefined;
  readonly stream: string;
}

/** The facts of one declared stream, or null for a stream without a name. */
export function semanticTimeStreamFacts(stream: unknown): SemanticTimeStreamFacts | null {
  const declared = stream as { consent_time_field?: unknown; cursor_field?: unknown; name?: unknown } | null | undefined;
  if (typeof declared?.name !== "string" || !declared.name) {
    return null;
  }
  return {
    consentTimeField: typeof declared.consent_time_field === "string" ? declared.consent_time_field : null,
    cursorField: typeof declared.cursor_field === "string" ? declared.cursor_field : null,
    eventTimeField: declaredRecordEventTimeField(declared as Parameters<typeof declaredRecordEventTimeField>[0]),
    stream: declared.name,
  };
}

/**
 * The read of the repair of stored semantic times: live rows of one stream of one connection, in record-key order,
 * after a key when there is one. The key is its own clause, not `(? IS NULL OR record_key > ?)`: SQLite cannot seek
 * an index with the second form, and every page would then scan the stream from its start.
 */
export function semanticTimePageSql(afterRecordKey: string | null): string {
  return `SELECT record_key, record_json, emitted_at, semantic_time
            FROM records
           WHERE connector_id = ? AND connector_instance_id = ? AND stream = ? AND deleted = 0
             ${afterRecordKey === null ? "" : "AND record_key > ?"}
           ORDER BY record_key
           LIMIT ?`;
}

/** Up to `limit` live rows after `afterRecordKey` (`null` limit: all of them), whole stream or one page. */
function readSemanticTimeRows(
  connectorId: string,
  connectorInstanceId: string,
  stream: string,
  afterRecordKey: string | null,
  limit: number | null
): unknown[] {
  const key = afterRecordKey === null ? [] : [afterRecordKey];
  return getDb()
    .prepare(semanticTimePageSql(afterRecordKey))
    .all(connectorId, connectorInstanceId, stream, ...key, limit ?? -1);
}

/** The one write the repair of stored semantic times makes. The caller holds the connection's write turn. */
function writeSemanticTimes(
  connectorInstanceId: string,
  stream: string,
  updates: readonly SemanticTimeRepairUpdate[]
): void {
  const update = getDb().prepare(
    `UPDATE records SET semantic_time = ?
        WHERE connector_instance_id = ? AND stream = ? AND record_key = ? AND deleted = 0`
  );
  for (const entry of updates) {
    update.run(entry.semanticTime, connectorInstanceId, stream, entry.recordKey);
  }
}

/**
 * Re-derive the stored `semantic_time` of up to `pageRows` live rows of one stream after `afterRecordKey`. Reading
 * the page, deriving from those rows as they are now, writing, and `withinPage` (the durable checkpoint) are one
 * SQLite write transaction, so they commit together or not at all: a throw from `withinPage` rolls the page back.
 * Synchronous on purpose, so no other JavaScript runs between the read and the commit.
 *
 * `system` is the install-wide scope of the round that works the queue; one person's scope is refused.
 *
 * The caller holds the connection's write turn (`withConnectorInstanceWrite`) for this one call and gives it back
 * before the next page; that is what keeps a sync of the same connection from waiting for the whole stream.
 */
export function sqliteRepairSemanticTimesPage(
  system: SystemScope,
  input: {
    readonly afterRecordKey: string | null;
    readonly connectorId: string;
    readonly connectorInstanceId: string;
    readonly facts: SemanticTimeStreamFacts;
    readonly pageRows: number;
    /** Runs inside the page's transaction, after its writes, with the last key the page covered (not for an empty page). */
    readonly withinPage?: (lastRecordKey: string) => void;
  }
): { readonly done: boolean; readonly lastRecordKey: string | null; readonly updated: number } {
  // The queue is install-wide: the page refuses one person's scope before it reads or writes anything.
  requireSystemScope(system);
  const { connectorId, connectorInstanceId, facts } = input;
  return writeTransaction(() => {
    const rows = readSemanticTimeRows(
      connectorId,
      connectorInstanceId,
      facts.stream,
      input.afterRecordKey,
      input.pageRows
    );
    const plan = planSemanticTimeRepairs(facts, rows, "drift");
    writeSemanticTimes(connectorInstanceId, facts.stream, plan.updates);
    const lastRecordKey = (rows.at(-1) as { record_key: string } | undefined)?.record_key ?? null;
    if (lastRecordKey !== null) {
      input.withinPage?.(lastRecordKey);
    }
    return {
      done: rows.length < input.pageRows,
      lastRecordKey: lastRecordKey ?? input.afterRecordKey,
      updated: plan.updates.length,
    };
  });
}

// Registration changes can alter the manifest-derived sort facts of already
// accepted SQLite rows. SQLite deliberately stores only semantic_time (cursor
// and primary-key positions are derived from canonical record JSON at read
// time), so repair that persisted fact under the same instance fence used by
// every writer. This is version-free: a manifest evolution must not append a
// record change or emit a client notification.
//
// This is the DIRECT registration path (registerConnector with derived repair on, and the offline
// ingest-stamp repair script): it holds one instance's write turn across all of that instance's streams and
// writes each stream in one transaction. The queued repair after a connector update does not come through here:
// it works one page of one stream per write turn (`sqliteRepairSemanticTimesPage`).
export async function backfillSqliteRecordSemanticTimesForManifest(
  manifest: StoredManifest,
  options: { dryRun?: boolean; mode?: SemanticTimeBackfillMode; signal?: AbortSignal } = {}
) {
  const mode: SemanticTimeBackfillMode = options.mode ?? "drift";
  const dryRun = options.dryRun === true;
  const { signal } = options;
  const connectorId =
    canonicalConnectorKey(manifest.connector_key || manifest.connector_id) ??
    manifest.connector_key ??
    manifest.connector_id;
  if (typeof connectorId !== "string" || !Array.isArray(manifest.streams)) {
    return { streams: [] as SemanticTimeBackfillStreamOutcome[], updated: 0 };
  }
  const streamFacts = manifest.streams.flatMap((stream) => {
    const facts = semanticTimeStreamFacts(stream);
    return facts ? [facts] : [];
  });
  if (streamFacts.length === 0) {
    return { streams: [] as SemanticTimeBackfillStreamOutcome[], updated: 0 };
  }

  const instanceRows = getDb()
    .prepare(
      `SELECT DISTINCT connector_instance_id
       FROM records
      WHERE connector_id = ? AND stream IN (${streamFacts.map(() => "?").join(", ")})
      ORDER BY connector_instance_id`
    )
    .all(connectorId, ...streamFacts.map((entry) => entry.stream));
  let updated = 0;
  const streamOutcomes: SemanticTimeBackfillStreamOutcome[] = [];
  const connectorInstanceIds: string[] = instanceRows.map(
    (row: unknown) => (row as { connector_instance_id: string }).connector_instance_id
  );
  await mapWithConcurrency(connectorInstanceIds, 1, async (connectorInstanceId) => {
    // A stopped backfill (the caller aborted `signal`) writes nothing more: it is checked before each
    // instance's write turn, again once the turn is held, and before each stream's write transaction.
    signal?.throwIfAborted();
    await maybeSqliteRecordSortBackfillPhaseForTest("before-instance-fence", {
      connectorId,
      connectorInstanceId,
    });
    await withConnectorInstanceWrite(connectorInstanceId, async () => {
      signal?.throwIfAborted();
      assertConnectorManifestStreamSubsetSync(connectorId, manifest as unknown as Record<string, unknown>);
      await maybeSqliteRecordSortBackfillPhaseForTest("inside-instance-fence", {
        connectorId,
        connectorInstanceId,
      });
      for (const facts of streamFacts) {
        signal?.throwIfAborted();
        const rows = readSemanticTimeRows(connectorId, connectorInstanceId, facts.stream, null, null);
        // Planned first, applied second, so a dry run walks exactly the code
        // that a real run would and reports what it would have written —
        // rather than a separate estimator that can drift from the writer.
        const plan = planSemanticTimeRepairs(facts, rows, mode);
        streamOutcomes.push({
          connectorInstanceId,
          examined: rows.length,
          repairable: plan.repairable,
          stream: facts.stream,
          toAbsence: plan.toAbsence,
          toSemanticDate: plan.toSemanticDate,
        });
        const planned = plan.updates;
        updated += planned.length;
        if (dryRun || planned.length === 0) {
          continue;
        }
        writeTransaction(() => writeSemanticTimes(connectorInstanceId, facts.stream, planned));
      }
    }, undefined, { purpose: "other" });
  });
  return { streams: streamOutcomes, updated };
}

// Returns the manifest-declared primary_key field names for a stream, or null
// when the manifest/stream is unavailable. Mirrors getManifestConsentTimeField's
// load path so identity validation uses the same manifest source of truth.
function getManifestPrimaryKeyFields(connectorId: string, streamName: string): string[] | null {
  const row = getOne<ConnectorManifestRow>(referenceQueries.authConnectorsGetManifestById, [connectorId]);
  if (!row?.manifest) {
    return null;
  }

  let manifest: StoredManifest;
  try {
    manifest = JSON.parse(row.manifest);
  } catch {
    return null;
  }
  const stream = Array.isArray(manifest?.streams)
    ? manifest.streams.find((candidate) => candidate?.name === streamName)
    : null;
  const fields = normalizePrimaryKey(stream?.primary_key);
  return fields.length > 0 ? fields : null;
}

// Validate the record `key` tuple against manifest-declared primary-key fields,
// delegating to the shared assertRecordIdentity guard so SQLite and Postgres
// stores enforce identical identity rules.
function validateRecordIdentity({
  connectorId,
  stream,
  key,
  data,
}: {
  connectorId: string;
  data: unknown;
  key: unknown;
  stream: string;
}): void {
  const fields = getManifestPrimaryKeyFields(connectorId, stream) ?? [];
  assertRecordIdentity(fields, key, data);
}

// --- Cursor encoding ---

function encodeCursor(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64");
}

function decodeCursor(str: string): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(str, "base64").toString("utf8"));
  } catch {
    return null;
  }
}
