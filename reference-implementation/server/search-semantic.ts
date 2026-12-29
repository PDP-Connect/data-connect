// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Semantic Retrieval Experimental Extension — implementation helper.
 *
 * Realizes the public `semantic-retrieval` capability defined in:
 *   openspec/changes/add-semantic-retrieval-experimental-extension/specs/semantic-retrieval/spec.md
 *
 * Parallel to server/search.js (lexical retrieval). The approved implementation
 * tranche requires:
 *   - dedicated route GET /v1/search/semantic (no mutation of /v1/search)
 *   - text-query only (no raw vectors, no client-supplied embeddings)
 *   - persistent default index (sqlite-vec preferred, SQLite-BLOB flat fallback)
 *   - grant-safe snippets (verbatim substrings, never model-generated)
 *   - capabilities.semantic_retrieval with stability: "experimental"
 *   - retrieval_mode: "semantic" (lexical_blending: false in v1)
 *   - restart persistence and startup backfill without re-ingest
 *   - no silent substitution of a non-semantic fallback
 *
 * This module does NOT import from server/search.js. The absence of that
 * import is the load-bearing "no silent lexical fallback" invariant — a
 * reader can verify it with a static grep, and any future contributor who
 * tries to add the import would be visibly crossing a module boundary.
 *
 * Spec: openspec/changes/implement-semantic-retrieval-experimental-extension/
 *       specs/reference-implementation-architecture/spec.md
 */

import { createHash, randomBytes } from "node:crypto";
import { SNAPSHOT_TTL_MS, snapshotQueryDigest, snapshotQueryMatches } from "./search-snapshot-digest.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "../lib/db.ts";
import {
  allowUnboundedReadAcknowledged,
  getMany as dbGetMany,
  getOne as dbGetOne,
  iterateDynamicSqlAcknowledged as dbIterateDynamicSqlAcknowledged,
  exec,
  execDynamicSqlAcknowledged,
  referenceQueries,
  transaction,
} from "../lib/db.ts";
import type {
  SearchSemanticActor,
  SearchSemanticConnectorPlan,
  SearchSemanticDependencies,
  SearchSemanticGrant,
  SearchSemanticManifest,
  SearchSemanticManifestStream,
  SearchSemanticPlanEntry,
  SearchSemanticSnapshot,
  SearchSemanticSnapshotResult,
} from "../operations/rs-search-semantic/index.ts";
import {
  executeSearchSemantic,
  parseSearchSemanticParams,
  SearchSemanticRequestError,
} from "../operations/rs-search-semantic/index.ts";
import { resolveClientBindingConnectorId } from "../operations/search-binding-connector-id.ts";
import {
  listReadableOwnerBindingsForConnectors,
  resolveCanonicalConnectorInstanceIdsForBindings,
  resolveDisplayNamesForBindings,
  resolveFanInBindings,
} from "./connection-identity.ts";
import { bindingsInSearchScope, type OwnerSearchScope } from "./owner-search-scope.ts";
import { mapWithConcurrency } from "./concurrency.ts";
import { withConnectorInstanceWrite, type WriteOptions } from "./connector-instance-write-coordinator.ts";
import {
  assertConnectorManifestStreamAbsentSync,
  assertConnectorManifestStreamAbsentWithClient,
  assertConnectorManifestStreamSubsetNow,
  assertConnectorManifestStreamSubsetSync,
  assertConnectorManifestStreamSubsetWithClient,
  assertPublicationManifestsWithClient,
} from "./connector-manifest-write-fence.ts";
import { getDb } from "./db.ts";
import { classifySearchIndexHealth, type SearchIndexHealth } from "./search-index-health.ts";
import { CANONICAL_WARNING_CODES } from "./connection-id-request.ts";
import { listSearchIndexBacklog, rearmUnavailableSemanticModelScopes, type SearchIndexBacklogRow } from "./stores/search-index-dirty-store.ts";
import { intraOpNumThreadsForWorkLimit, resolveEmbeddingConcurrency } from "./embedding-concurrency.ts";
import { createLastKnownList } from "./last-known-list.ts";
import { LocalTransformerExecutor, LocalTransformerExecutorError } from "./local-transformer-executor.ts";
import { assertOwnerSearchFilterAuthority, declaredGrantedStreams } from "./manifest-read-authority.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "./owner-auth.ts";
import type { SystemScope } from "./person-scope.ts";
import { fingerprintSearchFields } from "./search-field-fingerprint.ts";
import {
  postgresAnySemanticProgressRow,
  postgresCountSemanticRecords,
  postgresDeleteSemanticProgress,
  postgresGetSemanticMeta,
  postgresGetSemanticProgress,
  postgresGetSemanticRecord,
  postgresLatestSemanticProgressUpdate,
  postgresLexicalRecordsMaxVersion,
  postgresLexicalRecordsPageAfterVersion,
  postgresListAllSemanticMetaIdentities,
  postgresListExistingSemanticIdentitiesForRecords,
  postgresListSemanticConnectorInstanceIds,
  postgresListSemanticStreamsForConnector,
  postgresSemanticDeleteCandidatesWithClient,
  postgresSemanticIndexCandidatesPage,
  postgresSemanticIndexDelete,
  postgresSemanticIndexDeleteByConnectorStream,
  postgresSemanticIndexDeleteWithClient,
  postgresSemanticIndexInsertManyGuarded,
  postgresSemanticIndexPublishGroupWithClient,
  postgresSemanticIndexPublishWithClient,
  postgresSemanticRecordsPage,
  postgresSemanticSearch,
  POSTGRES_SEMANTIC_JSONB_SCAN_MS,
  postgresUpsertSemanticMetaWithClient,
  postgresUpsertSemanticProgress,
  type SemanticIndexCandidate,
  type SemanticObsoleteEntry,
} from "./postgres-search.ts";
import type { PostgresTransactionClient } from "./postgres-storage.ts";
import {
  type BulkChunkBudget,
  isPostgresStorageBackend,
  postgresQuery,
  runBulkChunksWithinStatementBudget,
  withPostgresBulkTransaction,
  withPostgresTransaction,
} from "./postgres-storage.ts";
import type { CompiledFilter } from "./record-filters.ts";
import { compileRequestFilters, passesGrantRecordConstraints, passesRequestFilters } from "./record-filters.ts";
import { authoredTime, readerFieldsOf } from "./search-authored-time.ts";
import { mapSearchFanout } from "./search-fanout.ts";
import { meaningPages, type PageTurns, searchStarted } from "./search-priority.ts";
import { searchRecordUrl } from "./search-record-url.ts";
import { assertCurrentStorageGeneration, currentStorageGeneration } from "./storage-generation.ts";
import {
  isStillSaved,
  resumableSemanticPass,
  type SemanticPass,
  type SemanticSavedRows,
  type StoredRow,
  semanticIdentityKey,
} from "./semantic-index-position.ts";
import { nowIso, zoneStoredUtcTimestamp } from "./utc-timestamp.ts";

type SemanticManifestStream = SearchSemanticManifestStream & {
  query?: { search?: { semantic_fields?: string[] } };
  schema?: { properties?: Record<string, unknown> };
};

type SemanticBackfillManifest = SearchSemanticManifest & {
  connector_id: string;
  connector_instance_id?: string;
  storage_binding?: { connector_instance_id?: string };
  streams: SemanticManifestStream[];
};
type SemanticSearchManifest = SearchSemanticManifest & {
  connector_id?: string;
  storage_binding?: { connector_id?: string; connector_instance_id?: string };
  streams: SemanticManifestStream[];
};

interface SemanticPlanEntry extends SearchSemanticPlanEntry {
  candidateRecordKeys?: string[] | null;
  connectorInstanceId?: string | null;
  postgresCandidateFilter?: {
    compiledFilters: CompiledFilter[];
    manifestStream: SemanticManifestStream;
    streamGrant: SemanticStreamGrant;
  };
  scopeKeys: string[];
}

interface SemanticConnectorPlan extends SearchSemanticConnectorPlan {
  grant: SemanticGrant;
  manifest: SemanticSearchManifest;
  planEntries: SemanticPlanEntry[];
}

interface CollapsedSemanticHit extends SemanticIndexHit {
  displayName?: string;
  matchedFields: string[];
  stream: string;
  topField: string;
}

interface SemanticGrant extends SearchSemanticGrant {
  source?: { id?: string; kind?: string };
  streams?: Array<{
    name: string;
    fields?: string[];
    instance_ids?: string[];
    resources?: string[];
    time_constraint?: { field: string; since?: string; until?: string } | null;
    [key: string]: unknown;
  }>;
  subject?: { id?: string };
}
type SemanticStreamGrant = NonNullable<SemanticGrant["streams"]>[number];

interface SemanticPlanFilter {
  filters: CompiledFilter[];
  streamName: string;
}

interface SemanticRequestTokenInfo {
  client_id?: string | null;
  grant?: SemanticGrant;
  grant_id?: string | null;
  pdpp_token_kind: "owner" | "client";
  subject_id?: string | null;
}

interface SemanticResolvedGrant {
  manifest: SemanticSearchManifest;
  storageBinding?: { connector_id?: string; connector_instance_id?: string };
}

interface SemanticRunArgs {
  buildOwnerReadGrantForManifest: (manifest: SearchSemanticManifest) => SemanticGrant;
  getOwnerSubjectId?: () => string | null;
  /** Set when the owner searches a part of their data; see owner-search-scope.ts. */
  searchScope?: OwnerSearchScope | undefined;
  opts: SemanticRunOptions;
  req: { query: Record<string, unknown> };
  resolveGrantManifest: (tokenInfo: SemanticRequestTokenInfo) => Promise<SemanticResolvedGrant>;
  resolveOwnerManifestFromScope: (scope: Record<string, unknown>) => Promise<SemanticResolvedGrant>;
  resolveOwnerScopeForConnector: (connectorId: string) => Record<string, unknown>;
  resolveOwnerVisibleConnectorIds: () => Promise<string[]>;
  signal?: AbortSignal | undefined;
  tokenInfo: SemanticRequestTokenInfo;
}

interface SemanticRunOptions {
  semanticRetrievalCapability?: Record<string, unknown> | null;
  semanticRetrievalSupported?: boolean;
}

interface SemanticBackfillOptions {
  /** Storage generation this backfill belongs to (default: when it starts). See the lexical twin in search.ts. */
  generation?: number;
  log?: (message: string) => void;
  manifest?: SemanticBackfillManifest;
  /** Drop stored streams the manifest does not name; `false` for scope-pinned manifests. See lexical twin in search.ts. */
  orphanStreamCleanup?: boolean;
  /** Only remove what is left of this stream, which the manifest no longer names; its declared streams are not read. */
  removedStream?: string | null;
  signal?: AbortSignal | null;
}

type SemanticDistanceMetric = "cosine" | "dot" | "l2";
type SemanticVector = Float32Array;
type SemanticRecordData = Record<string, unknown>;

interface SemanticEmbeddingBackend {
  available: () => boolean;
  canRetryLoad?: () => boolean;
  close?: () => void;
  dimensions: () => number;
  distanceMetric: () => SemanticDistanceMetric;
  embedDocument: (text: string) => Promise<SemanticVector>;
  embedQuery: (text: string) => Promise<SemanticVector>;
  identity: () => string;
  languageBias: () => unknown;
  model: () => string;
  prepare?: () => Promise<void>;
  recoveryCount?: () => number;
  retryPreparation?: () => void;
  profileId: () => string;
  supportsDeviceAttemptDeadline?: () => boolean;
  /** True when the model is not there or failed to load; false while it only is busy or still being fetched. */
  deviceIngestMayDeferSemantic?: () => boolean;
  warmStatus?: () => SemanticEmbeddingWarmStatus | null;
  [key: string]: unknown;
}

export type SemanticEmbeddingPreparationState = "not_started" | "downloading" | "ready" | "failed";

export interface SemanticEmbeddingWarmStatus {
  readonly cache_bytes: number;
  readonly cache_files: number;
  readonly error: string | null;
  readonly failed_at: string | null;
  readonly last_observed_at: string;
  readonly last_progress_at: string | null;
  readonly mode: "lexical_only" | "semantic";
  readonly reason?: "intel_mac_unsupported";
  readonly ready_at: string | null;
  readonly started_at: string | null;
  readonly status: SemanticEmbeddingPreparationState;
}

type SemanticEmbeddingConfig = Record<string, unknown> & {
  cacheDir: string;
  dimensions: number;
  distanceMetric: SemanticDistanceMetric;
  downloadAllowed: boolean;
  dtype: string;
  languageBias: { note: string; primary: string };
  modelId: string;
  profileId: string;
};

interface SemanticEmbeddingProfile {
  dimensions: number;
  distanceMetric: SemanticDistanceMetric;
  dtype: string;
  languageBias: { note: string; primary: string };
  modelId: string;
  profileId: string;
}

interface SemanticWorkWaiter {
  resolve: () => void;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
}

interface SemanticBackfillJob {
  connectorId: string;
  id: string;
  indexedVectors: number;
  manifestStreamsChecked: number;
  manifestStreamsTotal: number;
  phase: string;
  recordsScanned: number;
  recordsTotal: number | null;
  startedAt: string;
  stream: string | null;
  updatedAt: string;
}

interface SemanticDbRow {
  connector_id: string;
  connector_instance_id: string;
  created_at: string;
  dimensions: number;
  distance: number;
  distance_metric: SemanticDistanceMetric;
  embedding: Uint8Array;
  fields_fingerprint: string;
  id: number;
  model_id: string;
  n: number;
  plan_hash: string;
  record_json?: string | null;
  record_key: string;
  results_json: string;
  rowid: number;
  scope_key: string;
  snapshot_id: string;
  sql: string;
  stream: string;
  vector: Uint8Array;
  [key: string]: unknown;
}

interface SemanticIndexHit {
  connectorId: string;
  connectorInstanceId: string;
  distance: number;
  recordKey: string;
  scopeKey: string;
}

interface SemanticIndexEntry {
  connectorId: string;
  connectorInstanceId: string;
  recordKey: string;
  scopeKey: string;
  /** Digest of the exact normalized document input and frozen backend contract. */
  inputIdentity?: string;
  vector: SemanticVector;
  /**
   * The `records.version` this entry's source text was read at — set only
   * by the backfill path (`indexChangedSemanticRecords`), which re-checks
   * it immediately before writing so a row a concurrent delete/newer-write
   * has since superseded is skipped rather than resurrected/overwritten.
   * Unset (undefined) for the live per-record ingest CAS path, which is
   * already atomically gated elsewhere (records.ts's
   * maintainRecordIndexesWithinPermit) and does not need this check
   * repeated here. See harden-connector-instance-write-fence-transaction-native.
   */
  version?: number;
}

interface SemanticIndex {
  countAll: () => number;
  countByConnectorScope: (connectorId: string, scopeKey: string, connectorInstanceId?: string | null) => number;
  deleteByConnector: (args: { connectorId: string }) => Promise<void> | void;
  deleteByConnectorScope: (args: {
    connectorId: string;
    connectorInstanceId?: string | null;
    scopeKey: string;
  }) => Promise<void> | void;
  deleteByConnectorStream: (args: {
    connectorId: string;
    connectorInstanceId?: string | null;
    stream: string;
  }) => Promise<void> | void;
  deleteRecord: (args: {
    connectorId: string;
    connectorInstanceId?: string | null;
    stream: string;
    recordKey: string;
  }) => Promise<void> | void;
  kind: string;
  inputIdentitiesFor?: (args: {
    connectorId: string;
    connectorInstanceId: string;
    recordKeys: readonly string[];
    scopeKeys: readonly string[];
  }) => Map<string, string | null>;
  queryPerConnector: (args: {
    connectorId: string;
    connectorInstanceId?: string | null;
    scopeKeys: string[];
    queryVector: SemanticVector;
    limit: number;
    recordKeys?: string[] | null;
  }) => Promise<SemanticIndexHit[]> | SemanticIndexHit[];
  upsert: (args: SemanticIndexEntry) => Promise<void> | void;
  upsertMany: (entries: SemanticIndexEntry[]) => Promise<void> | void;
}

interface SemanticVectorCacheEntry {
  expiresAt: number;
  promise: Promise<SemanticVector>;
}

async function runSequential<T>(values: Iterable<T>, operation: (value: T) => Promise<void>): Promise<void> {
  let chain = Promise.resolve();
  for (const value of values) {
    chain = chain.then(() => operation(value));
  }
  await chain;
}

function getOne<R extends SemanticDbRow = SemanticDbRow>(
  query: Parameters<typeof dbGetOne>[0],
  params: Parameters<typeof dbGetOne>[1] = []
): R | null {
  return dbGetOne<R>(query, params);
}

function getMany<R extends SemanticDbRow = SemanticDbRow>(
  query: Parameters<typeof dbGetMany>[0],
  params: Parameters<typeof dbGetMany>[1],
  options: Parameters<typeof dbGetMany>[2]
): Page<R> {
  return dbGetMany<R>(query, params, options);
}

async function getConnectorManifest(connectorId: string): Promise<SemanticSearchManifest | null> {
  const auth = await import(new URL("./auth.ts", import.meta.url).href);
  return (await auth.getConnectorManifest(connectorId)) as unknown as SemanticSearchManifest | null;
}

function* iterateDynamicSqlAcknowledged<R extends SemanticDbRow = SemanticDbRow>(
  sql: string,
  params: Parameters<typeof dbIterateDynamicSqlAcknowledged>[1] = []
): Generator<R, void, unknown> {
  yield* dbIterateDynamicSqlAcknowledged<R>(sql, params);
}

// ─── scope_key encoding ────────────────────────────────────────────────────

/**
 * Canonical unambiguous encoding of a (stream, field) pair. Owner directive:
 * use JSON.stringify so a stream or field containing '|' cannot collide with
 * a different (stream, field) pair.
 */
/**
 * Whether this connection still has semantic index state for `stream`: a
 * completion meta row or an in-progress row. Vectors are written only while a
 * progress row exists and kept with a meta row, so either row marks vectors
 * that a cleanup may still need to remove.
 */
export async function hasSemanticIndexState({
  connectorInstanceId,
  stream,
}: {
  connectorInstanceId: string;
  stream: string;
}): Promise<boolean> {
  const scopePrefix = `[${JSON.stringify(stream)},`;
  const escapedPrefix = scopePrefix.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
  const scopePattern = `${escapedPrefix}%`;
  if (isPostgresStorageBackend()) {
    const metadataExists = Boolean(
      (await postgresGetSemanticMeta({ connectorInstanceId, stream })) ||
        (await postgresGetSemanticProgress({ connectorInstanceId, stream }))
    );
    if (metadataExists) return true;
    const { rows } = await postgresQuery<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM semantic_search_blob
          WHERE connector_instance_id = $1 AND scope_key LIKE $2 ESCAPE '\\'
       ) AS exists`,
      [connectorInstanceId, scopePattern]
    );
    return Boolean(rows[0]?.exists);
  }
  const metadataExists = Boolean(
    getOne(referenceQueries.searchSemanticMetaGetByStream, [connectorInstanceId, stream]) ||
      getOne(referenceQueries.searchSemanticProgressGetByStream, [connectorInstanceId, stream])
  );
  if (metadataExists) return true;
  return Boolean(
    getDb()
      .prepare(
        `SELECT EXISTS (
         SELECT 1 FROM semantic_search_blob
          WHERE connector_instance_id = ? AND scope_key LIKE ? ESCAPE '\\'
         UNION ALL
         SELECT 1 FROM semantic_search_rowid
          WHERE connector_instance_id = ? AND scope_key LIKE ? ESCAPE '\\'
       ) AS present`
      )
      .get<{ present: number }>(connectorInstanceId, scopePattern, connectorInstanceId, scopePattern)?.present
  );
}

export function encodeScopeKey(stream: string, field: string): string {
  return JSON.stringify([stream, field]);
}

function encodeVectorPairKey(scopeKey: string, recordKey: string): string {
  return JSON.stringify([scopeKey, recordKey]);
}

function scopeKeyPrefixForStream(stream: string): string {
  return `${JSON.stringify([stream]).slice(0, -1)},`;
}

/**
 * Whether `field` of this record may have an index entry. Declared fields may.
 * A field that is not declared may keep the entry it has while the record holds
 * none of the declared fields as an own key: such a record was stored before
 * the stream declared them, and may never come again. The write path, the
 * prune and the proof all ask here. Nothing creates an entry on this ground.
 */
function fieldMayKeepEntry(data: SemanticRecordData, field: string, declaredFields: readonly string[]): boolean {
  return (
    declaredFields.includes(field) ||
    (declaredFields.length > 0 && !declaredFields.some((declared) => Object.hasOwn(data, declared)))
  );
}

// ─── Embedding backend (pluggable; default deterministic stub) ─────────────

/**
 * Deterministic hash-based embedding stub. Explicit promises:
 *   - Determinism: embedQuery(t) byte-equal across invocations
 *   - Distinctness: distinct inputs produce distinct vectors (collision
 *     negligible for test corpora)
 *   - Reflexive exact-match: embedQuery(t) === embedDocument(t) exactly, so
 *     a query whose text is identical to a stored field value ranks that
 *     record at distance 0 (the top hit)
 *
 * Explicit NON-promises (tests MUST NOT assume these):
 *   - paraphrase / synonymy / multilingual / conceptual similarity
 *   - any ordering beyond "exact-match ranks first"
 *
 * Model identifier `pdpp-reference-stub-embed-v0` deliberately names itself
 * as a stub and does NOT impersonate any hosted provider.
 */
export function makeStubBackend({ dimensions = 64 }: { dimensions?: number } = {}): SemanticEmbeddingBackend {
  function hashEmbed(text: string): SemanticVector {
    // FNV-1a-style mix over sha256 digest slices → Float32Array[dimensions].
    // Deterministic and reflexive: embedQuery and embedDocument use the same
    // function, so the query "hello" and the document "hello" produce the
    // exact same vector (distance 0 under cosine).
    const vec = new Float32Array(dimensions);
    if (typeof text !== "string" || text.length === 0) {
      return vec;
    }
    const digest = createHash("sha512").update(text, "utf8").digest();
    for (let i = 0; i < dimensions; i += 1) {
      const byte = digest[i % digest.length] as number;
      // Map each byte to [-1, 1] range; normalize at the end.
      vec[i] = byte / 127.5 - 1.0;
    }
    // Normalize so cosine distance works cleanly.
    let norm = 0;
    for (let i = 0; i < dimensions; i += 1) {
      const value = vec[i] as number;
      norm += value * value;
    }
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < dimensions; i += 1) {
      vec[i] = (vec[i] as number) / norm;
    }
    return vec;
  }
  return {
    available: () => true,
    dimensions: () => dimensions,
    distanceMetric: () => "cosine",
    embedDocument: async (t) => hashEmbed(t),
    embedQuery: async (t) => hashEmbed(t),
    identity: () => `stub:${dimensions}:cosine`,
    languageBias: () => null,
    model: () => "pdpp-reference-stub-embed-v0",
    profileId: () => "stub",
    supportsDeviceAttemptDeadline: () => true,
  };
}

const LOCAL_EMBEDDING_PROFILES: Record<string, SemanticEmbeddingProfile> = {
  minilm: {
    dimensions: 384,
    distanceMetric: "cosine",
    dtype: "q4",
    languageBias: {
      note: "Compact English-biased MiniLM profile. Use multilingual-minilm for Italian or mixed-language corpora.",
      primary: "en",
    },
    modelId: "Xenova/all-MiniLM-L6-v2",
    profileId: "minilm",
  },
  "multilingual-minilm": {
    dimensions: 384,
    distanceMetric: "cosine",
    dtype: "q4",
    languageBias: {
      note: "Multilingual MiniLM profile suitable for Italian and other supported sentence-transformer languages.",
      primary: "multi",
    },
    modelId: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
    profileId: "multilingual-minilm",
  },
};

const DISTANCE_METRICS = new Set<SemanticDistanceMetric>(["cosine", "dot", "l2"]);
const EMBEDDING_BACKEND_ENV = "PDPP_SEMANTIC_EMBEDDING_BACKEND";
export const DEFAULT_SEMANTIC_EMBEDDING_INPUT_MAX_CHARS = 2048;
// Allowed values, both for an explicit PDPP_SEMANTIC_WORK_LIMIT and for the
// CPU-derived default below. Eight is a hard ceiling so request fan-out
// cannot overrun the local model host.
const SEMANTIC_WORK_LIMIT_STEPS = [1, 2, 4, 8] as const;
const DEFAULT_SEMANTIC_WORK_QUEUE_LIMIT = 16;
const DEFAULT_SEMANTIC_WORK_ACQUIRE_DEADLINE_MS = 30_000;
const LOCAL_MODEL_RETRY_INITIAL_MS = 60_000;
const LOCAL_MODEL_RETRY_MAX_MS = 3_600_000;
const TRANSIENT_LOCAL_EXECUTOR_CODES = new Set([
  "transformer_deadline",
  "transformer_session_restarted",
  "transformer_child_exited",
  "transformer_unmatched_reply",
  "transformer_child_io_failed",
  "transformer_terminating",
  "transformer_spawn_failed",
  "transformer_work_busy",
]);
const DEFAULT_TRANSFORMERS_CACHE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".cache",
  "transformers"
);

function parsePositiveInteger(raw: string | number | null | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return n;
}

export class SemanticWorkAdmissionError extends Error {
  readonly code = "semantic_work_busy";

  constructor() {
    super("semantic index work is saturated");
    this.name = "SemanticWorkAdmissionError";
  }
}

let activeSemanticWork = 0;
const semanticWorkWaiters: SemanticWorkWaiter[] = [];

/**
 * Admission limit derived from `resolveEmbeddingConcurrency()`
 * (embedding-concurrency.ts) — the SAME joint CPU+memory+ONNX-thread
 * derivation the transformer executor's own `workLimit` default uses (see
 * `local-transformer-executor.ts`'s `defaultWorkLimit`), so the two layers
 * cannot disagree. Snapped to the explicit `[1, 2, 4, 8]` step set to match
 * the concurrency levels this project's own benchmark grid actually
 * measured (scripts/benchmark-local-transformer.ts), never an interpolated
 * value nobody tested.
 *
 * The naive version of this function — CPU count alone, no memory or
 * ONNX-thread awareness — was replaced after a controlled benchmark
 * isolating those variables showed it was actively counterproductive: on
 * this box, `workLimit=8` with ONNX Runtime's default (unset)
 * `intraOpNumThreads` was CONSISTENTLY THE WORST measured configuration
 * (630-836ms median for 100 embeds across 3 runs), because ONNX Runtime
 * already spins up one native thread per core for a single session by
 * default (confirmed against https://onnxruntime.ai/docs/performance/tune-performance/threading.html
 * and the installed onnxruntime-common@1.24.3 SessionOptions type) — eight
 * concurrent JS-level calls meant eight sessions all fighting over the same
 * physical cores. `resolveEmbeddingConcurrency` fixes this by deriving
 * `workLimit` and `intraOpNumThreads` together so their product never
 * exceeds the CPU budget.
 */
export function semanticWorkLimitStepForCpuCount(cpuCount: number): number {
  let selected: number = SEMANTIC_WORK_LIMIT_STEPS[0];
  for (const step of SEMANTIC_WORK_LIMIT_STEPS) {
    if (step <= cpuCount) {
      selected = step;
    }
  }
  return selected;
}

let machineSemanticWorkLimit: number | null = null;

/** Read once: it comes from files under /proc and /sys, and every embedded text asks for it. */
function defaultSemanticWorkLimit(): number {
  machineSemanticWorkLimit ??= semanticWorkLimitStepForCpuCount(resolveEmbeddingConcurrency().workLimit);
  return machineSemanticWorkLimit;
}

function configuredSemanticWorkLimit() {
  const fallback = defaultSemanticWorkLimit();
  const requested = parsePositiveInteger(process.env.PDPP_SEMANTIC_WORK_LIMIT, fallback, "PDPP_SEMANTIC_WORK_LIMIT");
  return (SEMANTIC_WORK_LIMIT_STEPS as readonly number[]).includes(requested) ? requested : fallback;
}

let loggedEmbeddingConcurrencyMismatch = false;

/**
 * Warns once (not per-embed) when an operator has explicitly set BOTH
 * PDPP_SEMANTIC_WORK_LIMIT and PDPP_LOCAL_TRANSFORMER_WORK_LIMIT to
 * different values. This is not unsafe by itself (the semaphore is always
 * the outer admission gate, so a higher executor workLimit than semaphore
 * limit just goes unused) — it is a signal the operator's two overrides
 * disagree about intended concurrency, which is worth surfacing since
 * `intraOpNumThreads` is sized to the semaphore's limit, not the
 * executor's: if the executor's explicit workLimit is actually LOWER than
 * the semaphore's, embed calls will queue there instead of running with
 * the thread count this function chose for them, which is safe but not
 * the operator's evident intent.
 */
function warnOnEmbeddingConcurrencyMismatch(semanticWorkLimit: number): void {
  if (loggedEmbeddingConcurrencyMismatch) {
    return;
  }
  const explicitSemantic = process.env.PDPP_SEMANTIC_WORK_LIMIT;
  const explicitExecutor = process.env.PDPP_LOCAL_TRANSFORMER_WORK_LIMIT;
  if (explicitSemantic === undefined || explicitExecutor === undefined) {
    return;
  }
  const executorWorkLimit = parsePositiveInteger(
    explicitExecutor,
    semanticWorkLimit,
    "PDPP_LOCAL_TRANSFORMER_WORK_LIMIT"
  );
  if (executorWorkLimit === semanticWorkLimit) {
    return;
  }
  loggedEmbeddingConcurrencyMismatch = true;
  console.warn(
    `[search-semantic] PDPP_SEMANTIC_WORK_LIMIT=${explicitSemantic} and PDPP_LOCAL_TRANSFORMER_WORK_LIMIT=${explicitExecutor} disagree; ` +
      `embedding threads are sized to the semantic-work limit (${semanticWorkLimit}), so a lower executor workLimit will queue jobs instead of running them concurrently, and a higher one leaves unused admission capacity.`
  );
}

function configuredSemanticWorkQueueLimit() {
  return parsePositiveInteger(
    process.env.PDPP_SEMANTIC_WORK_QUEUE_LIMIT,
    DEFAULT_SEMANTIC_WORK_QUEUE_LIMIT,
    "PDPP_SEMANTIC_WORK_QUEUE_LIMIT"
  );
}

function configuredSemanticWorkAcquireDeadlineMs() {
  return parsePositiveInteger(
    process.env.PDPP_SEMANTIC_WORK_ACQUIRE_DEADLINE_MS,
    DEFAULT_SEMANTIC_WORK_ACQUIRE_DEADLINE_MS,
    "PDPP_SEMANTIC_WORK_ACQUIRE_DEADLINE_MS"
  );
}

function removeSemanticWorkWaiter(waiter: SemanticWorkWaiter): void {
  const index = semanticWorkWaiters.indexOf(waiter);
  if (index >= 0) {
    semanticWorkWaiters.splice(index, 1);
  }
}

async function acquireSemanticWork() {
  if (activeSemanticWork < configuredSemanticWorkLimit() && semanticWorkWaiters.length === 0) {
    activeSemanticWork += 1;
    return;
  }
  if (semanticWorkWaiters.length >= configuredSemanticWorkQueueLimit()) {
    throw new SemanticWorkAdmissionError();
  }
  await new Promise<void>((resolve, reject) => {
    const waiter: SemanticWorkWaiter = {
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
        removeSemanticWorkWaiter(waiter);
        reject(new SemanticWorkAdmissionError());
      }, configuredSemanticWorkAcquireDeadlineMs()),
    };
    semanticWorkWaiters.push(waiter);
  });
}

function releaseSemanticWork() {
  while (semanticWorkWaiters.length > 0) {
    const next = semanticWorkWaiters.shift();
    if (!next || next.settled) {
      continue;
    }
    next.resolve();
    return;
  }
  activeSemanticWork = Math.max(0, activeSemanticWork - 1);
}

async function embedWithSemanticAdmission(operation: () => Promise<SemanticVector>): Promise<SemanticVector> {
  await acquireSemanticWork();
  try {
    return await operation();
  } finally {
    releaseSemanticWork();
  }
}

function embedDocumentWithAdmission(text: string, activeBackend = requireSemanticBackend()): Promise<SemanticVector> {
  return embedWithSemanticAdmission(() => activeBackend.embedDocument(text));
}

function embedQueryWithAdmission(text: string): Promise<SemanticVector> {
  const activeBackend = requireSemanticBackend();
  return embedWithSemanticAdmission(() => activeBackend.embedQuery(text));
}

function requireSemanticBackend(): SemanticEmbeddingBackend {
  if (!backend) {
    throw new Error("semantic embedding backend is not configured");
  }
  return backend;
}

export function semanticWorkStatsForTests() {
  return { active: activeSemanticWork, queued: semanticWorkWaiters.length };
}

function normalizeDownloadAllowed(raw: string | boolean | null | undefined): boolean {
  if (raw === undefined || raw === null || raw === "") {
    return true;
  }
  return !["0", "false", "no", "off"].includes(String(raw).toLowerCase());
}

function resolveLocalEmbeddingProfile(env: NodeJS.ProcessEnv = process.env): SemanticEmbeddingConfig {
  const requestedProfile = (env.PDPP_EMBEDDING_PROFILE_ID || "minilm").trim();
  const profile = LOCAL_EMBEDDING_PROFILES[requestedProfile];
  if (!profile) {
    throw new Error(`PDPP_EMBEDDING_PROFILE_ID must be one of: ${Object.keys(LOCAL_EMBEDDING_PROFILES).join(", ")}`);
  }
  const modelId = (env.PDPP_EMBEDDING_MODEL_ID || profile.modelId).trim();
  const dimensions = parsePositiveInteger(
    env.PDPP_EMBEDDING_DIMENSIONS,
    profile.dimensions,
    "PDPP_EMBEDDING_DIMENSIONS"
  );
  const distanceMetric = (
    env.PDPP_EMBEDDING_DISTANCE_METRIC || profile.distanceMetric
  ).trim() as SemanticDistanceMetric;
  if (!DISTANCE_METRICS.has(distanceMetric)) {
    throw new Error(`PDPP_EMBEDDING_DISTANCE_METRIC must be one of: ${Array.from(DISTANCE_METRICS).join(", ")}`);
  }
  const dtype = (env.PDPP_EMBEDDING_DTYPE || profile.dtype).trim();
  const cacheDir = path.resolve(
    env.PDPP_EMBEDDING_CACHE_DIR || env.TRANSFORMERS_CACHE || DEFAULT_TRANSFORMERS_CACHE_DIR
  );
  return {
    ...profile,
    cacheDir,
    dimensions,
    distanceMetric,
    downloadAllowed: normalizeDownloadAllowed(env.PDPP_EMBEDDING_DOWNLOAD_ALLOWED),
    dtype,
    modelId,
    profileId: requestedProfile,
  };
}

function dtypeModelFile(dtype: string): string {
  const suffixes: Record<string, string> = {
    bnb4: "_bnb4",
    fp16: "_fp16",
    fp32: "",
    int8: "_int8",
    q1: "_q1",
    q1f16: "_q1f16",
    q2: "_q2",
    q2f16: "_q2f16",
    q4: "_q4",
    q4f16: "_q4f16",
    q8: "_quantized",
    uint8: "_uint8",
  };
  const suffix = suffixes[dtype] ?? `_${dtype}`;
  return `model${suffix}.onnx`;
}

function modelCachePresent({
  cacheDir,
  modelId,
  dtype,
}: Pick<SemanticEmbeddingConfig, "cacheDir" | "modelId" | "dtype">): boolean {
  const required = [
    path.join(cacheDir, modelId, "config.json"),
    path.join(cacheDir, modelId, "onnx", dtypeModelFile(dtype)),
  ];
  return required.every((file) => fs.existsSync(file));
}

function cacheFileSize(filePath: string): number | null {
  try {
    return fs.statSync(filePath).size;
  } catch {
    // A file can disappear while a provider is replacing a partial cache.
    return null;
  }
}

function cacheDirectoryStats(directory: string, pending: string[]): { bytes: number; files: number } {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0 };
  }

  let bytes = 0;
  let files = 0;
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      pending.push(entryPath);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    const size = cacheFileSize(entryPath);
    if (size === null) {
      continue;
    }
    bytes += size;
    files += 1;
  }
  return { bytes, files };
}

function modelCacheStats({ cacheDir, modelId }: Pick<SemanticEmbeddingConfig, "cacheDir" | "modelId">): {
  bytes: number;
  files: number;
} {
  const pending = [path.join(cacheDir, modelId)];
  let bytes = 0;
  let files = 0;

  while (pending.length > 0) {
    const directory = pending.pop();
    if (!directory) {
      continue;
    }
    const stats = cacheDirectoryStats(directory, pending);
    bytes += stats.bytes;
    files += stats.files;
  }

  return { bytes, files };
}

class SemanticEmbeddingShapeError extends Error {}

function normalizeEmbeddingVector(
  output: { data?: ArrayLike<number> } | ArrayLike<number>,
  expectedDimensions: number
): SemanticVector {
  const raw = "data" in output ? (output.data ?? output) : output;
  let arr: ArrayLike<number> | null = null;
  if (ArrayBuffer.isView(raw) || Array.isArray(raw)) {
    arr = raw as ArrayLike<number>;
  }
  if (!arr) {
    throw new SemanticEmbeddingShapeError("embedding backend returned an unsupported output shape");
  }
  const vec = Float32Array.from(Array.from(arr as ArrayLike<number>));
  if (vec.length !== expectedDimensions) {
    throw new SemanticEmbeddingShapeError(`embedding backend returned ${vec.length} dimensions; expected ${expectedDimensions}`);
  }
  return vec;
}

function normalizeSemanticEmbeddingInput(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  if (value.length <= DEFAULT_SEMANTIC_EMBEDDING_INPUT_MAX_CHARS) {
    return value;
  }
  return value.slice(0, DEFAULT_SEMANTIC_EMBEDDING_INPUT_MAX_CHARS);
}

const SEMANTIC_INPUT_IDENTITY_FORMAT = "semantic-input-v1";
// Bump when normalization changes, including string/nonempty/truncation rules.
const SEMANTIC_PREPROCESSING_VERSION = "nonempty-prefix-v1";

function semanticInputIdentity(frozenBackendIdentity: string, normalizedInput: string): string {
  // JSON preserves boundaries between fields; hashing an ad-hoc concatenation
  // could make different contracts ambiguous.
  return createHash("sha256")
    .update(
      JSON.stringify([
        SEMANTIC_INPUT_IDENTITY_FORMAT,
        SEMANTIC_PREPROCESSING_VERSION,
        DEFAULT_SEMANTIC_EMBEDDING_INPUT_MAX_CHARS,
        frozenBackendIdentity,
        normalizedInput,
      ])
    )
    .digest("hex");
}

/**
 * Local Transformers.js embedding backend used by the operational reference.
 * A credential-free OS child owns the model and is fenced on every deadline;
 * the parent lazily starts it on first semantic index/query work.
 */
export function makeLocalTransformerBackend(
  config: SemanticEmbeddingConfig = resolveLocalEmbeddingProfile(),
  {
    executorOptions = {},
    platform = process.platform,
    arch = process.arch,
  }: { executorOptions?: Record<string, unknown>; platform?: NodeJS.Platform; arch?: string } = {}
): SemanticEmbeddingBackend {
  // ONNX Runtime has no native binary for Intel Macs; a cached model cannot make it run.
  const intelMacUnsupported = platform === "darwin" && arch === "x64";
  let failure: {
    error: unknown;
    blocked: boolean;
    permanent: boolean;
    attempts: number;
    retryAt: number;
  } | null = null;
  let closed = false;
  let recoveryCount = 0;
  const executor = new LocalTransformerExecutor(executorOptions);
  // Threads are sized to the ACTUAL effective semantic-work admission
  // limit (configuredSemanticWorkLimit(), which honors an explicit
  // PDPP_SEMANTIC_WORK_LIMIT override), not just this module's own
  // unconfigured default — an operator who raises the semaphore without
  // touching PDPP_LOCAL_TRANSFORMER_WORK_LIMIT still gets threads divided
  // across the concurrency that will actually run.
  const intraOpNumThreads = intraOpNumThreadsForWorkLimit(configuredSemanticWorkLimit());
  warnOnEmbeddingConcurrencyMismatch(configuredSemanticWorkLimit());
  const initialCacheStats = modelCacheStats(config);
  const initialCachePresent = modelCachePresent(config);
  let preparation: SemanticEmbeddingWarmStatus = {
    cache_bytes: initialCacheStats.bytes,
    cache_files: initialCacheStats.files,
    error: null,
    failed_at: null,
    last_observed_at: new Date().toISOString(),
    last_progress_at: null,
    mode: !intelMacUnsupported && (initialCachePresent || config.downloadAllowed) ? "semantic" : "lexical_only",
    ...(intelMacUnsupported ? { reason: "intel_mac_unsupported" as const } : {}),
    ready_at: intelMacUnsupported || initialCachePresent || !config.downloadAllowed ? new Date().toISOString() : null,
    started_at: null,
    status: intelMacUnsupported || initialCachePresent || !config.downloadAllowed ? "ready" : "not_started",
  };
  let preparationPromise: Promise<void> | null = null;

  function observePreparation(): SemanticEmbeddingWarmStatus {
    const stats = modelCacheStats(config);
    const observedAt = new Date().toISOString();
    const changed = stats.bytes !== preparation.cache_bytes || stats.files !== preparation.cache_files;
    preparation = {
      ...preparation,
      cache_bytes: stats.bytes,
      cache_files: stats.files,
      last_observed_at: observedAt,
      last_progress_at: changed && preparation.status === "downloading" ? observedAt : preparation.last_progress_at,
    };
    return { ...preparation };
  }

  function preparationError(error: unknown): string {
    if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
      return error.code;
    }
    return error instanceof Error && error.message ? error.message : "embedding preparation failed";
  }

  function recordFailure(error: unknown, preparationAttempt: boolean, retryAttempt: boolean) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    const transient = typeof code === "string" && TRANSIENT_LOCAL_EXECUTOR_CODES.has(code);
    // Ordinary lifecycle/admission failures belong to the executor's current
    // generation, not a permanent model fault. A failed startup preparation
    // still needs a later nudge, but it must not defer device ingestion merely
    // because the worker is busy or restarting.
    if (transient && !preparationAttempt) return;
    const permanent =
      error instanceof SemanticEmbeddingShapeError ||
      code === "transformer_output_shape" ||
      code === "transformer_closed" ||
      code === "transformer_fail_stop";
    // In-flight ordinary jobs may fail after the first error; don't count them
    // as new recovery attempts. A proven bad model shape does override the gate.
    if (failure?.permanent || (failure && !retryAttempt && !permanent && (failure.blocked || transient))) return;
    const attempts = Math.min(7, (failure?.attempts ?? 0) + 1);
    failure = {
      error,
      blocked: Boolean(failure?.blocked) || !transient,
      permanent,
      attempts,
      retryAt: Date.now() + Math.min(LOCAL_MODEL_RETRY_MAX_MS, LOCAL_MODEL_RETRY_INITIAL_MS * 2 ** (attempts - 1)),
    };
    const failedAt = new Date().toISOString();
    preparation = {
      ...observePreparation(),
      error: preparationError(error),
      failed_at: failedAt,
      last_observed_at: failedAt,
      mode: failure.blocked ? "lexical_only" : "semantic",
      ready_at: null,
      status: "failed",
    };
  }

  async function embedRaw(text: string): Promise<SemanticVector> {
    return normalizeEmbeddingVector(
      await executor.embed(
        String(text || ""),
        `${config.profileId}:${config.modelId}:${config.dtype}:${config.dimensions}:${config.distanceMetric}`,
        { ...config, intraOpNumThreads }
      ),
      config.dimensions
    );
  }

  async function embed(text: string): Promise<SemanticVector> {
    if (intelMacUnsupported) throw new Error("intel_mac_unsupported");
    if (closed) throw new Error("transformer_closed");
    if (failure?.blocked) {
      retryPreparation();
      throw failure.error;
    }
    try {
      const vector = await embedRaw(text);
      // A transient failed warmup never disabled semantic admission. An
      // ordinary successful embedding is now evidence that it is ready.
      if (failure && !failure.blocked && !preparationPromise) markReady();
      return vector;
    } catch (error) {
      recordFailure(error, false, false);
      throw error;
    }
  }

  const modelAllowed = () => config.downloadAllowed || modelCachePresent(config);

  function markReady() {
    if (failure?.blocked) recoveryCount += 1;
    failure = null;
    const stats = modelCacheStats(config);
    const readyAt = new Date().toISOString();
    preparation = {
      ...preparation,
      cache_bytes: stats.bytes,
      cache_files: stats.files,
      error: null,
      failed_at: null,
      last_observed_at: readyAt,
      last_progress_at:
        stats.bytes !== preparation.cache_bytes || stats.files !== preparation.cache_files
          ? readyAt
          : preparation.last_progress_at,
      mode: "semantic",
      ready_at: readyAt,
      status: "ready",
    };
  }

  function prepare(): Promise<void> {
    if (preparationPromise) return preparationPromise;
    if (closed) return Promise.reject(new Error("transformer_closed"));
    const current = observePreparation();
    const retry = failure;
    if (retry) {
      if (retry.permanent || Date.now() < retry.retryAt || !modelAllowed()) {
        return Promise.reject(retry.error);
      }
    } else if (current.status === "ready") {
      return Promise.resolve();
    }

    const startedAt = new Date().toISOString();
    if (retry) {
      // Keep the failure visible and admission closed throughout the probe.
      preparation = { ...current, last_observed_at: startedAt, started_at: startedAt };
    } else {
      preparation = {
        ...current,
        error: null,
        failed_at: null,
        last_observed_at: startedAt,
        last_progress_at: null,
        mode: "semantic",
        ready_at: null,
        started_at: startedAt,
        status: "downloading",
      };
    }
    // A failed load's child caches its pipeline promise, even a rejection.
    // Reuse the same executor and its exit fence; never spawn another worker
    // without a confirmed end to the old one.
    const work = retry?.blocked ? executor.restart().then(() => embedRaw("")) : embedRaw("");
    preparationPromise = work
      .then(() => {
        if (closed) throw new LocalTransformerExecutorError("transformer_closed");
        if (failure?.permanent || (!retry && failure?.blocked)) throw failure.error;
        markReady();
      })
      .catch((error: unknown) => {
        recordFailure(error, true, Boolean(retry));
        throw error;
      })
      .finally(() => {
        preparationPromise = null;
      });
    return preparationPromise;
  }

  /** Pure availability/status observations don't start work. The ordinary
   * bounded index-reconcile round nudges a due retry without awaiting a load. */
  function retryPreparation(): void {
    if (!closed && failure && !failure.permanent && !preparationPromise &&
        Date.now() >= failure.retryAt && modelAllowed()) {
      void prepare().catch(() => undefined);
    }
  }

  const canLoad = () => !closed && !intelMacUnsupported && !failure?.blocked && modelAllowed();

  return {
    available: canLoad,
    canRetryLoad: () => !closed && Boolean(failure?.blocked && !failure.permanent),
    close: () => {
      closed = true;
      return executor.close();
    },
    dimensions: () => config.dimensions,
    distanceMetric: () => config.distanceMetric,
    deviceIngestMayDeferSemantic: () => !canLoad(),
    downloadAllowed: () => !intelMacUnsupported && config.downloadAllowed,
    dtype: () => config.dtype,
    embedDocument: embed,
    embedQuery: embed,
    executionTelemetry: () => executor.telemetry(),
    identity: () =>
      `${config.profileId}:${config.modelId}:${config.dtype}:${config.dimensions}:${config.distanceMetric}`,
    languageBias: () => config.languageBias,
    model: () => config.modelId,
    modelCachePath: () => config.cacheDir,
    modelCachePresent: () => modelCachePresent(config),
    prepare,
    recoveryCount: () => recoveryCount,
    retryPreparation,
    profileId: () => config.profileId,
    resetExecutionTelemetry: () => executor.resetTelemetry(),
    supportsDeviceAttemptDeadline: () => true,
    warmStatus: observePreparation,
  };
}

export function resolveSemanticBackendFromEnv(env: NodeJS.ProcessEnv = process.env): SemanticEmbeddingBackend | null {
  const defaultMode = env.PDPP_REFERENCE_OPERATIONAL_DEFAULTS === "1" ? "local" : "stub";
  const mode = (env[EMBEDDING_BACKEND_ENV] || defaultMode).trim().toLowerCase();
  if (["0", "false", "off", "none", "disabled"].includes(mode)) {
    return null;
  }
  if (["local", "transformers", "transformers-js"].includes(mode)) {
    if (env.NODE_ENV === "production" && env.PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT !== "1") {
      throw new Error(
        "production local semantic execution requires PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT=1"
      );
    }
    return makeLocalTransformerBackend(resolveLocalEmbeddingProfile(env));
  }
  if (mode === "stub") {
    return makeStubBackend();
  }
  throw new Error(`${EMBEDDING_BACKEND_ENV} must be one of: local, stub, disabled`);
}

// Module-scoped backend, configured by configureSemanticBackend() or left
// null (extension is not advertised).
let backend: SemanticEmbeddingBackend | null = null;
// A backend that can never run on this computer. It is kept only to say so.
let unsupportedBackend: SemanticEmbeddingBackend | null = null;
let readinessObservation: {
  backend: SemanticEmbeddingBackend;
  generation: number;
  recoveryCount: number;
  ready: boolean;
  pending?: Promise<void>;
} | null = null;
let activeBackfillCount = 0;
let nextBackfillJobId = 1;
const backfillJobs = new Map<string, SemanticBackfillJob>();
const semanticQueryVectorCache = new Map<string, SemanticVectorCacheEntry>();
const DEFAULT_SEMANTIC_QUERY_VECTOR_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_SEMANTIC_QUERY_VECTOR_CACHE_MAX = 128;

function semanticQueryVectorCacheTtlMs({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): number {
  const parsed = Number.parseInt(env.PDPP_SEMANTIC_QUERY_VECTOR_CACHE_MS || "", 10);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return parsed;
  }
  return DEFAULT_SEMANTIC_QUERY_VECTOR_CACHE_MS;
}

function semanticQueryVectorCacheMax({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): number {
  const parsed = Number.parseInt(env.PDPP_SEMANTIC_QUERY_VECTOR_CACHE_MAX || "", 10);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return parsed;
  }
  return DEFAULT_SEMANTIC_QUERY_VECTOR_CACHE_MAX;
}

function pruneSemanticQueryVectorCache(maxEntries: number): void {
  while (semanticQueryVectorCache.size > maxEntries) {
    const oldestKey = semanticQueryVectorCache.keys().next().value;
    if (!oldestKey) {
      return;
    }
    semanticQueryVectorCache.delete(oldestKey);
  }
}

function embedSemanticQueryWithCache(input: unknown, subjectId: string | null): Promise<SemanticVector> {
  const text = normalizeSemanticEmbeddingInput(input) ?? "";
  const ttlMs = semanticQueryVectorCacheTtlMs();
  const maxEntries = semanticQueryVectorCacheMax();
  if (!subjectId || ttlMs === 0 || maxEntries === 0) {
    return embedQueryWithAdmission(text);
  }

  const key = JSON.stringify([subjectId, hashBackendIdentity(backend), text]);
  const now = Date.now();
  const existing = semanticQueryVectorCache.get(key);
  if (existing && existing.expiresAt > now) {
    // Refresh insertion order for a tiny LRU.
    semanticQueryVectorCache.delete(key);
    semanticQueryVectorCache.set(key, existing);
    return existing.promise;
  }

  const promise = Promise.resolve()
    .then(() => embedQueryWithAdmission(text))
    .catch((err) => {
      semanticQueryVectorCache.delete(key);
      throw err;
    });
  semanticQueryVectorCache.set(key, {
    expiresAt: now + ttlMs,
    promise,
  });
  pruneSemanticQueryVectorCache(maxEntries);
  return promise;
}

/**
 * Configure or clear the module-scoped embedding backend. Pass null to
 * disable the extension. The default is the deterministic local stub; a
 * hosted provider adapter can be installed by passing an object that
 * implements the EmbeddingBackend interface.
 *
 * When no backend is configured:
 *   - capabilities.semantic_retrieval is NOT advertised with supported: true
 *   - GET /v1/search/semantic is not registered
 *   - the vector index is never populated
 */
export function configureSemanticBackend(b: SemanticEmbeddingBackend | null): void {
  // One that cannot run here counts as none: nothing is queued for it, tried or reported as failed.
  const unsupported = Boolean(b?.warmStatus?.()?.reason);
  backend = unsupported ? null : b;
  unsupportedBackend = unsupported ? b : null;
  if (readinessObservation?.backend !== backend) readinessObservation = null;
  semanticQueryVectorCache.clear();
}

export function getSemanticBackend(): SemanticEmbeddingBackend | null {
  return backend;
}

/** For the deployment report only: the backend in use, or the one that was asked for and cannot run on this computer. */
export function getReportedSemanticBackend(): SemanticEmbeddingBackend | null {
  return backend ?? unsupportedBackend;
}

/** Observe usable edges in the ordinary reconcile loop.
 * A fresh storage generation starts unknown so a ready restart releases old
 * pauses. Repeated ready observations never write; unsupported is not ready.
 */
export async function observeSemanticModelReadiness(scope: SystemScope): Promise<void> {
  const activeBackend = backend;
  if (!activeBackend) {
    readinessObservation = null;
    return;
  }
  activeBackend.retryPreparation?.();
  const generation = currentStorageGeneration();
  // A cooldown and a successful probe can both pass between reconcile rounds.
  const recoveryCount = activeBackend.recoveryCount?.() ?? 0;
  const observation = readinessObservation?.backend === activeBackend &&
    readinessObservation.generation === generation && readinessObservation.recoveryCount === recoveryCount
    ? readinessObservation
    : (readinessObservation = { backend: activeBackend, generation, recoveryCount, ready: false });
  if (!isSemanticCapabilityAvailable() || canDeferUnavailableDeviceSemanticWork()) {
    if (observation.ready || observation.pending) {
      readinessObservation = { backend: activeBackend, generation, recoveryCount, ready: false };
    }
    return;
  }
  if (observation.ready) return;
  if (observation.pending) return observation.pending;
  observation.pending = Promise.resolve().then(async () => {
    if (readinessObservation !== observation || backend !== activeBackend ||
        !isSemanticCapabilityAvailable() || canDeferUnavailableDeviceSemanticWork()) return;
    try {
      await rearmUnavailableSemanticModelScopes(scope, generation);
      observation.ready = true;
    } catch {
      // Storage may not yet be initialized, may have been replaced, or may
      // be temporarily unavailable. Preserve normal reconcile and retry the
      // observation once storage is usable; never declare an unproved edge.
    }
  }).finally(() => { delete observation.pending; });
  return observation.pending;
}

export function startSemanticEmbeddingWarmup({ log }: { log?: (message: string) => void } = {}): Promise<void> {
  const activeBackend = backend;
  if (!activeBackend?.prepare) {
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() => activeBackend.prepare?.())
    .then(() => undefined)
    .catch((error: unknown) => {
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      let message = String(error);
      if (error instanceof Error) {
        const { message: errorMessage } = error;
        message = errorMessage;
      }
      if (typeof code === "string") {
        message = code;
      }
      log?.(`semantic embedding preparation failed: ${message}`);
    });
}

export function scheduleSemanticEmbeddingWarmup({ log }: { log?: (message: string) => void } = {}): Promise<void> {
  const scheduledBackend = backend;
  return new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
    if (backend !== scheduledBackend) {
      return;
    }
    return log ? startSemanticEmbeddingWarmup({ log }) : startSemanticEmbeddingWarmup();
  });
}

export function isSemanticCapabilityAvailable() {
  if (!backend || typeof backend.embedDocument !== "function") {
    return false;
  }
  try {
    return backend.available?.() !== false;
  } catch {
    return false;
  }
}

/**
 * The configured local model cannot load here, or can never run on this computer. No backend, an unknown one or a busy
 * one does not count.
 */
export function canDeferUnavailableDeviceSemanticWork(): boolean {
  const configured = backend ?? unsupportedBackend;
  // Search by meaning is off. Nothing here will index meanings, so waiting for it
  // would refuse the history for good. The list stays marked, as after any sync.
  if (!configured) return true;
  try {
    return configured.supportsDeviceAttemptDeadline?.() === true && configured.deviceIngestMayDeferSemantic?.() === true;
  } catch {
    return false;
  }
}

export function supportsDeviceSemanticAttemptDeadline() {
  return isSemanticCapabilityAvailable() && backend?.supportsDeviceAttemptDeadline?.() === true;
}

// A stable, capability-level identity for reservation fencing. It deliberately
// contains no endpoint, path, or credential material: callers only need to
// know whether the backend's embedding contract changed while work was live.
export function getSemanticCapabilityIdentity() {
  return backend ? backendStorageIdentity(backend) : "semantic-disabled";
}

export function isSemanticIndexBackfillActive() {
  return activeBackfillCount > 0;
}

function publicBackfillJob(job: SemanticBackfillJob): Record<string, unknown> {
  return {
    active_jobs: activeBackfillCount,
    connector_id: job.connectorId,
    id: job.id,
    indexed_vectors: job.indexedVectors,
    manifest_streams_checked: job.manifestStreamsChecked,
    manifest_streams_total: job.manifestStreamsTotal,
    phase: job.phase,
    records_scanned: job.recordsScanned,
    records_total: job.recordsTotal,
    started_at: job.startedAt,
    stream: job.stream,
    updated_at: job.updatedAt,
  };
}

function latestBackfillJob(): SemanticBackfillJob | null {
  let latest: SemanticBackfillJob | null = null;
  for (const job of backfillJobs.values()) {
    if (!latest || job.updatedAt > latest.updatedAt) {
      latest = job;
    }
  }
  return latest;
}

function updateBackfillJob(job: SemanticBackfillJob, patch: Partial<SemanticBackfillJob>): SemanticBackfillJob {
  const updated: SemanticBackfillJob = {
    ...job,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  backfillJobs.set(updated.id, updated);
  return updated;
}

export function getSemanticIndexBackfillProgress() {
  const job = latestBackfillJob();
  return job ? publicBackfillJob(job) : null;
}

// ─── Vector index interface + backends ─────────────────────────────────────

/**
 * Persistent SQLite-backed flat vector store for environments where
 * sqlite-vec cannot be loaded. Stores embeddings as BLOBs in a regular
 * SQLite table; distance is computed in JavaScript after the WHERE clause
 * narrows to the plan-scoped (connector_id, scope_key) tuples.
 *
 * Same interface surface and same persistence guarantees as the sqlite-vec
 * backend. Slower throughput at large N, but correct and grant-safe.
 */
function makeBlobFlatIndex({
  dimensions,
  distanceMetric,
}: {
  db?: unknown;
  dimensions: number;
  distanceMetric: SemanticDistanceMetric;
}): SemanticIndex {
  const byteLen = dimensions * 4;

  function distance(a: SemanticVector, b: SemanticVector): number {
    if (distanceMetric === "cosine") {
      // Vectors are pre-normalized by the stub; for hosted backends we
      // still fall back to a dot-product equivalent which is fine because
      // both stored and query vectors go through the same backend.
      let dot = 0;
      for (let i = 0; i < dimensions; i += 1) {
        dot += (a[i] as number) * (b[i] as number);
      }
      return 1 - dot;
    }
    if (distanceMetric === "dot") {
      let dot = 0;
      for (let i = 0; i < dimensions; i += 1) {
        dot += (a[i] as number) * (b[i] as number);
      }
      return -dot;
    }
    // l2
    let sum = 0;
    for (let i = 0; i < dimensions; i += 1) {
      const d = (a[i] as number) - (b[i] as number);
      sum += d * d;
    }
    return Math.sqrt(sum);
  }

  function collectBlobHits(
    rows: Iterable<SemanticDbRow>,
    connectorId: string,
    queryVector: SemanticVector,
    limit: number
  ): SemanticIndexHit[] {
    const scored: SemanticIndexHit[] = [];
    for (const row of rows) {
      if (!row.embedding || row.embedding.length !== byteLen) {
        continue;
      }
      const buf = Buffer.isBuffer(row.embedding) ? row.embedding : Buffer.from(row.embedding);
      const storedVec = new Float32Array(buf.buffer, buf.byteOffset, dimensions);
      scored.push({
        connectorId,
        connectorInstanceId: row.connector_instance_id,
        distance: distance(queryVector, storedVec),
        recordKey: row.record_key,
        scopeKey: row.scope_key,
      });
    }
    return scored.sort(compareHits).slice(0, limit);
  }

  return {
    countAll() {
      const row = getOne(referenceQueries.searchSemanticBlobCountAll, []);
      return Number(row?.n || 0);
    },
    countByConnectorScope(connectorId, scopeKey, connectorInstanceId = null) {
      if (connectorInstanceId) {
        const [row] = Array.from(
          iterateDynamicSqlAcknowledged(
            "SELECT COUNT(*) AS n FROM semantic_search_blob WHERE connector_instance_id = ? AND connector_id = ? AND scope_key = ?",
            [connectorInstanceId, connectorId, scopeKey]
          )
        );
        return Number(row?.n || 0);
      }
      const row = getOne(referenceQueries.searchSemanticBlobCountByScope, [connectorId, scopeKey]);
      return Number(row?.n || 0);
    },
    deleteByConnector({ connectorId }: { connectorId: string }): void {
      exec(referenceQueries.searchSemanticBlobDeleteByConnector, [connectorId]);
    },
    deleteByConnectorScope({
      connectorId,
      connectorInstanceId = null,
      scopeKey,
    }: {
      connectorId: string;
      connectorInstanceId?: string | null;
      scopeKey: string;
    }): void {
      if (connectorInstanceId) {
        execDynamicSqlAcknowledged(
          "DELETE FROM semantic_search_blob WHERE connector_instance_id = ? AND connector_id = ? AND scope_key = ?",
          [connectorInstanceId, connectorId, scopeKey]
        );
        return;
      }
      exec(referenceQueries.searchSemanticBlobDeleteByScope, [connectorId, scopeKey]);
    },
    deleteByConnectorStream({
      connectorId,
      connectorInstanceId = null,
      stream,
    }: {
      connectorId: string;
      connectorInstanceId?: string | null;
      stream: string;
    }): void {
      const lower = scopeKeyPrefixForStream(stream);
      const upper = `${lower.slice(0, -1)}-`;
      // REVIEWED-DYNAMIC: exact binary JSON scope prefix; all values are bound.
      const instanceClause = connectorInstanceId ? "AND connector_instance_id = ?" : "";
      execDynamicSqlAcknowledged(
        `DELETE FROM semantic_search_blob
         WHERE connector_id = ? AND scope_key COLLATE BINARY >= ? AND scope_key COLLATE BINARY < ?
           ${instanceClause}`,
        [connectorId, lower, upper, ...(connectorInstanceId ? [connectorInstanceId] : [])]
      );
    },
    deleteRecord({
      connectorId,
      connectorInstanceId,
      stream,
      recordKey,
    }: {
      connectorId: string;
      connectorInstanceId?: string | null;
      stream: string;
      recordKey: string;
    }): void {
      // Binary ranges treat stream wildcard characters and case literally.
      const streamPrefix = scopeKeyPrefixForStream(stream); // e.g. '["posts",'
      const streamUpper = `${streamPrefix.slice(0, -1)}-`;
      if (!connectorInstanceId) {
        execDynamicSqlAcknowledged(
          "DELETE FROM semantic_search_blob WHERE connector_id = ? AND record_key = ? AND scope_key COLLATE BINARY >= ? AND scope_key COLLATE BINARY < ?",
          [connectorId, recordKey, streamPrefix, streamUpper]
        );
        return;
      }
      exec(referenceQueries.searchSemanticBlobDeleteByRecordAndStreamPrefix, [
        connectorId,
        connectorInstanceId,
        recordKey,
        streamPrefix,
        streamUpper,
      ]);
    },
    kind: "blob-flat",
    inputIdentitiesFor({ connectorId, connectorInstanceId, recordKeys, scopeKeys }) {
      if (recordKeys.length === 0 || scopeKeys.length === 0) {
        return new Map();
      }
      const rows = iterateDynamicSqlAcknowledged(
        `SELECT scope_key, record_key, input_identity
           FROM semantic_search_blob
          WHERE connector_instance_id = ?
            AND connector_id = ?
            AND scope_key IN (${scopeKeys.map(() => "?").join(",")})
            AND record_key IN (${recordKeys.map(() => "?").join(",")})`,
        [connectorInstanceId, connectorId, ...scopeKeys, ...recordKeys]
      );
      return new Map(
        Array.from(rows, (row) => [
          encodeVectorPairKey(String(row.scope_key), `${connectorInstanceId}\u0000${String(row.record_key)}`),
          typeof row.input_identity === "string" ? row.input_identity : null,
        ])
      );
    },
    queryPerConnector({
      connectorId,
      connectorInstanceId = null,
      scopeKeys,
      queryVector,
      limit,
      recordKeys = null,
    }: {
      connectorId: string;
      connectorInstanceId?: string | null;
      scopeKeys: string[];
      queryVector: SemanticVector;
      limit: number;
      recordKeys?: string[] | null;
    }): SemanticIndexHit[] {
      if (!Array.isArray(scopeKeys) || scopeKeys.length === 0) {
        return [];
      }
      if (Array.isArray(recordKeys) && recordKeys.length === 0) {
        return [];
      }
      const placeholders = scopeKeys.map(() => "?").join(",");
      const recordKeyClause = Array.isArray(recordKeys)
        ? "AND record_key IN (SELECT value FROM json_each(?))"
        : "";
      // REVIEWED-DYNAMIC: SCOPE_KEY and RECORD_KEY IN-clauses have variable
      // cardinality from the grant-narrowed plan; SQL composed at call time;
      // overall row count is bounded by the plan's authorized scope+record
      // tuples and we slice to `limit` after distance scoring.
      const instanceClause = connectorInstanceId ? "AND connector_instance_id = ?" : "";
      const sql = `
        SELECT connector_instance_id, scope_key, record_key, embedding
        FROM semantic_search_blob
        WHERE connector_id = ?
          ${instanceClause}
          AND scope_key IN (${placeholders})
          ${recordKeyClause}
      `;
      return collectBlobHits(
        iterateDynamicSqlAcknowledged(sql, [
          connectorId,
          ...(connectorInstanceId ? [connectorInstanceId] : []),
          ...scopeKeys,
          ...(recordKeys ? [JSON.stringify(recordKeys)] : []),
        ]),
        connectorId,
        queryVector,
        limit
      );
    },
    upsert({ connectorId, connectorInstanceId, scopeKey, recordKey, vector, inputIdentity }: SemanticIndexEntry): void {
      const buf = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
      exec(referenceQueries.searchSemanticBlobUpsert, [
        connectorInstanceId,
        connectorId,
        scopeKey,
        recordKey,
        buf,
        inputIdentity ?? null,
      ]);
    },
    upsertMany(entries: SemanticIndexEntry[]): void {
      if (entries.length === 0) {
        return;
      }
      transaction(() => {
        for (const entry of entries) {
          const buf = Buffer.from(entry.vector.buffer, entry.vector.byteOffset, entry.vector.byteLength);
          exec(referenceQueries.searchSemanticBlobUpsert, [
            entry.connectorInstanceId,
            entry.connectorId,
            entry.scopeKey,
            entry.recordKey,
            buf,
            entry.inputIdentity ?? null,
          ]);
        }
      });
    },
  };
}

/**
 * sqlite-vec-backed persistent vector index. Preferred when the extension
 * can be loaded (see db.js loadVectorExtension). Stores vectors in a vec0
 * virtual table; scope_key is a metadata column filtered INSIDE the KNN
 * query (not post-filtered). connector_id is a PARTITION KEY, so owner
 * fan-out is one query per authorized connector, merged in JS.
 *
 * vec0 uses an integer rowid; we maintain semantic_search_rowid as a
 * sidecar mapping (connector_id, scope_key, record_key) → rowid so we can
 * upsert by logical identity.
 */
function makeSqliteVecIndex({
  dimensions,
  distanceMetric,
}: {
  db?: unknown;
  dimensions: number;
  distanceMetric: SemanticDistanceMetric;
}): SemanticIndex {
  // Bootstrap the vec0 virtual table lazily on first use. Dimensions and
  // distance_metric are baked into the schema. If either changes, recreate
  // the virtual table and let manifest backfill rebuild from stored records.
  function ensureTable() {
    const existing = getOne(referenceQueries.searchSemanticVecGetTableSql, []);
    if (existing) {
      const sql = String(existing.sql || "");
      const expectedDims = `FLOAT[${dimensions}]`;
      const expectedMetric = `distance_metric=${distanceMetric}`;
      // A table from before connections had their own entries cannot be read by connection: build it again.
      if (sql.includes(expectedDims) && sql.includes(expectedMetric) && sql.includes("connector_instance_id")) {
        return;
      }
      // REVIEWED-DYNAMIC: DROP/CREATE of semantic_search_vec is DDL the
      // wrapper cannot register because the table is created at runtime
      // with backend-derived dimensions/metric; the registry's prepare
      // validation would fail before the table exists. The static
      // sibling tables ARE registered.
      execDynamicSqlAcknowledged("DROP TABLE semantic_search_vec", []);
      exec(referenceQueries.searchSemanticRowidDeleteAll, []);
      exec(referenceQueries.searchSemanticSnapshotsDeleteAll, []);
    }
    // The new table is empty: no finished mark and no position holds for it.
    exec(referenceQueries.searchSemanticMetaDeleteAll, []);
    exec(referenceQueries.searchSemanticProgressDeleteAll, []);
    // REVIEWED-DYNAMIC: CREATE VIRTUAL TABLE has dimensions/metric
    // interpolated from validated backend config (small enumeration of
    // metrics × backend-defined dimensions). No user input crosses into
    // the SQL string.
    execDynamicSqlAcknowledged(
      `
      CREATE VIRTUAL TABLE semantic_search_vec USING vec0(
        connector_instance_id TEXT PARTITION KEY,
        connector_id TEXT,
        scope_key    TEXT,
        +record_key  TEXT,
        embedding    FLOAT[${dimensions}] distance_metric=${distanceMetric}
      )
    `,
      []
    );
  }
  ensureTable();

  function upsertOne(entry: SemanticIndexEntry): void {
    const { connectorId, connectorInstanceId, scopeKey, recordKey, vector, inputIdentity } = entry;
    const buf = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
    transaction(() => {
      const existing = getOne(referenceQueries.searchSemanticRowidGetRowidByIdentity, [
        connectorInstanceId,
        scopeKey,
        recordKey,
      ]);
      const vectorRow = existing
        ? getDb()
            .prepare(
              "SELECT rowid FROM semantic_search_vec WHERE rowid = ? AND connector_instance_id = ? AND scope_key = ? AND record_key = ?"
            )
            .get(existing.rowid, connectorInstanceId, scopeKey, recordKey)
        : null;
      if (existing && vectorRow) {
        if (inputIdentity && existing.input_identity === inputIdentity) return;
        execDynamicSqlAcknowledged("UPDATE semantic_search_vec SET embedding = ? WHERE rowid = ?", [
          buf,
          existing.rowid,
        ]);
        execDynamicSqlAcknowledged(
          "UPDATE semantic_search_rowid SET input_identity = ? WHERE connector_instance_id = ? AND scope_key = ? AND record_key = ? AND rowid = ?",
          [inputIdentity ?? null, connectorInstanceId, scopeKey, recordKey, existing.rowid]
        );
      } else {
        // A legacy sidecar can outlive its vector. Do not UPDATE zero rows
        // then attest that missing vector with a fresh identity.
        if (existing) {
          exec(referenceQueries.searchSemanticRowidDeleteByIdentity, [connectorInstanceId, scopeKey, recordKey]);
        }
        const info = execDynamicSqlAcknowledged(
          "INSERT INTO semantic_search_vec(connector_instance_id, connector_id, scope_key, record_key, embedding) VALUES(?, ?, ?, ?, ?)",
          [connectorInstanceId, connectorId, scopeKey, recordKey, buf]
        );
        exec(referenceQueries.searchSemanticRowidInsert, [
          connectorInstanceId,
          connectorId,
          scopeKey,
          recordKey,
          Number(info.lastInsertRowid),
          inputIdentity ?? null,
        ]);
      }
    });
  }

  // Page through the rowid sidecar and delete corresponding vec rows.
  // The vec table mutations use the dynamic helper (lazy table) and the
  // sidecar mutations use static wrapper artifacts.
  const ROWID_PAGE = 1000;

  function deleteVecByRowid(rowid: number): void {
    // REVIEWED-DYNAMIC: DELETE on semantic_search_vec runs against the
    // lazily-created table; static registration would fail.
    execDynamicSqlAcknowledged("DELETE FROM semantic_search_vec WHERE rowid = ?", [rowid]);
  }

  function deleteRecordAcrossInstances({
    connectorId,
    recordKey,
    streamPrefix,
  }: {
    connectorId: string;
    recordKey: string;
    streamPrefix: string;
  }): void {
    let cursorRowid = 0;
    for (;;) {
      const rows = Array.from(
        iterateDynamicSqlAcknowledged(
          `SELECT rowid, connector_instance_id, scope_key
         FROM semantic_search_rowid
         WHERE connector_id = ? AND record_key = ? AND scope_key COLLATE BINARY >= ? AND scope_key COLLATE BINARY < ? AND rowid > ?
         ORDER BY rowid ASC
         LIMIT ?`,
          [connectorId, recordKey, streamPrefix, `${streamPrefix.slice(0, -1)}-`, cursorRowid, ROWID_PAGE]
        )
      );
      for (const row of rows) {
        deleteVecByRowid(row.rowid);
        exec(referenceQueries.searchSemanticRowidDeleteByIdentity, [
          row.connector_instance_id,
          row.scope_key,
          recordKey,
        ]);
        cursorRowid = Number(row.rowid);
      }
      if (rows.length < ROWID_PAGE) {
        break;
      }
    }
  }

  function deleteRecordForInstance({
    connectorId,
    connectorInstanceId,
    recordKey,
    streamPrefix,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    recordKey: string;
    streamPrefix: string;
  }): void {
    let cursorRowid = 0;
    for (;;) {
      const page = getMany(
        referenceQueries.searchSemanticRowidPageByRecordAndStreamPrefix,
        [connectorId, connectorInstanceId, recordKey, streamPrefix, `${streamPrefix.slice(0, -1)}-`, cursorRowid],
        { limit: ROWID_PAGE }
      );
      for (const row of page.rows) {
        deleteVecByRowid(row.rowid);
        exec(referenceQueries.searchSemanticRowidDeleteByIdentity, [connectorInstanceId, row.scope_key, recordKey]);
        cursorRowid = Number(row.rowid);
      }
      if (!page.truncated) {
        break;
      }
    }
  }

  return {
    countAll() {
      const row = getOne(referenceQueries.searchSemanticRowidCountAll, []);
      return Number(row?.n || 0);
    },
    countByConnectorScope(connectorId, scopeKey, connectorInstanceId = null) {
      if (connectorInstanceId) {
        const [row] = Array.from(
          iterateDynamicSqlAcknowledged(
            "SELECT COUNT(*) AS n FROM semantic_search_rowid WHERE connector_instance_id = ? AND connector_id = ? AND scope_key = ?",
            [connectorInstanceId, connectorId, scopeKey]
          )
        );
        return Number(row?.n || 0);
      }
      const row = getOne(referenceQueries.searchSemanticRowidCountByScope, [connectorId, scopeKey]);
      return Number(row?.n || 0);
    },
    deleteByConnector({ connectorId }) {
      let cursorRowid = 0;
      for (;;) {
        const page = getMany(referenceQueries.searchSemanticRowidPageByConnector, [connectorId, cursorRowid], {
          limit: ROWID_PAGE,
        });
        for (const row of page.rows) {
          deleteVecByRowid(row.rowid);
          cursorRowid = Number(row.rowid);
        }
        if (!page.truncated) {
          break;
        }
      }
      exec(referenceQueries.searchSemanticRowidDeleteByConnector, [connectorId]);
    },
    deleteByConnectorScope({ connectorId, scopeKey }) {
      let cursorRowid = 0;
      for (;;) {
        const page = getMany(referenceQueries.searchSemanticRowidPageByScope, [connectorId, scopeKey, cursorRowid], {
          limit: ROWID_PAGE,
        });
        for (const row of page.rows) {
          deleteVecByRowid(row.rowid);
          cursorRowid = Number(row.rowid);
        }
        if (!page.truncated) {
          break;
        }
      }
      exec(referenceQueries.searchSemanticRowidDeleteByScope, [connectorId, scopeKey]);
    },
    deleteByConnectorStream({ connectorId, connectorInstanceId = null, stream }) {
      const lower = scopeKeyPrefixForStream(stream);
      const upper = `${lower.slice(0, -1)}-`;
      const instanceClause = connectorInstanceId ? "AND connector_instance_id = ?" : "";
      const params = [connectorId, lower, upper, ...(connectorInstanceId ? [connectorInstanceId] : [])];
      let cursorRowid = 0;
      for (;;) {
        // REVIEWED-DYNAMIC: bound exact binary scope range and rowid page.
        const rows = Array.from(
          iterateDynamicSqlAcknowledged(
            `SELECT rowid FROM semantic_search_rowid
             WHERE connector_id = ? AND scope_key COLLATE BINARY >= ? AND scope_key COLLATE BINARY < ?
               ${instanceClause} AND rowid > ?
             ORDER BY rowid LIMIT ?`,
            [...params, cursorRowid, ROWID_PAGE]
          )
        );
        for (const row of rows) {
          deleteVecByRowid(row.rowid);
          cursorRowid = Number(row.rowid);
        }
        if (rows.length < ROWID_PAGE) {
          break;
        }
      }
      execDynamicSqlAcknowledged(
        `DELETE FROM semantic_search_rowid
         WHERE connector_id = ? AND scope_key COLLATE BINARY >= ? AND scope_key COLLATE BINARY < ?
           ${instanceClause}`,
        params
      );
    },
    deleteRecord({ connectorId, connectorInstanceId, stream, recordKey }) {
      const streamPrefix = scopeKeyPrefixForStream(stream);
      if (!connectorInstanceId) {
        deleteRecordAcrossInstances({ connectorId, recordKey, streamPrefix });
        return;
      }
      deleteRecordForInstance({
        connectorId,
        connectorInstanceId,
        recordKey,
        streamPrefix,
      });
    },
    kind: "sqlite-vec",
    inputIdentitiesFor({ connectorId, connectorInstanceId, recordKeys, scopeKeys }) {
      if (recordKeys.length === 0 || scopeKeys.length === 0) {
        return new Map();
      }
      const rows = iterateDynamicSqlAcknowledged(
        `SELECT sidecar.scope_key, sidecar.record_key, sidecar.input_identity
           FROM semantic_search_rowid AS sidecar
          WHERE sidecar.connector_instance_id = ?
            AND sidecar.connector_id = ?
            AND sidecar.scope_key IN (${scopeKeys.map(() => "?").join(",")})
            AND sidecar.record_key IN (${recordKeys.map(() => "?").join(",")})
            AND EXISTS (SELECT 1 FROM semantic_search_vec v WHERE v.rowid = sidecar.rowid
              AND v.connector_instance_id = sidecar.connector_instance_id AND v.scope_key = sidecar.scope_key AND v.record_key = sidecar.record_key)`,
        [connectorInstanceId, connectorId, ...scopeKeys, ...recordKeys]
      );
      return new Map(
        Array.from(rows, (row) => [
          encodeVectorPairKey(String(row.scope_key), `${connectorInstanceId}\u0000${String(row.record_key)}`),
          typeof row.input_identity === "string" ? row.input_identity : null,
        ])
      );
    },
    queryPerConnector({ connectorId, connectorInstanceId = null, scopeKeys, queryVector, limit, recordKeys = null }) {
      if (!Array.isArray(scopeKeys) || scopeKeys.length === 0) {
        return [];
      }
      if (Array.isArray(recordKeys) && recordKeys.length === 0) {
        return [];
      }
      const placeholders = scopeKeys.map(() => "?").join(",");
      const connectorInstanceIds = connectorInstanceId
        ? [connectorInstanceId]
        : Array.from(
            iterateDynamicSqlAcknowledged(
              `SELECT DISTINCT connector_instance_id
           FROM semantic_search_rowid
           WHERE connector_id = ?
             AND scope_key IN (${placeholders})`,
              [connectorId, ...scopeKeys]
            )
          )
            .map((row) => row.connector_instance_id)
            .filter(Boolean);
      if (connectorInstanceIds.length === 0) {
        return [];
      }
      const recordKeyClause = Array.isArray(recordKeys)
        ? `AND rowid IN (
             SELECT rowid
             FROM semantic_search_rowid
             WHERE connector_id = ?
               AND scope_key IN (${placeholders})
               AND record_key IN (SELECT value FROM json_each(?))
           )`
        : "";
      const buf = Buffer.from(queryVector.buffer, queryVector.byteOffset, queryVector.byteLength);
      // REVIEWED-DYNAMIC: scope_key/record_key IN-clauses have variable
      // cardinality from the grant-narrowed plan; the embedding MATCH
      // also targets the lazily-created semantic_search_vec table that
      // the registry cannot validate at boot. Caller binds `limit` so
      // the read is bounded.
      const sql = `
        SELECT connector_instance_id, connector_id, scope_key, record_key, distance
        FROM semantic_search_vec
        WHERE embedding MATCH ?
          AND connector_instance_id = ?
          AND connector_id = ?
          AND scope_key IN (${placeholders})
          ${recordKeyClause}
        ORDER BY distance LIMIT ?
      `;
      const hits: SemanticIndexHit[] = [];
      for (const instanceId of connectorInstanceIds) {
        const params = [
          buf,
          instanceId,
          connectorId,
          ...scopeKeys,
          ...(recordKeys ? [connectorId, ...scopeKeys, JSON.stringify(recordKeys)] : []),
          limit,
        ];
        for (const r of iterateDynamicSqlAcknowledged(sql, params)) {
          hits.push({
            connectorId: r.connector_id,
            connectorInstanceId: r.connector_instance_id,
            distance: Number(r.distance),
            recordKey: r.record_key,
            scopeKey: r.scope_key,
          });
        }
      }
      // vec0 orders by distance already; apply the secondary total-order
      // tie-breakers here so merge-in-app is deterministic.
      hits.sort(compareHits);
      return hits;
    },
    upsert({ connectorId, connectorInstanceId, scopeKey, recordKey, vector, inputIdentity }) {
      upsertOne({
        connectorId,
        connectorInstanceId,
        recordKey,
        scopeKey,
        vector,
        ...(inputIdentity === undefined ? {} : { inputIdentity }),
      });
    },
    upsertMany(entries) {
      if (entries.length === 0) {
        return;
      }
      transaction(() => {
        for (const entry of entries) {
          upsertOne(entry);
        }
      });
    },
  };
}

/**
 * Total order for merged hits. Owner directive: sort by distance, then
 * connector_id, then scope_key, then record_key. Drives page slicing,
 * has_more, and cursor round-trips.
 */
function compareHits(a: SemanticIndexHit, b: SemanticIndexHit): number {
  if (a.distance !== b.distance) {
    return a.distance - b.distance;
  }
  if (a.connectorId !== b.connectorId) {
    return a.connectorId < b.connectorId ? -1 : 1;
  }
  if (a.connectorInstanceId !== b.connectorInstanceId) {
    return a.connectorInstanceId < b.connectorInstanceId ? -1 : 1;
  }
  if (a.scopeKey !== b.scopeKey) {
    return a.scopeKey < b.scopeKey ? -1 : 1;
  }
  if (a.recordKey !== b.recordKey) {
    return a.recordKey < b.recordKey ? -1 : 1;
  }
  return 0;
}

// Cached vector index handle keyed on the current db instance. getDb()
// returns a fresh Proxy wrapper after every initDb(), so when tests call
// closeDb()+initDb() between cases the cache naturally invalidates (the
// old handle's `db` reference is no longer current). This replaces an
// earlier module-scoped `let vectorIndex = null` that survived across
// DB reopens and triggered "database connection is not open" crashes.
let cachedIndex: SemanticIndex | null = null;
let cachedIndexDb: unknown = null;
let sqliteIndexKindForTests: "blob-flat" | undefined;

function ensureVectorIndex(): SemanticIndex | null {
  if (!backend) {
    return null;
  }
  const db = getDb();
  if (cachedIndex && cachedIndexDb === db) {
    return cachedIndex;
  }
  const kind = sqliteIndexKindForTests ?? db.vectorIndexKind;
  const dimensions = backend.dimensions();
  const distanceMetric = backend.distanceMetric();
  if (kind === "sqlite-vec") {
    cachedIndex = makeSqliteVecIndex({ db, dimensions, distanceMetric });
  } else {
    cachedIndex = makeBlobFlatIndex({ db, dimensions, distanceMetric });
  }
  cachedIndexDb = db;
  return cachedIndex;
}

/**
 * Clear the module-scoped vector index handle. Kept as a named test helper
 * even though the db-identity check above handles normal test lifecycles —
 * callers that swap the backend without touching the db (model_id change in
 * place) still need a way to force reconstruction.
 */
export function resetVectorIndexForTests(kind?: "blob-flat") {
  sqliteIndexKindForTests = kind;
  cachedIndex = null;
  cachedIndexDb = null;
}

// ─── Index maintenance (called from records.js) ────────────────────────────

export async function semanticIndexUpsert({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
  data,
  declaredFields,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
  data?: SemanticRecordData | null;
  declaredFields?: string[];
}): Promise<void> {
  const computed = await computeSemanticEntries({
    connectorId,
    connectorInstanceId,
    stream,
    recordKey,
    ...(data !== undefined ? { data } : {}),
    ...(declaredFields !== undefined ? { declaredFields } : {}),
  });
  if (!computed) return;
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction(
      (client) =>
        applySemanticEntriesWithClient(client, {
          connectorId,
          connectorInstanceId,
          stream,
          recordKey,
          computed,
        }),
      { lockConnectorInstanceId: connectorInstanceId }
    );
  } else {
    transaction(() =>
      applySemanticEntriesSync({
        connectorId,
        connectorInstanceId,
        stream,
        recordKey,
        computed,
      })
    );
  }
}

export interface ComputedSemanticEntries {
  frozenBackend: SemanticEmbeddingBackend;
  frozenBackendIdentity: string;
  publicationManifest: Record<string, unknown>;
  retained: Array<{ scopeKey: string; inputIdentity: string }>;
  declared: string[];
  entries: SemanticIndexEntry[];
}

/** Maximum semantic (record, field) pairs computed or published in one batch. */
const SEMANTIC_FIELD_BATCH = 500;

function semanticFieldBatches(fields: readonly string[]): readonly string[][] {
  const batches: string[][] = [];
  for (let start = 0; start < fields.length; start += SEMANTIC_FIELD_BATCH) {
    batches.push(fields.slice(start, start + SEMANTIC_FIELD_BATCH));
  }
  return batches;
}

function semanticEntryBatches(entries: readonly SemanticIndexEntry[]): readonly SemanticIndexEntry[][] {
  const batches: SemanticIndexEntry[][] = [];
  for (let start = 0; start < entries.length; start += SEMANTIC_FIELD_BATCH) {
    batches.push(entries.slice(start, start + SEMANTIC_FIELD_BATCH));
  }
  return batches;
}

function semanticRetainedBatches(
  retained: readonly { scopeKey: string; inputIdentity: string }[]
): ReadonlyArray<Array<{ scopeKey: string; inputIdentity: string }>> {
  const batches: Array<Array<{ scopeKey: string; inputIdentity: string }>> = [];
  for (let start = 0; start < retained.length; start += SEMANTIC_FIELD_BATCH) {
    batches.push(retained.slice(start, start + SEMANTIC_FIELD_BATCH));
  }
  return batches;
}

/**
 * Computes (embeds) the semantic entries a record's declared fields require
 * — the expensive, unlocked step. Returns `null` when there is nothing to
 * publish (no backend, or the stream declares no semantic fields), which the
 * caller should treat as "nothing to gate/write," not as a failure.
 *
 * Deliberately does NOT write anything: callers combine this with
 * `computeLexicalFields` (search.ts) and pass both to a SINGLE version-gated
 * transaction (see `records.ts`'s `maintainRecordIndexesWithinPermit`) so
 * lexical and semantic publish/delete land atomically together, gated on
 * ONE re-read of `records.version` — never as two independently-gated CAS
 * transactions, which would let a newer write's own publish interleave
 * between this record's lexical and semantic halves and leave the two index
 * families pointing at different versions. See
 * harden-connector-instance-write-fence-transaction-native.
 */
export async function computeSemanticEntries({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
  data,
  declaredFields,
  generation,
  storedManifest,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
  data?: SemanticRecordData | null;
  declaredFields?: string[];
  /** The stored manifest, when the caller has read it for several records. The publish checks that it still holds. */
  storedManifest?: SemanticSearchManifest | null;
  /** Storage generation the caller captured; re-checked before the lazy vector-index init. */
  generation?: number;
}): Promise<ComputedSemanticEntries | null> {
  // Saving the records marked this list for later, so the words go in now and the search index worker adds the rest.
  if (!backend || canDeferUnavailableDeviceSemanticWork()) {
    return null;
  }
  const manifest = storedManifest === undefined ? await getConnectorManifest(connectorId) : storedManifest;
  const manifestStream = manifest?.streams.find((candidate) => candidate.name === stream) as
    | SemanticManifestStream
    | undefined;
  const storedFields = manifestStream?.query?.search?.semantic_fields;
  const fields =
    declaredFields === undefined
      ? Array.isArray(storedFields) && storedFields.length > 0
        ? storedFields
        : null
      : declaredFields;
  const declared = fields ? [...new Set(fields)] : null;
  if (!declared) {
    return null;
  }
  if (
    declaredFields !== undefined &&
    manifest &&
    fingerprintSearchFields(declared) !== fingerprintSearchFields(storedFields ?? [])
  ) {
    throw new Error("semantic manifest changed before input computation");
  }
  // Freeze the same full stream definition that supplied the fields. Native
  // callers without a registry row retain the existing native-manifest fence.
  const publicationManifest = {
    connector_id: connectorId,
    streams: [
      structuredClone(
        manifestStream ?? {
          name: stream,
          query: { search: { semantic_fields: declared } },
        }
      ),
    ],
  };
  const frozenBackend = backend;
  const frozenBackendIdentity = backendStorageIdentity(frozenBackend);
  const retained: Array<{ scopeKey: string; inputIdentity: string }> = [];
  const entries: SemanticIndexEntry[] = [];
  const kept = Object.keys(data ?? {}).filter(
    (field) =>
      !declared.includes(field) &&
      normalizeSemanticEmbeddingInput(data?.[field]) !== null &&
      fieldMayKeepEntry(data ?? {}, field, declared)
  );
  for (const fieldsBatch of semanticFieldBatches([...declared, ...kept])) {
    const args = {
      connectorId,
      connectorInstanceId,
      recordKeys: [recordKey],
      scopeKeys: fieldsBatch.map((field) => encodeScopeKey(stream, field)),
    };
    let existing: Map<string, string | null>;
    if (isPostgresStorageBackend()) {
      existing = await postgresListExistingSemanticIdentitiesForRecords(args);
    } else {
      await semanticRepairPhase("before-record-index-init", { connectorInstanceId, stream });
      // No await between this check and the lazy init: it can drop and recreate the vec0 table.
      if (generation !== undefined) assertCurrentStorageGeneration(generation);
      existing = ensureVectorIndex()?.inputIdentitiesFor?.(args) ?? new Map<string, string | null>();
    }
    const batchEntries = await Promise.all(
      fieldsBatch.map(async (field) => {
        const text = normalizeSemanticEmbeddingInput(data?.[field]);
        if (!text) {
          return null;
        }
        const scopeKey = encodeScopeKey(stream, field);
        const inputIdentity = semanticInputIdentity(frozenBackendIdentity, text);
        const pairKey = encodeVectorPairKey(scopeKey, `${connectorInstanceId}\u0000${recordKey}`);
        if (existing.get(pairKey) === inputIdentity) {
          retained.push({ scopeKey, inputIdentity });
          return null;
        }
        if (!(declared.includes(field) || existing.has(pairKey))) {
          return null;
        }
        return {
          connectorId,
          connectorInstanceId,
          recordKey,
          scopeKey: encodeScopeKey(stream, field),
          inputIdentity: semanticInputIdentity(frozenBackendIdentity, text),
          vector: await embedDocumentWithAdmission(text, frozenBackend),
        } as SemanticIndexEntry;
      })
    );
    entries.push(...batchEntries.filter((entry): entry is SemanticIndexEntry => entry !== null));
  }
  assertSemanticRepairBackend({ frozenBackend, frozenBackendIdentity });
  return {
    declared,
    entries,
    retained,
    frozenBackend,
    frozenBackendIdentity,
    publicationManifest,
  };
}

/**
 * Applies already-computed semantic entries for a Postgres backend, using
 * the CALLER's existing transaction client — no version check, no
 * transaction of its own. The caller (`records.ts`) owns the single
 * version-gated transaction both this and the lexical equivalent write into.
 */
export async function applySemanticEntriesWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId,
    stream,
    recordKey,
    computed,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    stream: string;
    recordKey: string;
    computed: ComputedSemanticEntries;
  }
): Promise<void> {
  assertSemanticRepairBackend(computed);
  await assertConnectorManifestStreamSubsetWithClient(client, connectorId, computed.publicationManifest);
  // Only populated inputs are expected to remain. Passing every declared
  // field here would retain a stale vector when the current field is empty.
  // This set is deliberately computed once, while each write below remains a
  // bounded (at most 500 pair) publication batch.
  const expectedScopeKeys = [
    ...new Set([
      ...computed.entries.map((entry) => entry.scopeKey),
      ...computed.retained.map((entry) => entry.scopeKey),
    ]),
  ];
  for (const retained of semanticRetainedBatches(computed.retained)) {
    await postgresSemanticIndexPublishWithClient(client, {
      connectorId,
      connectorInstanceId,
      entries: [],
      expectedScopeKeys,
      retained,
      recordKey,
      stream,
    });
  }
  for (const entries of semanticEntryBatches(computed.entries)) {
    await postgresSemanticIndexPublishWithClient(client, {
      connectorId,
      connectorInstanceId,
      entries,
      expectedScopeKeys,
      retained: [],
      recordKey,
      stream,
    });
  }
  if (computed.entries.length === 0 && computed.retained.length === 0) {
    await postgresSemanticIndexPublishWithClient(client, {
      connectorId,
      connectorInstanceId,
      entries: [],
      expectedScopeKeys,
      retained: computed.retained,
      recordKey,
      stream,
    });
  }
  if (computed.entries.length > 0) {
    await postgresUpsertSemanticMetaWithClient(client, {
      connectorId,
      connectorInstanceId,
      dimensions: computed.frozenBackend.dimensions(),
      distanceMetric: computed.frozenBackend.distanceMetric(),
      fieldsFingerprint: fingerprintSearchFields(computed.declared),
      modelId: computed.frozenBackendIdentity,
      stream,
    });
  }
  assertSemanticRepairBackend(computed);
}

/**
 * `applySemanticEntriesWithClient` for several current records of one stream. New vectors go together; a record that
 * keeps a stored vector goes alone, because that vector must be checked first.
 */
export async function applySemanticEntriesGroupWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId,
    records,
    stream,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    records: readonly { computed: ComputedSemanticEntries; recordKey: string }[];
    stream: string;
  }
): Promise<void> {
  const alone = records.filter(({ computed }) => computed.retained.length > 0);
  const together = records.filter(({ computed }) => computed.retained.length === 0);
  for (const { computed, recordKey } of alone) {
    // biome-ignore lint/performance/noAwaitInLoops: one transaction client runs one statement at a time.
    await applySemanticEntriesWithClient(client, { computed, connectorId, connectorInstanceId, recordKey, stream });
  }
  if (together.length === 0) {
    return;
  }
  for (const { computed } of together) {
    assertSemanticRepairBackend(computed);
  }
  await assertPublicationManifestsWithClient(client, connectorId, together);
  await postgresSemanticIndexPublishGroupWithClient(client, {
    connectorId,
    connectorInstanceId,
    records: together.map(({ computed, recordKey }) => ({ entries: computed.entries, recordKey })),
    stream,
  });
  const withEntries = together.find(({ computed }) => computed.entries.length > 0)?.computed;
  if (withEntries) {
    await postgresUpsertSemanticMetaWithClient(client, {
      connectorId,
      connectorInstanceId,
      dimensions: withEntries.frozenBackend.dimensions(),
      distanceMetric: withEntries.frozenBackend.distanceMetric(),
      fieldsFingerprint: fingerprintSearchFields(withEntries.declared),
      modelId: withEntries.frozenBackendIdentity,
      stream,
    });
  }
  for (const { computed } of together) {
    assertSemanticRepairBackend(computed);
  }
}

/** Postgres client-scoped semantic delete — see `applySemanticEntriesWithClient`'s header. */
export async function applySemanticDeleteWithClient(
  client: PostgresTransactionClient,
  { connectorInstanceId, stream, recordKey }: { connectorInstanceId: string; stream: string; recordKey: string }
): Promise<void> {
  if (!backend) {
    return;
  }
  await postgresSemanticIndexDeleteWithClient(client, { connectorInstanceId, recordKey, stream });
}

/**
 * Applies already-computed semantic entries synchronously for the SQLite
 * backend, from INSIDE the caller's own `writeTransaction` callback (must be
 * fully synchronous — better-sqlite3 transactions cannot contain `await`).
 * See `applySemanticEntriesWithClient`'s header for why this is not
 * independently version-gated.
 */
export function applySemanticEntriesSync({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
  computed,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
  computed: ComputedSemanticEntries;
}): void {
  assertSemanticRepairBackend(computed);
  assertConnectorManifestStreamSubsetSync(connectorId, computed.publicationManifest);
  const index = ensureVectorIndex();
  if (!index) {
    return;
  }
  const activeBackend = computed.frozenBackend;
  const expectedScopes = new Set([
    ...computed.entries.map((entry) => entry.scopeKey),
    ...computed.retained.map((entry) => entry.scopeKey),
  ]);
  const table = index.kind === "sqlite-vec" ? "semantic_search_rowid" : "semantic_search_blob";
  const actual = index.inputIdentitiesFor?.({
    connectorId,
    connectorInstanceId,
    recordKeys: [recordKey],
    scopeKeys: [...expectedScopes],
  });
  for (const retained of computed.retained) {
    if (
      actual?.get(encodeVectorPairKey(retained.scopeKey, `${connectorInstanceId}\u0000${recordKey}`)) !==
      retained.inputIdentity
    ) {
      throw new Error("semantic retained input changed before publication");
    }
  }
  const lower = scopeKeyPrefixForStream(stream);
  // REVIEWED-DYNAMIC: controlled storage table, exact literal scope range.
  const stale = getDb()
    .prepare(`SELECT rowid, scope_key FROM ${table}
    WHERE connector_instance_id = ? AND scope_key >= ? AND scope_key < ? AND record_key = ?`)
    .all(connectorInstanceId, lower, `${lower.slice(0, -1)}-`, recordKey) as {
    rowid: number;
    scope_key: string;
  }[];
  for (const row of stale) {
    if (expectedScopes.has(row.scope_key)) continue;
    if (index.kind === "sqlite-vec")
      execDynamicSqlAcknowledged("DELETE FROM semantic_search_vec WHERE rowid = ?", [row.rowid]);
    execDynamicSqlAcknowledged(
      `DELETE FROM ${table} WHERE connector_instance_id = ? AND scope_key = ? AND record_key = ?`,
      [connectorInstanceId, row.scope_key, recordKey]
    );
  }
  for (const entries of semanticEntryBatches(computed.entries)) {
    if (typeof index.upsertMany === "function") {
      index.upsertMany(entries);
    } else {
      for (const entry of entries) {
        index.upsert(entry);
      }
    }
  }
  if (computed.entries.length > 0) {
    exec(referenceQueries.searchSemanticMetaUpsert, [
      connectorInstanceId,
      connectorId,
      stream,
      fingerprintSearchFields(computed.declared),
      backendStorageIdentity(activeBackend),
      activeBackend.dimensions(),
      activeBackend.distanceMetric(),
      new Date().toISOString(),
      // The position stays: this save has a higher record version.
      null,
      null,
      null,
    ]);
  }
}

/** SQLite synchronous semantic delete — see `applySemanticEntriesSync`'s header. */
export function applySemanticDeleteSync({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
}): void {
  if (!backend) {
    return;
  }
  const index = ensureVectorIndex();
  if (!index) {
    return;
  }
  index.deleteRecord({ connectorId, connectorInstanceId, recordKey, stream });
}

export async function semanticIndexDelete({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
}): Promise<void> {
  if (!backend) {
    return;
  }
  if (isPostgresStorageBackend()) {
    await postgresSemanticIndexDelete({ connectorId, connectorInstanceId, recordKey, stream });
    return;
  }
  const index = ensureVectorIndex();
  if (!index) {
    return;
  }
  await index.deleteRecord({ connectorId, connectorInstanceId, recordKey, stream });
}

export async function semanticIndexDeleteByConnectorStream({
  connectorId,
  connectorInstanceId,
  stream,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
}): Promise<void> {
  if (!backend) {
    return;
  }
  if (isPostgresStorageBackend()) {
    await postgresSemanticIndexDeleteByConnectorStream({ connectorId, connectorInstanceId, stream });
    return;
  }
  const index = ensureVectorIndex();
  if (!index) {
    return;
  }
  await index.deleteByConnectorStream({ connectorId, connectorInstanceId, stream });
  execDynamicSqlAcknowledged("DELETE FROM semantic_search_meta WHERE connector_instance_id = ? AND stream = ?", [
    connectorInstanceId,
    stream,
  ]);
  deleteBackfillProgress({ connectorId, connectorInstanceId, stream });
}

// ─── Drift-detect + backfill ───────────────────────────────────────────────

/** SQLite twin of postgresListSemanticConnectorInstanceIds: one probe per connection, not one read per record. */
export function listSemanticConnectorInstanceIds({ connectorId, stream }: { connectorId: string; stream: string }): string[] {
  const rows = iterateDynamicSqlAcknowledged(
    `
    WITH RECURSIVE asked(connector_id, stream) AS (SELECT ?, ?),
    held(id) AS (
      SELECT min(connector_instance_id) FROM records
      UNION ALL
      SELECT (SELECT min(r.connector_instance_id) FROM records AS r WHERE r.connector_instance_id > held.id)
      FROM held WHERE held.id IS NOT NULL
    )
    SELECT held.id AS connector_instance_id
    FROM held, asked
    WHERE asked.connector_id = (SELECT connector_id FROM records WHERE connector_instance_id = held.id AND stream = asked.stream ORDER BY version LIMIT 1)
       OR asked.connector_id = (SELECT connector_id FROM records WHERE connector_instance_id = held.id AND stream = asked.stream ORDER BY version DESC LIMIT 1)
       OR CASE WHEN asked.connector_id = (SELECT connector_id FROM connector_instances WHERE connector_instance_id = held.id)
               THEN EXISTS (SELECT 1 FROM records WHERE connector_instance_id = held.id AND stream = asked.stream AND connector_id = asked.connector_id) END
    UNION
    SELECT DISTINCT connector_instance_id
    FROM semantic_search_meta
    WHERE connector_id = ? AND stream = ?
    UNION
    SELECT DISTINCT connector_instance_id
    FROM semantic_search_backfill_progress
    WHERE connector_id = ? AND stream = ?
    ORDER BY connector_instance_id
  `,
    [connectorId, stream, connectorId, stream, connectorId, stream]
  );
  return Array.from(rows, (row) => row.connector_instance_id).filter(Boolean);
}

export function backendStorageIdentity(b: SemanticEmbeddingBackend): string {
  const parts = [`model=${b.model()}`, `dimensions=${b.dimensions()}`, `metric=${b.distanceMetric()}`];
  if (typeof b.profileId === "function") {
    parts.push(`profile=${b.profileId()}`);
  }
  if (typeof b.dtype === "function") {
    parts.push(`dtype=${b.dtype()}`);
  }
  return parts.join(";");
}

/**
 * Streams whose stored index identity (model, dimensions, metric, profile, dtype) differs from the configured
 * backend. Reads only the identity columns of `semantic_search_meta` rows the caller already selected, never records.
 * Empty when no backend is configured: with nothing to compare against, nothing is behind.
 */
export function semanticStreamsBehindBackend(
  rows: readonly {
    readonly stream: string;
    readonly model_id: string;
    readonly dimensions: number | string;
    readonly distance_metric: string;
  }[]
): string[] {
  if (!backend) return [];
  const identity = backendStorageIdentity(backend);
  const dimensions = backend.dimensions();
  const metric = backend.distanceMetric();
  return [
    ...new Set(
      rows
        .filter(
          (row) => row.model_id !== identity || Number(row.dimensions) !== dimensions || row.distance_metric !== metric
        )
        .map((row) => row.stream)
    ),
  ];
}

/** As many texts at once as the search work of a device batch. */
const REPAIR_EMBEDDING_CONCURRENCY = 4;

/** What a page of records needs in the index: the entries to write, and those that must go. */
async function buildSemanticIndexEntries(
  rows: readonly SemanticDbRow[],
  fields: readonly string[],
  scope: SemanticRepairScope,
  existingIdentities: ReadonlyMap<string, string | null> | null
): Promise<{ entries: SemanticIndexEntry[]; obsolete: SemanticObsoleteEntry[] }> {
  const { connectorId, connectorInstanceId, declaredFields, frozenBackend, frozenBackendIdentity, stream } = scope;
  const wanted: { inputIdentity: string; recordKey: string; scopeKey: string; text: string; version: number }[] = [];
  const obsolete: SemanticObsoleteEntry[] = [];
  for (const row of rows) {
    let data: SemanticRecordData | null = null;
    try {
      if (!row.deleted) data = typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json;
    } catch {
      // An unreadable record has no text, so it keeps no entry.
    }
    const version = Number(row.version);
    for (const field of fields) {
      const text = data && fieldMayKeepEntry(data, field, declaredFields) ? normalizeSemanticEmbeddingInput(data[field]) : null;
      const scopeKey = encodeScopeKey(stream, field);
      const pairKey = encodeVectorPairKey(scopeKey, `${connectorInstanceId}\u0000${row.record_key}`);
      const existing = existingIdentities?.get(pairKey);
      if (!text) {
        if (existing !== undefined) {
          obsolete.push({
            index_version: null,
            input_identity: existing,
            record_key: row.record_key,
            scope_key: scopeKey,
            version,
          });
        }
        continue;
      }
      const inputIdentity = semanticInputIdentity(frozenBackendIdentity, text);
      if (existing === inputIdentity || !(declaredFields.includes(field) || existing !== undefined)) {
        continue;
      }
      wanted.push({ inputIdentity, recordKey: row.record_key, scopeKey, text, version });
    }
  }
  // The machine's threads are divided over the places for embedding work: one text at a time would use one share.
  // The first failure ends the page: a model that is down is not asked for each of its texts.
  let failure: { err: unknown } | undefined;
  const entries = await mapWithConcurrency(
    wanted,
    Math.min(REPAIR_EMBEDDING_CONCURRENCY, configuredSemanticWorkLimit()),
    async ({ text, ...entry }) => {
      if (failure) {
        throw failure.err;
      }
      try {
        const vector = await embedDocumentWithAdmission(text, frozenBackend);
        return { ...entry, connectorId, connectorInstanceId, vector };
      } catch (err) {
        failure ??= { err };
        throw err;
      }
    }
  );
  return { entries, obsolete };
}

/**
 * SQLite backfill guard: re-checks each entry's captured `version` against
 * the CURRENT `records` row, immediately before the upsert call, and drops
 * any entry a concurrent delete/newer-write has since superseded. Mirrors
 * `postgresSemanticIndexInsertManyGuarded`'s JOIN check — SQLite has no
 * single-statement equivalent (no cross-table JOIN inside an INSERT INTO a
 * vec0 virtual table), so the check runs as an explicit read immediately
 * before the write instead, both inside the same synchronous call stack
 * (single-writer SQLite has no concurrent-transaction window here).
 */
function liveEntriesOnly(
  entries: readonly SemanticIndexEntry[],
  connectorInstanceId: string,
  stream: string
): SemanticIndexEntry[] {
  return entries.filter((entry) => {
    if (typeof entry.version !== "number") {
      return true;
    }
    const current = dbGetOne<{ deleted: boolean | number; version: number }>(
      referenceQueries.recordsIngestGetCurrentRecordState,
      [connectorInstanceId, stream, entry.recordKey]
    );
    return current !== null && !current.deleted && current.version === entry.version;
  });
}

async function newestSemanticRecordVersion(scope: SemanticRepairScope): Promise<number> {
  const { connectorInstanceId, stream } = scope;
  return scope.usePostgres
    ? await postgresLexicalRecordsMaxVersion({ connectorInstanceId, stream })
    : Number(
        dbGetOne<{ max_version: number }>(referenceQueries.searchRecordsMaxVersion, [connectorInstanceId, stream])
          ?.max_version ?? 0
      );
}

/** Records changed after `after` and up to `through`, deleted ones included, in the order they changed. */
async function semanticRecordsChangedPage(
  scope: SemanticRepairScope,
  after: { recordKey: string | null; version: number },
  through: number,
  limit: number
): Promise<readonly SemanticDbRow[]> {
  const { connectorInstanceId, stream } = scope;
  return scope.usePostgres
    ? ((await postgresLexicalRecordsPageAfterVersion({
        afterRecordKey: after.recordKey,
        afterVersion: after.version,
        background: true,
        connectorInstanceId,
        limit,
        maxVersion: through,
        stream,
      })) as unknown as readonly SemanticDbRow[])
    : getMany(
        referenceQueries.searchRecordsPageAfterVersion,
        [
          connectorInstanceId,
          stream,
          after.version,
          after.version,
          after.recordKey,
          after.version,
          after.recordKey,
          through,
        ],
        { limit }
      ).rows;
}

/**
 * Give every record that changed after the position of the pass the entries it
 * needs, page by page, and move the position behind each page. A restart reads
 * at most the page again that was not finished.
 */
async function indexChangedSemanticRecords(
  scope: SemanticRunScope,
  through: number,
  recordsTotal: number,
  progressJob: SemanticBackfillJob
): Promise<number> {
  const { connectorId, connectorInstanceId, declaredFields, run, stream, usePostgres, vectorIndex } = scope;
  // Entries of older fields are kept, and repaired when their text changed.
  const indexedFields = [...declaredFields, ...(await olderSemanticFields(scope))];
  const PAGE = Math.max(1, Math.floor(semanticRepairPageSize / Math.max(indexedFields.length, 1)));
  // HNSW inserts slow down when the index does not fit in memory; the budget
  // shrinks publication chunks for the rest of this stream's rebuild.
  const publication: BulkChunkBudget = { chunkSize: SEMANTIC_FIELD_BATCH };
  let currentProgressJob = progressJob;
  let indexed = 0;
  let scanned = 0;
  let after: { recordKey: string | null; version: number } = { recordKey: null, version: run.pass.version };
  for (;;) {
    // Cancellation hook (see lexical counterpart in search.js): the CLI
    // shutdown handler aborts the signal before closing the DB so the
    // embed/upsert loop releases the WAL writer cleanly.
    assertSemanticBackfillNotAborted(scope);
    await scope.pages.next();
    // UNFENCED scan + embed: no connector-instance writer-admission slot
    // held across the page read or buildSemanticIndexEntries' embedding
    // calls (embedDocumentWithAdmission, gated by their OWN separate
    // activeSemanticWork pool). This is the unbounded-duration part of a
    // rebuild; holding the shared ingest admission slot across it is what
    // starved unrelated live ingest in the UAT startup-backfill incident.
    const rows = await semanticRecordsChangedPage(scope, after, through, PAGE);
    const pageRecordKeys = rows.map((row) => String(row.record_key));
    const obsolete: SemanticObsoleteEntry[] = [];
    for (const fieldsBatch of rows.length > 0 ? semanticFieldBatches(indexedFields) : []) {
      // A matching key alone is legacy/unproven state; only the exact
      // normalized-input digest suppresses embedding. This caps every
      // lookup, compute and publication batch at 500 record/field pairs.
      const pairs = {
        connectorId,
        connectorInstanceId,
        recordKeys: pageRecordKeys,
        scopeKeys: fieldsBatch.map((field) => encodeScopeKey(stream, field)),
      };
      const existing = usePostgres
        ? await postgresListExistingSemanticIdentitiesForRecords(pairs)
        : (vectorIndex?.inputIdentitiesFor?.(pairs) ?? null);
      const needed = await buildSemanticIndexEntries(rows, fieldsBatch, scope, existing);
      assertSemanticRepairBackend(scope);
      indexed += needed.entries.length;
      obsolete.push(...needed.obsolete);
      // This writer fence lasts for one version-guarded batch. If a later one
      // fails, the page is read again: the entries that are written match then,
      // and only the missing ones are embedded.
      await runBulkChunksWithinStatementBudget(needed.entries, publication, (chunk) =>
        semanticRepairWrite(
          scope,
          {
            postgres: async (client) => {
              await postgresSemanticIndexInsertManyGuarded({
                connectorId,
                connectorInstanceId,
                entries: chunk,
                stream,
                client,
              });
            },
            sqlite: () => vectorIndex?.upsertMany(liveEntriesOnly(chunk, connectorInstanceId, stream)),
          },
          { coordination: SEMANTIC_PAGE_WRITE }
        )
      );
      await semanticRepairPhase("after-field-batch-publish", scope);
    }
    // A full page can end between two records of one version, so only the
    // versions below its last one are done.
    const last = rows.length === PAGE ? rows.at(-1) : undefined;
    const version = last ? Math.max(run.pass.version, Number(last.version) - 1) : through;
    await finishSemanticPage(scope, version, obsolete);
    await semanticRepairPhase("after-page-publish", scope);
    scanned += rows.filter((row) => !row.deleted).length;
    currentProgressJob = updateBackfillJob(currentProgressJob, {
      indexedVectors: indexed,
      recordsScanned: scanned,
      recordsTotal,
    });
    if (!last) {
      return indexed;
    }
    after = { recordKey: String(last.record_key), version: Number(last.version) };
  }
}

/**
 * Remove the page's entries that must go, and then say in the same transaction
 * that every record up to `version` is done. Its new entries are in already: a
 * stop between the two only means that this page is read once more.
 */
async function finishSemanticPage(
  scope: SemanticRunScope,
  version: number,
  obsolete: readonly SemanticObsoleteEntry[]
): Promise<void> {
  const { connectorInstanceId, run, stream } = scope;
  if (version === run.pass.version && obsolete.length === 0) return;
  const pass = { ...run.pass, version };
  await semanticRepairWrite(
    scope,
    {
      postgres: async (client) => {
        await postgresSemanticDeleteCandidatesWithClient(client, connectorInstanceId, stream, obsolete);
        await saveSemanticPassWithClient(client, scope, run.identity, pass);
      },
      sqlite: () => {
        for (const entry of obsolete) {
          const current = dbGetOne<{ version: number }>(referenceQueries.recordsIngestGetCurrentRecordState, [
            connectorInstanceId,
            stream,
            entry.record_key,
          ]);
          if (current?.version === entry.version) deleteSqliteSemanticEntry(scope, entry);
        }
        saveSemanticPassSync(scope, run.identity, pass);
      },
    },
    // A position holds for the fields it names, also when a manifest with other
    // fields is published meanwhile, so to save it needs no lock on publications.
    { coordination: SEMANTIC_PAGE_WRITE, whileManifestHeld: obsolete.length > 0 }
  );
  run.pass = pass;
}

function deleteBackfillProgress({
  connectorId,
  connectorInstanceId = null,
  stream,
}: {
  connectorId: string;
  connectorInstanceId?: string | null;
  stream: string;
}): void {
  if (!connectorInstanceId) {
    exec(referenceQueries.searchSemanticProgressDeleteByStream, [connectorId, stream]);
    return;
  }
  execDynamicSqlAcknowledged(
    "DELETE FROM semantic_search_backfill_progress WHERE connector_instance_id = ? AND stream = ?",
    [connectorInstanceId, stream]
  );
}

// Discover the complete instance set before taking any writer fence. A stream
// can be current, removed from the manifest, or represented only by an
// interrupted backfill row; all three need the same per-instance critical
// section. The caller then holds one fence per instance, never two at once.
async function resolveSemanticBackfillConnectorInstanceIds({
  connectorId,
  manifest,
}: {
  connectorId: string;
  manifest: SemanticBackfillManifest;
}): Promise<string[]> {
  const pinned = manifest.storage_binding?.connector_instance_id || manifest.connector_instance_id;
  if (pinned) return [pinned];
  const usePostgres = isPostgresStorageBackend();
  const streams = new Set(
    manifest.streams.map((stream) => stream?.name).filter((stream) => typeof stream === "string" && stream.length > 0)
  );
  if (usePostgres) {
    for (const stream of await postgresListSemanticStreamsForConnector({
      connectorId,
    })) {
      streams.add(stream);
    }
  } else {
    for (const row of allowUnboundedReadAcknowledged(referenceQueries.searchSemanticMetaListStreamsForConnector, [
      connectorId,
    ]) as SemanticDbRow[]) {
      streams.add(row.stream);
    }
    for (const row of allowUnboundedReadAcknowledged(referenceQueries.searchSemanticProgressListStreamsForConnector, [
      connectorId,
    ]) as SemanticDbRow[]) {
      streams.add(row.stream);
    }
  }

  const connectorInstanceIds = new Set<string>();
  await runSequential(streams, async (stream) => {
    const ids = usePostgres
      ? await postgresListSemanticConnectorInstanceIds({ connectorId, stream })
      : listSemanticConnectorInstanceIds({ connectorId, stream });
    for (const connectorInstanceId of ids) {
      connectorInstanceIds.add(connectorInstanceId);
    }
  });
  return [...connectorInstanceIds].sort();
}

interface SemanticBackfillIdentity {
  dimensions: number;
  distanceMetric: SemanticDistanceMetric;
  fieldsFingerprint: string;
  modelId: string;
}

async function assertSemanticBackfillManifestCurrent(
  connectorId: string,
  manifest: SemanticBackfillManifest
): Promise<void> {
  if (isPostgresStorageBackend()) {
    await withPostgresBulkTransaction((client) =>
      assertConnectorManifestStreamSubsetWithClient(client, connectorId, manifest)
    );
    return;
  }
  assertConnectorManifestStreamSubsetSync(connectorId, manifest);
}

const MANIFEST_CHECK_INTERVAL_MS = 5000;

/**
 * Page turns that end a pass whose manifest was replaced. Its writes and its end
 * check the same manifest, but a pass that only reads would go on for hours beside
 * the pass for the new manifest, and count for nothing.
 */
function pagesWhileManifestCurrent(
  pages: PageTurns,
  connectorId: string,
  manifest: SemanticBackfillManifest
): PageTurns {
  let nextCheckAt = 0;
  return {
    pause: pages.pause,
    next: async () => {
      await pages.next();
      if (performance.now() < nextCheckAt) {
        return;
      }
      await assertConnectorManifestStreamSubsetNow(connectorId, manifest);
      nextCheckAt = performance.now() + MANIFEST_CHECK_INTERVAL_MS;
    },
  };
}

interface SemanticBackfillContext {
  frozenBackend: SemanticEmbeddingBackend;
  connectorId: string;
  currentIdentity: SemanticBackfillIdentity;
  generation: number;
  currentModel: string;
  index: SemanticIndex | null;
  log: (message: string) => void;
  manifest: SemanticBackfillManifest;
  pages: PageTurns;
  physicalVecInventory: Vec0PhysicalInventory | null;
  signal: AbortSignal | null;
  usePostgres: boolean;
  vectorIndex: SemanticIndex | null;
}

const SEMANTIC_REPAIR_PAGE = 500;
let semanticRepairPageSize = SEMANTIC_REPAIR_PAGE;

/** Record and field pairs of one page, and entries of one removal page. A small size lets a few records fill pages. */
export function __setSemanticRepairPageSizeForTest(size: number | null): void {
  semanticRepairPageSize = size ?? SEMANTIC_REPAIR_PAGE;
}

type SemanticRepairScope = {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  declaredFields: readonly string[];
  usePostgres: boolean;
  vectorIndex: SemanticIndex | null;
  frozenBackend: SemanticEmbeddingBackend;
  frozenBackendIdentity: string;
  /** Storage generation of the backfill that owns this scope; every write re-checks it. */
  generation: number;
  manifest: SemanticBackfillManifest;
  /** Removed streams have no declared fields; their actual index rows are still paged safely. */
  includesAllStreamScopes?: boolean;
  /** Every page of reads or writes starts with `pages.next()`. */
  pages: PageTurns;
  /** One per connector-instance repair, never a durable vec0 catalog. */
  physicalVecInventory?: Vec0PhysicalInventory | null;
  /** Set while a pass with a saved position goes on: each of its writes checks that the position still stands. */
  run?: SemanticRun;
  signal?: AbortSignal | null;
};

interface SemanticRun {
  readonly identity: SemanticBackfillIdentity;
  /** What the saved rows hold since the last write of this pass. */
  pass: SemanticPass;
}

type SemanticRunScope = SemanticRepairScope & { readonly run: SemanticRun };

const SEMANTIC_PAGE_WRITE: WriteOptions = { background: true, phase: "semantic-backfill" };

type Vec0PhysicalInventory = {
  captured: boolean;
  tableCreated: boolean;
  table: string;
};

type SemanticVecInventoryFaultPhase = "before-insert" | "before-drop";
let semanticVecInventoryFaultHook: ((phase: SemanticVecInventoryFaultPhase) => void) | null = null;

/** Deterministic fault injection for the vec0 TEMP inventory lifecycle tests. */
export function __setSemanticVecInventoryFaultHookForTest(hook: typeof semanticVecInventoryFaultHook): void {
  semanticVecInventoryFaultHook = hook;
}

type SemanticRepairPhase =
  | "before-progress-upsert"
  | "after-field-batch-publish"
  | "after-page-publish"
  | "before-prune-page"
  | "before-orphan-prune"
  | "before-backfill-index-init"
  | "before-record-index-init"
  | "after-verification"
  | "after-physical-verification-page";
let semanticRepairPhaseHook:
  | ((phase: SemanticRepairPhase, scope: { connectorInstanceId: string; stream: string }) => Promise<void> | void)
  | null = null;

/** Deterministic barriers around real page transactions; never replaces storage. */
export function __setSemanticRepairPhaseHookForTest(hook: typeof semanticRepairPhaseHook): void {
  semanticRepairPhaseHook = hook;
}

async function semanticRepairPhase(
  phase: SemanticRepairPhase,
  scope: Pick<SemanticRepairScope, "connectorInstanceId" | "stream">
): Promise<void> {
  await semanticRepairPhaseHook?.(phase, {
    connectorInstanceId: scope.connectorInstanceId,
    stream: scope.stream,
  });
}

export class SemanticBackfillIncompleteError extends Error {
  override name = "SemanticBackfillIncompleteError";
}

function assertSemanticBackfillNotAborted(scope: { signal?: AbortSignal | null }): void {
  if (scope.signal?.aborted) {
    throw new SemanticBackfillIncompleteError("semantic backfill interrupted; verification incomplete, dirty retained");
  }
}

function assertSemanticRepairBackend(
  scope: Pick<SemanticRepairScope, "frozenBackend" | "frozenBackendIdentity"> & {
    /** Set by backfill scopes. Record-level callers re-check the generation before their own write. */
    generation?: number;
    signal?: AbortSignal | null;
  }
): void {
  if (scope.generation !== undefined) assertCurrentStorageGeneration(scope.generation);
  assertSemanticBackfillNotAborted(scope);
  if (backend !== scope.frozenBackend || backendStorageIdentity(scope.frozenBackend) !== scope.frozenBackendIdentity) {
    throw new Error("semantic backend changed during derived repair");
  }
}

function savedSemanticRowsSync(scope: SemanticRepairScope): SemanticSavedRows {
  const key = [scope.connectorInstanceId, scope.stream];
  return {
    meta: getOne(referenceQueries.searchSemanticMetaGetByStream, key),
    progress: getOne(referenceQueries.searchSemanticProgressGetByStream, key),
  };
}

async function savedSemanticRows(
  scope: SemanticRepairScope,
  client?: PostgresTransactionClient
): Promise<SemanticSavedRows> {
  if (!scope.usePostgres) return savedSemanticRowsSync(scope);
  return {
    meta: await postgresGetSemanticMeta(scope, client),
    progress: await postgresGetSemanticProgress(scope, client),
  };
}

/** Where this server keeps the entries. A position says nothing about another place. */
function semanticStorageKind(scope: SemanticRepairScope): string {
  return scope.usePostgres ? "postgres" : (scope.vectorIndex?.kind ?? "none");
}

/** The columns that say where a pass stands. Without a `checkedRevision` it begins: see the upsert. */
function semanticPassRow(
  scope: SemanticRepairScope,
  identity: SemanticBackfillIdentity,
  pass: Omit<SemanticPass, "checkedRevision"> & { checkedRevision: number | null }
) {
  return {
    ...identity,
    connectorId: scope.connectorId,
    connectorInstanceId: scope.connectorInstanceId,
    cursorKey: pass.cursorKey,
    position: {
      fullCheckRevision: pass.checkedRevision,
      indexedIdentity: semanticIdentityKey(identity, semanticStorageKind(scope)),
      indexedThroughVersion: pass.version,
    },
    stream: scope.stream,
  };
}

async function saveSemanticPassWithClient(
  client: PostgresTransactionClient,
  scope: SemanticRepairScope,
  identity: SemanticBackfillIdentity,
  pass: SemanticPass
): Promise<void> {
  const row = semanticPassRow(scope, identity, pass);
  if (pass.full) {
    await postgresUpsertSemanticProgress(client, row);
    return;
  }
  await postgresUpsertSemanticMetaWithClient(client, {
    ...row,
    position: { ...row.position, fullCheckRevision: pass.checkedRevision },
  });
}

function upsertSqliteSemanticProgress(row: ReturnType<typeof semanticPassRow>): void {
  exec(referenceQueries.searchSemanticProgressUpsert, [
    row.connectorInstanceId,
    row.connectorId,
    row.stream,
    row.fieldsFingerprint,
    row.modelId,
    row.dimensions,
    row.distanceMetric,
    nowIso(),
    row.position.indexedIdentity,
    row.position.indexedThroughVersion,
    row.cursorKey,
    row.position.fullCheckRevision,
    row.connectorInstanceId,
    row.stream,
  ]);
}

function saveSemanticPassSync(scope: SemanticRepairScope, identity: SemanticBackfillIdentity, pass: SemanticPass): void {
  const row = semanticPassRow(scope, identity, pass);
  if (pass.full) {
    upsertSqliteSemanticProgress(row);
    return;
  }
  exec(referenceQueries.searchSemanticMetaUpsert, [
    row.connectorInstanceId,
    row.connectorId,
    row.stream,
    row.fieldsFingerprint,
    row.modelId,
    row.dimensions,
    row.distanceMetric,
    nowIso(),
    row.position.indexedIdentity,
    row.position.indexedThroughVersion,
    row.position.fullCheckRevision,
  ]);
}

/**
 * One bounded write of a repair, behind the connection's writer fence. It only
 * happens while the storage, the backend and the manifest are still those of the
 * repair and, for a pass with a position, while the saved rows still hold it.
 *
 * `whileManifestHeld: false` leaves out the lock that a manifest publication
 * holds, for a write that stays right when another manifest is published.
 */
async function semanticRepairWrite(
  scope: SemanticRepairScope,
  write: { postgres: (client: PostgresTransactionClient) => Promise<void>; sqlite: () => void },
  { coordination = { purpose: "other" }, whileManifestHeld = true }: { coordination?: WriteOptions; whileManifestHeld?: boolean } = {}
): Promise<void> {
  const assertPassStands = (rows: SemanticSavedRows) => {
    const { run } = scope;
    if (run && !isStillSaved(run.pass, rows, run.identity, semanticStorageKind(scope))) {
      throw new SemanticBackfillIncompleteError("semantic index pass was superseded; dirty retained");
    }
  };
  await withConnectorInstanceWrite(
    scope.connectorInstanceId,
    async () => {
      if (scope.usePostgres) {
        await withPostgresBulkTransaction(
          async (client) => {
            if (scope.includesAllStreamScopes) {
              await assertConnectorManifestStreamAbsentWithClient(client, scope.connectorId, scope.stream);
            } else if (whileManifestHeld) {
              await assertConnectorManifestStreamSubsetWithClient(client, scope.connectorId, scope.manifest);
            }
            assertSemanticRepairBackend(scope);
            if (scope.run) assertPassStands(await savedSemanticRows(scope, client));
            await write.postgres(client);
            assertSemanticRepairBackend(scope);
          },
          { lockConnectorInstanceId: scope.connectorInstanceId }
        );
        return;
      }
      transaction(() => {
        if (scope.includesAllStreamScopes) {
          assertConnectorManifestStreamAbsentSync(scope.connectorId, scope.stream);
        } else {
          assertConnectorManifestStreamSubsetSync(scope.connectorId, scope.manifest);
        }
        assertSemanticRepairBackend(scope);
        if (scope.run) assertPassStands(savedSemanticRowsSync(scope));
        write.sqlite();
        assertSemanticRepairBackend(scope);
      });
    },
    undefined,
    coordination
  );
}

/**
 * Begin a full pass at the first record. It answers the full check that is asked
 * for at this moment; one asked for later is still owed when this pass has ended.
 */
async function beginSemanticPass(
  scope: SemanticRepairScope,
  identity: SemanticBackfillIdentity
): Promise<SemanticRunScope> {
  await semanticRepairPhase("before-progress-upsert", scope);
  const begin = { checkedRevision: null, cursorKey: null, full: true, version: 0 };
  const row = semanticPassRow(scope, identity, begin);
  let begun: SemanticSavedRows | null = null;
  await semanticRepairWrite(
    scope,
    {
      postgres: async (client) => {
        await postgresUpsertSemanticProgress(client, row);
        begun = await savedSemanticRows(scope, client);
      },
      sqlite: () => {
        upsertSqliteSemanticProgress(row);
        begun = savedSemanticRowsSync(scope);
      },
    },
    { whileManifestHeld: false }
  );
  const checkedRevision = Number((begun as SemanticSavedRows | null)?.progress?.full_check_revision ?? -1);
  return { ...scope, run: { identity, pass: { ...begin, checkedRevision } } };
}

/**
 * What a cleanup saves with each removal: a stream that must have no entries
 * keeps no position to go on from. The row says "a full pass did not end", so
 * when the cleanup stops partway and the earlier description returns, the next
 * pass reads all records. The end of the cleanup deletes it.
 */
function unfinishedCleanupRow(scope: SemanticRepairScope): ReturnType<typeof semanticPassRow> {
  const identity = {
    dimensions: scope.frozenBackend.dimensions(),
    distanceMetric: scope.frozenBackend.distanceMetric(),
    fieldsFingerprint: fingerprintSearchFields(scope.declaredFields),
    modelId: scope.frozenBackendIdentity,
  };
  return semanticPassRow(scope, identity, { checkedRevision: -1, cursorKey: null, full: true, version: 0 });
}

/** End a full pass: its position moves to the finished mark, in one step. */
async function finishSemanticPass(scope: SemanticRunScope): Promise<void> {
  const { connectorId, connectorInstanceId, run, stream } = scope;
  const pass = { ...run.pass, cursorKey: null, full: false };
  await semanticRepairWrite(scope, {
    postgres: async (client) => {
      await postgresDeleteSemanticProgress(client, { connectorInstanceId, stream });
      await saveSemanticPassWithClient(client, scope, run.identity, pass);
    },
    sqlite: () => {
      deleteBackfillProgress({ connectorId, connectorInstanceId, stream });
      saveSemanticPassSync(scope, run.identity, pass);
    },
  });
  run.pass = pass;
}

function expectedSemanticCandidateIdentity(
  scope: SemanticRepairScope,
  candidate: SemanticIndexCandidate
): string | null {
  if (candidate.version === null || candidate.deleted) return null;
  try {
    const [stream, field] = JSON.parse(candidate.scope_key) as [string, string];
    if (stream !== scope.stream) return null;
    const data = typeof candidate.record_json === "string" ? JSON.parse(candidate.record_json) : candidate.record_json;
    if (!fieldMayKeepEntry(data, field, scope.declaredFields)) return null;
    const text = normalizeSemanticEmbeddingInput(data?.[field]);
    return text ? semanticInputIdentity(scope.frozenBackendIdentity, text) : null;
  } catch {
    return null;
  }
}

/**
 * An entry that must go: no record or text stands behind it, or it is an older
 * field's sidecar without its vector, which no rebuild would write again.
 */
function isObsoleteSemanticCandidate(scope: SemanticRepairScope, candidate: SemanticIndexCandidate): boolean {
  if (candidate.sidecar_exists === 0 || expectedSemanticCandidateIdentity(scope, candidate) === null) return true;
  const field = decodeCanonicalSemanticScopeKey(candidate.scope_key)?.[1];
  return !(candidate.vector_exists || (field !== undefined && scope.declaredFields.includes(field)));
}

/** Without a declared field every entry goes, whatever its record holds, so the records are not read. */
function semanticCandidatesNeedRecords(scope: SemanticRepairScope): boolean {
  return scope.declaredFields.length > 0;
}

type SemanticEntryKey = Pick<SemanticIndexCandidate, "record_key" | "scope_key">;

function sqliteSemanticCandidatesPage(
  scope: SemanticRepairScope,
  after: SemanticEntryKey | null
): SemanticIndexCandidate[] {
  const vec = scope.vectorIndex?.kind === "sqlite-vec";
  const table = vec ? "semantic_search_rowid" : "semantic_search_blob";
  const lower = scopeKeyPrefixForStream(scope.stream);
  const upper = `${lower.slice(0, -1)}-`;
  // The ordinary sidecar/blob table has an `(instance, scope, record)`
  // primary key. Keep its seek/order/limit here. Physical vec0 membership is
  // inventoried once into a private TEMP table below; unioning it here made
  // every 500-row page materialize and sort the entire virtual table.
  const cursor = after ? "AND (sidecar.scope_key, sidecar.record_key) > (?, ?)" : "";
  return Array.from(
    iterateDynamicSqlAcknowledged(
      `SELECT sidecar.scope_key, sidecar.record_key, sidecar.input_identity,
              sidecar.rowid AS index_version, sidecar.rowid AS candidate_cursor_rowid,
              0 AS candidate_source_rank, 1 AS sidecar_exists,
              r.record_json, r.version, r.deleted,
              ${
                vec
                  ? `EXISTS (SELECT 1 FROM semantic_search_vec AS vector
                      WHERE vector.rowid = sidecar.rowid
                        AND vector.connector_instance_id = sidecar.connector_instance_id
                        AND vector.scope_key = sidecar.scope_key
                        AND vector.record_key = sidecar.record_key)`
                  : "1"
              } AS vector_exists
       FROM ${table} AS sidecar
       LEFT JOIN records AS r
         ON ? AND r.connector_instance_id = ? AND r.stream = ? AND r.record_key = sidecar.record_key
       WHERE sidecar.connector_instance_id = ? AND sidecar.scope_key >= ? AND sidecar.scope_key < ?
         ${cursor}
       ORDER BY sidecar.scope_key, sidecar.record_key LIMIT ?`,
      [
        semanticCandidatesNeedRecords(scope) ? 1 : 0,
        scope.connectorInstanceId,
        scope.stream,
        scope.connectorInstanceId,
        lower,
        upper,
        ...(after ? [after.scope_key, after.record_key] : []),
        semanticRepairPageSize,
      ]
    )
  ) as unknown as SemanticIndexCandidate[];
}

async function semanticCandidatesPage(
  scope: SemanticRepairScope,
  after: SemanticEntryKey | null,
  client?: PostgresTransactionClient
): Promise<SemanticIndexCandidate[]> {
  return scope.usePostgres
    ? postgresSemanticIndexCandidatesPage({
        connectorInstanceId: scope.connectorInstanceId,
        stream: scope.stream,
        after,
        limit: semanticRepairPageSize,
        withRecords: semanticCandidatesNeedRecords(scope),
        ...(client ? { client } : {}),
      })
    : sqliteSemanticCandidatesPage(scope, after);
}

export interface SemanticScopeKeyRow {
  connector_instance_id: string;
  scope_key: string;
}

/** The scope keys that have an entry, per connection. Loose index scan: one probe per key, not one read per entry. */
export async function listSemanticScopeKeys(
  connectorInstanceIds: readonly string[]
): Promise<readonly SemanticScopeKeyRow[]> {
  const ids = [...new Set(connectorInstanceIds)];
  if (ids.length === 0) return [];
  if (isPostgresStorageBackend()) {
    const { rows } = await postgresQuery<SemanticScopeKeyRow>(
      `WITH RECURSIVE scopes(connector_instance_id, scope_key) AS (
         SELECT id, (SELECT min(scope_key COLLATE "C") FROM semantic_search_blob WHERE connector_instance_id = id)
         FROM unnest($1::text[]) AS ids(id)
         UNION ALL
         SELECT prior.connector_instance_id,
                (SELECT min(entry.scope_key COLLATE "C") FROM semantic_search_blob entry
                  WHERE entry.connector_instance_id = prior.connector_instance_id
                    AND entry.scope_key COLLATE "C" > prior.scope_key)
         FROM scopes prior WHERE prior.scope_key IS NOT NULL
       ) SELECT connector_instance_id, scope_key FROM scopes WHERE scope_key IS NOT NULL`,
      [ids]
    );
    return rows;
  }
  const kind = sqliteIndexKindForTests ?? getDb().vectorIndexKind;
  const table = kind === "sqlite-vec" ? "semantic_search_rowid" : "semantic_search_blob";
  return getDb()
    .prepare(
      `WITH RECURSIVE scopes(connector_instance_id, scope_key) AS (
         SELECT value, (SELECT min(scope_key) FROM ${table} WHERE connector_instance_id = value) FROM json_each(?)
         UNION ALL
         SELECT connector_instance_id,
                (SELECT min(entry.scope_key) FROM ${table} AS entry
                  WHERE entry.connector_instance_id = scopes.connector_instance_id
                    AND entry.scope_key > scopes.scope_key)
         FROM scopes WHERE scope_key IS NOT NULL
       ) SELECT connector_instance_id, scope_key FROM scopes WHERE scope_key IS NOT NULL`
    )
    .all(JSON.stringify(ids)) as SemanticScopeKeyRow[];
}

const lastKnownScopeKeys = createLastKnownList<SemanticScopeKeyRow>({
  // Of the eight interactive connections (POSTGRES_INTERACTIVE_POOL_MAX).
  maxReads: 3,
  patienceMs: 1000,
  read: (connectorInstanceId) => listSemanticScopeKeys([connectorInstanceId]),
});

/**
 * The scope keys for a search and for the answers that name searchable fields.
 *
 * PostgreSQL steps over every entry that was removed and not yet vacuumed, so
 * this list can take minutes while a rebuild removes many. The last known list
 * then decides: a removed field in it finds nothing, and the grant still limits
 * what is searched. A rebuild itself reads `listSemanticScopeKeys`.
 */
export function listSearchableScopeKeys(
  connectorInstanceIds: readonly string[]
): Promise<readonly SemanticScopeKeyRow[]> {
  return isPostgresStorageBackend() ? lastKnownScopeKeys(connectorInstanceIds) : listSemanticScopeKeys(connectorInstanceIds);
}

/** Fields of one stream that have an entry in one of these connections. */
function semanticFieldsWithEntries(
  scopeKeys: readonly SemanticScopeKeyRow[],
  connectorInstanceIds: readonly string[],
  stream: string
): Set<string> {
  const fields = new Set<string>();
  for (const row of scopeKeys) {
    const decoded = decodeCanonicalSemanticScopeKey(row.scope_key);
    if (decoded?.[0] === stream && connectorInstanceIds.includes(row.connector_instance_id)) fields.add(decoded[1]);
  }
  return fields;
}

export function declaresSemanticFields(stream: object | null | undefined): boolean {
  const declared = (stream as Partial<SemanticManifestStream> | null | undefined)?.query?.search?.semantic_fields;
  return Array.isArray(declared) && declared.length > 0;
}

/**
 * The stream with, in `query.search.semantic_fields`, the fields that a search
 * by meaning covers in these connections. The search plan and every answer
 * that names such fields read this one list; the grant then limits it.
 *
 * It holds the declared fields and the older ones that still have an entry.
 * The index makes a first entry only for a field that is declared at that
 * moment, so an entry proves that its field was declared: keep that true. A
 * field that was never declared is never in the list.
 */
export function withSearchableSemanticFields<S extends object>(
  stream: S,
  scopeKeys: readonly SemanticScopeKeyRow[],
  connectorInstanceIds: readonly string[]
): S {
  if (!declaresSemanticFields(stream)) return stream;
  const { name, query, schema } = stream as S & SemanticManifestStream;
  const declared = query?.search?.semantic_fields ?? [];
  const withEntries = semanticFieldsWithEntries(scopeKeys, connectorInstanceIds, name);
  const older = Object.keys(schema?.properties ?? {}).filter((f) => withEntries.has(f) && !declared.includes(f));
  if (older.length === 0) return stream;
  return { ...stream, query: { ...query, search: { ...query?.search, semantic_fields: [...declared, ...older] } } };
}

/** Fields of this stream that have entries but are not declared. */
async function olderSemanticFields(scope: SemanticRepairScope): Promise<string[]> {
  const ids = [scope.connectorInstanceId];
  const fields = semanticFieldsWithEntries(await listSemanticScopeKeys(ids), ids, scope.stream);
  return [...fields].filter((field) => !scope.declaredFields.includes(field));
}

function semanticCandidateObservationKey(candidate: SemanticIndexCandidate): string {
  return JSON.stringify([
    candidate.scope_key,
    candidate.record_key,
    candidate.candidate_source_rank ?? 0,
    candidate.candidate_cursor_rowid ?? candidate.index_version,
  ]);
}

function createVec0PhysicalInventory(): Vec0PhysicalInventory {
  return {
    captured: false,
    tableCreated: false,
    table: `semantic_repair_vec_inventory_${randomBytes(8).toString("hex")}`,
  };
}

/**
 * Capture vec0 membership once, before any repair mutation. sqlite-vec 0.1.9
 * only documents rowid equality as a point access, not an ordered rowid range;
 * the private TEMP table therefore prevents a repeated virtual-table full scan
 * per repair page. It contains metadata only (never embeddings or records),
 * uses the connection's existing `temp_store = MEMORY` configuration, and is
 * dropped in the enclosing backfill's finally block.
 */
function captureVec0PhysicalInventory(scope: SemanticRepairScope): Vec0PhysicalInventory | null {
  const inventory = scope.physicalVecInventory;
  if (scope.vectorIndex?.kind !== "sqlite-vec" || !inventory) return null;
  if (inventory.captured) return inventory;
  execDynamicSqlAcknowledged(
    `CREATE TEMP TABLE ${inventory.table} (
       ordinal INTEGER PRIMARY KEY,
       physical_rowid INTEGER NOT NULL,
       connector_instance_id TEXT NOT NULL,
       connector_id TEXT NOT NULL,
       scope_key TEXT NOT NULL,
       record_key TEXT NOT NULL
     )`,
    []
  );
  inventory.tableCreated = true;
  // vec0 may residual-filter the partition predicate. That is still one
  // physical source scan for this connector-instance pass, not one scan per
  // stream or repair page; the temp ordinal is the only paging cursor.
  semanticVecInventoryFaultHook?.("before-insert");
  execDynamicSqlAcknowledged(
    `INSERT INTO ${inventory.table}(physical_rowid, connector_instance_id, connector_id, scope_key, record_key)
     SELECT rowid, connector_instance_id, connector_id, scope_key, record_key
     FROM semantic_search_vec WHERE connector_instance_id = ?`,
    [scope.connectorInstanceId]
  );
  inventory.captured = true;
  return inventory;
}

function dropVec0PhysicalInventory(inventory: Vec0PhysicalInventory | null): void {
  if (!inventory?.tableCreated) return;
  try {
    semanticVecInventoryFaultHook?.("before-drop");
    execDynamicSqlAcknowledged(`DROP TABLE IF EXISTS ${inventory.table}`, []);
  } catch (error) {
    // A transient cleanup failure must not strand a TEMP table on the
    // long-lived connection. Retry once, then preserve the original error.
    try {
      execDynamicSqlAcknowledged(`DROP TABLE IF EXISTS ${inventory.table}`, []);
    } catch {
      // Keep the first cleanup failure as the observable cause.
    }
    throw error;
  } finally {
    inventory.captured = false;
    inventory.tableCreated = false;
  }
}

type PhysicalVecInventoryRow = {
  connector_id: string;
  connector_instance_id: string;
  inventory_ordinal: number;
  physical_rowid: number;
  record_key: string;
  scope_key: string;
};

function physicalVecInventoryPage(scope: SemanticRepairScope, afterOrdinal: number): PhysicalVecInventoryRow[] {
  const inventory = captureVec0PhysicalInventory(scope);
  if (!inventory) return [];
  return getDb()
    .prepare(
      `SELECT ordinal AS inventory_ordinal, physical_rowid, connector_instance_id, connector_id, scope_key, record_key
       FROM ${inventory.table} WHERE ordinal > ? ORDER BY ordinal LIMIT ?`
    )
    .all(afterOrdinal, semanticRepairPageSize) as PhysicalVecInventoryRow[];
}

/**
 * Derived rows are trustworthy only when their scope has the one encoder this
 * module writes.  A parseable alternate spelling is not equivalent: it is
 * outside every canonical prefix interval, so treating it as healthy would
 * let an incomplete repair clear the dirty generation.
 */
function decodeCanonicalSemanticScopeKey(scopeKey: string): readonly [string, string] | null {
  try {
    const decoded: unknown = JSON.parse(scopeKey);
    if (
      Array.isArray(decoded) &&
      decoded.length === 2 &&
      typeof decoded[0] === "string" &&
      typeof decoded[1] === "string" &&
      JSON.stringify(decoded) === scopeKey
    ) {
      return [decoded[0], decoded[1]];
    }
    return null;
  } catch {
    return null;
  }
}

function isCanonicalSemanticScopeKey(scopeKey: string): boolean {
  return decodeCanonicalSemanticScopeKey(scopeKey) !== null;
}

/**
 * Read-only check of one instance's distinct sidecar/blob scope keys.
 * Source history has only ever emitted encodeScopeKey's JSON.stringify form;
 * therefore an unrecognised legacy/corrupt spelling is retained and makes
 * every affected derived-health proof fail closed rather than disappearing
 * outside the canonical stream range.  The rowid sidecar is authoritative
 * for vec0 ownership; physical vec0 membership has its separate inventory
 * contract in sqliteSemanticCandidatesPage.
 */
async function hasUntrustedSemanticScopeKey(scope: SemanticRepairScope): Promise<boolean> {
  assertSemanticBackfillNotAborted(scope);
  const rows = await listSemanticScopeKeys([scope.connectorInstanceId]);
  return rows.some((row) => !isCanonicalSemanticScopeKey(row.scope_key));
}

function currentPhysicalVecCandidate(
  scope: SemanticRepairScope,
  observed: PhysicalVecInventoryRow
): SemanticIndexCandidate | null {
  const vector = getDb()
    .prepare(
      `SELECT rowid, connector_instance_id, connector_id, scope_key, record_key
       FROM semantic_search_vec WHERE rowid = ?`
    )
    .get(observed.physical_rowid) as
    | {
        rowid: number;
        connector_instance_id: string;
        connector_id: string;
        scope_key: string;
        record_key: string;
      }
    | undefined;
  if (!vector) return null;
  const sidecar = getDb()
    .prepare(
      `SELECT input_identity FROM semantic_search_rowid
       WHERE rowid = ? AND connector_instance_id = ? AND connector_id = ? AND scope_key = ? AND record_key = ?`
    )
    .get(vector.rowid, vector.connector_instance_id, vector.connector_id, vector.scope_key, vector.record_key) as
    | { input_identity: string | null }
    | undefined;
  const record = getDb()
    .prepare(
      `SELECT record_json, version, deleted FROM records
       WHERE connector_instance_id = ? AND stream = ? AND record_key = ?`
    )
    .get(vector.connector_instance_id, scope.stream, vector.record_key) as
    | { record_json: unknown; version: number; deleted: boolean | number }
    | undefined;
  return {
    scope_key: vector.scope_key,
    record_key: vector.record_key,
    input_identity: sidecar?.input_identity ?? null,
    index_version: String(vector.rowid),
    candidate_cursor_rowid: vector.rowid,
    candidate_source_rank: 1,
    sidecar_exists: sidecar ? 1 : 0,
    record_json: record?.record_json ?? null,
    version: record?.version ?? null,
    deleted: record?.deleted ?? null,
    vector_exists: true,
  };
}

/** A vector whose scope key this module never writes. The inventory is captured by the removal step. */
function hasUntrustedPhysicalVecRow(scope: SemanticRepairScope): boolean {
  const inventory = scope.physicalVecInventory;
  if (!inventory?.captured) return false;
  const rows = getDb().prepare(`SELECT DISTINCT scope_key FROM ${inventory.table}`).all<{ scope_key: string }>();
  return rows.some((row) => !isCanonicalSemanticScopeKey(row.scope_key));
}

async function physicalVecInventoryIsInSync(scope: SemanticRepairScope): Promise<boolean> {
  if (scope.vectorIndex?.kind !== "sqlite-vec") return true;
  let afterOrdinal = 0;
  for (;;) {
    assertSemanticBackfillNotAborted(scope);
    await scope.pages.next();
    const page = physicalVecInventoryPage(scope, afterOrdinal);
    if (page.length === 0) return true;
    for (const observed of page) {
      const decoded = decodeCanonicalSemanticScopeKey(observed.scope_key);
      if (!decoded) return false;
      if (decoded[0] !== scope.stream) continue;
      const current = currentPhysicalVecCandidate(scope, observed);
      const currentScope = current && decodeCanonicalSemanticScopeKey(current.scope_key);
      // A rowid that became a healthy sibling is outside this stream's
      // repair authority. Its later owner will inventory it independently.
      if (currentScope && currentScope[0] !== scope.stream) continue;
      if (
        !current ||
        current.scope_key !== observed.scope_key ||
        current.record_key !== observed.record_key ||
        current.index_version !== String(observed.physical_rowid)
      )
        return false;
      const expected = expectedSemanticCandidateIdentity(scope, current);
      if (current.sidecar_exists === 0 || expected === null || current.input_identity !== expected) return false;
    }
    afterOrdinal = page.at(-1)?.inventory_ordinal ?? afterOrdinal;
    await semanticRepairPhase("after-physical-verification-page", scope);
  }
}

/**
 * Consume the one-time vec0 metadata inventory in bounded application batches.
 * The virtual-table scan is already finalized before these fenced mutations;
 * every deletion re-reads the public rowid point and its complete ownership
 * tuple, so a reused rowid can never authorize deletion of a healthy sibling.
 */
async function prunePhysicalVecInventory(scope: SemanticRepairScope): Promise<void> {
  if (scope.vectorIndex?.kind !== "sqlite-vec") return;
  let afterOrdinal = 0;
  for (;;) {
    assertSemanticBackfillNotAborted(scope);
    await scope.pages.next();
    const page = physicalVecInventoryPage(scope, afterOrdinal);
    if (page.length === 0) return;
    await semanticRepairPhase("before-prune-page", scope);
    await withConnectorInstanceWrite(scope.connectorInstanceId, async () => {
      transaction(() => {
        if (scope.includesAllStreamScopes) {
          assertConnectorManifestStreamAbsentSync(scope.connectorId, scope.stream);
        } else {
          assertConnectorManifestStreamSubsetSync(scope.connectorId, scope.manifest);
        }
        assertSemanticRepairBackend(scope);
        let removed = false;
        for (const observed of page) {
          const decoded = decodeCanonicalSemanticScopeKey(observed.scope_key);
          if (!decoded || decoded[0] !== scope.stream) continue;
          const current = currentPhysicalVecCandidate(scope, observed);
          if (
            !current ||
            semanticCandidateObservationKey(current) !==
              JSON.stringify([observed.scope_key, observed.record_key, 1, observed.physical_rowid])
          )
            continue;
          const expected = expectedSemanticCandidateIdentity(scope, current);
          // A current record whose identity changed is not an orphan. Keep
          // its old vector/sidecar and leave dirty state for the publisher
          // that owns the newer canonical generation.
          if (current.sidecar_exists !== 0 && expected !== null) continue;
          const deleted = execDynamicSqlAcknowledged(
            `DELETE FROM semantic_search_vec
             WHERE rowid = ? AND connector_instance_id = ? AND connector_id = ? AND scope_key = ? AND record_key = ?`,
            [
              observed.physical_rowid,
              scope.connectorInstanceId,
              observed.connector_id,
              observed.scope_key,
              observed.record_key,
            ]
          );
          if (deleted.changes !== 1) continue;
          removed = true;
          if (current.sidecar_exists !== 0) {
            execDynamicSqlAcknowledged(
              `DELETE FROM semantic_search_rowid
               WHERE rowid = ? AND connector_instance_id = ? AND connector_id = ? AND scope_key = ? AND record_key = ?
                 AND input_identity IS ?`,
              [
                observed.physical_rowid,
                scope.connectorInstanceId,
                observed.connector_id,
                observed.scope_key,
                observed.record_key,
                current.input_identity,
              ]
            );
          }
          const inventory = captureVec0PhysicalInventory(scope);
          if (inventory) {
            execDynamicSqlAcknowledged(`DELETE FROM ${inventory.table} WHERE ordinal = ?`, [
              observed.inventory_ordinal,
            ]);
          }
        }
        if (removed && !scope.run) upsertSqliteSemanticProgress(unfinishedCleanupRow(scope));
        assertSemanticRepairBackend(scope);
      });
    }, undefined, { purpose: "other" });
    afterOrdinal = page.at(-1)?.inventory_ordinal ?? afterOrdinal;
  }
}

/** Remove one entry that is still what was read. Without an `index_version` it was found through its record. */
function deleteSqliteSemanticEntry(
  scope: SemanticRepairScope,
  entry: SemanticObsoleteEntry & { sidecar_exists?: boolean | number }
): void {
  const vec = scope.vectorIndex?.kind === "sqlite-vec";
  const table = vec ? "semantic_search_rowid" : "semantic_search_blob";
  const key = [scope.connectorInstanceId, entry.scope_key, entry.record_key];
  const rowid =
    entry.index_version ??
    getDb()
      .prepare(`SELECT rowid FROM ${table} WHERE connector_instance_id = ? AND scope_key = ? AND record_key = ?`)
      .get<{ rowid: number }>(...key)?.rowid;
  if (rowid === undefined) return;
  if (vec) {
    const deleted = execDynamicSqlAcknowledged(
      "DELETE FROM semantic_search_vec WHERE rowid = ? AND connector_instance_id = ? AND scope_key = ? AND record_key = ?",
      [Number(rowid), ...key]
    );
    if (deleted.changes === 1 && scope.physicalVecInventory?.captured) {
      execDynamicSqlAcknowledged(`DELETE FROM ${scope.physicalVecInventory.table} WHERE physical_rowid = ?`, [
        Number(rowid),
      ]);
    }
  }
  if (entry.sidecar_exists !== 0) {
    execDynamicSqlAcknowledged(
      `DELETE FROM ${table} WHERE connector_instance_id = ? AND scope_key = ? AND record_key = ?
        AND rowid = ? AND input_identity IS ?`,
      [...key, Number(rowid), entry.input_identity]
    );
  }
}

/** The place of the removal step in the entries, as the progress row holds it. */
function encodeSemanticEntryKey(key: SemanticEntryKey): string {
  return JSON.stringify([key.scope_key, key.record_key]);
}

function decodeSemanticEntryKey(cursorKey: string | null): SemanticEntryKey | null {
  if (cursorKey === null) return null;
  const [scope_key, record_key] = JSON.parse(cursorKey) as [string, string];
  return { record_key, scope_key };
}

/**
 * Actual-index keyset traversal, independent of canonical keys (including an
 * empty canonical stream and trailing orphans). No lock spans pages.
 * Re-read after the instance/manifest publication locks: a queued resurrection
 * or replacement is observed before deletion. Identity + tuple/rowid compare
 * also prevents deleting a candidate replaced while waiting for the fence.
 *
 * A pass with a position goes on after the last entry it looked at, and saves
 * that place with each page. An entry behind it can only become obsolete by a
 * change of its record, which has a higher version than the position. A cleanup
 * without a position ends every saved one (unfinishedCleanupRow).
 */
async function pruneSemanticIndexCandidates(scope: SemanticRepairScope): Promise<void> {
  const { connectorInstanceId, run, stream } = scope;
  let after: SemanticEntryKey | null = decodeSemanticEntryKey(run?.pass.cursorKey ?? null);
  for (;;) {
    assertSemanticBackfillNotAborted(scope);
    await scope.pages.next();
    const from: SemanticEntryKey | null = after;
    const page = await semanticCandidatesPage(scope, from);
    if (page.length === 0) return;
    // Physical vec0 duplicates are distinct candidates even when corrupt
    // membership gives them the same logical scope/record tuple. Their
    // source/rowid cursor is part of observation identity so every physical
    // row must still match during the fenced re-read before deletion.
    const observed = new Map(
      page.filter((c) => isObsoleteSemanticCandidate(scope, c)).map((c) => [semanticCandidateObservationKey(c), c])
    );
    await semanticRepairPhase("before-prune-page", scope);
    after = page.at(-1) as SemanticIndexCandidate;
    const pass = run ? { ...run.pass, cursorKey: encodeSemanticEntryKey(after) } : null;
    // Nothing to remove and no place to save: take no lock.
    if (observed.size === 0 && !pass) continue;
    const obsolete = (current: SemanticIndexCandidate[]) =>
      current.filter((c) => {
        const old = observed.get(semanticCandidateObservationKey(c));
        return (
          old &&
          String(old.index_version) === String(c.index_version) &&
          old.input_identity === c.input_identity &&
          isObsoleteSemanticCandidate(scope, c)
        );
      });
    await semanticRepairWrite(
      scope,
      {
        postgres: async (client) => {
          if (observed.size > 0) {
            await postgresSemanticDeleteCandidatesWithClient(
              client,
              connectorInstanceId,
              stream,
              obsolete(await semanticCandidatesPage(scope, from, client)),
              semanticCandidatesNeedRecords(scope)
            );
          }
          if (run && pass) await saveSemanticPassWithClient(client, scope, run.identity, pass);
          else await postgresUpsertSemanticProgress(client, unfinishedCleanupRow(scope));
        },
        sqlite: () => {
          if (observed.size > 0) {
            for (const c of obsolete(sqliteSemanticCandidatesPage(scope, from))) deleteSqliteSemanticEntry(scope, c);
          }
          if (run && pass) saveSemanticPassSync(scope, run.identity, pass);
          else upsertSqliteSemanticProgress(unfinishedCleanupRow(scope));
        },
      },
      { whileManifestHeld: observed.size > 0 }
    );
    if (run && pass) run.pass = pass;
  }
}

/** Remove a wholly removed stream through the same paged, fenced repair path. */
async function pruneRemovedSemanticStream({
  connectorId,
  connectorInstanceId,
  manifest,
  stream,
  usePostgres,
  vectorIndex,
  frozenBackend,
  frozenBackendIdentity,
  generation,
  pages,
  physicalVecInventory,
  signal = null,
}: Omit<SemanticRepairScope, "declaredFields" | "includesAllStreamScopes">): Promise<void> {
  const scope: SemanticRepairScope = {
    connectorId,
    connectorInstanceId,
    stream,
    declaredFields: [],
    usePostgres,
    vectorIndex,
    frozenBackend,
    frozenBackendIdentity,
    generation,
    manifest,
    pages,
    physicalVecInventory: physicalVecInventory ?? null,
    includesAllStreamScopes: true,
    signal,
  };
  await semanticRepairPhase("before-orphan-prune", scope);
  await pruneSemanticIndexCandidates(scope);
  await prunePhysicalVecInventory(scope);
  await withConnectorInstanceWrite(connectorInstanceId, async () => {
    if (usePostgres) {
      await withPostgresBulkTransaction(
        async (client) => {
          await assertConnectorManifestStreamAbsentWithClient(client, connectorId, stream);
          assertCurrentStorageGeneration(generation);
          await client.query("DELETE FROM semantic_search_meta WHERE connector_instance_id = $1 AND stream = $2", [
            connectorInstanceId,
            stream,
          ]);
          await client.query(
            "DELETE FROM semantic_search_backfill_progress WHERE connector_instance_id = $1 AND stream = $2",
            [connectorInstanceId, stream]
          );
        },
        { lockConnectorInstanceId: connectorInstanceId }
      );
      return;
    }
    transaction(() => {
      assertConnectorManifestStreamAbsentSync(connectorId, stream);
      assertCurrentStorageGeneration(generation);
      execDynamicSqlAcknowledged("DELETE FROM semantic_search_meta WHERE connector_instance_id = ? AND stream = ?", [
        connectorInstanceId,
        stream,
      ]);
      deleteBackfillProgress({ connectorId, connectorInstanceId, stream });
    });
  }, undefined, { purpose: "other" });
}

/** Whether nothing is left of a stream that must have no entries. */
async function semanticStreamHasNoEntries(scope: SemanticRepairScope): Promise<boolean> {
  assertSemanticRepairBackend(scope);
  await scope.pages.next();
  return (
    (await semanticCandidatesPage(scope, null)).length === 0 &&
    !(await hasUntrustedSemanticScopeKey(scope)) &&
    (await physicalVecInventoryIsInSync(scope))
  );
}

function logSemanticPassBegin(
  scope: SemanticRepairScope,
  identity: SemanticBackfillIdentity,
  meta: StoredRow,
  log: (message: string) => void
): void {
  const was = (value: unknown) => (value === null || value === undefined ? "null" : String(value));
  const of = `for ${scope.connectorId} stream='${scope.stream}'`;
  if (was(meta?.fields_fingerprint) !== identity.fieldsFingerprint) {
    log(
      `[PDPP] Semantic index field-set change ${of} ` +
        `(was=${was(meta?.fields_fingerprint)}, now=${identity.fieldsFingerprint}) — rebuilding`
    );
  } else if (
    was(meta?.model_id) !== identity.modelId ||
    Number(meta?.dimensions) !== identity.dimensions ||
    was(meta?.distance_metric) !== identity.distanceMetric
  ) {
    log(
      `[PDPP] Semantic index backend identity changed ${of} ` +
        `(model=${was(meta?.model_id)}→${identity.modelId}, ` +
        `dims=${was(meta?.dimensions)}→${identity.dimensions}, ` +
        `metric=${was(meta?.distance_metric)}→${identity.distanceMetric}) — rebuilding`
    );
  } else {
    log(`[PDPP] Semantic index ${of} has no usable saved position or needs a full check — reading all records`);
  }
}

/** Neither records nor entries nor a saved row: there is nothing to index and nothing to say about it. */
async function semanticStreamIsUnused(scope: SemanticRepairScope, rows: SemanticSavedRows): Promise<boolean> {
  if (rows.meta || rows.progress) return false;
  const { connectorInstanceId, stream } = scope;
  const records = scope.usePostgres
    ? await postgresSemanticRecordsPage({ connectorInstanceId, stream, lastId: 0, limit: 1 })
    : getMany(referenceQueries.searchSemanticRecordsPageNonDeleted, [connectorInstanceId, stream, 0], { limit: 1 }).rows;
  return records.length === 0 && (await semanticStreamHasNoEntries(scope));
}

/**
 * Bring one stream's index up to its newest record, and say so in the finished
 * mark. semantic-index-position.ts says when a saved position may be trusted:
 *
 * - The finished mark is at the newest version: nothing is read.
 * - It is lower: only the records that changed since are read.
 * - A full pass did not end: it goes on where it was.
 * - Otherwise a full pass begins. It reads every record, but embeds only the
 *   texts whose entry is missing or has another text or model.
 */
async function updateSemanticIndexForStream(
  scope: SemanticRepairScope,
  identity: SemanticBackfillIdentity,
  log: (message: string) => void,
  progressJob: SemanticBackfillJob
): Promise<SemanticBackfillJob> {
  const { connectorId, connectorInstanceId, declaredFields, stream } = scope;
  // Ends a pass for a replaced manifest here already, before it says that it is done.
  await scope.pages.next();
  const rows = await savedSemanticRows(scope);
  if (await semanticStreamIsUnused(scope, rows)) return progressJob;
  let through = await newestSemanticRecordVersion(scope);
  const saved = resumableSemanticPass(rows, identity, semanticStorageKind(scope), through);
  if (saved && !saved.full && saved.version === through) {
    assertSemanticRepairBackend(scope);
    return progressJob;
  }
  let run: SemanticRunScope;
  if (saved) {
    run = { ...scope, run: { identity, pass: saved } };
  } else {
    logSemanticPassBegin(scope, identity, rows.meta, log);
    run = await beginSemanticPass(scope, identity);
    // Read again: a reset from now on removes the row that this pass checks.
    through = await newestSemanticRecordVersion(scope);
  }
  const afterVersion = run.run.pass.version;
  const recordsTotal = scope.usePostgres
    ? await postgresCountSemanticRecords({ afterVersion, connectorInstanceId, stream })
    : Number(
        getOne(referenceQueries.searchSemanticRecordsCountNonDeleted, [connectorInstanceId, stream, afterVersion])?.n || 0
      );
  const job = updateBackfillJob(progressJob, {
    indexedVectors: 0,
    phase: "rebuilding",
    recordsScanned: 0,
    recordsTotal,
    stream,
  });
  const { full } = run.run.pass;
  if (full) {
    log(
      `[PDPP] Semantic index rebuild starting for ${connectorId} stream='${stream}' ` +
        `(records=${recordsTotal}, fields=${declaredFields.length}, mode=${saved ? "resume" : "fresh"})`
    );
  }
  const indexed = await indexChangedSemanticRecords(run, through, recordsTotal, job);
  if (!full) return job;
  await pruneSemanticIndexCandidates(run);
  await prunePhysicalVecInventory(run);
  // The removal cannot read these entries, so it cannot say that all is right.
  if ((await hasUntrustedSemanticScopeKey(run)) || hasUntrustedPhysicalVecRow(run)) {
    throw new Error("semantic index did not converge; current dirty generation retained");
  }
  await semanticRepairPhase("after-verification", run);
  await finishSemanticPass(run);
  log(
    `[PDPP] Semantic index rebuild completed for ${connectorId} stream='${stream}' ` +
      `(records=${recordsTotal}, indexed=${indexed})`
  );
  return job;
}

async function deleteSemanticNonParticipatingStream({
  context,
  connectorInstanceIds,
  stream,
}: {
  context: SemanticBackfillContext;
  connectorInstanceIds: string[];
  stream: string;
}): Promise<void> {
  const { connectorId, usePostgres, vectorIndex } = context;
  for (const connectorInstanceId of connectorInstanceIds) {
    const scope: SemanticRepairScope = {
      connectorId,
      connectorInstanceId,
      stream,
      declaredFields: [],
      vectorIndex,
      usePostgres,
      manifest: context.manifest,
      frozenBackend: context.frozenBackend,
      frozenBackendIdentity: context.currentModel,
      generation: context.generation,
      pages: context.pages,
      physicalVecInventory: context.physicalVecInventory,
      signal: context.signal,
    };
    await pruneSemanticIndexCandidates(scope);
    await prunePhysicalVecInventory(scope);
    if (!(await semanticStreamHasNoEntries(scope)))
      throw new Error("semantic index did not converge; dirty retained");
    await withConnectorInstanceWrite(connectorInstanceId, async () => {
      if (usePostgres) {
        await withPostgresBulkTransaction(
          async (client) => {
            await assertConnectorManifestStreamSubsetWithClient(client, connectorId, context.manifest);
            assertSemanticRepairBackend(scope);
            await client.query("DELETE FROM semantic_search_meta WHERE connector_instance_id = $1 AND stream = $2", [
              connectorInstanceId,
              stream,
            ]);
            await client.query(
              "DELETE FROM semantic_search_backfill_progress WHERE connector_instance_id = $1 AND stream = $2",
              [connectorInstanceId, stream]
            );
          },
          { lockConnectorInstanceId: connectorInstanceId }
        );
      } else {
        transaction(() => {
          assertConnectorManifestStreamSubsetSync(connectorId, context.manifest);
          assertSemanticRepairBackend(scope);
          execDynamicSqlAcknowledged(
            "DELETE FROM semantic_search_meta WHERE connector_instance_id = ? AND stream = ?",
            [connectorInstanceId, stream]
          );
          deleteBackfillProgress({ connectorId, connectorInstanceId, stream });
        });
      }
    }, undefined, { purpose: "other" });
  }
}

async function backfillSemanticManifestStream({
  context,
  fencedConnectorInstanceId,
  mStream,
  progressJob,
}: {
  context: SemanticBackfillContext;
  fencedConnectorInstanceId: string;
  mStream: SemanticManifestStream;
  progressJob: SemanticBackfillJob;
}): Promise<SemanticBackfillJob> {
  const { connectorId, log } = context;
  const stream = mStream.name;
  const declaredFields = [...new Set(mStream.query?.search?.semantic_fields ?? [])];
  if (!Array.isArray(declaredFields) || declaredFields.length === 0) {
    const ids = [fencedConnectorInstanceId];
    if (ids.length > 0) {
      log(
        `[PDPP] Semantic index: stream='${stream}' connector='${connectorId}' ` +
          "checking cleanup for stream without semantic_fields"
      );
      await deleteSemanticNonParticipatingStream({
        connectorInstanceIds: ids.filter((id) => id === fencedConnectorInstanceId),
        context,
        stream,
      });
    }
    return progressJob;
  }
  const currentProgressJob = updateBackfillJob(progressJob, {
    indexedVectors: 0,
    manifestStreamsChecked: Math.min(progressJob.manifestStreamsChecked + 1, progressJob.manifestStreamsTotal),
    phase: "checking",
    recordsScanned: 0,
    recordsTotal: null,
    stream,
  });
  return await updateSemanticIndexForStream(
    {
      connectorId,
      connectorInstanceId: fencedConnectorInstanceId,
      stream,
      declaredFields,
      usePostgres: context.usePostgres,
      vectorIndex: context.vectorIndex,
      frozenBackend: context.frozenBackend,
      frozenBackendIdentity: context.currentModel,
      generation: context.generation,
      manifest: context.manifest,
      pages: context.pages,
      physicalVecInventory: context.physicalVecInventory,
      signal: context.signal,
    },
    context.currentIdentity,
    log,
    currentProgressJob
  );
}

/**
 * Drift-detect + rebuild the semantic index for every participating stream
 * of a manifest. Parallel to lexicalIndexBackfillForManifest.
 *
 * Catching up is positional, like the word index: updateSemanticIndexForStream
 * says what each stream reads, and semantic-index-position.ts when a saved
 * position holds. Row counts are not evidence.
 *
 * Streams that previously participated but no longer declare semantic_fields
 * have their stale index rows + meta dropped. Same pattern as lexical.
 *
 * Called from:
 *   - startServer (native mode)
 *   - registerConnector (polyfill mode)
 */
export async function semanticIndexBackfillForManifest({
  manifest,
  log = () => {
    // Deliberately silent when no backfill logger is supplied.
  },
  signal = null,
  orphanStreamCleanup = true,
  removedStream = null,
  generation = currentStorageGeneration(),
}: SemanticBackfillOptions = {}): Promise<void> {
  if (!(manifest?.connector_id && Array.isArray(manifest?.streams))) {
    return;
  }
  if (!backend) {
    return;
  }
  const connectorId = manifest.connector_id;
  await assertSemanticBackfillManifestCurrent(connectorId, manifest);
  const connectorInstanceIds = await resolveSemanticBackfillConnectorInstanceIds({ connectorId, manifest });
  await runSequential(connectorInstanceIds, async (connectorInstanceId) => {
    // No connector-instance writer-admission fence around the whole
    // per-instance backfill: see semanticRepairWrite for
    // where the fence now lives (one bounded page write at a time, never
    // O(the whole rebuild's scan+embed duration)). Embedding calls
    // (embedDocumentWithAdmission) are already bounded by their OWN
    // separate admission pool (activeSemanticWork), independent of the
    // ingest writer-admission gate this used to also hold hostage.
    await backfillSemanticIndexForConnectorInstance({
      fencedConnectorInstanceId: connectorInstanceId,
      generation,
      log,
      manifest,
      orphanStreamCleanup,
      removedStream,
      signal,
    });
  });
}

// The public entry point obtains one coordinator scope per id. This helper is
// deliberately private so no external caller can select an instance and skip
// that fence; all current/removed/orphan stream effects below run within it.
async function backfillSemanticIndexForConnectorInstance({
  manifest,
  log,
  signal,
  fencedConnectorInstanceId,
  generation,
  orphanStreamCleanup,
  removedStream,
}: {
  manifest: SemanticBackfillManifest;
  generation: number;
  orphanStreamCleanup: boolean;
  removedStream: string | null;
  log: (message: string) => void;
  signal: AbortSignal | null;
  fencedConnectorInstanceId: string;
}): Promise<void> {
  const connectorId = manifest.connector_id;
  activeBackfillCount += 1;
  const participatingStreams = manifest.streams.filter((mStream: SemanticManifestStream) => {
    const declaredFields = [...new Set(mStream.query?.search?.semantic_fields ?? [])];
    return Array.isArray(declaredFields) && declaredFields.length > 0;
  }).length;
  let progressJob: SemanticBackfillJob = {
    connectorId: manifest.connector_id,
    id: `semantic_backfill_${nextBackfillJobId}`,
    indexedVectors: 0,
    manifestStreamsChecked: 0,
    manifestStreamsTotal: participatingStreams,
    phase: "planning",
    recordsScanned: 0,
    recordsTotal: 0,
    startedAt: new Date().toISOString(),
    stream: null,
    updatedAt: new Date().toISOString(),
  };
  nextBackfillJobId += 1;
  backfillJobs.set(progressJob.id, progressJob);
  let physicalVecInventory: Vec0PhysicalInventory | null = null;
  let backfillError: unknown = null;
  try {
    const usePostgres = isPostgresStorageBackend();
    await semanticRepairPhase("before-backfill-index-init", {
      connectorInstanceId: fencedConnectorInstanceId,
      stream: "",
    });
    // No await between this check and the lazy init: it can drop and recreate the vec0 table.
    assertCurrentStorageGeneration(generation);
    const index = usePostgres ? null : ensureVectorIndex();
    if (!(usePostgres || index)) {
      return;
    }
    const vectorIndex = index;
    physicalVecInventory = !usePostgres && vectorIndex?.kind === "sqlite-vec" ? createVec0PhysicalInventory() : null;

    const activeBackend = requireSemanticBackend();
    const currentModel = backendStorageIdentity(activeBackend);
    const currentDims = activeBackend.dimensions();
    const currentMetric = activeBackend.distanceMetric();

    const visitedStreams = new Set<string>();
    const rebuildOf = (connectorInstanceId: string, stream: string, target: unknown) => ({
      stream: JSON.stringify([connectorInstanceId, stream]),
      target: JSON.stringify([generation, currentModel, target]),
    });

    await runSequential(removedStream === null ? manifest.streams : [], async (mStream) => {
      assertSemanticBackfillNotAborted({ signal });
      const stream = mStream?.name;
      if (typeof stream !== "string" || stream.length === 0) {
        return;
      }
      visitedStreams.add(stream);
      progressJob = await meaningPages.run(rebuildOf(fencedConnectorInstanceId, stream, mStream), signal, (pages) =>
        backfillSemanticManifestStream({
          context: {
            frozenBackend: activeBackend,
            generation,
            connectorId,
            currentIdentity: {
              dimensions: currentDims,
              distanceMetric: currentMetric,
              fieldsFingerprint: fingerprintSearchFields(mStream.query?.search?.semantic_fields ?? []),
              modelId: currentModel,
            },
            currentModel,
            index,
            log,
            manifest,
            pages: pagesWhileManifestCurrent(pages, connectorId, manifest),
            physicalVecInventory,
            signal,
            usePostgres,
            vectorIndex,
          },
          fencedConnectorInstanceId,
          mStream,
          progressJob,
        })
      );
    });
    progressJob = updateBackfillJob(progressJob, {
      indexedVectors: 0,
      phase: "cleanup",
      recordsScanned: 0,
      recordsTotal: null,
      stream: null,
    });

    if (orphanStreamCleanup) {
      // Orphan rows: streams that previously had complete meta or in-progress
      // progress but are gone from the manifest entirely.
      // REVIEWED-BOUNDED: meta+progress rows are keyed by (connector_id, stream)
      // and the stream count per connector is bounded by the manifest, well
      // below the @max_rows=1024 declared on each artifact.
      const orphanStreams = new Set<string>();
      if (removedStream !== null) {
        orphanStreams.add(removedStream);
      } else if (usePostgres) {
        for (const stream of await postgresListSemanticStreamsForConnector({
          connectorId,
        })) {
          orphanStreams.add(stream);
        }
      } else {
        for (const row of allowUnboundedReadAcknowledged(referenceQueries.searchSemanticMetaListStreamsForConnector, [
          connectorId,
        ]) as SemanticDbRow[]) {
          orphanStreams.add(row.stream);
        }
        // REVIEWED-BOUNDED: progress rows are keyed by (connector_id, stream); the
        // stream count per connector is bounded by the manifest, well below the
        // @max_rows=1024 declared on the artifact.
        for (const row of allowUnboundedReadAcknowledged(
          referenceQueries.searchSemanticProgressListStreamsForConnector,
          [connectorId]
        ) as SemanticDbRow[]) {
          orphanStreams.add(row.stream);
        }
      }
      await runSequential(orphanStreams, async (orphanStream) => {
        if (visitedStreams.has(orphanStream)) {
          return;
        }
        log(
          `[PDPP] Semantic index: stream='${orphanStream}' connector='${connectorId}' ` +
            "no longer in manifest — dropping stale index + meta/progress"
        );
        const listed = usePostgres ? postgresListSemanticConnectorInstanceIds : listSemanticConnectorInstanceIds;
        const connectorInstanceIds =
          removedStream === null ? await listed({ connectorId, stream: orphanStream }) : [fencedConnectorInstanceId];
        await runSequential(
          connectorInstanceIds.filter((id) => id === fencedConnectorInstanceId),
          // Fenced ONLY for this bounded per-stream cleanup delete, not for
          // the orphan-discovery reads above.
          (connectorInstanceId) =>
            meaningPages.run(rebuildOf(connectorInstanceId, orphanStream, null), signal, (pages) =>
              pruneRemovedSemanticStream({
                connectorId,
                connectorInstanceId,
                frozenBackend: activeBackend,
                frozenBackendIdentity: currentModel,
                generation,
                manifest,
                pages,
                stream: orphanStream,
                usePostgres,
                vectorIndex,
                physicalVecInventory,
                signal,
              })
            )
        );
      });
    }
  } catch (error) {
    backfillError = error;
  } finally {
    try {
      dropVec0PhysicalInventory(physicalVecInventory);
    } catch (cleanupError) {
      if (backfillError === null) backfillError = cleanupError;
    }
    activeBackfillCount = Math.max(0, activeBackfillCount - 1);
    backfillJobs.delete(progressJob.id);
  }
  if (backfillError !== null) throw backfillError;
}

/**
 * Compute the honest index_state for the advertisement. Walks
 * semantic_search_meta for the configured connectors and compares the
 * persisted (model_id, dimensions, distance_metric) against the currently
 * configured backend. Any mismatch ⇒ stale.
 *
 * Reads from the active storage backend so Postgres-mode deployments do
 * not observe orphaned SQLite progress/meta rows left from an earlier
 * configuration.
 *
 * Returns 'built' | 'building' | 'stale'.
 *
 * The `deps` argument is a test seam; production callers pass nothing and
 * get the live storage-backend wiring.
 */
export async function computeIndexState(
  deps: {
    isPostgresStorageBackend?: () => boolean;
    postgresAnySemanticProgressRow?: () => Promise<unknown>;
    postgresListAllSemanticMetaIdentities?: () => Promise<SemanticDbRow[]>;
  } = {}
): Promise<"built" | "building" | "stale"> {
  if (!backend) {
    return "stale";
  }
  if (isSemanticIndexBackfillActive()) {
    return "building";
  }
  const usePostgres = deps.isPostgresStorageBackend ? deps.isPostgresStorageBackend() : isPostgresStorageBackend();
  const readProgressExistsAny = usePostgres
    ? deps.postgresAnySemanticProgressRow || postgresAnySemanticProgressRow
    : // REVIEWED-BOUNDED: small_enumeration_table — single-row existence probe.
      () => getOne(referenceQueries.searchSemanticProgressExistsAny, []);
  const readMetaIdentities = usePostgres
    ? deps.postgresListAllSemanticMetaIdentities || postgresListAllSemanticMetaIdentities
    : // REVIEWED-BOUNDED: semantic_search_meta is keyed by (connector_id,
      // stream); total row count is bounded by the live manifest's stream
      // count summed across connectors and stays well under
      // @max_rows=1024 in practice.
      () => allowUnboundedReadAcknowledged(referenceQueries.searchSemanticMetaListAllIdentities, []);

  const progressRow = await readProgressExistsAny();
  if (progressRow) {
    return "stale";
  }
  const rows = (await readMetaIdentities()) as SemanticDbRow[];
  // No meta rows means nothing has been backfilled yet. If any participating
  // manifest exists, backfill hasn't run → stale. If no manifests declare
  // semantic_fields at all, there's nothing to index and "built" is honest.
  // We can't cheaply tell these apart here, but the boot path always calls
  // semanticIndexBackfillForManifest before advertising, so "built" is the
  // right steady-state answer when meta is empty.
  if (rows.length === 0) {
    return "built";
  }
  return metaDiffersFromBackend(rows) ? "stale" : "built";
}

/** The model name inside a stored identity ("model=x;dimensions=3;..."), shortened to a readable name. */
function plainModelName(identity: string): string {
  const model = /(?:^|;)model=([^;]*)/.exec(identity)?.[1] ?? identity;
  const name = model.split(/[\\/]/).filter(Boolean).at(-1) ?? model;
  return name.length > 60 ? `${name.slice(0, 59)}…` : name;
}

/**
 * Null when every persisted index identity matches the configured backend;
 * otherwise what differs, in plain words ("built with a, now using b").
 */
function describeMetaMismatch(rows: readonly SemanticDbRow[]): string | null {
  if (!backend) return "built with a search model that is not set up now";
  const currentStorageIdentity = backendStorageIdentity(backend);
  const currentDims = backend.dimensions();
  const currentMetric = backend.distanceMetric();
  for (const row of rows) {
    if (row.model_id !== currentStorageIdentity) {
      const stored = plainModelName(row.model_id);
      const current = plainModelName(currentStorageIdentity);
      return stored === current
        ? `built with other settings of ${current}`
        : `built with ${stored}, now using ${current}`;
    }
    if (Number(row.dimensions) !== currentDims) {
      return `built with ${Number(row.dimensions)} dimensions, now using ${currentDims}`;
    }
    if (row.distance_metric !== currentMetric) {
      return `built with ${row.distance_metric} distance, now using ${currentMetric}`;
    }
  }
  return null;
}

/** True when any persisted index identity was built by a different model, dimension or metric than the configured backend. */
function metaDiffersFromBackend(rows: readonly SemanticDbRow[]): boolean {
  return describeMetaMismatch(rows) !== null;
}

/** When the rebuild running in this process last moved; null when none runs here. */
function runningBackfillUpdatedAt(): string | null {
  return isSemanticIndexBackfillActive() ? (latestBackfillJob()?.updatedAt ?? null) : null;
}

/**
 * The owner-facing reading of the search index: ok, catching up, behind (with
 * the connectors that are stuck) or broken (with the cause). Same facts as
 * `computeIndexState`, plus recent rebuild progress and the sweep's blocked
 * scopes. Read-only. `deps` is a test seam for the storage reads.
 */
export async function computeSearchIndexHealth(
  deps: {
    now?: () => Date;
    isPostgresStorageBackend?: () => boolean;
    backfillUpdatedAt?: () => string | null;
    listBacklog?: (options?: { wordsOnly?: boolean }) => Promise<readonly SearchIndexBacklogRow[]>;
    readMetaIdentities?: () => Promise<SemanticDbRow[]>;
    readProgressUpdatedAt?: () => Promise<string | null>;
  } = {}
): Promise<SearchIndexHealth> {
  const now = (deps.now ?? (() => new Date()))();
  if (backend === null) {
    // Search by meaning is off. Search by words still has to keep up, so ask only for scopes whose words are behind.
    return classifySearchIndexHealth({
      backendConfigured: false,
      backfillUpdatedAt: null,
      backlog: await (deps.listBacklog ?? listSearchIndexBacklog)({ wordsOnly: true }),
      now,
      profileMismatch: null,
      progressUpdatedAt: null,
    });
  }
  const usePostgres = deps.isPostgresStorageBackend ? deps.isPostgresStorageBackend() : isPostgresStorageBackend();
  const readProgressUpdatedAt =
    deps.readProgressUpdatedAt ??
    (usePostgres
      ? postgresLatestSemanticProgressUpdate
      : () =>
          Promise.resolve(
            (getOne(referenceQueries.searchSemanticProgressLatestUpdate, [])?.updated_at as string | null | undefined) ?? null
          ));
  const readMetaIdentities =
    deps.readMetaIdentities ??
    (usePostgres
      ? () => postgresListAllSemanticMetaIdentities() as Promise<SemanticDbRow[]>
      : () =>
          // REVIEWED-BOUNDED: small_enumeration_table — same bounded read as computeIndexState.
          Promise.resolve(
            allowUnboundedReadAcknowledged(referenceQueries.searchSemanticMetaListAllIdentities, []) as SemanticDbRow[]
          ));
  return classifySearchIndexHealth({
    backendConfigured: true,
    backfillUpdatedAt: (deps.backfillUpdatedAt ?? runningBackfillUpdatedAt)(),
    backlog: await (deps.listBacklog ?? listSearchIndexBacklog)(),
    now,
    profileMismatch: describeMetaMismatch(await readMetaIdentities()),
    progressUpdatedAt: await readProgressUpdatedAt(),
  });
}

// ─── Public-route entry point ──────────────────────────────────────────────

/**
 * Parse and validate the v1 semantic-search query-string allowlist + the
 * explicit forbidden-parameter list.
 *
 * Thin delegating shim: the canonical implementation lives in
 * `operations/rs-search-semantic/index.ts`. Kept exported here so existing
 * direct importers (notably `semantic-retrieval.test.js`) continue to
 * receive the same plain-`Error` shape (`err.code`, optional `err.param`)
 * the previous local implementation produced.
 */
export function parseSemanticSearchParams(
  query: Record<string, unknown>
): ReturnType<typeof parseSearchSemanticParams> {
  try {
    return parseSearchSemanticParams(query);
  } catch (err) {
    if (err instanceof SearchSemanticRequestError) {
      const translated = new Error(err.message) as Error & { code?: string; param?: string };
      translated.code = err.code;
      if (err.param !== undefined) {
        translated.param = err.param;
      }
      throw translated;
    }
    throw err;
  }
}

/**
 * Build a per-connector plan: for each participating stream in the manifest
 * that declares semantic_fields, is in the grant and has at least one granted
 * field among those, include an entry with the scope_keys. The manifest comes
 * with the list of `withSearchableSemanticFields` for its connection.
 *
 * Field gating happens HERE — before any embedding or index call. There is
 * no code path that asks the index about a field outside the grant or that
 * list. This is the structural realization of the spec's "no embed
 * everything, filter later" rule.
 */
function compileSingleStreamSearchFilter({
  manifest,
  grant,
  streamName,
  filter,
}: {
  manifest: SemanticSearchManifest;
  grant: SemanticGrant;
  streamName: string | null;
  filter: unknown;
}): SemanticPlanFilter | null {
  if (!streamName) {
    return null;
  }
  const manifestStream = (manifest.streams || []).find((s) => s.name === streamName);
  if (!manifestStream) {
    return null;
  }
  const streamGrant = (grant.streams || []).find((s) => s.name === streamName);
  if (!streamGrant) {
    return null;
  }
  return {
    filters: compileRequestFilters(
      filter,
      streamGrant as Parameters<typeof compileRequestFilters>[1],
      manifestStream as Parameters<typeof compileRequestFilters>[2]
    ),
    streamName,
  };
}

function hasGrantRecordConstraints(streamGrant: SemanticStreamGrant | null | undefined): boolean {
  return !!(
    streamGrant?.time_constraint ||
    (Array.isArray(streamGrant?.resources) && streamGrant.resources.length > 0)
  );
}

function needsCandidateRecordScan(
  streamGrant: SemanticStreamGrant | null | undefined,
  compiledFilters: readonly CompiledFilter[] | null | undefined
): boolean {
  return !!(compiledFilters?.length || hasGrantRecordConstraints(streamGrant));
}

function allowedCandidateRecordKeysFromRows(
  rows: Iterable<SemanticDbRow>,
  {
    streamGrant,
    manifestStream,
    compiledFilters,
  }: { streamGrant: SemanticStreamGrant; manifestStream: SemanticManifestStream; compiledFilters: CompiledFilter[] }
): string[] {
  const allowed: string[] = [];
  for (const row of rows) {
    let data: SemanticRecordData | null;
    try {
      data = row.record_json ? JSON.parse(row.record_json) : null;
    } catch {
      continue;
    }
    if (
      !passesGrantRecordConstraints(
        data,
        row.record_key,
        streamGrant as Parameters<typeof passesGrantRecordConstraints>[2],
        manifestStream as Parameters<typeof passesGrantRecordConstraints>[3]
      )
    ) {
      continue;
    }
    if (!passesRequestFilters(data, compiledFilters)) {
      continue;
    }
    allowed.push(row.record_key);
  }
  return allowed;
}

async function buildPostgresCandidateRecordKeys({
  connectorId,
  connectorInstanceId,
  streamName,
  streamGrant,
  manifestStream,
  compiledFilters,
}: {
  connectorId: string;
  connectorInstanceId?: string | null;
  streamName: string;
  streamGrant: SemanticStreamGrant;
  manifestStream: SemanticManifestStream;
  compiledFilters: CompiledFilter[];
}): Promise<string[] | null> {
  if (!needsCandidateRecordScan(streamGrant, compiledFilters)) {
    return null;
  }

  const where = connectorInstanceId
    ? ["connector_instance_id = $1", "stream = $2", "deleted = FALSE"]
    : ["connector_id = $1", "stream = $2", "deleted = FALSE"];
  const binds = [connectorInstanceId || connectorId, streamName];
  if (Array.isArray(streamGrant?.resources) && streamGrant.resources.length > 0) {
    const placeholders = streamGrant.resources.map((_, index) => `$${binds.length + index + 1}`);
    where.push(`record_key IN (${placeholders.join(", ")})`);
    binds.push(...streamGrant.resources);
  }

  // REVIEWED-DYNAMIC: candidate-key scan includes a variable resources IN
  // clause and optional JS-side grant/filter predicates, so the SQL shape is
  // grant-dependent and cannot be a static registry artifact.
  const { rows } = await postgresQuery(
    `SELECT record_key, record_json::text AS record_json
     FROM records
     WHERE ${where.join(" AND ")}`,
    binds
  );

  return allowedCandidateRecordKeysFromRows(rows as SemanticDbRow[], { compiledFilters, manifestStream, streamGrant });
}

function buildCandidateRecordKeys({
  connectorId,
  connectorInstanceId,
  streamName,
  streamGrant,
  manifestStream,
  compiledFilters,
}: {
  connectorId: string;
  connectorInstanceId?: string | null;
  streamName: string;
  streamGrant: SemanticStreamGrant;
  manifestStream: SemanticManifestStream;
  compiledFilters: CompiledFilter[];
}): string[] | null {
  const needsRecordScan = compiledFilters.length || hasGrantRecordConstraints(streamGrant);
  if (!needsRecordScan) {
    return null;
  }

  const where = connectorInstanceId
    ? ["connector_instance_id = ?", "stream = ?", "deleted = 0"]
    : ["connector_id = ?", "stream = ?", "deleted = 0"];
  const binds = [connectorInstanceId || connectorId, streamName];
  if (Array.isArray(streamGrant?.resources) && streamGrant.resources.length > 0) {
    where.push(`record_key IN (${streamGrant.resources.map(() => "?").join(", ")})`);
    binds.push(...streamGrant.resources);
  }

  // REVIEWED-DYNAMIC: candidate-key scan includes a variable resources IN
  // clause and optional JS-side grant/filter predicates, so the SQL shape is
  // grant-dependent and cannot be a static registry artifact.
  const rows = iterateDynamicSqlAcknowledged<SemanticDbRow>(
    `
    SELECT record_key, record_json
    FROM records
    WHERE ${where.join(" AND ")}
  `,
    binds
  );

  return allowedCandidateRecordKeysFromRows(rows, { compiledFilters, manifestStream, streamGrant });
}

function buildSemanticPlanEntryForGrant({
  connectorId,
  connectorInstanceId,
  compiledFilter,
  manifestStream: mStream,
  streamGrant,
}: {
  connectorId: string | null;
  connectorInstanceId: string | null;
  compiledFilter: SemanticPlanFilter | null;
  manifestStream: SemanticManifestStream;
  streamGrant: SemanticStreamGrant;
}): SemanticPlanEntry | null {
  const declared = mStream.query?.search?.semantic_fields;
  if (!Array.isArray(declared) || declared.length === 0) {
    return null;
  }
  if (connectorInstanceId && !streamGrant.instance_ids?.includes(connectorInstanceId)) {
    return null;
  }
  const grantedFields =
    Array.isArray(streamGrant.fields) && streamGrant.fields.length > 0 ? new Set(streamGrant.fields) : null;
  const searchable = declared.filter((f) => !grantedFields || grantedFields.has(f));
  if (searchable.length === 0) {
    return null;
  }
  const filters = compiledFilter?.streamName === mStream.name ? compiledFilter.filters : [];
  const shouldScanCandidates = needsCandidateRecordScan(streamGrant, filters);
  const candidateRecordKeys =
    connectorId && shouldScanCandidates && !isPostgresStorageBackend()
      ? buildCandidateRecordKeys({
          compiledFilters: filters,
          connectorId,
          connectorInstanceId,
          manifestStream: mStream,
          streamGrant,
          streamName: mStream.name,
        })
      : null;
  const postgresCandidateFilter =
    connectorId && shouldScanCandidates && isPostgresStorageBackend()
      ? { compiledFilters: filters, manifestStream: mStream, streamGrant }
      : null;

  return {
    scopeKeys: searchable.map((f) => encodeScopeKey(mStream.name, f)),
    searchableFields: searchable,
    streamName: mStream.name,
    ...(connectorInstanceId ? { connectorInstanceId } : {}),
    ...(candidateRecordKeys ? { candidateRecordKeys } : {}),
    ...(postgresCandidateFilter ? { postgresCandidateFilter } : {}),
  };
}

export function buildSemanticSearchPlanForGrant({
  manifest,
  grant,
  streamsFilter,
  compiledFilter = null,
  connectorId = null,
  connectorInstanceId = null,
}: {
  manifest: SemanticSearchManifest;
  grant: SemanticGrant;
  streamsFilter: string[] | null;
  compiledFilter?: SemanticPlanFilter | null;
  connectorId?: string | null;
  connectorInstanceId?: string | null;
}): SemanticPlanEntry[] {
  declaredGrantedStreams(manifest, grant, streamsFilter);
  assertOwnerSearchFilterAuthority(manifest, streamsFilter);
  if (!grant.streams) {
    return [];
  }
  const plan: SemanticPlanEntry[] = [];
  for (const mStream of manifest.streams) {
    if (streamsFilter && !streamsFilter.includes(mStream.name)) {
      continue;
    }
    const streamGrant = grant.streams.find((s) => s.name === mStream.name);
    if (!streamGrant) {
      continue;
    }
    const entry = buildSemanticPlanEntryForGrant({
      compiledFilter,
      connectorId,
      connectorInstanceId,
      manifestStream: mStream,
      streamGrant,
    });
    if (entry) {
      plan.push(entry);
    }
  }
  return plan;
}

function resolveSemanticRetrievalAdvertisement(opts: SemanticRunOptions): Record<string, unknown> | null {
  if (opts.semanticRetrievalCapability) {
    return opts.semanticRetrievalCapability;
  }
  if (opts.semanticRetrievalSupported === false) {
    return null;
  }
  if (!backend) {
    return null;
  }
  const profileId = typeof backend.profileId === "function" ? backend.profileId() : null;
  const dtype = typeof backend.dtype === "function" ? backend.dtype() : null;
  const model = backend.model();
  const dimensions = backend.dimensions();
  const distanceMetric = backend.distanceMetric();
  return {
    cross_stream: true,
    default_limit: 25,
    max_limit: 100,
    score: {
      comparable_with: {
        backend_identity: [
          profileId ? `profile=${profileId}` : null,
          `model=${model}`,
          dtype ? `dtype=${dtype}` : null,
          `dimensions=${dimensions}`,
          `metric=${distanceMetric}`,
        ]
          .filter(Boolean)
          .join(";"),
        dimensions,
        distance_metric: distanceMetric,
        model,
        ...(profileId ? { profile_id: profileId } : {}),
        ...(dtype ? { dtype } : {}),
      },
      kind: "semantic_distance",
      order: "lower_is_better",
      supported: true,
      value_semantics: "distance",
    },
    supported: true,
  };
}

/**
 * The single helper the GET /v1/search/semantic route delegates to.
 *
 * Thin native dependency-wiring shell around the canonical
 * `executeSearchSemantic` operation in
 * `operations/rs-search-semantic/index.ts`. The operation owns the
 * public-contract slice (allowlist + forbidden parameters, `q` required,
 * `limit` clamping, `streams[]` normalization, `filter[...]` coupling,
 * cross-stream advertisement gate, mode classification, cursor encode/decode
 * with the `sem1.` prefix, snapshot orchestration with backend-identity
 * stale-cursor detection, slice math, score-advertisement gate,
 * `search_result` shaping including `retrieval_mode: "semantic"`,
 * list-envelope, and `disclosure.served` data block); this shell preserves
 * the existing native semantics by wiring those concerns onto the live
 * embedding pipeline, vector index, snapshot tables, records-table snippet
 * hydration, and `record_url` formatting.
 */
export async function runSemanticSearch({
  req,
  opts,
  tokenInfo,
  resolveOwnerVisibleConnectorIds,
  resolveOwnerScopeForConnector,
  resolveOwnerManifestFromScope,
  buildOwnerReadGrantForManifest,
  searchScope,
  resolveGrantManifest,
  getOwnerSubjectId,
  signal,
}: SemanticRunArgs): Promise<{ disclosureData: unknown; envelope: Record<string, unknown> }> {
  signal?.throwIfAborted();
  if (!backend?.available()) {
    // Route registration should prevent reaching this helper when no backend
    // is configured, but defend in depth.
    const err = new Error("semantic retrieval is not configured") as Error & { code?: string };
    err.code = "not_found";
    throw err;
  }

  const isOwner = tokenInfo.pdpp_token_kind === "owner";
  const advertisement = resolveSemanticRetrievalAdvertisement(opts);
  const actor: SearchSemanticActor = isOwner
    ? { kind: "owner", subject_id: tokenInfo.subject_id ?? null }
    : {
        client_id: tokenInfo.client_id ?? null,
        grant: tokenInfo.grant ?? { streams: [] },
        grant_id: tokenInfo.grant_id ?? null,
        kind: "client",
        subject_id: tokenInfo.subject_id ?? null,
      };

  let ownerSubjectId: string | null = null;
  if (isOwner) {
    ownerSubjectId = typeof getOwnerSubjectId === "function" ? getOwnerSubjectId() : OWNER_AUTH_DEFAULT_SUBJECT_ID;
  }

  // Read once for all connections of this search, when they are resolved.
  let scopeKeys: readonly SemanticScopeKeyRow[] = [];
  const withSearchableFields = (manifest: SemanticSearchManifest, connectorInstanceId: string) => ({
    ...manifest,
    streams: (manifest.streams ?? []).map((stream) =>
      withSearchableSemanticFields(stream, scopeKeys, [connectorInstanceId])
    ),
  });

  // Native dependencies wire the operation against the existing embedding
  // pipeline, vector index, snapshot tables, and records-table snippet
  // hydration. The operation owns the public-contract slice; these helpers
  // keep their backend-specific semantics untouched.
  const dependencies: SearchSemanticDependencies = {
    buildOwnerReadGrantForManifest: (manifest) => buildOwnerReadGrantForManifest(manifest),
    buildSearchPlanForGrant: ({ manifest, grant, streamsFilter, filter, filteredStream, connectorId }) => {
      const typedManifest = manifest as SemanticSearchManifest;
      const typedGrant = grant as SemanticGrant;
      const connectorInstanceId: string | null =
        (typedManifest.storage_binding as { connector_instance_id?: string } | undefined)?.connector_instance_id ||
        null;
      const compiledFilter = compileSingleStreamSearchFilter({
        filter,
        grant: typedGrant,
        manifest: typedManifest,
        streamName: filteredStream,
      });
      const bindingScopedGrant =
        tokenInfo.pdpp_token_kind === "owner" && connectorInstanceId
          ? {
              ...typedGrant,
              streams: (typedGrant.streams ?? []).map((stream) => ({
                ...stream,
                instance_ids: [connectorInstanceId],
              })),
            }
          : typedGrant;
      return buildSemanticSearchPlanForGrant({
        compiledFilter,
        connectorId,
        connectorInstanceId,
        grant: bindingScopedGrant,
        manifest: typedManifest,
        streamsFilter,
      });
    },
    buildSnapshot: (args) =>
      buildSemanticSnapshot({
        ...args,
        perConnectorPlans: args.perConnectorPlans as SemanticConnectorPlan[],
        signal,
        subjectId: actor.subject_id,
      }),
    formatRecordUrl: searchRecordUrl,
    getAdvertisement: () => advertisement,
    getCurrentBackendIdentity: () => hashBackendIdentity(backend),
    hydrateResult: ({ hit }) =>
      hydrateSemanticSearchResult({
        hit: hit as SearchSemanticSnapshotResult & { topField: string },
        readerFields: actor.kind === "client" ? readerFieldsOf(actor.grant, hit.stream) : null,
      }),
    listOwnerVisibleBindings: async () => {
      const connectorIds = await resolveOwnerVisibleConnectorIds();
      const readable = await listReadableOwnerBindingsForConnectors({
        connectorIds,
        ownerSubjectId,
      });
      const bindings =
        searchScope && ownerSubjectId
          ? bindingsInSearchScope(
              searchScope,
              readable,
              await resolveCanonicalConnectorInstanceIdsForBindings({
                connectorInstanceIds: readable.map((binding) => binding.connectorInstanceId),
                ownerSubjectId,
              })
            )
          : readable;
      scopeKeys = await listSearchableScopeKeys(bindings.map((binding) => binding.connectorInstanceId));
      return bindings;
    },
    listOwnerVisibleConnectorIds: () => resolveOwnerVisibleConnectorIds(),
    loadSnapshot: (snapshotId, query, authority) => loadSemanticSnapshot(snapshotId, query, authority),
    persistSnapshot: (snapshot) => persistSemanticSnapshot(snapshot),
    resolveClientBindings: async (clientActor, { connectionId }) => {
      const grantResolved = await resolveGrantManifest(tokenInfo);
      const baseManifest = grantResolved.manifest as SemanticSearchManifest;
      // The grant's connector, by the same rule each binding is planned with.
      const connectorId = resolveClientBindingConnectorId({ manifest: baseManifest });
      const ownerSubjectIdForGrant =
        (tokenInfo.grant?.subject?.id as string | undefined) || tokenInfo.subject_id || OWNER_AUTH_DEFAULT_SUBJECT_ID;
      const grantStreams = clientActor?.grant?.streams || [];
      const authorizedInstanceIds = [
        ...new Set(
          grantStreams
            .flatMap((stream) => stream.instance_ids || [])
            .filter((value): value is string => typeof value === "string" && value.length > 0)
        ),
      ];
      const resolveSemanticFanInBindings = resolveFanInBindings as unknown as (args: {
        authorizedInstanceIds: string[];
        connectorId: string | null;
        connectorInstanceIdHint: string | null;
        ownerSubjectId: string;
        requestConnectionId: string | null;
      }) => Promise<Awaited<ReturnType<typeof resolveFanInBindings>>>;
      const { bindings } = await resolveSemanticFanInBindings({
        authorizedInstanceIds,
        connectorId,
        connectorInstanceIdHint: grantResolved.storageBinding?.connector_instance_id || null,
        ownerSubjectId: ownerSubjectIdForGrant,
        requestConnectionId: connectionId,
      });
      scopeKeys = await listSearchableScopeKeys(bindings.map((binding) => binding.connectorInstanceId));
      return bindings.map((b) => ({
        connectorInstanceId: b.connectorInstanceId,
        manifest: {
          ...withSearchableFields(baseManifest, b.connectorInstanceId),
          storage_binding: {
            ...(baseManifest.storage_binding || {}),
            connector_id: b.connectorId || connectorId || undefined,
            connector_instance_id: b.connectorInstanceId,
          },
        },
        ...(b.displayName ? { displayName: b.displayName } : {}),
      }));
    },
    resolveClientManifest: async () => {
      const grantResolved = await resolveGrantManifest(tokenInfo);
      return grantResolved.manifest;
    },
    resolveOwnerManifestForBinding: async (binding) => {
      try {
        const ownerScope = resolveOwnerScopeForConnector(binding.connectorId);
        const pinnedScope = {
          ...ownerScope,
          storage_binding: {
            ...(ownerScope.storage_binding || {}),
            connector_id: binding.connectorId,
            connector_instance_id: binding.connectorInstanceId,
          },
        };
        const resolved = await resolveOwnerManifestFromScope(pinnedScope);
        const manifest = resolved.manifest as unknown as SemanticSearchManifest | null;
        if (manifest) {
          const connectorInstanceId =
            resolved.storageBinding?.connector_instance_id ?? binding.connectorInstanceId;
          return {
            ...withSearchableFields(manifest, connectorInstanceId),
            storage_binding: {
              ...(manifest.storage_binding || {}),
              connector_instance_id: connectorInstanceId,
            },
          };
        }
        return null;
      } catch {
        return null;
      }
    },
    resolveOwnerManifestForConnector: async (connectorId) => {
      try {
        const ownerScope = resolveOwnerScopeForConnector(connectorId);
        const resolved = await resolveOwnerManifestFromScope(ownerScope);
        return resolved.manifest;
      } catch {
        // Skip connectors whose manifest cannot be resolved. The owner can
        // still read the others; one broken connector should not break the
        // whole search.
        return null;
      }
    },
  };

  let result: Awaited<ReturnType<typeof executeSearchSemantic>>;
  const searchEnded = searchStarted();
  try {
    result = await executeSearchSemantic({ actor, query: req.query }, dependencies);
  } catch (err) {
    if (err instanceof SearchSemanticRequestError) {
      // Translate operation-typed errors into the plain-object error shape
      // the existing native error path expects (`err.code`, optional
      // `err.param`). Preserves the previous public error envelope.
      const translated = new Error(err.message) as Error & { code?: string; param?: string };
      translated.code = err.code;
      if (err.param !== undefined) {
        translated.param = err.param;
      }
      throw translated;
    }
    throw err;
  } finally {
    searchEnded();
  }

  return {
    disclosureData: result.disclosureData,
    envelope: {
      has_more: result.envelope.has_more,
      object: "list",
      url: "/v1/search/semantic",
      ...(result.envelope.next_cursor ? { next_cursor: result.envelope.next_cursor } : {}),
      data: result.envelope.data,
      // Carry the operation's canonical `meta.warnings[]` (limit_clamped,
      // deprecated_alias_used, source_skipped_not_applicable) through to the
      // REST response. Omitted when the operation produced no warnings.
      ...(result.envelope.meta ? { meta: result.envelope.meta } : {}),
    },
  };
}

// ─── Snapshot building ─────────────────────────────────────────────────────

async function queryPostgresSemanticPlanEntries({
  connectorId,
  planEntries,
  perConnectorLimit,
  queryVector,
  deadline,
  onIncomplete,
  signal,
}: {
  connectorId: string;
  planEntries: SemanticPlanEntry[];
  perConnectorLimit: number;
  queryVector: SemanticVector;
  deadline: number;
  onIncomplete: () => void;
  signal: AbortSignal | undefined;
}): Promise<SemanticIndexHit[]> {
  const requests = buildPostgresSemanticPlanRequests(planEntries);
  const hits = await Promise.all(
    requests.map(async (request) => {
      signal?.throwIfAborted();
      const recordKeys =
        request.candidateRecordKeys ??
        (request.postgresCandidateFilter
          ? await buildPostgresCandidateRecordKeys({
              connectorId,
              connectorInstanceId: request.connectorInstanceId,
              streamName: request.streamName as string,
              ...request.postgresCandidateFilter,
            })
          : null);
      return postgresSemanticSearch({
        connectorId,
        connectorInstanceId: request.connectorInstanceId as string,
        deadline,
        limit: perConnectorLimit,
        onIncomplete,
        queryVector: Array.from(queryVector),
        recordKeys,
        scopeKeys: request.scopeKeys,
        signal,
        stream: request.streamName ?? "",
      });
    })
  );
  return hits.flat();
}

async function queryVectorSemanticPlanEntries({
  connectorId,
  index,
  planEntries,
  perConnectorLimit,
  queryVector,
}: {
  connectorId: string;
  index: SemanticIndex;
  planEntries: SemanticPlanEntry[];
  perConnectorLimit: number;
  queryVector: SemanticVector;
}): Promise<SemanticIndexHit[]> {
  const hits = await Promise.all(
    planEntries
      .filter((entry) => entry.scopeKeys.length > 0)
      .map((entry) =>
        index.queryPerConnector({
          connectorId,
          connectorInstanceId: entry.connectorInstanceId ?? null,
          limit: perConnectorLimit,
          queryVector,
          recordKeys: entry.candidateRecordKeys ?? null,
          scopeKeys: entry.scopeKeys,
        })
      )
  );
  return hits.flat();
}

/**
 * Build a snapshot of the full ranked result set. Per-connector KNN is
 * issued in parallel; each connector's hits are merged under the total
 * order (distance, connector_id, scope_key, record_key). The snapshot
 * stores enough to page without re-embedding or re-querying.
 *
 * Honest index_state check is implicit: a 'stale' backfill state would be
 * surfaced in the advertisement, but the route runs regardless — the hits
 * are honestly computed semantic hits from the records we have, and no
 * non-semantic fallback is substituted. This realizes the spec scenario
 * "SHALL NOT silently substitute a non-semantic fallback": if the index
 * rows don't exist, hits are absent (empty data) but retrieval_mode still
 * says semantic on any hits that do come back.
 */
// Rewrites each hit's `connectorInstanceId` in place to its canonical
// connector-instance identity (owner-mode only), via one bounded owner-group
// preload. Extracted from `buildSemanticSnapshot` to keep that function's
// cognitive complexity within budget; mirrors the equivalent block in
// `server/search.ts`'s `buildSnapshot`.
async function canonicalizeSemanticHitConnectorInstanceIds(hits: readonly CollapsedSemanticHit[]): Promise<void> {
  const canonicalIds = await resolveCanonicalConnectorInstanceIdsForBindings({
    connectorInstanceIds: hits.map((hit) => hit.connectorInstanceId ?? null),
    ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
  });
  for (const hit of hits) {
    const canonicalId = hit.connectorInstanceId ? canonicalIds.get(hit.connectorInstanceId) : undefined;
    if (canonicalId) {
      hit.connectorInstanceId = canonicalId;
    }
  }
}

async function buildSemanticSnapshot({
  q,
  perConnectorPlans,
  isOwner,
  pageLimit = 25,
  signal,
  subjectId,
}: {
  q: string;
  perConnectorPlans: SemanticConnectorPlan[];
  isOwner: boolean;
  pageLimit?: number;
  signal?: AbortSignal | undefined;
  subjectId: string | null;
}): Promise<SearchSemanticSnapshot> {
  signal?.throwIfAborted();
  const queryVector = await embedSemanticQueryWithCache(q, subjectId);
  signal?.throwIfAborted();
  const deadline = Date.now() + POSTGRES_SEMANTIC_JSONB_SCAN_MS;
  let incomplete = false;
  const index = isPostgresStorageBackend() ? null : ensureVectorIndex();

  // Fetch enough per connector to survive field-level duplicate collapse
  // without forcing every first page to pay for the public maximum.
  const perConnectorLimit = resolveSemanticPerConnectorLimit(pageLimit);

  const perConnectorHits = await mapSearchFanout(
    perConnectorPlans,
    async ({ connectorId, planEntries }) => {
      const entryHits = isPostgresStorageBackend()
        ? await queryPostgresSemanticPlanEntries({
            connectorId: connectorId as string,
            deadline,
            onIncomplete: () => { incomplete = true; },
            perConnectorLimit,
            planEntries,
            queryVector,
            signal,
          })
        : await queryVectorSemanticPlanEntries({
            connectorId: connectorId as string,
            index: index as SemanticIndex,
            perConnectorLimit,
            planEntries,
            queryVector,
          });
      return entryHits.sort(compareHits).slice(0, perConnectorLimit);
    },
    { isPostgres: isPostgresStorageBackend() }
  );

  signal?.throwIfAborted();
  // Merge under total order.
  const merged = perConnectorHits.flat().sort(compareHits);

  // Collapse per-record hits: a record can match multiple fields (multiple
  // scope_keys), so one (connector, stream, record_key) maps to multiple
  // raw hits. Preserve the best (smallest) distance and union the matched
  // fields. The collapsed list is re-sorted under the same total order so
  // ties resolve deterministically.
  const collapsed = new Map<string, CollapsedSemanticHit>();
  for (const hit of merged) {
    const [stream, field] = JSON.parse(hit.scopeKey);
    // Use an explicit escaped separator so the source file stays plain text
    // while the composite key remains unambiguous.
    const collapseKey = `${hit.connectorInstanceId ?? ""}\u0000${hit.connectorId}\u0000${stream}\u0000${hit.recordKey}`;
    const existing = collapsed.get(collapseKey);
    if (existing) {
      if (!existing.matchedFields.includes(field)) {
        existing.matchedFields.push(field);
      }
      if (hit.distance < existing.distance) {
        existing.distance = hit.distance;
        existing.topField = field;
      }
    } else {
      collapsed.set(collapseKey, {
        connectorId: hit.connectorId,
        connectorInstanceId: hit.connectorInstanceId ?? null,
        distance: hit.distance,
        matchedFields: [field],
        recordKey: hit.recordKey,
        // scope_key of the current best field — used for the total-order
        // comparison at collapse time.
        scopeKey: hit.scopeKey,
        stream,
        topField: field,
      });
    }
  }
  const collapsedArr = Array.from(collapsed.values()).sort(compareHits);

  // Attribute each hit to its canonical connector-instance identity before
  // display-name resolution — same account-unification wiring as lexical
  // search's `buildSnapshot` (server/search.ts): a grouped fragment's hit
  // reports the canonical connection identity Sources/Explore show for that
  // logical account, via one bounded owner-group preload. Owner-mode only.
  if (isOwner) {
    await canonicalizeSemanticHitConnectorInstanceIds(collapsedArr);
  }

  // Decorate each hit with the owner-facing display_name when the store has
  // a non-placeholder label for the binding. Lookups are deduped per
  // connection_id; placeholder labels are omitted, not faked.
  const displayNames = await resolveDisplayNamesForBindings(
    collapsedArr.map((hit) => ({
      connectorId: hit.connectorId,
      connectorInstanceId: hit.connectorInstanceId,
    }))
  );
  for (const hit of collapsedArr) {
    const displayName = displayNames.get(hit.connectorInstanceId);
    if (displayName) {
      hit.displayName = displayName;
    }
  }

  return {
    backend_hash: hashBackendIdentity(backend),
    plan_hash: hashSemanticPlan({ isOwner, perConnectorPlans }),
    query: q,
    results: collapsedArr as unknown as SearchSemanticSnapshotResult[],
    snapshot_id: generateSnapshotId(),
    ...(incomplete ? {
      warnings: [{
        code: CANONICAL_WARNING_CODES.PARTIAL_RESULTS,
        message: "Search ran out of time. Part of your data could not be searched.",
      }],
    } : {}),
  };
}

// ─── Semantic record-retrieval + snapshot store (one adapter per backend) ───
//
// Domain-local store for the structurally-identical, dialect-only seams in this
// module's snapshot/hydration shell: the records-table read by key
// (hydrateSemanticSearchResult) and the semantic_search_snapshots persist/load
// (persistSemanticSnapshot / loadSemanticSnapshot). Each method is the SAME
// conceptual op differing only by SQL dialect ($N vs ?, ::jsonb / ::text,
// deleted = FALSE vs 0). The dialect SQL/queries move VERBATIM; adapters return
// the RAW row (or perform the write) and any row-shaping
// (materializeSemanticSnapshot, snippet extraction) stays caller-side. The
// backend is selected ONCE per op via isPostgresStorageBackend(), mirroring the
// lexical getSearchIndexStore() precedent in search.js and the existing
// VectorIndex / BlobStore convention. Vector-index / embedding / distance /
// HNSW operations are NOT part of this store; they keep their own backend
// routing in postgres-search.js + the local VectorIndex.
interface SemanticRecordRow extends SemanticDbRow {
  authored_at?: string | null;
  emitted_at?: string | null;
}

interface SemanticSearchStore {
  getRecordRow: (args: {
    connectorId: string;
    connectorInstanceId: string | null;
    stream: string;
    recordKey: string;
  }) => Promise<SemanticRecordRow | null> | SemanticRecordRow | null;
  loadSnapshotRow: (snapshotId: string) => Promise<SemanticDbRow | null> | SemanticDbRow | null;
  persistSnapshot: (args: {
    snapshotId: string;
    query: string;
    planHash: string;
    resultsJson: string;
  }) => Promise<void> | void;
}

const postgresSemanticSearchStore: SemanticSearchStore = {
  getRecordRow: ({ connectorId, connectorInstanceId, stream, recordKey }) =>
    postgresGetSemanticRecord({
      connectorId,
      connectorInstanceId: connectorInstanceId as string,
      recordKey,
      stream,
    }) as unknown as Promise<SemanticRecordRow | null>,
  async loadSnapshotRow(snapshotId) {
    const { rows } = await postgresQuery(
      `
      SELECT snapshot_id, query_digest AS query, plan_hash, results_json::text AS results_json, created_at
      FROM semantic_search_snapshots
      WHERE snapshot_id = $1
      `,
      [snapshotId]
    );
    return (rows[0] as SemanticDbRow | undefined) ?? null;
  },
  async persistSnapshot({ snapshotId, query, planHash, resultsJson }) {
    await postgresQuery(
      `
      INSERT INTO semantic_search_snapshots(snapshot_id, query_digest, plan_hash, results_json, created_at)
      VALUES ($1, $2, $3, $4::jsonb, $5)
      ON CONFLICT(snapshot_id) DO UPDATE SET
        query_digest = excluded.query_digest,
        plan_hash = excluded.plan_hash,
        results_json = excluded.results_json,
        created_at = excluded.created_at
      `,
      [snapshotId, query, planHash, resultsJson, nowIso()]
    );
  },
};

const sqliteSemanticSearchStore: SemanticSearchStore = {
  getRecordRow: ({ connectorInstanceId, stream, recordKey }) =>
    getOne(referenceQueries.searchSemanticRecordsGetRecordByKey, [connectorInstanceId, stream, recordKey]),
  loadSnapshotRow: (snapshotId) => getOne(referenceQueries.searchSemanticSnapshotsGetById, [snapshotId]),
  persistSnapshot: ({ snapshotId, query, planHash, resultsJson }) => {
    exec(referenceQueries.searchSemanticSnapshotsInsert, [snapshotId, query, planHash, resultsJson, nowIso()]);
  },
};

function getSemanticSearchStore(): SemanticSearchStore {
  return isPostgresStorageBackend() ? postgresSemanticSearchStore : sqliteSemanticSearchStore;
}

// ─── search_result hydration + grant-safe snippets ─────────────────────────

/**
 * Hydrate `emitted_at` and `snippet` for one semantic snapshot hit. The
 * operation calls this once per emitted hit so the records-table read stays
 * in this native shell rather than crossing the operation boundary.
 *
 * Snippet is a verbatim contiguous substring of the matched field's stored
 * value. NEVER a paraphrase, summary, or model-generated text. Field-grant
 * intersection happens in `buildSemanticSearchPlanForGrant` (the snippet's
 * source field is one of the grant-authorized matched fields, so the
 * snippet is grant-safe by construction).
 */
async function hydrateSemanticSearchResult({
  hit,
  readerFields,
}: {
  hit: SearchSemanticSnapshotResult & { topField: string };
  readerFields: readonly string[] | null;
}): Promise<{ authoredAt: string | null; emittedAt: string | null; snippet: { field: string; text: string } | null }> {
  const recordRow = await getSemanticSearchStore().getRecordRow({
    connectorId: hit.connectorId,
    connectorInstanceId: hit.connectorInstanceId ?? null,
    recordKey: hit.recordKey,
    stream: hit.stream,
  });

  const emittedAt = recordRow?.emitted_at ?? null;
  let authoredAt: string | null = null;
  let snippet: { field: string; text: string } | null = null;
  if (recordRow?.record_json) {
    try {
      const data =
        typeof recordRow.record_json === "string" ? JSON.parse(recordRow.record_json) : recordRow.record_json;
      authoredAt = authoredTime(data, readerFields);
      const value = data?.[hit.topField];
      if (typeof value === "string" && value.length > 0) {
        snippet = { field: hit.topField, text: pickVerbatimExcerpt(value) };
      }
    } catch {
      // Corrupt record_json — skip snippet rather than fabricate.
    }
  }
  return { authoredAt, emittedAt, snippet };
}

/**
 * Pick a verbatim excerpt from `text`. Contract: the returned string MUST
 * be a contiguous substring of `text`. No paraphrase, no summary, no model
 * generation.
 *
 * v1 heuristic: return up to the first ~160 characters, trimmed to a word
 * boundary when possible. Simple and honest. Future tranches may replace
 * this with query-aware extraction — still verbatim.
 */
function pickVerbatimExcerpt(text: string): string {
  const MAX = 160;
  if (text.length <= MAX) {
    return text;
  }
  const head = text.slice(0, MAX);
  const lastSpace = head.lastIndexOf(" ");
  if (lastSpace > 40) {
    return `${head.slice(0, lastSpace)}…`;
  }
  return `${head}…`;
}

// ─── Snapshot persistence + cursor encoding ────────────────────────────────

function generateSnapshotId(): string {
  return `snap_${randomBytes(8).toString("hex")}`;
}

function hashSemanticPlan({
  perConnectorPlans,
  isOwner,
}: {
  perConnectorPlans: SemanticConnectorPlan[];
  isOwner: boolean;
}): string {
  // Include `connector_instance_id` per plan entry and sort
  // deterministically so the snapshot's binding set is part of the cursor
  // identity. A request that adds or removes a binding mid-pagination
  // yields a different hash, invalidating cursor reuse.
  const summary = perConnectorPlans
    .map((p) => ({
      c: p.connectorId,
      e: p.planEntries
        .map((pe) => ({
          f: pe.searchableFields.slice().sort(),
          i: pe.connectorInstanceId || null,
          s: pe.streamName,
        }))
        .sort((a, b) => {
          const ia = a.i || "";
          const ib = b.i || "";
          if (ia !== ib) {
            return ia < ib ? -1 : 1;
          }
          if (a.s < b.s) {
            return -1;
          }
          return a.s > b.s ? 1 : 0;
        }),
    }))
    .sort((a, b) => {
      const left = a.c || "";
      const right = b.c || "";
      if (left < right) {
        return -1;
      }
      return left > right ? 1 : 0;
    });
  return JSON.stringify({ isOwner, summary });
}

function hashBackendIdentity(b: SemanticEmbeddingBackend | null): string {
  if (!b) {
    return "semantic-disabled";
  }
  return JSON.stringify({
    identity: backendStorageIdentity(b),
  });
}

export function resolveSemanticPerConnectorLimit(pageLimit: number): number {
  const normalized = Math.max(1, Math.min(Number(pageLimit) || 25, 100));
  return Math.min(100, Math.max(25, Math.ceil(normalized * 1.5), normalized + 10));
}

interface SemanticPostgresPlanRequest {
  candidateRecordKeys: string[] | null | undefined;
  connectorInstanceId: string | null;
  postgresCandidateFilter: SemanticPlanEntry["postgresCandidateFilter"] | null | undefined;
  scopeKeys: string[];
  streamName: string | null;
}

export function buildPostgresSemanticPlanRequests(
  planEntries: SemanticPlanEntry[] = []
): SemanticPostgresPlanRequest[] {
  const simpleByConnection = new Map<string, { connectorInstanceId: string | null; scopeKeys: Set<string> }>();
  const requests: SemanticPostgresPlanRequest[] = [];

  for (const entry of planEntries) {
    if (!(entry && Array.isArray(entry.scopeKeys)) || entry.scopeKeys.length === 0) {
      continue;
    }
    const hasCandidateRecordKeys = Array.isArray(entry.candidateRecordKeys);
    const hasCandidateFilter = !!entry.postgresCandidateFilter;
    if (hasCandidateRecordKeys || hasCandidateFilter) {
      requests.push({
        candidateRecordKeys: entry.candidateRecordKeys,
        connectorInstanceId: entry.connectorInstanceId ?? null,
        postgresCandidateFilter: entry.postgresCandidateFilter,
        scopeKeys: [...new Set(entry.scopeKeys)],
        streamName: entry.streamName,
      });
      continue;
    }

    const key = entry.connectorInstanceId ?? "";
    let merged = simpleByConnection.get(key);
    if (!merged) {
      merged = {
        connectorInstanceId: entry.connectorInstanceId ?? null,
        scopeKeys: new Set(),
      };
      simpleByConnection.set(key, merged);
    }
    for (const scopeKey of entry.scopeKeys) {
      merged.scopeKeys.add(scopeKey);
    }
  }

  for (const merged of simpleByConnection.values()) {
    requests.unshift({
      candidateRecordKeys: null,
      connectorInstanceId: merged.connectorInstanceId,
      postgresCandidateFilter: null,
      scopeKeys: [...merged.scopeKeys].sort(),
      streamName: null,
    });
  }

  return requests;
}

async function persistSemanticSnapshot(snapshot: SearchSemanticSnapshot): Promise<void> {
  // Store backend_hash alongside plan_hash so stale-cursor detection is
  // deterministic across restarts: the snapshot row is the source of truth
  // about what backend produced the cached distances.
  const planHash = JSON.stringify({
    authority: snapshot.authority_key,
    backend: snapshot.backend_hash,
    plan: snapshot.plan_hash,
    warnings: snapshot.warnings,
  });
  const resultsJson = JSON.stringify(snapshot.results);

  await getSemanticSearchStore().persistSnapshot({
    planHash,
    query: snapshotQueryDigest(snapshot.authority_key ?? "", snapshot.query),
    resultsJson,
    snapshotId: snapshot.snapshot_id,
  });
}

async function loadSemanticSnapshot(snapshotId: string, query: string, authority: string): Promise<SearchSemanticSnapshot | null> {
  const row = await getSemanticSearchStore().loadSnapshotRow(snapshotId);
  const snapshot = materializeSemanticSnapshot(row);
  // A snapshot is only ever returned to the authority and query that created it.
  if (!snapshot || !snapshotQueryMatches(snapshot.query, authority, query)) return null;
  snapshot.query = query;
  return snapshot;
}

function materializeSemanticSnapshot(row: SemanticDbRow | null): SearchSemanticSnapshot | null {
  if (!row) {
    return null;
  }
  const createdAt = Date.parse(zoneStoredUtcTimestamp(String(row.created_at)));
  if (Number.isFinite(createdAt) && Date.now() - createdAt > SNAPSHOT_TTL_MS) {
    return null;
  }
  let planEnvelope: {
    authority?: string;
    backend?: string;
    plan?: string;
    warnings?: SearchSemanticSnapshot["warnings"];
  };
  try {
    planEnvelope = JSON.parse(String(row.plan_hash));
  } catch {
    return null;
  }
  return {
    ...(planEnvelope.authority ? { authority_key: planEnvelope.authority } : {}),
    backend_hash: planEnvelope.backend ?? "",
    plan_hash: planEnvelope.plan ?? "",
    query: String(row.query),
    results: JSON.parse(String(row.results_json)) as SearchSemanticSnapshotResult[],
    snapshot_id: String(row.snapshot_id),
    ...(Array.isArray(planEnvelope.warnings) ? { warnings: planEnvelope.warnings } : {}),
  };
}
