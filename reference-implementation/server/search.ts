// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Lexical Retrieval Extension — implementation helper.
 *
 * Realizes the public `lexical-retrieval` capability defined in:
 *   openspec/changes/add-lexical-retrieval-extension/specs/lexical-retrieval/spec.md
 *
 * This module is the SINGLE enforcement path for `GET /v1/search`. The route
 * handler in index.js delegates to `runLexicalSearch` and does no parameter
 * parsing, mode branching, planning, FTS5 access, or snippet hydration of its
 * own. The dashboard (apps/console) reaches lexical retrieval through the same
 * public route over HTTP, so there is no second contract.
 *
 * Maintenance hooks (computeLexicalFields, applyLexicalFieldsWithClient/Sync,
 * applyLexicalDeleteWithClient/Sync, lexicalIndexDeleteByConnectorStream) are
 * called from records.js at every record write/update/delete site. JS-side
 * rather than SQLite triggers because index population needs to consult the
 * connector manifest at write time to know which fields are searchable —
 * triggers cannot see manifests.
 */

import { SNAPSHOT_TTL_MS, snapshotQueryDigest, snapshotQueryMatches } from "./search-snapshot-digest.ts";
import { randomBytes } from "node:crypto";
import {
  allowUnboundedReadAcknowledged,
  getMany as dbGetMany,
  getOne as dbGetOne,
  iterate,
  iterateDynamicSqlAcknowledged as dbIterateDynamicSqlAcknowledged,
  exec,
  referenceQueries,
  transaction,
  writeTransaction,
} from "../lib/db.ts";
import type {
  SearchLexicalActor,
  SearchLexicalAdvertisement,
  SearchLexicalConnectorPlan,
  SearchLexicalDependencies,
  SearchLexicalGrant,
  SearchLexicalManifest,
  SearchLexicalPlanEntry,
  SearchLexicalSnapshot,
  SearchLexicalSnapshotResult,
} from "../operations/rs-search-lexical/index.ts";
import {
  executeSearchLexical,
  parseSearchLexicalParams,
  SearchLexicalRequestError,
} from "../operations/rs-search-lexical/index.ts";
import { resolveClientBindingConnectorId } from "../operations/search-binding-connector-id.ts";
import {
  listReadableOwnerBindingsForConnectors,
  resolveCanonicalConnectorInstanceIdsForBindings,
  resolveDisplayNamesForBindings,
  resolveFanInBindings,
} from "./connection-identity.ts";
import { bindingsInSearchScope, type OwnerSearchScope } from "./owner-search-scope.ts";
import { withConnectorInstanceWrite } from "./connector-instance-write-coordinator.ts";
import {
  assertConnectorManifestStreamAbsentSync,
  assertConnectorManifestStreamAbsentWithClient,
  assertConnectorManifestStreamSubsetSync,
  assertConnectorManifestStreamSubsetWithClient,
  assertPublicationManifestsWithClient,
} from "./connector-manifest-write-fence.ts";
import { assertOwnerSearchFilterAuthority, declaredGrantedStreams } from "./manifest-read-authority.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "./owner-auth.ts";
import { fingerprintSearchFields } from "./search-field-fingerprint.ts";
import {
  ftsUserTextQuery,
  lexicalIndexFingerprint,
  onlyWordsAreOld,
  postgresWordQuery,
  withPostgresSearchDocuments,
} from "./search-words.ts";
import { LexicalWordsUpgradePendingError, oldWordsPassesHeld } from "./search-words-upgrade.ts";
import {
  lexicalTextEntries,
  postgresLexicalCandidateLimit,
  postgresLexicalIndexCountByStream,
  postgresLexicalIndexDelete,
  postgresLexicalIndexDeleteByConnectorStream,
  postgresLexicalIndexDeleteByConnectorStreamWithClient,
  postgresLexicalIndexDeleteWithClient,
  postgresLexicalIndexInsertManyWithClient,
  postgresLexicalIndexKeysPageAfter,
  postgresLexicalIndexPrunePageWithClient,
  postgresLexicalIndexSweepRangeWithClient,
  postgresLexicalIndexPublishWithClient,
  postgresLexicalIndexRowsForKeys,
  postgresLexicalLiveRecordKeys,
  postgresLexicalMetaAdvancePositionWithClient,
  postgresLexicalMetaGetFingerprint,
  postgresLexicalMetaListStreamsForConnector,
  postgresLexicalMetaPublishPassWithClient,
  postgresLexicalMetaUpsertFingerprint,
  postgresLexicalMetaUpsertFingerprintWithClient,
  postgresLexicalRecordsCountNonDeleted,
  postgresLexicalRecordsMaxVersion,
  postgresLexicalRecordsPageNonDeleted,
  postgresLexicalRecordsPageAfterVersion,
  postgresLexicalSearch,
  postgresLexicalStreamGaps,
  type LexicalStreamGap,
} from "./postgres-search.ts";
import { readPostgresRecordResetGeneration } from "./postgres-records.ts";
import type { BulkChunkBudget, PostgresTransactionClient } from "./postgres-storage.ts";
import {
  isPostgresStorageBackend,
  postgresQuery,
  runWithinStatementBudget,
  withPostgresBulkTransaction,
  withPostgresTransaction,
} from "./postgres-storage.ts";
import {
  type CompiledFilter,
  compileRequestFilters,
  parseInstantParts,
  passesGrantRecordConstraints,
  passesRequestFilters,
} from "./record-filters.ts";
import { authoredTime, readerFieldsOf } from "./search-authored-time.ts";
import { type PersonScope, sqlitePersonConnectionFilter } from "./person-scope.ts";
import { mapSearchFanout } from "./search-fanout.ts";
import { type PageTurns, searchStarted, waitToRetryPage, wordPages } from "./search-priority.ts";
import { searchRecordUrl } from "./search-record-url.ts";
import { assertCurrentStorageGeneration, currentStorageGeneration } from "./storage-generation.ts";
import { makeDefaultAccountConnectorInstanceId, READABLE_CONNECTION_STATUSES } from "./stores/connector-instance-store.ts";
import { setSqliteLexicalSecureDelete } from "./stores/lexical-index-settings-store.ts";
import { countDirtySearchIndexScopes, isSearchIndexScopeUnproven } from "./stores/search-index-dirty-store.ts";
import { nowIso, zoneStoredUtcTimestamp } from "./utc-timestamp.ts";

type JsonObject = Record<string, unknown>;
interface LexicalManifestStream {
  name: string;
  query?: { search?: { lexical_fields?: string[] } };
  [key: string]: unknown;
}
type LexicalManifest = SearchLexicalManifest & {
  connector_id?: string;
  connector_instance_id?: string;
  storage_binding?: { connector_id?: string; connector_instance_id?: string };
  streams: LexicalManifestStream[];
};
interface LexicalGrantStream {
  fields?: string[];
  instance_ids?: string[];
  name: string;
  resources?: string[];
  time_constraint?: { field: string; since?: string; until?: string } | null;
  [key: string]: unknown;
}
type LexicalGrant = Omit<SearchLexicalGrant, "streams"> & { streams?: LexicalGrantStream[] };
interface LexicalRecordRow {
  deleted?: boolean | number;
  id: number | string;
  record_json?: string | null;
  record_key: string;
  [key: string]: unknown;
}
interface LexicalIndexRow {
  emitted_at: string;
  field: string;
  record_json?: string | null;
  record_key: string;
  score: number | string | null;
  snippet_text?: string | null;
  [key: string]: unknown;
}
interface LexicalIndexEntry {
  field: string;
  recordKey: string;
  text: string;
  version: number;
}
interface CurrentLexicalBackfillRow {
  deleted: boolean | number;
  version: number;
  [key: string]: unknown;
}
type LexicalHit = SearchLexicalSnapshotResult & { score: number };
type LexicalQueryPlanEntry = SearchLexicalPlanEntry & {
  candidateRecordKeys?: string[];
  postgresCandidateFilter?: {
    compiledFilters: ReturnType<typeof compileRequestFilters>;
    streamGrant: LexicalGrantStream;
    manifestStream: LexicalManifestStream;
  };
  connectorInstanceId?: string;
};
interface LexicalSearchResult {
  candidateWindowLimit: number;
  /** False while the index of a searched stream may not hold every word of its records. */
  indexComplete: boolean;
  hits: LexicalHit[];
  rankedCandidateCount: number;
  truncated: boolean;
}
type LexicalCollapsedHit = LexicalHit;
interface LexicalPostgresQueryResult {
  rows: LexicalIndexRow[];
  truncated: boolean;
}
interface LexicalMetaRow {
  fields_fingerprint?: string | null;
  /** records.version the index is complete through; null/absent: no position saved yet. */
  indexed_through_version?: number | string | null;
  [key: string]: unknown;
}
interface LexicalSnapshotRow {
  created_at: string;
  plan_hash: string;
  query: string;
  results_json: string;
  snapshot_id: string;
  [key: string]: unknown;
}
interface LexicalSearchStore {
  indexCountByStream: (args: { connectorInstanceId: string; stream: string }) => Promise<number> | number;
  indexDelete: (args: {
    connectorId: string;
    connectorInstanceId: string;
    recordKey: string;
    stream: string;
  }) => Promise<void> | void;
  indexDeleteByStream: (args: {
    connectorId: string;
    connectorInstanceId: string;
    stream: string;
  }) => Promise<void> | void;
  loadSnapshotRow: (snapshotId: string) => Promise<LexicalSnapshotRow | null> | LexicalSnapshotRow | null;
  metaGetFingerprint: (args: {
    connectorInstanceId: string;
    stream: string;
  }) => Promise<LexicalMetaRow | null> | LexicalMetaRow | null;
  metaListStreamsForConnector: (args: {
    connectorInstanceId: string;
  }) => Promise<Array<{ stream: string }>> | Array<{ stream: string }>;
  metaUpsertFingerprint: (args: {
    connectorId: string;
    connectorInstanceId: string;
    fieldsFingerprint: string;
    stream: string;
    updatedAt: string;
  }) => Promise<void> | void;
  persistSnapshot: (args: {
    planHash: string;
    query: string;
    resultsJson: string;
    snapshotId: string;
  }) => Promise<void> | void;
  recordsCountNonDeleted: (args: { connectorInstanceId: string; stream: string }) => Promise<number> | number;
}
interface LexicalBackfillJob {
  connectorId: string;
  id: string;
  indexedRows: number;
  manifestStreamsChecked: number;
  manifestStreamsTotal: number;
  phase: string;
  recordsScanned: number;
  recordsTotal: number | null;
  startedAt: string;
  stream: string | null;
  updatedAt: string;
}
type LexicalBackfillPhaseHook = ((point: string, context: JsonObject) => void | Promise<void>) | null;
interface SearchRequest {
  query: Record<string, unknown>;
}
interface SearchTokenInfo {
  client_id?: string | null;
  grant?: LexicalGrant & {
    source?: { id?: string; kind?: string };
    subject?: { id?: string | null };
  };
  grant_id?: string | null;
  pdpp_token_kind: "owner" | "client";
  subject_id?: string | null;
}
interface SearchRunOptions {
  buildOwnerReadGrantForManifest: (manifest: LexicalManifest) => LexicalGrant;
  getOwnerSubjectId: () => string | null;
  /** Whose search it is, when the owner asks. Without it, SQLite asks for each list and field alone. */
  ownerPerson?: PersonScope;
  /** Set when the owner searches a part of their data; see owner-search-scope.ts. */
  searchScope?: OwnerSearchScope | undefined;
  resolveGrantManifest: (
    actor: SearchTokenInfo
  ) =>
    | Promise<{ manifest: LexicalManifest; storageBinding?: { connector_instance_id?: string | null } }>
    | { manifest: LexicalManifest; storageBinding?: { connector_instance_id?: string | null } };
  resolveOwnerManifestFromScope: (
    scope: JsonObject
  ) =>
    | Promise<{ manifest?: LexicalManifest | null; storageBinding?: { connector_instance_id?: string | null } }>
    | { manifest?: LexicalManifest | null; storageBinding?: { connector_instance_id?: string | null } };
  resolveOwnerScopeForConnector: (connectorId: string) => JsonObject;
  resolveOwnerVisibleConnectorIds: () => Promise<string[]> | string[];
}
type SearchRunArgs = SearchRunOptions & {
  opts?: JsonObject & {
    lexicalRetrievalCapability?: SearchLexicalAdvertisement | null;
    lexicalRetrievalSupported?: boolean;
  };
  req: SearchRequest;
  tokenInfo: SearchTokenInfo;
};
interface PlanFilter {
  filters: ReturnType<typeof compileRequestFilters>;
  streamName: string;
}
type CandidateRecordRow = LexicalDbRow & { record_key: string };
type LexicalConnectorPlan = SearchLexicalConnectorPlan & {
  manifest: LexicalManifest;
  grant: LexicalGrant;
  planEntries: LexicalQueryPlanEntry[];
};
interface LexicalDbRow extends Record<string, unknown> {
  connector_id?: string;
  connector_instance_id?: string;
  created_at?: string;
  emitted_at?: string;
  fields_fingerprint?: string | null;
  id?: number | string;
  n?: number | string;
  plan_hash?: string;
  query?: string;
  record_json?: string | null;
  record_key?: string;
  results_json?: string;
  rowid?: number | string;
  score?: number | string | null;
  snapshot_id?: string;
  snippet_text?: string | null;
  sql?: string;
  stream?: string;
}

function getOne<R extends Record<string, unknown> = LexicalDbRow>(
  query: Parameters<typeof dbGetOne>[0],
  params: Parameters<typeof dbGetOne>[1] = []
): R | null {
  return dbGetOne<R>(query, params);
}

function getMany<R extends Record<string, unknown> = LexicalDbRow>(
  query: Parameters<typeof dbGetMany>[0],
  params: Parameters<typeof dbGetMany>[1],
  options: Parameters<typeof dbGetMany>[2]
) {
  return dbGetMany<R>(query, params, options);
}

async function runSequential<T>(values: Iterable<T>, operation: (value: T) => Promise<void>): Promise<void> {
  let chain = Promise.resolve();
  for (const value of values) {
    chain = chain.then(() => operation(value));
  }
  await chain;
}

async function getConnectorManifest(connectorId: string): Promise<LexicalManifest | null> {
  const auth = await import(new URL("./auth.ts", import.meta.url).href);
  return (await auth.getConnectorManifest(connectorId)) as unknown as LexicalManifest | null;
}

function* iterateDynamicSqlAcknowledged<R extends Record<string, unknown> = LexicalDbRow>(
  sql: string,
  params: Parameters<typeof dbIterateDynamicSqlAcknowledged>[1] = []
): Generator<R, void, unknown> {
  yield* dbIterateDynamicSqlAcknowledged<R>(sql, params);
}
const NOOP_LEXICAL_LOG = (): void => {
  // Deliberately silent when no backfill logger is supplied.
};

let activeLexicalBackfillCount = 0;
let nextLexicalBackfillJobId = 1;
let lexicalBackfillPhaseHook: LexicalBackfillPhaseHook = null;

interface LexicalBackfillManifestStream {
  absentStream?: string;
  name: string;
  query?: { search?: { lexical_fields?: string[] } };
}

type LexicalBackfillManifest = LexicalManifest & { connector_id: string; streams: LexicalBackfillManifestStream[] };

interface LexicalBackfillOptions {
  /**
   * Storage generation this backfill belongs to (default: the generation when it
   * starts). Every write re-checks it, so a backfill that outlives a storage
   * close and re-init cannot write into the new database.
   */
  generation?: number;
  log?: (message?: unknown) => void;
  manifest?: LexicalBackfillManifest;
  /**
   * Drop stored streams the manifest does not name. Only correct when the
   * manifest is the connector's FULL stream list; a scope-pinned manifest
   * (search-index-reconcile) passes `false` or it deletes every healthy
   * sibling stream. Default `true`.
   */
  orphanStreamCleanup?: boolean;
  signal?: AbortSignal | null;
  /**
   * Repair mode compares canonical and indexed content when no records changed,
   * or whenever needsFullCheck is set. Default false.
   */
  verifyContent?: boolean;
  needsFullCheck?: boolean;
}

/** Test-only phase seam for deterministic registration/backfill ordering. */
export function __setLexicalBackfillPhaseHookForTest(hook: LexicalBackfillPhaseHook) {
  lexicalBackfillPhaseHook = typeof hook === "function" ? hook : null;
}

async function maybeLexicalBackfillPhaseForTest(point: string, context: JsonObject): Promise<void> {
  await lexicalBackfillPhaseHook?.(point, context);
}

async function assertLexicalBackfillManifestCurrent(
  connectorId: string,
  manifest: LexicalBackfillManifest
): Promise<void> {
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction((client) =>
      assertConnectorManifestStreamSubsetWithClient(client, connectorId, manifest as unknown as Record<string, unknown>)
    );
    return;
  }
  assertConnectorManifestStreamSubsetSync(connectorId, manifest as unknown as Record<string, unknown>);
}

/** A stream reset ended the pass: its saved cursor and index writes belong to a record history that no longer exists. */
class LexicalPassSupersededByResetError extends Error {
  constructor(connectorInstanceId: string) {
    super(`lexical backfill superseded: records of ${connectorInstanceId} were reset after the pass began`);
  }
}

/** The connection's record-reset generation, as the pass sees it; it changes only when a stream reset commits. */
async function readLexicalResetEpoch(connectorInstanceId: string): Promise<string> {
  if (isPostgresStorageBackend()) {
    return await withPostgresTransaction((client) => readPostgresRecordResetGeneration(client, connectorInstanceId));
  }
  return readSqliteLexicalResetEpoch(connectorInstanceId);
}

function readSqliteLexicalResetEpoch(connectorInstanceId: string): string {
  const row = getOne<{ reset_generation: string }>(referenceQueries.recordsDeleteGetRecordResetGeneration, [
    connectorInstanceId,
  ]);
  return String(row?.reset_generation ?? "0");
}

/**
 * Each bounded repair mutation shares its instance lock and manifest publication fence.
 * `resetEpoch` is the reset generation the pass began under; it is read again inside
 * the transaction, under the same instance lock a stream reset takes, so a pass that
 * began before a reset can neither move the new history's saved position nor write
 * index rows for records the reset removed.
 */
async function withLexicalBackfillWrite(
  connectorId: string,
  connectorInstanceId: string,
  generation: number,
  expected: LexicalBackfillManifestStream | { absentStream: string },
  sqliteWrite: () => void,
  postgresWrite: (client: PostgresTransactionClient) => Promise<unknown>,
  resetEpoch: string | null = null
): Promise<void> {
  const manifest = { connector_id: connectorId, streams: [expected] };
  await withConnectorInstanceWrite(
    connectorInstanceId,
    async () => {
      if (isPostgresStorageBackend()) {
        await withPostgresBulkTransaction(
          async (client) => {
            if ("absentStream" in expected) {
              await assertConnectorManifestStreamAbsentWithClient(client, connectorId, expected.absentStream);
            } else {
              await assertConnectorManifestStreamSubsetWithClient(client, connectorId, manifest);
            }
            if (resetEpoch !== null && (await readPostgresRecordResetGeneration(client, connectorInstanceId)) !== resetEpoch) {
              throw new LexicalPassSupersededByResetError(connectorInstanceId);
            }
            await maybeLexicalBackfillPhaseForTest("before-derived-dml", { connectorId, connectorInstanceId });
            assertCurrentStorageGeneration(generation);
            await postgresWrite(client);
          },
          { lockConnectorInstanceId: connectorInstanceId }
        );
      } else {
        transaction(() => {
          assertCurrentStorageGeneration(generation);
          if ("absentStream" in expected) {
            assertConnectorManifestStreamAbsentSync(connectorId, expected.absentStream);
          } else {
            assertConnectorManifestStreamSubsetSync(connectorId, manifest);
          }
          if (resetEpoch !== null && readSqliteLexicalResetEpoch(connectorInstanceId) !== resetEpoch) {
            throw new LexicalPassSupersededByResetError(connectorInstanceId);
          }
          sqliteWrite();
        });
      }
    },
    undefined,
    { background: true, phase: "lexical-backfill" }
  );
}

const lexicalBackfillJobs = new Map<string, LexicalBackfillJob>();

function publicLexicalBackfillJob(job: LexicalBackfillJob) {
  return {
    active_jobs: activeLexicalBackfillCount,
    connector_id: job.connectorId,
    id: job.id,
    indexed_rows: job.indexedRows,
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

function latestLexicalBackfillJob(): LexicalBackfillJob | null {
  let latest: LexicalBackfillJob | null = null;
  for (const job of lexicalBackfillJobs.values()) {
    if (!latest || job.updatedAt > latest.updatedAt) {
      latest = job;
    }
  }
  return latest;
}

function updateLexicalBackfillJob(job: LexicalBackfillJob, patch: Partial<LexicalBackfillJob>): LexicalBackfillJob {
  const updated: LexicalBackfillJob = {
    ...job,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  lexicalBackfillJobs.set(updated.id, updated);
  return updated;
}

export function isLexicalIndexBackfillActive() {
  return activeLexicalBackfillCount > 0;
}

export function getLexicalIndexBackfillProgress() {
  const job = latestLexicalBackfillJob();
  return job ? publicLexicalBackfillJob(job) : null;
}

/**
 * Honest public index_state for capabilities.lexical_retrieval (I7:
 * public parity with the pre-existing semantic_retrieval.index_state).
 * Mirrors search-semantic.ts's computeIndexState's shape ('built' |
 * 'building' | 'stale') and precedence (an active backfill always wins
 * over the dirty-backlog check, same as semantic's isSemanticIndexBackfillActive
 * short-circuit).
 *
 * "stale" is derived from the scope-dirty backlog (search_index_dirty),
 * not a fingerprint/backend-identity comparison the way semantic's version
 * is: lexical has no analogous "embedding backend changed" concept, and
 * after this design's I2 fix, a nonempty dirty backlog IS the accurate
 * signal that at least one scope's lexical index has not yet been proven
 * in sync with its durable records.
 */
export async function computeLexicalIndexState(): Promise<"built" | "building" | "stale"> {
  if (isLexicalIndexBackfillActive()) {
    return "building";
  }
  const dirtyCount = await countDirtySearchIndexScopes();
  return dirtyCount > 0 ? "stale" : "built";
}

function resolveLexicalConnectorInstanceId(connectorId: string, connectorInstanceId: string | null = null): string {
  if (typeof connectorInstanceId === "string" && connectorInstanceId.trim()) {
    return connectorInstanceId.trim();
  }
  return makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, connectorId);
}

// ─── Lexical index/meta/snapshot store (one adapter selected per backend) ───
//
// Domain-local store for the structurally-identical index, meta, and snapshot
// drift seams: each method is the SAME conceptual op differing only by SQL
// dialect. Dialect SQL/queries move VERBATIM; adapters return RAW rows (or
// perform the write) and any row-shaping stays caller-side. The backend is
// selected ONCE per op via isPostgresStorageBackend(), mirroring the existing
// VectorIndex / BlobStore precedent. The multi-statement rebuild loop, the
// PG-only upsert field-map decomposition, and the SQLite dynamic JSON-path
// count scan are NOT part of this store; they keep their honest per-call
// branch because they differ in more than dialect.
const postgresSearchIndexStore: LexicalSearchStore = {
  indexCountByStream: ({ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string }) =>
    postgresLexicalIndexCountByStream({ connectorInstanceId, stream }),
  indexDelete: ({
    connectorId,
    connectorInstanceId,
    stream,
    recordKey,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    stream: string;
    recordKey: string;
  }) => postgresLexicalIndexDelete({ connectorId, connectorInstanceId, recordKey, stream }),
  indexDeleteByStream: ({
    connectorId,
    connectorInstanceId,
    stream,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    stream: string;
  }) => postgresLexicalIndexDeleteByConnectorStream({ connectorId, connectorInstanceId, stream }),
  async loadSnapshotRow(snapshotId: string): Promise<LexicalSnapshotRow | null> {
    const { rows } = await postgresQuery(
      `
      SELECT snapshot_id, query_digest AS query, plan_hash, results_json::text AS results_json, created_at
      FROM lexical_search_snapshots
      WHERE snapshot_id = $1
      `,
      [snapshotId]
    );
    return (rows[0] as LexicalSnapshotRow | undefined) ?? null;
  },
  metaGetFingerprint: ({ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string }) =>
    postgresLexicalMetaGetFingerprint({ connectorInstanceId, stream }),
  metaListStreamsForConnector: ({ connectorInstanceId }: { connectorInstanceId: string }) =>
    postgresLexicalMetaListStreamsForConnector({ connectorInstanceId }) as Promise<Array<{ stream: string }>>,
  metaUpsertFingerprint: ({
    connectorId,
    connectorInstanceId,
    stream,
    fieldsFingerprint,
    updatedAt,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    stream: string;
    fieldsFingerprint: string;
    updatedAt: string;
  }) =>
    postgresLexicalMetaUpsertFingerprint({ connectorId, connectorInstanceId, fieldsFingerprint, stream, updatedAt }),
  async persistSnapshot({
    snapshotId,
    query,
    planHash,
    resultsJson,
  }: {
    snapshotId: string;
    query: string;
    planHash: string;
    resultsJson: string;
  }): Promise<void> {
    await postgresQuery(
      `
      INSERT INTO lexical_search_snapshots(snapshot_id, query_digest, plan_hash, results_json, created_at)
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
  recordsCountNonDeleted: ({ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string }) =>
    postgresLexicalRecordsCountNonDeleted({ connectorInstanceId, stream }),
};

/**
 * Removes every SQLite index row of one connection's stream, and what the index remembers about it.
 *
 * The full-text table runs with `secure-delete`, which rewrites each removed term in place. That is right for one record
 * and takes seconds for a whole stream, so it is off here. The setting is stored in the database and is switched inside
 * the removal's own transaction, so a rollback restores it. `finally` covers a caller that catches the error and goes on
 * inside the same transaction. Used by every removal of a whole stream: a stream reset, a connector or connection
 * removal (both through `lexicalIndexDeleteByConnectorStream`) and the backfill's cleanup of an undeclared or changed
 * stream.
 */
function removeSqliteLexicalStream(connectorInstanceId: string, stream: string): void {
  writeTransaction(() => {
    setSqliteLexicalSecureDelete(false);
    try {
      exec(referenceQueries.searchIndexDeleteByStream, [connectorInstanceId, stream]);
      exec(referenceQueries.searchMetaDeleteByStream, [connectorInstanceId, stream]);
    } finally {
      setSqliteLexicalSecureDelete(true);
    }
  });
}

const sqliteSearchIndexStore: LexicalSearchStore = {
  indexCountByStream: ({ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string }) => {
    const row = getOne(referenceQueries.searchIndexCountByStream, [connectorInstanceId, stream]);
    return Number(row?.n || 0);
  },
  indexDelete: ({
    connectorInstanceId,
    stream,
    recordKey,
  }: {
    connectorInstanceId: string;
    stream: string;
    recordKey: string;
  }) => {
    exec(referenceQueries.searchIndexDeleteByRecordKey, [connectorInstanceId, stream, recordKey]);
  },
  indexDeleteByStream: ({ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string }) => {
    removeSqliteLexicalStream(connectorInstanceId, stream);
  },
  loadSnapshotRow: (snapshotId: string) =>
    getOne<LexicalSnapshotRow>(referenceQueries.searchSnapshotsGetById, [snapshotId]),
  metaGetFingerprint: ({ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string }) =>
    getOne<LexicalMetaRow>(referenceQueries.searchMetaGetFingerprintByStream, [connectorInstanceId, stream]),
  metaListStreamsForConnector: ({ connectorInstanceId }: { connectorInstanceId: string }) =>
    allowUnboundedReadAcknowledged(referenceQueries.searchMetaListStreamsForConnector, [connectorInstanceId]) as Array<{
      stream: string;
    }>,
  metaUpsertFingerprint: ({
    connectorId,
    connectorInstanceId,
    stream,
    fieldsFingerprint,
    updatedAt,
  }: {
    connectorId: string;
    connectorInstanceId: string;
    stream: string;
    fieldsFingerprint: string;
    updatedAt: string;
  }) => {
    exec(referenceQueries.searchMetaUpsertFingerprint, [
      connectorId,
      connectorInstanceId,
      stream,
      fieldsFingerprint,
      updatedAt,
    ]);
  },
  persistSnapshot: ({
    snapshotId,
    query,
    planHash,
    resultsJson,
  }: {
    snapshotId: string;
    query: string;
    planHash: string;
    resultsJson: string;
  }) => {
    exec(referenceQueries.searchSnapshotsInsert, [snapshotId, query, planHash, resultsJson, nowIso()]);
  },
  recordsCountNonDeleted: ({ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string }) => {
    const row = getOne(referenceQueries.searchRecordsCountNonDeleted, [connectorInstanceId, stream]);
    return Number(row?.n || 0);
  },
};

function getSearchIndexStore(): LexicalSearchStore {
  return isPostgresStorageBackend() ? postgresSearchIndexStore : sqliteSearchIndexStore;
}

// ─── Index maintenance (called from records.js) ────────────────────────────

export interface ComputedLexicalFields {
  declared: string[];
  fields: Record<string, string>;
  publicationManifest: { connector_id: string; streams: LexicalManifestStream[] };
}

/**
 * Computes the lexical field values a record's declared `lexical_fields`
 * require. Cheap (no embedding I/O, unlike the semantic counterpart) but
 * kept as its own step for the same reason: callers combine this with
 * `computeSemanticEntries` (search-semantic.ts) and pass BOTH to a SINGLE
 * version-gated transaction (`records.ts`'s `maintainRecordIndexesWithinPermit`)
 * so lexical and semantic publish/delete land atomically together, gated on
 * ONE re-read of `records.version` — never as two independently-gated CAS
 * transactions, which would let a newer write's own publish interleave
 * between this record's lexical and semantic halves and leave the two index
 * families pointing at different versions. Returns `null` when the stream
 * declares no lexical fields. See
 * harden-connector-instance-write-fence-transaction-native.
 */
export async function computeLexicalFields({
  connectorId,
  stream,
  data,
  declaredFields,
  storedManifest,
}: {
  connectorId: string;
  stream: string;
  data?: JsonObject | null;
  declaredFields?: string[];
  /** The stored manifest, when the caller has read it for several records. The publish checks that it still holds. */
  storedManifest?: LexicalManifest | null;
}): Promise<ComputedLexicalFields | null> {
  const manifest = storedManifest === undefined ? await getConnectorManifest(connectorId) : storedManifest;
  const manifestStream = manifest?.streams.find((candidate) => candidate.name === stream) as
    | LexicalManifestStream
    | undefined;
  const storedFields = manifestStream?.query?.search?.lexical_fields;
  const declared = declaredFields ?? (Array.isArray(storedFields) && storedFields.length > 0 ? storedFields : null);
  if (!declared) {
    return null;
  }
  if (
    declaredFields !== undefined &&
    manifest &&
    fingerprintSearchFields(declared) !== fingerprintSearchFields(storedFields ?? [])
  ) {
    throw new Error("lexical manifest changed before input computation");
  }
  // Freeze the full stream that supplied the fields, independently of semantic participation.
  const publicationManifest = {
    connector_id: connectorId,
    streams: [structuredClone(manifestStream ?? { name: stream, query: { search: { lexical_fields: declared } } })],
  };
  const fields = Object.fromEntries(
    declared
      .map((field): [string, unknown] => [field, data?.[field]])
      .filter(([, value]) => typeof value === "string" && value.length > 0)
  ) as Record<string, string>;
  return { declared, fields, publicationManifest };
}

/**
 * Applies already-computed lexical field values using the CALLER's existing
 * Postgres transaction client — no version check, no transaction of its
 * own. See `computeLexicalFields`'s header: the caller owns the single
 * version-gated transaction both this and the semantic equivalent write
 * into.
 */
export async function applyLexicalFieldsWithClient(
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
    computed: ComputedLexicalFields;
  }
): Promise<void> {
  await assertConnectorManifestStreamSubsetWithClient(client, connectorId, computed.publicationManifest);
  await postgresLexicalIndexPublishWithClient(client, {
    connectorId,
    connectorInstanceId,
    fields: computed.fields,
    recordKey,
    stream,
  });
  await postgresLexicalMetaUpsertFingerprintWithClient(client, {
    connectorId,
    connectorInstanceId,
    fieldsFingerprint: lexicalIndexFingerprint(computed.declared),
    stream,
    updatedAt: new Date().toISOString(),
  });
}

export interface LexicalGroupRecord {
  computed: ComputedLexicalFields;
  entries: { document: string; field: string; recordKey: string; text: string; version: number }[];
  recordKey: string;
  version: number;
}

/** The index rows of several records' computed fields, with the words of each text. Writes nothing. */
export async function lexicalGroupEntries(
  records: readonly { computed: ComputedLexicalFields; recordKey: string; version: number }[]
): Promise<LexicalGroupRecord[]> {
  const entries = await withPostgresSearchDocuments(
    records.flatMap(({ computed, recordKey, version }) =>
      lexicalTextEntries(computed.fields).map(({ field, value }) => ({ field, recordKey, text: value, version }))
    )
  );
  const byKey = new Map<string, LexicalGroupRecord["entries"]>(records.map((record) => [record.recordKey, []]));
  for (const entry of entries) {
    byKey.get(entry.recordKey)?.push(entry);
  }
  return records.map((record) => ({ ...record, entries: byKey.get(record.recordKey) ?? [] }));
}

/** `applyLexicalFieldsWithClient` for several current records of one stream, in a fixed number of statements. */
export async function applyLexicalFieldsGroupWithClient(
  client: PostgresTransactionClient,
  {
    connectorId,
    connectorInstanceId,
    records,
    stream,
  }: { connectorId: string; connectorInstanceId: string; records: readonly LexicalGroupRecord[]; stream: string }
): Promise<void> {
  const first = records[0];
  if (!first) {
    return;
  }
  await assertPublicationManifestsWithClient(client, connectorId, records);
  const entries = records.flatMap((record) => record.entries);
  await postgresLexicalIndexInsertManyWithClient(client, { connectorId, connectorInstanceId, entries, stream });
  await postgresLexicalIndexPrunePageWithClient(client, { connectorInstanceId, entries, pageRecords: records, stream });
  await postgresLexicalMetaUpsertFingerprintWithClient(client, {
    connectorId,
    connectorInstanceId,
    fieldsFingerprint: lexicalIndexFingerprint(first.computed.declared),
    stream,
    updatedAt: new Date().toISOString(),
  });
}

/** Postgres client-scoped lexical delete — see `applyLexicalFieldsWithClient`'s header. */
export async function applyLexicalDeleteWithClient(
  client: PostgresTransactionClient,
  { connectorInstanceId, stream, recordKey }: { connectorInstanceId: string; stream: string; recordKey: string }
): Promise<void> {
  await postgresLexicalIndexDeleteWithClient(client, { connectorInstanceId, recordKey, stream });
}

/**
 * Applies already-computed lexical field values synchronously for the
 * SQLite backend, from INSIDE the caller's own `writeTransaction` callback
 * (must be fully synchronous). See `applyLexicalFieldsWithClient`'s header
 * for why this is not independently version-gated.
 */
export function applyLexicalFieldsSync({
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
  computed: ComputedLexicalFields;
}): void {
  assertConnectorManifestStreamSubsetSync(connectorId, computed.publicationManifest);
  exec(referenceQueries.searchIndexDeleteByRecordKey, [connectorInstanceId, stream, recordKey]);
  for (const field of computed.declared) {
    const value = computed.fields[field];
    if (typeof value !== "string" || value.length === 0) {
      continue;
    }
    exec(referenceQueries.searchIndexInsertRow, [connectorId, connectorInstanceId, stream, recordKey, field, value]);
  }
  exec(referenceQueries.searchMetaUpsertFingerprint, [
    connectorId,
    connectorInstanceId,
    stream,
    lexicalIndexFingerprint(computed.declared),
    new Date().toISOString(),
  ]);
}

/** SQLite synchronous lexical delete — see `applyLexicalFieldsSync`'s header. */
export function applyLexicalDeleteSync({
  connectorInstanceId,
  stream,
  recordKey,
}: {
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
}): void {
  exec(referenceQueries.searchIndexDeleteByRecordKey, [connectorInstanceId, stream, recordKey]);
}

/**
 * Delete all FTS rows for an entire (connector_id, stream). Called on
 * deleteAllRecords (the owner-authenticated reset path).
 */
export async function lexicalIndexDeleteByConnectorStream({
  connectorId,
  connectorInstanceId,
  stream,
}: {
  connectorId: string;
  connectorInstanceId?: string | null;
  stream: string;
}): Promise<void> {
  const resolvedConnectorInstanceId = resolveLexicalConnectorInstanceId(connectorId, connectorInstanceId);
  await getSearchIndexStore().indexDeleteByStream({
    connectorId,
    connectorInstanceId: resolvedConnectorInstanceId,
    stream,
  });
}

// ─── Drift-detect + backfill ───────────────────────────────────────────────

/**
 * Backfill the FTS5 index for one (connector_id, stream) by re-reading every
 * non-deleted record. Used by the higher-level rebuild paths below.
 *
 * Internal helper — callers should prefer `lexicalIndexBackfillForManifest`
 * which handles the per-stream loop, the manifest lookup of declared fields,
 * and the drift check that decides whether a rebuild is needed at all.
 */
async function rebuildLexicalFetchRecordsPage(
  usePostgres: boolean,
  {
    resolvedConnectorInstanceId,
    stream,
    after,
    maxVersion,
    limit,
  }: {
    after: LexicalScanPosition;
    limit: number;
    maxVersion: number;
    resolvedConnectorInstanceId: string;
    stream: string;
  }
): Promise<readonly LexicalRecordRow[]> {
  return usePostgres
    ? ((await postgresLexicalRecordsPageAfterVersion({
        afterRecordKey: after.recordKey,
        afterVersion: after.version,
        connectorInstanceId: resolvedConnectorInstanceId,
        limit,
        maxVersion,
        stream,
      })) as unknown as readonly LexicalRecordRow[])
    : (getMany(
        referenceQueries.searchRecordsPageAfterVersion,
        [
          resolvedConnectorInstanceId,
          stream,
          after.version,
          after.version,
          after.recordKey,
          after.version,
          after.recordKey,
          maxVersion,
        ],
        { limit }
      ).rows as unknown as readonly LexicalRecordRow[]);
}

/**
 * Where a scan of one stream stands, in `(version, record_key)` order. A
 * version is not unique in the schema, so a page can end inside a group of
 * rows that share one; `recordKey` is null when the scan stands before
 * everything at `version + 1`.
 */
interface LexicalScanPosition {
  recordKey: string | null;
  version: number;
}

async function lexicalRecordsMaxVersion(connectorInstanceId: string, stream: string): Promise<number> {
  if (isPostgresStorageBackend()) {
    return await postgresLexicalRecordsMaxVersion({ connectorInstanceId, stream });
  }
  return Number(getOne<{ max_version: number }>(referenceQueries.searchRecordsMaxVersion, [connectorInstanceId, stream])?.max_version ?? 0);
}

function writeSqliteLexicalPage({
  connectorId,
  connectorInstanceId,
  stream,
  entries,
  pageRows,
  throughVersion,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  entries: readonly LexicalIndexEntry[];
  pageRows: readonly LexicalRecordRow[];
  /** The position to save with the page; null for a full pass, which saves it when it publishes. */
  throughVersion: number | null;
}): void {
  transaction(() => {
    const keys = [...new Set(pageRows.map((row) => row.record_key))];
    const expected = new Map(entries.map((entry) => [JSON.stringify([entry.recordKey, entry.field]), entry.text]));
    const currentByKey = new Map(
      pageRows.map((row) => [
        row.record_key,
        getOne<CurrentLexicalBackfillRow>(referenceQueries.recordsIngestGetCurrentRecordState, [
          connectorInstanceId,
          stream,
          row.record_key,
        ]),
      ])
    );
    const pageRowsByKey = new Map(pageRows.map((row) => [row.record_key, row]));
    const kept = new Set<string>();
    let afterRowId = 0;
    for (;;) {
      const existing = getMany(
        referenceQueries.searchIndexPageByRecordKeysAfterRowid,
        [connectorInstanceId, stream, afterRowId, JSON.stringify(keys)],
        { limit: CONTENT_CHECK_PAGE }
      ).rows as { rowid: number; record_key: string; field: string; text: string }[];
      if (existing.length === 0) {
        break;
      }
      preserveMatchingSqliteLexicalRows(existing, expected, pageRowsByKey, currentByKey, kept, {
        connectorInstanceId,
        stream,
      });
      afterRowId = existing.at(-1)?.rowid ?? afterRowId;
    }
    insertMissingSqliteLexicalRows({ connectorId, connectorInstanceId, currentByKey, entries, kept, stream });
    // Same transaction as the page's index write: the saved position never runs ahead of the index.
    if (throughVersion !== null) {
      exec(referenceQueries.searchMetaAdvancePosition, [throughVersion, connectorInstanceId, stream, throughVersion]);
    }
  });
}

function preserveMatchingSqliteLexicalRows(
  existing: readonly { rowid: number; record_key: string; field: string; text: string }[],
  expected: ReadonlyMap<string, string>,
  pageRows: ReadonlyMap<string, LexicalRecordRow>,
  currentByKey: ReadonlyMap<string, CurrentLexicalBackfillRow | null>,
  kept: Set<string>,
  scope: { connectorInstanceId: string; stream: string }
): void {
  for (const row of existing) {
    const pair = JSON.stringify([row.record_key, row.field]);
    const pageRow = pageRows.get(row.record_key);
    const current = currentByKey.get(row.record_key);
    if (!(pageRow && current) || current.version !== Number(pageRow.version)) {
      continue;
    }
    if (expected.get(pair) === row.text && !kept.has(pair)) {
      kept.add(pair);
    } else {
      exec(referenceQueries.searchIndexDeleteByRowid, [
        row.rowid,
        scope.connectorInstanceId,
        scope.stream,
        row.record_key,
        row.field,
        row.text,
      ]);
    }
  }
}

function insertMissingSqliteLexicalRows({
  connectorId,
  connectorInstanceId,
  stream,
  entries,
  currentByKey,
  kept,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  entries: readonly LexicalIndexEntry[];
  currentByKey: ReadonlyMap<string, CurrentLexicalBackfillRow | null>;
  kept: ReadonlySet<string>;
}): void {
  for (const entry of entries) {
    if (kept.has(JSON.stringify([entry.recordKey, entry.field]))) {
      continue;
    }
    const current = currentByKey.get(entry.recordKey);
    if (!current || current.deleted || current.version !== entry.version) {
      continue;
    }
    exec(referenceQueries.searchIndexInsertRow, [
      connectorId,
      connectorInstanceId,
      stream,
      entry.recordKey,
      entry.field,
      entry.text,
    ]);
  }
}

/**
 * Parse one records page into the lexical rows it contributes. The returned
 * counters are page deltas: corrupt JSON still advances the cursor and scan
 * count, but contributes no index rows.
 *
 * @returns {{
 *   entries: Array<{recordKey: string, field: string, text: string}>,
 *   lastId: number,
 *   lastVersion: number,
 *   scannedRecords: number,
 *   indexEntries: number,
 * }}
 */
function parseLexicalIndexRecordsPage(
  rows: readonly LexicalRecordRow[],
  declaredFields: readonly string[]
): {
  entries: LexicalIndexEntry[];
  indexEntries: number;
  lastId: number;
  lastVersion: number;
  scannedRecords: number;
} {
  let lastId = 0;
  let lastVersion = 0;
  let scannedRecords = 0;
  const entries: LexicalIndexEntry[] = [];

  for (const row of rows) {
    lastId = Number(row.id);
    lastVersion = Number(row.version);
    scannedRecords += 1;
    // A tombstone contributes no index rows; the page writer removes the record's old ones.
    if (row.deleted === true || row.deleted === 1) {
      continue;
    }
    let data: JsonObject | null;
    try {
      data = row.record_json ? JSON.parse(row.record_json) : null;
    } catch {
      // Skip corrupt rows — the index just won't have them; the source
      // record stays intact for whoever needs to repair it.
      continue;
    }
    const version = Number(row.version);
    for (const field of declaredFields) {
      const value = data?.[field];
      if (typeof value !== "string" || value.length === 0) {
        continue;
      }
      entries.push({ field, recordKey: row.record_key, text: value, version });
    }
  }

  return { entries, indexEntries: entries.length, lastId, lastVersion, scannedRecords };
}

async function pruneStaleSqliteLexicalRows(
  connectorId: string,
  mStream: LexicalBackfillManifestStream,
  connectorInstanceId: string,
  generation: number,
  resetEpoch: string,
  stream: string,
  declaredFields: readonly string[],
  pages: PageTurns
): Promise<void> {
  const declared = new Set(declaredFields);
  let after = { record_key: "", rowid: 0 };
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: pages are sequential by construction.
    await pages.next();
    await maybeLexicalBackfillPhaseForTest("orphan-sweep-piece", { connectorInstanceId, stream });
    const page = getMany(referenceQueries.searchIndexPageAfterKey, [connectorInstanceId, stream, after.record_key, after.rowid], {
      limit: CONTENT_CHECK_PAGE,
    }).rows as { rowid: number; record_key: string; field: string }[];
    if (page.length === 0) {
      return;
    }
    const keys = [...new Set(page.map((row) => row.record_key))];
    const liveRows = getMany(
      referenceQueries.searchRecordsLiveKeysByRecordKeys,
      [connectorInstanceId, stream, JSON.stringify(keys)],
      {
        limit: keys.length,
      }
    ).rows as { record_key: string }[];
    const live = new Set(liveRows.map((row) => row.record_key));
    const stale = page.filter((row) => !(live.has(row.record_key) && declared.has(row.field)));
    if (stale.length > 0) {
      await writeWithRetries(pages, () =>
        pruneStaleSqliteLexicalPage({
          connectorId,
          connectorInstanceId,
          declaredFields: declared,
          generation,
          mStream,
          resetEpoch,
          rows: stale,
          stream,
        })
      );
    }
    after = page.at(-1) ?? after;
  }
}

async function pruneStaleSqliteLexicalPage({
  connectorId,
  mStream,
  connectorInstanceId,
  generation,
  resetEpoch,
  stream,
  declaredFields,
  rows,
}: {
  connectorId: string;
  mStream: LexicalBackfillManifestStream;
  connectorInstanceId: string;
  generation: number;
  resetEpoch: string;
  stream: string;
  declaredFields: ReadonlySet<string>;
  rows: readonly { rowid: number; record_key: string; field: string }[];
}): Promise<void> {
  await maybeLexicalBackfillPhaseForTest("after-stale-page-check", { connectorInstanceId, stream });
  await withLexicalBackfillWrite(
    connectorId,
    connectorInstanceId,
    generation,
    mStream,
    () => {
      for (const candidate of rows) {
        const currentIndexRow = getOne<{ rowid: number; record_key: string; field: string; text: string }>(
          referenceQueries.searchIndexRowByIdentity,
          [candidate.rowid, connectorInstanceId, stream, candidate.record_key, candidate.field]
        );
        if (
          !currentIndexRow ||
          isSqliteLexicalRowCanonical(currentIndexRow, declaredFields, stream, connectorInstanceId)
        ) {
          continue;
        }
        exec(referenceQueries.searchIndexDeleteByRowid, [
          currentIndexRow.rowid,
          connectorInstanceId,
          stream,
          currentIndexRow.record_key,
          currentIndexRow.field,
          currentIndexRow.text,
        ]);
      }
    },
    () => Promise.reject(new Error("SQLite stale prune requires SQLite")),
    resetEpoch
  );
}

function isSqliteLexicalRowCanonical(
  indexRow: { record_key: string; field: string; text: string },
  declaredFields: ReadonlySet<string>,
  stream: string,
  connectorInstanceId: string
): boolean {
  if (!declaredFields.has(indexRow.field)) {
    return false;
  }
  const currentRecord = getOne<CurrentLexicalBackfillRow>(referenceQueries.recordsIngestGetCurrentRecordState, [
    connectorInstanceId,
    stream,
    indexRow.record_key,
  ]);
  if (!currentRecord || currentRecord.deleted || typeof currentRecord.record_json !== "string") {
    return false;
  }
  try {
    const data = JSON.parse(currentRecord.record_json) as JsonObject;
    return data[indexRow.field] === indexRow.text;
  } catch {
    return false;
  }
}

/**
 * Index every record of a stream that changed after `fromVersion` (records.version
 * is the stream-wide change sequence; deletes are tombstones), one page at a
 * time. A catch-up saves each page's version as the stream's position in the
 * same transaction as the page's index write, so an interrupted attempt
 * continues from the last finished page.
 *
 * A full pass (`fullPassFingerprint` set) runs under an unfinished metadata
 * marker and writes no incremental position. The caller publishes the field
 * fingerprint and completed position together (`publishLexicalPass`) only
 * after the leftover-row sweep has finished. An aborted pass leaves the
 * unfinished marker, so either field declaration requires a full pass again.
 *
 * Every write is fenced by `resetEpoch`, the reset generation the pass began under.
 */
interface LexicalPassResult {
  indexedRows: number;
  throughVersion: number;
}

/** Mark a full pass as unfinished (`throughVersion` null), or publish a finished one: field fingerprint and position in one fenced statement. */
async function publishLexicalPass({
  connectorId,
  connectorInstanceId,
  fieldsFingerprint,
  generation,
  mStream,
  resetEpoch,
  stream,
  throughVersion,
}: {
  connectorId: string;
  connectorInstanceId: string;
  fieldsFingerprint: string;
  generation: number;
  mStream: LexicalBackfillManifestStream;
  resetEpoch: string;
  stream: string;
  throughVersion: number | null;
}): Promise<void> {
  const updatedAt = new Date().toISOString();
  await withLexicalBackfillWrite(
    connectorId,
    connectorInstanceId,
    generation,
    mStream,
    () => {
      exec(referenceQueries.searchMetaPublishPass, [connectorId, connectorInstanceId, stream, fieldsFingerprint, updatedAt, throughVersion]);
    },
    (client) =>
      postgresLexicalMetaPublishPassWithClient(client, {
        connectorId,
        connectorInstanceId,
        fieldsFingerprint,
        stream,
        throughVersion,
        updatedAt,
      }),
    resetEpoch
  );
}

async function indexLexicalChangesForStream({
  connectorId,
  mStream,
  connectorInstanceId,
  generation,
  stream,
  declaredFields,
  fromVersion,
  throughMaxVersion,
  fullPassFingerprint,
  resetEpoch,
  pages,
  afterContentCheck = false,
  recordsToScan = null,
  progressJob = null,
  signal = null,
}: {
  connectorId: string;
  mStream: LexicalBackfillManifestStream;
  connectorInstanceId: string | null;
  generation: number;
  stream: string;
  declaredFields: readonly string[];
  fromVersion: number;
  /** The newest version this pass reads; later writes belong to the next pass (their dirty mark keeps the scope queued). */
  throughMaxVersion: number;
  fullPassFingerprint: string | null;
  resetEpoch: string;
  pages: PageTurns;
  /** The pass has just compared the whole index with the records; if it ends here, the next one compares it all again. */
  afterContentCheck?: boolean;
  recordsToScan?: number | null;
  progressJob?: LexicalBackfillJob | null;
  signal?: AbortSignal | null;
}): Promise<LexicalPassResult> {
  const resolvedConnectorInstanceId = resolveLexicalConnectorInstanceId(connectorId, connectorInstanceId);
  const usePostgres = isPostgresStorageBackend();
  // A duplicated declared field would emit two entries for one
  // (record_key, field) and make the Postgres upsert fail ("cannot affect row
  // a second time"); the table holds one row per (record, field). Only
  // top-level string values are indexed -- array/object values contribute none.
  const fields = Array.from(new Set(declaredFields));
  // Do not clear the SQLite stream before scanning. Its page writer is
  // write-elided for matching rows, so retries retain completed work.

  // Stream the records page-by-page so we don't pull the whole table into
  // memory on big stores.
  const PAGE = usePostgres
    ? CONTENT_CHECK_PAGE
    : Math.max(1, Math.min(CONTENT_CHECK_PAGE, Math.floor(800 / Math.max(fields.length, 1))));
  let after: LexicalScanPosition = { recordKey: null, version: fromVersion };
  let scanned = 0;
  let indexed = 0;
  // Index at most `limit` records after `after`. It moves the pass on only after its write
  // has committed, so a cancelled statement is answered by calling it again with a smaller limit.
  async function rebuildPage(limit: number, restartClock: () => void): Promise<{ done: boolean }> {
    // Cancellation hook: signaled when the CLI is shutting down so the
    // backfill releases the WAL writer before `closeDb()` runs. Checked
    // between page transactions only — interrupting mid-transaction would
    // leave SQLite to roll the whole page back, which is what we want
    // anyway, but releasing on a clean page boundary keeps progress
    // restartable.
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("lexical backfill aborted");
    }
    await pages.next();
    restartClock();
    // UNFENCED scan + field extraction: no connector-instance writer-admission
    // slot held here. This is the expensive/unbounded-duration part of a
    // rebuild (arbitrarily large record counts); holding a shared admission
    // slot across it is what starved unrelated live ingest in the UAT
    // startup-backfill incident. Matches records.ts's
    // maintainRecordIndexesWithinPermit: "expensive/unlocked compute first
    // ... THEN one short transaction."
    const rows = await rebuildLexicalFetchRecordsPage(usePostgres, {
      after,
      limit,
      maxVersion: throughMaxVersion,
      resolvedConnectorInstanceId,
      stream,
    });
    if (rows.length === 0) {
      // Reached after a full page (`recordKey` is set): this empty read proves every row through `after.version`
      // was read, so the whole version group is complete. The page itself could save only one version below,
      // because its last version might have continued; save the proven position now, fenced like a page write.
      if (fullPassFingerprint === null && after.recordKey !== null) {
        const provenThrough = after.version;
        await withLexicalBackfillWrite(
          connectorId,
          resolvedConnectorInstanceId,
          generation,
          mStream,
          () => {
            exec(referenceQueries.searchMetaAdvancePosition, [
              provenThrough,
              resolvedConnectorInstanceId,
              stream,
              provenThrough,
            ]);
          },
          async (client) => {
            await postgresLexicalMetaAdvancePositionWithClient(client, {
              connectorInstanceId: resolvedConnectorInstanceId,
              stream,
              throughVersion: provenThrough,
            });
          },
          resetEpoch
        );
      }
      return { done: true };
    }
    await maybeLexicalBackfillPhaseForTest("after-page-fetch", {
      connectorInstanceId: resolvedConnectorInstanceId,
      stream,
    });
    const { entries, indexEntries, scannedRecords } = parseLexicalIndexRecordsPage(rows, fields);
    const lastRow = rows.at(-1);
    const nextVersion = Number(lastRow?.version);
    const done = rows.length < limit;
    // A full page can end inside a group of rows sharing one version, so the
    // saved position stops one below it and a restart reads the whole group
    // again (indexing a row twice changes nothing). A short page is the end of
    // what this pass reads, so its version is complete.
    const completeThrough = done ? nextVersion : nextVersion - 1;
    // A full pass saves no position until it publishes.
    const savedThrough = fullPassFingerprint === null ? completeThrough : null;
    const postgresEntries = usePostgres ? await withPostgresSearchDocuments(entries) : [];
    // Validate the declaration and current record versions in the same
    // bounded transaction as this page's inserts and related pruning.
    await withLexicalBackfillWrite(
      connectorId,
      resolvedConnectorInstanceId,
      generation,
      mStream,
      () =>
        writeSqliteLexicalPage({
          connectorId,
          connectorInstanceId: resolvedConnectorInstanceId,
          entries,
          pageRows: rows,
          stream,
          throughVersion: savedThrough,
        }),
      async (client) => {
        // The wait for the writer slot is over: only now does the time say how fast the database is.
        restartClock();
        await postgresLexicalIndexInsertManyWithClient(client, {
          connectorId,
          connectorInstanceId: resolvedConnectorInstanceId,
          entries: postgresEntries,
          stream,
        });
        await postgresLexicalIndexPrunePageWithClient(client, {
          connectorInstanceId: resolvedConnectorInstanceId,
          entries,
          pageRecords: rows.map((row) => ({ recordKey: row.record_key, version: Number(row.version) })),
          stream,
        });
        if (savedThrough !== null) {
          await postgresLexicalMetaAdvancePositionWithClient(client, {
            connectorInstanceId: resolvedConnectorInstanceId,
            stream,
            throughVersion: savedThrough,
          });
        }
      },
      resetEpoch
    );
    after = { recordKey: String(lastRow?.record_key), version: nextVersion };
    scanned += scannedRecords;
    indexed += indexEntries;
    await maybeLexicalBackfillPhaseForTest("after-page-upsert", {
      connectorInstanceId: resolvedConnectorInstanceId,
      stream,
    });
    if (progressJob) {
      progressJob = updateLexicalBackfillJob(progressJob, {
        indexedRows: indexed,
        recordsScanned: scanned,
        recordsTotal: recordsToScan,
      });
    }
    return { done };
  }
  const budget: BulkChunkBudget = { chunkSize: PAGE, maxChunkSize: PAGE };
  for (;;) {
    // SQLite has no statement limit, so its pages keep their size.
    const { done } = await runWithinStatementBudget(
      usePostgres ? budget : { chunkSize: PAGE },
      PAGE,
      rebuildPage,
      async (failures, refusal) => {
        // Behind a busy source, wait only with work to lose. A first page has none and a catch-up saved its
        // position: they end here, so that one busy source does not hold up the repair of the others. On
        // PostgreSQL, a pass that began with a check of the whole index has that to lose until its end.
        const losesWork = (usePostgres && afterContentCheck) || (fullPassFingerprint !== null && scanned > 0);
        return (refusal === "too_slow" || losesWork) && (await waitToRetryPage(pages, failures));
      }
    );
    if (done) {
      return { indexedRows: indexed, throughVersion: after.version };
    }
  }
}

/** Do one write of a pass that has no size of its own, with the same second tries as a page. */
async function writeWithRetries(pages: PageTurns, write: () => Promise<void>, losesWork = true): Promise<void> {
  await runWithinStatementBudget(
    { chunkSize: 1 },
    1,
    write,
    async (failures, refusal) => (refusal === "too_slow" || losesWork) && (await waitToRetryPage(pages, failures))
  );
}

/**
 * Remove index rows whose record is gone without a tombstone (or whose field is
 * no longer declared), in pieces: each piece is one key range of at most
 * CONTENT_CHECK_PAGE rows, read without a lock, then removed in its own short
 * transaction. The writer slot and instance lock are free between pieces, and the
 * key reached is the only progress state, held in this call.
 */
async function sweepLexicalOrphans({
  connectorId,
  connectorInstanceId,
  declaredFields,
  generation,
  mStream,
  pages,
  resetEpoch,
  stream,
}: {
  connectorId: string;
  connectorInstanceId: string;
  declaredFields: readonly string[];
  generation: number;
  mStream: LexicalBackfillManifestStream;
  pages: PageTurns;
  resetEpoch: string;
  stream: string;
}): Promise<void> {
  if (!isPostgresStorageBackend()) {
    await pruneStaleSqliteLexicalRows(connectorId, mStream, connectorInstanceId, generation, resetEpoch, stream, declaredFields, pages);
    return;
  }
  const declared = new Set(declaredFields);
  let after: { field: string; recordKey: string } | null = null;
  const sweepPiece = async (limit: number, restartClock: () => void): Promise<{ done: boolean }> => {
    await pages.next();
    restartClock();
    await maybeLexicalBackfillPhaseForTest("orphan-sweep-piece", { connectorInstanceId, stream });
    const page: Array<{ field: string; record_key: string }> = await postgresLexicalIndexKeysPageAfter({
      after,
      connectorInstanceId,
      limit,
      stream,
    });
    const last = page.at(-1);
    if (!last) {
      return { done: true };
    }
    const live = await postgresLexicalLiveRecordKeys({
      connectorInstanceId,
      recordKeys: Array.from(new Set(page.map((row) => row.record_key))),
      stream,
    });
    const through = { field: last.field, recordKey: last.record_key };
    if (page.some((row) => !(live.has(row.record_key) && declared.has(row.field)))) {
      await maybeLexicalBackfillPhaseForTest("after-stale-page-check", { connectorInstanceId, stream });
      await withLexicalBackfillWrite(
        connectorId,
        connectorInstanceId,
        generation,
        mStream,
        () => {
          throw new Error("PostgreSQL orphan sweep requires PostgreSQL");
        },
        async (client) => {
          restartClock();
          await postgresLexicalIndexSweepRangeWithClient(client, {
            after,
            connectorInstanceId,
            declaredFields,
            stream,
            through,
          });
        },
        resetEpoch
      );
    }
    after = through;
    return { done: false };
  };
  const budget: BulkChunkBudget = { chunkSize: CONTENT_CHECK_PAGE, maxChunkSize: CONTENT_CHECK_PAGE };
  let done = false;
  while (!done) {
    ({ done } = await runWithinStatementBudget(budget, CONTENT_CHECK_PAGE, sweepPiece, (failures) =>
      waitToRetryPage(pages, failures)
    ));
  }
}

async function lexicalMetaGetFingerprint({
  connectorInstanceId,
  stream,
}: {
  connectorInstanceId: string;
  stream: string;
}): Promise<LexicalMetaRow | null> {
  return await getSearchIndexStore().metaGetFingerprint({ connectorInstanceId, stream });
}

async function deleteLexicalBackfillStream(
  connectorId: string,
  connectorInstanceId: string,
  generation: number,
  stream: string,
  expected: LexicalBackfillManifestStream | { absentStream: string }
): Promise<void> {
  await maybeLexicalBackfillPhaseForTest("before-stream-cleanup", { connectorInstanceId, stream });
  await withLexicalBackfillWrite(
    connectorId,
    connectorInstanceId,
    generation,
    expected,
    () => removeSqliteLexicalStream(connectorInstanceId, stream),
    (client) =>
      postgresLexicalIndexDeleteByConnectorStreamWithClient(client, { connectorId, connectorInstanceId, stream })
  );
}

async function lexicalMetaListStreamsForConnector({
  connectorInstanceId,
}: {
  connectorInstanceId: string;
}): Promise<Array<{ stream: string }>> {
  return await getSearchIndexStore().metaListStreamsForConnector({ connectorInstanceId });
}

async function lexicalIndexCountByStream({
  connectorInstanceId,
  stream,
}: {
  connectorInstanceId: string;
  stream: string;
}): Promise<number> {
  return await getSearchIndexStore().indexCountByStream({ connectorInstanceId, stream });
}

async function lexicalRecordsCountNonDeleted({
  connectorInstanceId,
  stream,
}: {
  connectorInstanceId: string;
  stream: string;
}): Promise<number> {
  return await getSearchIndexStore().recordsCountNonDeleted({ connectorInstanceId, stream });
}

async function resolveLexicalBackfillConnectorInstanceIds({
  connectorId,
  manifest,
}: {
  connectorId: string;
  manifest: LexicalManifest;
}): Promise<string[]> {
  const pinned = manifest.storage_binding?.connector_instance_id || manifest.connector_instance_id;
  if (pinned) {
    return [resolveLexicalConnectorInstanceId(connectorId, pinned)];
  }

  // Unpinned backfill is install-wide maintenance. Enumerate storage bindings
  // here without using the per-person search read scope: every one whose saved
  // records can be read, so paused and disconnected ones too.
  type Binding = { connector_instance_id: string };
  const bindings = isPostgresStorageBackend()
    ? (await postgresQuery<Binding>(
        `SELECT connector_instance_id
         FROM connector_instances
         WHERE connector_id = $1 AND status = ANY($2::text[])
         ORDER BY connector_instance_id ASC`,
        [connectorId, READABLE_CONNECTION_STATUSES]
      )).rows
    : [...iterate<Binding>(referenceQueries.searchBackfillActiveInstances, [connectorId])];
  // A connector nobody has a connection to has nothing to index. Naming the install owner's default
  // connection here would add an index scope for a connection that does not exist.
  return bindings.map(({ connector_instance_id }) => connector_instance_id);
}

const CONTENT_CHECK_PAGE = 500;

/**
 * Repair mode: does every live record have exactly the index rows its declared
 * fields imply? One bounded keyset traversal (each DB statement touches at most
 * CONTENT_CHECK_PAGE keys, indexed, no whole-stream join/hash/sort, no snapshot
 * held between pages). Reads are not one snapshot: a concurrent write can yield
 * a false "differs", which only triggers the idempotent rebuild; a false "matches"
 * is covered by that write's own dirty mark (the clear is revision-fenced).
 * The other direction, index rows with no live record, is `sweepLexicalOrphans`.
 */
async function lexicalCanonicalRowsMatchIndex(scope: {
  connectorInstanceId: string;
  declaredFields: readonly string[];
  pages: PageTurns;
  stream: string;
}): Promise<boolean> {
  if (isPostgresStorageBackend()) {
    return await canonicalRowsMatchIndex(scope);
  }
  return await sqliteCanonicalRowsMatchIndex(scope);
}

async function sqliteCanonicalRowsMatchIndex({
  connectorInstanceId,
  declaredFields,
  pages,
  stream,
}: {
  connectorInstanceId: string;
  declaredFields: readonly string[];
  pages: PageTurns;
  stream: string;
}): Promise<boolean> {
  let afterId = 0;
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: keyset pages are sequential by construction.
    await pages.next();
    await maybeLexicalBackfillPhaseForTest("content-check-page", { connectorInstanceId, stream });
    const pageLimit = Math.max(1, Math.min(CONTENT_CHECK_PAGE, Math.floor(800 / Math.max(declaredFields.length, 1))));
    const rows = getMany(referenceQueries.searchRecordsPageNonDeleted, [connectorInstanceId, stream, afterId], {
      limit: pageLimit,
    }).rows as unknown as readonly LexicalRecordRow[];
    if (rows.length === 0) {
      return true;
    }
    const { entries, lastId } = parseLexicalIndexRecordsPage(rows, declaredFields);
    const expected = new Map(entries.map((entry) => [JSON.stringify([entry.recordKey, entry.field]), entry.text]));
    const keys = rows.map((row) => row.record_key);
    const actual =
      keys.length === 0
        ? []
        : (getMany(referenceQueries.searchIndexRowsByRecordKeys, [connectorInstanceId, stream, JSON.stringify(keys)], {
            limit: Math.max(expected.size + 1, 1),
          }).rows as { record_key: string; field: string; text: string }[]);
    const actualPairs = new Set<string>();
    for (const row of actual) {
      const pair = JSON.stringify([row.record_key, row.field]);
      if (actualPairs.has(pair) || expected.get(pair) !== row.text) {
        return false;
      }
      actualPairs.add(pair);
    }
    if (actualPairs.size !== expected.size) {
      return false;
    }
    afterId = lastId;
  }
}

async function canonicalRowsMatchIndex({
  connectorInstanceId,
  declaredFields,
  pages,
  stream,
}: {
  connectorInstanceId: string;
  declaredFields: readonly string[];
  pages: PageTurns;
  stream: string;
}): Promise<boolean> {
  let afterId = 0;
  // One page, then the place moves on. A page that PostgreSQL cancels is read again from the same place, so the records
  // before it are not checked a second time. The check reads without a lock anyway: a list that changes between two tries
  // is no different from one that changes between two pages.
  const checkPage = async (limit: number, restartClock: () => void): Promise<"differs" | "matches" | "more"> => {
    await pages.next();
    restartClock();
    const rows = (await postgresLexicalRecordsPageNonDeleted({
      afterId,
      connectorInstanceId,
      limit,
      stream,
    })) as unknown as readonly LexicalRecordRow[];
    await maybeLexicalBackfillPhaseForTest("content-check-page", { connectorInstanceId, stream });
    if (rows.length === 0) {
      return "matches";
    }
    const { entries, lastId } = parseLexicalIndexRecordsPage(rows, declaredFields);
    const expected = new Map(entries.map((entry) => [JSON.stringify([entry.recordKey, entry.field]), entry.text]));
    const actual = await postgresLexicalIndexRowsForKeys({
      connectorInstanceId,
      recordKeys: rows.map((row) => row.record_key),
      stream,
    });
    if (actual.length !== expected.size) {
      return "differs";
    }
    if (actual.some((row) => expected.get(JSON.stringify([row.record_key, row.field])) !== row.value)) {
      return "differs";
    }
    afterId = lastId;
    return "more";
  };
  const budget: BulkChunkBudget = { chunkSize: CONTENT_CHECK_PAGE, maxChunkSize: CONTENT_CHECK_PAGE };
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: keyset pages are sequential by construction.
    const outcome = await runWithinStatementBudget(budget, CONTENT_CHECK_PAGE, checkPage, (failures) =>
      waitToRetryPage(pages, failures)
    );
    if (outcome !== "more") {
      return outcome === "matches";
    }
  }
}

/**
 * Drift-detect + rebuild the lexical index for every participating stream of
 * a manifest. Idempotent and safe to call repeatedly.
 *
 * Why this exists: write-path maintenance (computeLexicalFields/
 * applyLexicalFieldsWithClient/Sync et al) only keeps records that arrived
 * AFTER the manifest declared lexical_fields in sync. It cannot help with
 * records that already existed when the extension was enabled, or with
 * streams whose lexical_fields declaration changed across a restart. This
 * pass closes that gap.
 *
 * Called from:
 *   - startServer (native mode: backfills the configured native connector)
 *   - registerConnector (polyfill mode: backfills the connector being
 *     registered or updated)
 *
 * Catching up is positional. Each (instance, stream) saves, in
 * lexical_search_meta.indexed_through_version, the records.version its index is
 * complete through (written in the same transaction as each page's index
 * write). records.version is the stream-wide change sequence, so a catch-up
 * reads only records changed after it; deletes arrive as tombstones. A full
 * pass publishes its fingerprint and position together only after its pages and
 * its leftover-row sweep have finished, never earlier. A full pass from the first record runs only when
 *
 *   1. the declared lexical_fields fingerprint changed (an in-place rebuild;
 *      the live index cannot be built beside, so status says "rebuilding"),
 *   2. no position was saved yet (a stream indexed before positions existed),
 *   3. the saved position is ahead of the stream's newest version (reset), or
 *   4. repair mode (reconcile) finds missing or altered rows while nothing new arrived.
 *
 * Index rows left for records removed without a tombstone are removed only by
 * the repair-mode sweep (nothing new arrived), in pieces. Every write is fenced
 * by the record-reset generation the pass began under.
 *
 * Row counts are not evidence: they say nothing while ingest runs.
 *
 * Streams that previously participated but no longer declare
 * lexical_fields are also handled here: their stale index rows and meta
 * fingerprint are dropped so subsequent searches don't return ghost hits.
 *
 * Logging is via the optional `log` callback so tests can stay quiet.
 */
// Process one manifest stream during a backfill pass: drop stale index/meta for
// a stream that no longer participates, or (re)build the lexical index when its
// declared-field fingerprint changed or the on-disk index has drifted. Pure
// index-maintenance mechanics — no grant/auth logic. Threads the mutable
// `progressJob` in and returns the updated job so the caller keeps accumulating
// progress. Early-returns (the former `continue`s) simply yield the job
// unchanged for that stream.
async function backfillLexicalStream({
  connectorId,
  connectorInstanceId,
  generation,
  mStream,
  stream,
  pages,
  progressJob,
  log,
  signal,
  verifyContent,
  needsFullCheck,
}: {
  verifyContent: boolean;
  needsFullCheck: boolean;
  connectorId: string;
  connectorInstanceId: string;
  generation: number;
  mStream: LexicalBackfillManifestStream;
  stream: string;
  pages: PageTurns;
  progressJob: LexicalBackfillJob;
  log: (message?: unknown) => void;
  signal: AbortSignal | null;
}): Promise<LexicalBackfillJob> {
  const declaredFields = mStream.query?.search?.lexical_fields;
  const isParticipating = Array.isArray(declaredFields) && declaredFields.length > 0;

  if (!isParticipating) {
    // Stream is in the manifest but does not participate. If a prior
    // version declared lexical_fields for it, drop the stale index +
    // meta so historical data doesn't keep matching against a field set
    // that's no longer declared.
    // Check the index rows too: a prior partial cleanup can delete the meta
    // row and leave index rows behind, and those must still be removed.
    const hasStaleState =
      Boolean(await lexicalMetaGetFingerprint({ connectorInstanceId, stream })) ||
      (await lexicalIndexCountByStream({ connectorInstanceId, stream })) > 0;
    if (hasStaleState) {
      log(
        `[PDPP] Lexical index: stream='${stream}' connector='${connectorId}' ` +
          "no longer declares lexical_fields — dropping stale index + meta"
      );
      await deleteLexicalBackfillStream(
        connectorId,
        connectorInstanceId,
        generation,
        stream,
        mStream.absentStream ? { absentStream: mStream.absentStream } : mStream
      );
    }
    return progressJob;
  }
  progressJob = updateLexicalBackfillJob(progressJob, {
    indexedRows: 0,
    manifestStreamsChecked: Math.min(progressJob.manifestStreamsChecked + 1, progressJob.manifestStreamsTotal),
    phase: "checking",
    recordsScanned: 0,
    recordsTotal: null,
    stream,
  });

  const newFingerprint = lexicalIndexFingerprint(declaredFields);
  // The reset generation is read before anything else the pass trusts (saved position,
  // newest version, pages), and every write below re-checks it under the instance lock.
  const resetEpoch = await readLexicalResetEpoch(connectorInstanceId);

  const fingerprintRow = await lexicalMetaGetFingerprint({ connectorInstanceId, stream });
  const persistedFingerprint = fingerprintRow?.fields_fingerprint ?? null;
  const fingerprintChanged = persistedFingerprint !== newFingerprint;
  const savedPosition =
    fingerprintRow?.indexed_through_version === null || fingerprintRow?.indexed_through_version === undefined
      ? null
      : Number(fingerprintRow.indexed_through_version);
  // A stream without a position was never complete, so the walk leaves it to its own pass.
  if (savedPosition !== null && oldWordsPassesHeld() && onlyWordsAreOld(persistedFingerprint, newFingerprint)) {
    if (verifyContent) {
      // From the queue: the error keeps the ticket for a later round.
      throw new LexicalWordsUpgradePendingError(stream);
    }
    // From a registration: the start-up pass after the walk catches this stream up, or rebuilds it if the walk failed.
    return progressJob;
  }

  // Catching up reads only what changed after the saved position. A full pass
  // (from the first record) is needed only when no position was saved yet
  // (a stream indexed before positions existed, or a new one), when the field
  // set changed, when the saved position is ahead of the stream's newest
  // version (the stream was reset), or in explicit repair mode when an indexed
  // record's rows are missing or differ. A row count is no evidence either way
  // while ingest runs.
  const declaredUnique = Array.from(new Set(declaredFields));
  const newestVersion = await lexicalRecordsMaxVersion(connectorInstanceId, stream);
  let fullPass = fingerprintChanged || savedPosition === null || savedPosition > newestVersion;
  // Non-ingest dirtiness requires an exact check even if newer records exist.
  // Ingest alone can use the cheaper position-based catch-up. With no newer
  // records, retain the existing repair check for unaccounted drift.
  const checksContent = !fullPass && verifyContent && (needsFullCheck || savedPosition === newestVersion);
  if (checksContent) {
    if (await lexicalCanonicalRowsMatchIndex({ connectorInstanceId, declaredFields: declaredUnique, pages, stream })) {
      await sweepLexicalOrphans({
        connectorId,
        connectorInstanceId,
        declaredFields: declaredUnique,
        generation,
        mStream,
        pages,
        resetEpoch,
        stream,
      });
      if (savedPosition === newestVersion) return progressJob;
    } else {
      fullPass = true;
    }
  }
  if (!(fullPass || (savedPosition !== null && savedPosition < newestVersion))) {
    return progressJob;
  }

  const recordCount = fullPass ? await lexicalRecordsCountNonDeleted({ connectorInstanceId, stream }) : null;
  progressJob = updateLexicalBackfillJob(progressJob, {
    indexedRows: 0,
    phase: fullPass ? "rebuilding" : "catching-up",
    recordsScanned: 0,
    recordsTotal: recordCount,
    stream,
  });

  if (fullPass) {
    log(
      fingerprintChanged
        ? `[PDPP] Lexical index field-set change for ${connectorId} stream='${stream}' ` +
            `(was=${persistedFingerprint ?? "null"}, now=${newFingerprint}) — rebuilding`
        : `[PDPP] Lexical index for ${connectorId} stream='${stream}' has no usable saved position ` +
            `(saved=${savedPosition ?? "none"}, newest=${newestVersion}) — rebuilding once`
    );
    await maybeLexicalBackfillPhaseForTest("before-meta-publication", { connectorInstanceId, stream });
    // No declaration has this fingerprint, so a start after an interruption runs
    // the full pass again, with the earlier fields as with the new ones. It is
    // written before the first page replaces an entry.
    const unfinishedFingerprint = "lexical-rebuild-incomplete";
    if (persistedFingerprint !== unfinishedFingerprint || savedPosition !== null) {
      await writeWithRetries(pages, () =>
        publishLexicalPass({
          connectorId,
          connectorInstanceId,
          fieldsFingerprint: unfinishedFingerprint,
          generation,
          mStream,
          resetEpoch,
          stream,
          // As everywhere: a stream without a position was never complete.
          throughVersion: null,
        }),
        // The first write of the pass: behind a busy source it ends here, as a first page does.
        isPostgresStorageBackend() && checksContent
      );
    }
  }

  const { indexedRows, throughVersion } = await indexLexicalChangesForStream({
    afterContentCheck: checksContent,
    connectorId,
    connectorInstanceId,
    declaredFields,
    fromVersion: fullPass ? 0 : (savedPosition ?? 0),
    fullPassFingerprint: fullPass ? newFingerprint : null,
    throughMaxVersion: newestVersion,
    generation,
    mStream,
    pages,
    progressJob,
    recordsToScan: recordCount,
    resetEpoch,
    signal,
    stream,
  });
  // A full pass trusts no earlier index state, so rows left for records removed
  // without a tombstone (or for fields no longer declared) go now, in pieces. A
  // catch-up needs no sweep: its deletes arrive as tombstones through the position.
  // The completed fingerprint and position are published only after the sweep:
  // an interruption before then leaves the unfinished marker, and the next
  // pass runs the full pass and the sweep again.
  if (fullPass) {
    await sweepLexicalOrphans({
      connectorId,
      connectorInstanceId,
      declaredFields: declaredUnique,
      generation,
      mStream,
      pages,
      resetEpoch,
      stream,
    });
    // One small write, but without it the whole pass is lost.
    await writeWithRetries(pages, () =>
      publishLexicalPass({
        connectorId,
        connectorInstanceId,
        fieldsFingerprint: newFingerprint,
        generation,
        mStream,
        resetEpoch,
        stream,
        throughVersion,
      })
    );
  }
  log(
    `[PDPP] Lexical index ${fullPass ? "rebuild" : "catch-up"} completed for ${connectorId} stream='${stream}' ` +
      `(indexed_rows=${indexedRows})`
  );
  return progressJob;
}

// Backfill every manifest stream for one connector instance, then remove any
// indexed streams no longer named by that manifest. The pass owns its complete
// effectful lifecycle and returns the accumulated progress job to its caller.
async function backfillLexicalConnectorInstance(
  connectorId: string,
  connectorInstanceId: string,
  generation: number,
  manifestStreams: LexicalBackfillManifestStream[],
  progressJob: LexicalBackfillJob,
  log: (message?: unknown) => void,
  signal: AbortSignal | null,
  orphanStreamCleanup: boolean,
  verifyContent: boolean,
  needsFullCheck: boolean
): Promise<LexicalBackfillJob> {
  // Track which streams we visited so we can detect "previously participated,
  // no longer participates" — those need their stale index rows and meta
  // fingerprint dropped.
  const visitedStreams = new Set<string>();

  let currentProgressJob = progressJob;
  await runSequential(manifestStreams, async (mStream) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("lexical backfill aborted");
    }
    const stream = mStream.name;
    if (typeof stream !== "string" || stream.length === 0) {
      return;
    }
    visitedStreams.add(stream);

    const rebuild = {
      stream: JSON.stringify([connectorInstanceId, stream]),
      // After a reset of the stream a rebuild replaces an older one, also with the same declaration.
      target: JSON.stringify([generation, await readLexicalResetEpoch(connectorInstanceId), mStream]),
    };
    currentProgressJob = await wordPages.run(rebuild, signal, (pages) =>
      backfillLexicalStream({
        connectorId,
        connectorInstanceId,
        generation,
        log,
        mStream,
        pages,
        progressJob: currentProgressJob,
        signal,
        stream,
        verifyContent,
        needsFullCheck,
      })
    );
  });
  currentProgressJob = updateLexicalBackfillJob(currentProgressJob, {
    indexedRows: 0,
    phase: "cleanup",
    recordsScanned: 0,
    recordsTotal: null,
    stream: null,
  });

  // Streams that previously had a meta row but are no longer in the
  // manifest at all (entire stream removed). Same cleanup as the
  // "no-longer-participating" case above.
  // REVIEWED-BOUNDED: lexical_search_meta is keyed by (connector_instance_id, stream)
  // and the stream count per connector is a small enumeration bounded by the
  // manifest, well below the @max_rows=1024 declared in the artifact.
  if (!orphanStreamCleanup) {
    return currentProgressJob;
  }
  const orphanRows = await lexicalMetaListStreamsForConnector({ connectorInstanceId });
  await runSequential(orphanRows, async (row) => {
    if (visitedStreams.has(row.stream)) {
      return;
    }
    log(
      `[PDPP] Lexical index: stream='${row.stream}' connector='${connectorId}' ` +
        "no longer in manifest — dropping stale index + meta"
    );
    await deleteLexicalBackfillStream(connectorId, connectorInstanceId, generation, row.stream, {
      absentStream: row.stream,
    });
  });

  return currentProgressJob;
}

export async function lexicalIndexBackfillForManifest({
  manifest,
  log = NOOP_LEXICAL_LOG,
  signal = null,
  orphanStreamCleanup = true,
  verifyContent = false,
  needsFullCheck = false,
  generation = currentStorageGeneration(),
}: LexicalBackfillOptions = {}): Promise<LexicalBackfillJob | undefined> {
  if (!(manifest?.connector_id && Array.isArray(manifest?.streams))) {
    return;
  }
  activeLexicalBackfillCount += 1;
  const participatingStreams = manifest.streams.filter((mStream) => {
    const declaredFields = (mStream as LexicalBackfillManifestStream).query?.search?.lexical_fields;
    return Array.isArray(declaredFields) && declaredFields.length > 0;
  }).length;
  let progressJob: LexicalBackfillJob = {
    connectorId: manifest.connector_id,
    id: `lexical_backfill_${nextLexicalBackfillJobId}`,
    indexedRows: 0,
    manifestStreamsChecked: 0,
    manifestStreamsTotal: participatingStreams,
    phase: "planning",
    recordsScanned: 0,
    recordsTotal: null,
    startedAt: new Date().toISOString(),
    stream: null,
    updatedAt: new Date().toISOString(),
  };
  nextLexicalBackfillJobId += 1;
  lexicalBackfillJobs.set(progressJob.id, progressJob);
  try {
    const connectorId = manifest.connector_id;
    const connectorInstanceIds = await resolveLexicalBackfillConnectorInstanceIds({ connectorId, manifest });
    progressJob = updateLexicalBackfillJob(progressJob, {
      manifestStreamsTotal: participatingStreams * connectorInstanceIds.length,
    });

    await runSequential(connectorInstanceIds, async (connectorInstanceId) => {
      await maybeLexicalBackfillPhaseForTest("before-instance-fence", {
        connectorId,
        connectorInstanceId,
      });
      // Removed-stream scopes carry an absence-fenced sentinel. Their
      // mutation validates absence inside the write transaction instead.
      if (!manifest.streams.every((stream) => stream.absentStream)) {
        await assertLexicalBackfillManifestCurrent(connectorId, manifest);
      }
      // Keep scans outside writer admission. Each bounded mutation below
      // validates the manifest inside its instance-locked transaction. A
      // concurrent ingest also advances the dirty revision, so this pass
      // cannot acknowledge a newer generation it did not repair.
      progressJob = await backfillLexicalConnectorInstance(
        connectorId,
        connectorInstanceId,
        generation,
        manifest.streams,
        progressJob,
        log,
        signal,
        orphanStreamCleanup,
        verifyContent,
        needsFullCheck
      );
    });
    return progressJob;
  } finally {
    activeLexicalBackfillCount = Math.max(0, activeLexicalBackfillCount - 1);
    lexicalBackfillJobs.delete(progressJob.id);
  }
}

// ─── Public-route entry point ──────────────────────────────────────────────

function deriveLexicalSearchInvocationContext({
  isOwner,
  tokenInfo,
  getOwnerSubjectId,
}: {
  isOwner: boolean;
  tokenInfo: SearchTokenInfo;
  getOwnerSubjectId: () => string | null;
}): { actor: SearchLexicalActor; ownerSubjectId: string | null } {
  if (!isOwner) {
    return {
      actor: {
        client_id: tokenInfo.client_id ?? null,
        grant: tokenInfo.grant ?? { streams: [] },
        grant_id: tokenInfo.grant_id ?? null,
        kind: "client",
        subject_id: tokenInfo.subject_id ?? null,
      },
      ownerSubjectId: null,
    };
  }

  // Resolve the owner subject id once so cross-binding fan-in helpers can
  // enumerate every owner-visible connection without piping the value
  // through each per-connector adapter call. Hosts SHOULD provide
  // `getOwnerSubjectId` explicitly; we fall back to the default owner
  // subject for tests that do not wire it.
  const actor: SearchLexicalActor = { kind: "owner", subject_id: tokenInfo.subject_id ?? null };
  const ownerSubjectId = typeof getOwnerSubjectId === "function" ? getOwnerSubjectId() : OWNER_AUTH_DEFAULT_SUBJECT_ID;

  return { actor, ownerSubjectId };
}

// Native dependencies wire the operation against the existing FTS5 / SQLite
// snapshot helpers. The operation owns the public-contract slice (allowlist,
// advertisement gate, mode planning, cursor format, slice math, envelope,
// disclosure data); this adapter keeps the native backend semantics together.
function createLexicalSearchNativeDependencies({
  advertisement,
  ownerSubjectId,
  tokenInfo,
  resolveOwnerVisibleConnectorIds,
  resolveOwnerScopeForConnector,
  resolveOwnerManifestFromScope,
  buildOwnerReadGrantForManifest,
  ownerPerson,
  searchScope,
  resolveGrantManifest,
}: SearchRunOptions & {
  advertisement: SearchLexicalAdvertisement | null;
  ownerSubjectId: string;
  tokenInfo: SearchTokenInfo;
}): SearchLexicalDependencies {
  return {
    buildOwnerReadGrantForManifest: (manifest) => buildOwnerReadGrantForManifest(manifest as LexicalManifest),
    buildSearchPlanForGrant: ({ manifest, grant, streamsFilter, filter, filteredStream, connectorId }) => {
      const typedManifest = manifest as LexicalManifest;
      const typedGrant = grant as LexicalGrant;
      const effectiveConnectorId = resolveClientBindingConnectorId({ connectorId, manifest: typedManifest });
      const connectorInstanceId = effectiveConnectorId
        ? resolveLexicalConnectorInstanceId(
            effectiveConnectorId,
            typedManifest.storage_binding?.connector_instance_id || typedManifest.connector_instance_id
          )
        : null;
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
      return buildSearchPlanForGrant({
        compiledFilter,
        connectorId: effectiveConnectorId ?? null,
        connectorInstanceId,
        grant: bindingScopedGrant,
        manifest: typedManifest,
        streamsFilter,
      });
    },
    buildSnapshot: (args) =>
      buildSnapshot({
        ...(args as { q: string; perConnectorPlans: LexicalConnectorPlan[]; isOwner: boolean }),
        readWindows: ownerPerson ? (search) => readSqliteFtsWindows({ ...search, person: ownerPerson }) : null,
      }),
    formatRecordUrl: searchRecordUrl,
    getAdvertisement: () => advertisement,
    listOwnerVisibleBindings: async () => {
      const connectorIds = await resolveOwnerVisibleConnectorIds();
      const bindings = await listReadableOwnerBindingsForConnectors({
        connectorIds,
        ownerSubjectId,
      });
      if (!searchScope) {
        return bindings;
      }
      const accountIds = await resolveCanonicalConnectorInstanceIdsForBindings({
        connectorInstanceIds: bindings.map((binding) => binding.connectorInstanceId),
        ownerSubjectId,
      });
      return bindingsInSearchScope(searchScope, bindings, accountIds);
    },
    listOwnerVisibleConnectorIds: () => resolveOwnerVisibleConnectorIds(),
    loadSnapshot: (snapshotId, query, authority) => loadSnapshot(snapshotId, query, authority),
    persistSnapshot: (snapshot) => persistSnapshot(snapshot),
    ...(ownerPerson && !isPostgresStorageBackend()
      ? { readShownHits: (hits, q) => readShownSqliteHits(hits, { person: ownerPerson, q }) }
      : {}),
    resolveClientBindings: async (clientActor, { connectionId }) => {
      const grantResolved = await resolveGrantManifest(tokenInfo);
      const baseManifest = grantResolved.manifest as LexicalManifest;
      // The grant's connector, by the same rule each binding is planned with.
      const connectorId = resolveClientBindingConnectorId({ manifest: baseManifest });
      const ownerSubjectIdForGrant =
        tokenInfo.grant?.subject?.id || tokenInfo.subject_id || OWNER_AUTH_DEFAULT_SUBJECT_ID;
      const grantStreams = clientActor?.grant?.streams || [];
      const authorizedInstanceIds = [...new Set(grantStreams.flatMap((stream) => stream.instance_ids || []))];
      const resolveLexicalFanInBindings = resolveFanInBindings as unknown as (args: {
        authorizedInstanceIds: string[];
        connectorId: string | null;
        connectorInstanceIdHint: string | null;
        ownerSubjectId: string;
        requestConnectionId: string | null;
      }) => Promise<Awaited<ReturnType<typeof resolveFanInBindings>>>;
      const { bindings } = await resolveLexicalFanInBindings({
        authorizedInstanceIds,
        connectorId,
        connectorInstanceIdHint: grantResolved.storageBinding?.connector_instance_id || null,
        ownerSubjectId: ownerSubjectIdForGrant,
        requestConnectionId: connectionId,
      });
      return bindings.map((b) => ({
        connectorInstanceId: b.connectorInstanceId,
        manifest: {
          ...baseManifest,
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
      if (grantResolved.storageBinding?.connector_instance_id) {
        return {
          ...grantResolved.manifest,
          storage_binding: {
            ...(grantResolved.manifest.storage_binding || {}),
            connector_instance_id: grantResolved.storageBinding.connector_instance_id,
          },
        };
      }
      return grantResolved.manifest;
    },
    resolveOwnerManifestForBinding: async (binding) => {
      try {
        const ownerScope = resolveOwnerScopeForConnector(binding.connectorId);
        // Pin the scope's storage binding to this specific connection so the
        // manifest resolver does not auto-pick a different one when multiple
        // bindings exist under the same connector.
        const pinnedScope = {
          ...ownerScope,
          storage_binding: {
            ...(ownerScope.storage_binding || {}),
            connector_id: binding.connectorId,
            connector_instance_id: binding.connectorInstanceId,
          },
        };
        const resolved = await resolveOwnerManifestFromScope(pinnedScope);
        const manifest = resolved.manifest ?? null;
        if (manifest) {
          return {
            ...manifest,
            storage_binding: {
              ...(manifest.storage_binding || {}),
              connector_instance_id: resolved.storageBinding?.connector_instance_id ?? binding.connectorInstanceId,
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
        const manifest = resolved.manifest ?? null;
        if (manifest && resolved.storageBinding?.connector_instance_id) {
          return {
            ...manifest,
            storage_binding: {
              ...(manifest.storage_binding || {}),
              connector_instance_id: resolved.storageBinding.connector_instance_id,
            },
          };
        }
        return manifest;
      } catch {
        // Skip connectors whose manifest cannot be resolved. The owner can
        // still read the others; one broken connector should not break the
        // whole search.
        return null;
      }
    },
  };
}

/**
 * The single helper the GET /v1/search route delegates to.
 *
 * Inputs: `req` (Fastify-style), `opts` (server opts including
 * lexicalRetrievalCapability), `tokenInfo` (from requireToken).
 *
 * Returns { envelope, disclosureData } so the route can emit the
 * disclosure.served spine event with consistent shape across modes.
 *
 * Throws errors with `code` set to `invalid_request`, `grant_stream_not_allowed`,
 * etc.; the route's existing rejectQuery / handleError paths shape them into
 * PDPP error envelopes.
 *
 * Per-mode behavior:
 *   - Client token: single grant + manifest. streams[] entries not in the
 *     grant are a hard error (grant_stream_not_allowed).
 *   - Owner token: cross-connector fan-out across every owner-visible
 *     connector. streams[] is a soft filter; an unknown stream name yields
 *     zero hits, not an error. No public connector_id parameter.
 */
export async function runLexicalSearch({
  req,
  opts,
  tokenInfo,
  resolveOwnerVisibleConnectorIds,
  resolveOwnerScopeForConnector,
  resolveOwnerManifestFromScope,
  buildOwnerReadGrantForManifest,
  ownerPerson,
  searchScope,
  resolveGrantManifest,
  getOwnerSubjectId,
}: SearchRunArgs): Promise<{ disclosureData: unknown; envelope: Record<string, unknown> }> {
  const isOwner = tokenInfo.pdpp_token_kind === "owner";
  const advertisement = resolveLexicalRetrievalAdvertisement(opts);
  const { actor, ownerSubjectId } = deriveLexicalSearchInvocationContext({
    getOwnerSubjectId,
    isOwner,
    tokenInfo,
  });
  const dependencies = createLexicalSearchNativeDependencies({
    advertisement,
    buildOwnerReadGrantForManifest,
    ...(isOwner && ownerPerson && { ownerPerson }),
    searchScope,
    ownerSubjectId: ownerSubjectId ?? OWNER_AUTH_DEFAULT_SUBJECT_ID,
    resolveGrantManifest,
    resolveOwnerManifestFromScope,
    resolveOwnerScopeForConnector,
    resolveOwnerVisibleConnectorIds,
    tokenInfo,
  } as SearchRunOptions & {
    advertisement: SearchLexicalAdvertisement | null;
    ownerSubjectId: string;
    tokenInfo: SearchTokenInfo;
  });

  let result: Awaited<ReturnType<typeof executeSearchLexical>>;
  const searchEnded = searchStarted();
  try {
    result = await executeSearchLexical({ actor, query: req.query }, dependencies);
  } catch (err) {
    if (err instanceof SearchLexicalRequestError) {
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
      url: "/v1/search",
      ...(result.envelope.next_cursor ? { next_cursor: result.envelope.next_cursor } : {}),
      data: result.envelope.data,
      // Carry the operation's canonical `meta` through to the REST response.
      // `meta` always carries recall disclosure (`count`, `count_accuracy`,
      // `recall`) per openspec/changes/disclose-lexical-recall-windows, plus
      // optional structured `warnings[]` (limit_clamped, deprecated_alias_used,
      // source_skipped_not_applicable). The guard stays defensive in case a
      // future operation revision omits it.
      ...(result.envelope.meta ? { meta: result.envelope.meta } : {}),
    },
  };
}

// ─── Pure helpers ──────────────────────────────────────────────────────────

/**
 * Parse and validate the v1 query-string allowlist.
 *
 * Thin delegating shim: the canonical implementation lives in
 * `operations/rs-search-lexical/index.ts`. Kept exported here so existing
 * callers (notably `lexical-retrieval.test.js`) and any third-party code
 * that imported the helper continue to compile, with the same error
 * shape (`Error` with `code` / `param`) the previous local implementation
 * produced.
 */
export function parseSearchParams(query: Record<string, unknown>): ReturnType<typeof parseSearchLexicalParams> {
  try {
    return parseSearchLexicalParams(query);
  } catch (err) {
    if (err instanceof SearchLexicalRequestError) {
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
 * Per-connector plan: `{ streamName, searchableFields[] }` with empty
 * intersections dropped.
 *
 * Field gating happens HERE — before any FTS5 query is issued. There is no
 * code path that asks the index about an unauthorized field. This is the
 * structural realization of the spec scenario "filter-later enforcement is
 * prohibited".
 *
 * `grant.streams[*].fields` semantics:
 *   - undefined / null / array(0) ⇒ "all fields authorized"
 *   - array(>=1) ⇒ explicit allowlist
 */
function compileSingleStreamSearchFilter({
  manifest,
  grant,
  streamName,
  filter,
}: {
  manifest: LexicalManifest;
  grant: LexicalGrant;
  streamName: string | null;
  filter: unknown;
}): PlanFilter | null {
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
    filters: compileRequestFilters(filter, streamGrant, manifestStream),
    streamName,
  };
}

function hasGrantRecordConstraints(streamGrant: LexicalGrantStream | null | undefined): boolean {
  return !!(
    streamGrant?.time_constraint ||
    (Array.isArray(streamGrant?.resources) && streamGrant.resources.length > 0)
  );
}

function needsCandidateRecordScan(
  streamGrant: LexicalGrantStream | null | undefined,
  compiledFilters: ReturnType<typeof compileRequestFilters> | null | undefined
): boolean {
  return !!(compiledFilters?.length || hasGrantRecordConstraints(streamGrant));
}

function allowedCandidateRecordKeysFromRows(
  rows: Iterable<CandidateRecordRow>,
  {
    streamGrant,
    manifestStream,
    compiledFilters,
  }: {
    streamGrant: LexicalGrantStream;
    manifestStream: LexicalManifestStream;
    compiledFilters: ReturnType<typeof compileRequestFilters>;
  }
): string[] {
  const allowed: string[] = [];
  for (const row of rows) {
    let data: JsonObject | null;
    try {
      data = row.record_json ? JSON.parse(row.record_json) : null;
    } catch {
      continue;
    }
    if (!passesGrantRecordConstraints(data, row.record_key, streamGrant, manifestStream)) {
      continue;
    }
    if (!passesRequestFilters(data, compiledFilters)) {
      continue;
    }
    allowed.push(row.record_key);
  }
  return allowed;
}

export function __filterLexicalCandidateRecordKeysForTest(
  rows: Iterable<{ record_json: string | null; record_key: string }>,
  streamGrant: LexicalGrantStream,
  manifestStream: LexicalManifestStream
): string[] {
  return allowedCandidateRecordKeysFromRows(rows, { compiledFilters: [], manifestStream, streamGrant });
}

const DAY_MS = 86_400_000;
const STORED_DATE_EDGE_SPACE = " \t\n\r\f\v";

/** The UTC day of a bound, moved by `days`; null where a day is not written with four digits for the year. */
function dayNearBound(bound: string, days: number): string | null {
  const instant = parseInstantParts(bound);
  if (instant === null) {
    return null;
  }
  const day = new Date(instant.ms + days * DAY_MS).toISOString();
  return /^\d{4}-/u.test(day) ? day.slice(0, 10) : null;
}

/**
 * A date range, roughly, for the database: the day a stored value is written with is at most one day from its UTC day.
 * It only leaves out records that `passesRequestFilters` refuses too; that function still decides about each one read.
 */
function roughDateRangeSql(filters: readonly CompiledFilter[], bind: (value: unknown) => string): string[] {
  return filters.flatMap((filter) =>
    filter.kind === "range"
      ? Object.entries(filter.typedOperators ?? {}).flatMap(([operator, bound]) => {
          const isLower = operator === "gte" || operator === "gt";
          const day = dayNearBound(bound, isLower ? -1 : 1);
          return day === null
            ? []
            : [
                `left(btrim(record_json->>${bind(filter.field)}, ${bind(STORED_DATE_EDGE_SPACE)}), 10) COLLATE "C" ${isLower ? ">=" : "<="} ${bind(day)}`,
              ];
        })
      : []
  );
}

/**
 * The records a limited search may look among: those that hold the words and pass the filter. The search asks for the
 * same words again, so leaving out the others here changes no answer. Without it, a date range in a large mailbox
 * brings every one of its records into this process.
 */
export async function buildPostgresCandidateRecordKeys({
  connectorInstanceId,
  streamName,
  streamGrant,
  manifestStream,
  compiledFilters,
  oldWords,
  q,
  searchableFields,
}: {
  connectorInstanceId: string;
  streamName: string;
  streamGrant: LexicalGrantStream;
  manifestStream: LexicalManifestStream;
  compiledFilters: ReturnType<typeof compileRequestFilters>;
  oldWords: boolean;
  q: string;
  searchableFields: readonly string[];
}): Promise<string[] | null> {
  if (!needsCandidateRecordScan(streamGrant, compiledFilters)) {
    return null;
  }
  const words = postgresWordQuery(q);
  if (words === null) {
    return [];
  }

  const where = ["connector_instance_id = $1", "stream = $2", "deleted = FALSE"];
  const binds: unknown[] = [connectorInstanceId, streamName];
  const bind = (value: unknown): string => `$${binds.push(value)}`;
  if (Array.isArray(streamGrant.resources) && streamGrant.resources.length > 0) {
    const placeholders = streamGrant.resources.map((_, index) => `$${binds.length + index + 1}`);
    where.push(`record_key IN (${placeholders.join(", ")})`);
    binds.push(...streamGrant.resources);
  }
  // The same match as `postgresLexicalSearch`, which reads these keys.
  const fields = searchableFields.length > 0 ? `AND lsi.field = ANY(${bind(searchableFields)}::text[])` : "";
  const document = `${bind(words.document)}::tsquery`;
  const match = oldWords ? `(${document} || plainto_tsquery('simple', ${bind(q)}))` : document;
  where.push(`record_key IN (SELECT lsi.record_key FROM lexical_search_index lsi
      WHERE lsi.connector_instance_id = $1 AND lsi.stream = $2 ${fields} AND lsi.document @@ ${match})`);
  where.push(...roughDateRangeSql(compiledFilters, bind));

  // REVIEWED-DYNAMIC: candidate-key scan includes a variable resources IN
  // clause and optional JS-side grant/filter predicates, so the SQL shape is
  // grant-dependent and cannot be a static registry artifact.
  const { rows } = await postgresQuery(
    `SELECT record_key, record_json::text AS record_json
     FROM records
     WHERE ${where.join(" AND ")}`,
    binds
  );

  return allowedCandidateRecordKeysFromRows(rows as CandidateRecordRow[], {
    compiledFilters,
    manifestStream,
    streamGrant,
  });
}

function buildCandidateRecordKeys({
  connectorInstanceId,
  streamName,
  streamGrant,
  manifestStream,
  compiledFilters,
}: {
  connectorInstanceId: string;
  streamName: string;
  streamGrant: LexicalGrantStream;
  manifestStream: LexicalManifestStream;
  compiledFilters: ReturnType<typeof compileRequestFilters>;
}): string[] | null {
  const needsRecordScan = compiledFilters?.length || hasGrantRecordConstraints(streamGrant);
  if (!needsRecordScan) {
    return null;
  }

  const where = ["connector_instance_id = ?", "stream = ?", "deleted = 0"];
  const binds = [connectorInstanceId, streamName];
  if (Array.isArray(streamGrant.resources) && streamGrant.resources.length > 0) {
    where.push(`record_key IN (${streamGrant.resources.map(() => "?").join(", ")})`);
    binds.push(...streamGrant.resources);
  }

  // REVIEWED-DYNAMIC: candidate-key scan includes a variable resources IN
  // clause and optional JS-side grant/filter predicates, so the SQL shape is
  // grant-dependent and cannot be a static registry artifact.
  const rows = iterateDynamicSqlAcknowledged<CandidateRecordRow>(
    `
    SELECT record_key, record_json
    FROM records
    WHERE ${where.join(" AND ")}
  `,
    binds
  );

  return allowedCandidateRecordKeysFromRows(rows, { compiledFilters, manifestStream, streamGrant });
}

function decideSearchPlanStreamEligibility({
  manifestStream,
  grantStreams,
  streamsFilter,
  compiledFilter,
  resolvedConnectorInstanceId,
}: {
  manifestStream: LexicalManifestStream;
  grantStreams: LexicalGrantStream[];
  streamsFilter: string[] | null;
  compiledFilter: PlanFilter | null;
  resolvedConnectorInstanceId: string | null;
}): {
  compiledFilters: ReturnType<typeof compileRequestFilters>;
  planEntry: LexicalQueryPlanEntry;
  streamGrant: LexicalGrantStream;
} | null {
  const declaredFields = manifestStream.query?.search?.lexical_fields;
  if (!Array.isArray(declaredFields) || declaredFields.length === 0) {
    return null;
  }

  const streamName = manifestStream.name;
  const isRequestedStream = !streamsFilter || streamsFilter.includes(streamName);
  if (!isRequestedStream) {
    return null;
  }

  const streamGrant = grantStreams.find((candidate) => candidate.name === streamName);
  if (!streamGrant) {
    return null;
  }

  if (resolvedConnectorInstanceId && !streamGrant.instance_ids?.includes(resolvedConnectorInstanceId)) {
    return null;
  }

  const grantedFields =
    Array.isArray(streamGrant.fields) && streamGrant.fields.length > 0 ? new Set(streamGrant.fields) : null;
  const searchableFields = grantedFields
    ? declaredFields.filter((field) => grantedFields.has(field))
    : declaredFields.slice();
  if (searchableFields.length === 0) {
    return null;
  }

  const compiledFilters = compiledFilter?.streamName === streamName ? compiledFilter.filters : [];
  return {
    compiledFilters,
    planEntry: {
      streamName,
      ...(resolvedConnectorInstanceId ? { connectorInstanceId: resolvedConnectorInstanceId } : {}),
      searchableFields,
    },
    streamGrant,
  };
}

function applySearchPlanCandidateScan({
  planEntry,
  connectorInstanceId,
  streamGrant,
  manifestStream,
  compiledFilters,
}: {
  planEntry: LexicalQueryPlanEntry;
  connectorInstanceId: string | null;
  streamGrant: LexicalGrantStream;
  manifestStream: LexicalManifestStream;
  compiledFilters: ReturnType<typeof compileRequestFilters>;
}): LexicalQueryPlanEntry {
  const shouldScanCandidates = needsCandidateRecordScan(streamGrant, compiledFilters);
  if (!(connectorInstanceId && shouldScanCandidates)) {
    return planEntry;
  }

  const candidateRecordKeys = isPostgresStorageBackend()
    ? null
    : buildCandidateRecordKeys({
        compiledFilters,
        connectorInstanceId,
        manifestStream,
        streamGrant,
        streamName: planEntry.streamName,
      });
  const postgresCandidateFilter = isPostgresStorageBackend() ? { compiledFilters, manifestStream, streamGrant } : null;

  return {
    ...planEntry,
    ...(candidateRecordKeys ? { candidateRecordKeys } : {}),
    ...(postgresCandidateFilter ? { postgresCandidateFilter } : {}),
  };
}

function buildSearchPlanEntryForGrant({
  manifestStream,
  grantStreams,
  streamsFilter,
  compiledFilter,
  resolvedConnectorInstanceId,
}: {
  manifestStream: LexicalManifestStream;
  grantStreams: LexicalGrantStream[];
  streamsFilter: string[] | null;
  compiledFilter: PlanFilter | null;
  resolvedConnectorInstanceId: string | null;
}): LexicalQueryPlanEntry | null {
  const eligibility = decideSearchPlanStreamEligibility({
    compiledFilter,
    grantStreams,
    manifestStream,
    resolvedConnectorInstanceId,
    streamsFilter,
  });
  if (!eligibility) {
    return null;
  }

  return applySearchPlanCandidateScan({
    ...eligibility,
    connectorInstanceId: resolvedConnectorInstanceId,
    manifestStream,
  });
}

export function buildSearchPlanForGrant({
  manifest,
  grant,
  streamsFilter,
  compiledFilter = null,
  connectorId = null,
  connectorInstanceId = null,
}: {
  manifest: LexicalManifest;
  grant: LexicalGrant;
  streamsFilter: string[] | null;
  compiledFilter?: PlanFilter | null;
  connectorId?: string | null;
  connectorInstanceId?: string | null;
}): LexicalQueryPlanEntry[] {
  declaredGrantedStreams(manifest, grant, streamsFilter);
  assertOwnerSearchFilterAuthority(manifest, streamsFilter);
  if (!grant.streams) {
    return [];
  }
  const resolvedConnectorInstanceId = connectorId
    ? resolveLexicalConnectorInstanceId(
        connectorId,
        connectorInstanceId || manifest.storage_binding?.connector_instance_id || manifest.connector_instance_id
      )
    : null;
  const plan: LexicalQueryPlanEntry[] = [];
  for (const manifestStream of manifest.streams) {
    const planEntry = buildSearchPlanEntryForGrant({
      compiledFilter,
      grantStreams: grant.streams,
      manifestStream,
      resolvedConnectorInstanceId,
      streamsFilter,
    });
    if (planEntry) {
      plan.push(planEntry);
    }
  }
  return plan;
}

function resolveLexicalRetrievalAdvertisement(opts: SearchRunArgs["opts"]): SearchLexicalAdvertisement | null {
  if (opts?.lexicalRetrievalCapability) {
    return opts.lexicalRetrievalCapability;
  }
  // Default advertisement matches buildLexicalRetrievalCapability() defaults.
  if (opts?.lexicalRetrievalSupported === false) {
    return null;
  }
  return {
    cross_stream: true,
    default_limit: 25,
    max_limit: 100,
    score: {
      kind: "bm25",
      order: "lower_is_better",
      supported: true,
      value_semantics: "implementation_relative",
    },
    snippets: true,
    supported: true,
  };
}

// ─── Snapshot building (FTS5 query + ranking) ──────────────────────────────

/**
 * Per-(stream, field) candidate cap applied by the SQLite lexical FTS query
 * (`ORDER BY score ASC LIMIT 200`). This is the bounded candidate window the
 * recall disclosure reports: when a single SQLite query returns this many rows,
 * that source's candidate set may have been truncated, so the ranked snapshot
 * is not guaranteed to represent every caller-visible match.
 *
 * NOTE: this is the SQLite cap only. The Postgres builder has a DIFFERENT
 * effective cap — see `postgresEffectiveCandidateWindowLimit()` — because
 * `postgresLexicalSearch` ranks an inner candidate CTE (default 200) and then
 * clamps the outer returned rows to <=100. The honest `candidate_window_limit`
 * reported per backend reflects the cap that actually bounded that backend.
 *
 * Spec: openspec/changes/disclose-lexical-recall-windows.
 */
const SQLITE_LEXICAL_CANDIDATE_WINDOW_LIMIT = 200;

/**
 * Effective per-(stream, field) candidate cap the Postgres lexical builder
 * actually applies. `postgresLexicalSearch` clamps its outer `LIMIT` to <=100,
 * so even though the inner candidate CTE defaults to 200, no Postgres query
 * returns more than 100 ranked rows. The recall disclosure uses this so the
 * truncation signal (`rows.length >= cap`) is correct for Postgres and the
 * reported `candidate_window_limit` is not a lie.
 */
function postgresEffectiveCandidateWindowLimit(): number {
  // Mirror the clamp inside `postgresLexicalSearch`: the outer LIMIT is
  // Math.min(Math.max(requested, 1), 100). We request the inner CTE limit, so
  // the binding cap is min(candidateLimit, 100).
  return Math.min(postgresLexicalCandidateLimit(), 100);
}

/**
 * Build a snapshot of the ranked result set for (q, perConnectorPlans).
 * Returns { snapshot_id, query, plan_hash, results, recall_meta }.
 *
 * Each result is a candidate with everything needed to shape a search_result
 * object: { connectorId, stream, recordKey, emittedAt, matchedFields, snippet? }.
 *
 * Cross-connector merge uses round-robin so no single connector dominates the
 * early pages. Within a connector, hits are ordered by FTS5's bm25() (lower
 * is better).
 *
 * `recall_meta` carries the operation-level recall disclosure for the WHOLE
 * ranked set (see openspec/changes/disclose-lexical-recall-windows). It is
 * computed from per-source truncation facts so the operation does not have to
 * infer completeness from `has_more`. It counts only the caller-visible sources
 * the fan-in actually searched (grant-safe by construction: the fan-out already
 * resolved authorized bindings/streams/fields upstream).
 */
async function buildSnapshot({
  q,
  perConnectorPlans,
  isOwner,
  readWindows,
}: {
  q: string;
  perConnectorPlans: LexicalConnectorPlan[];
  isOwner: boolean;
  readWindows: ReadSqliteFtsWindows | null;
}): Promise<SearchLexicalSnapshot> {
  const allowsSnippets = true; // reference always supports snippets in v1
  const perConnectorResults = await runFtsQueries({
    allowsSnippets,
    q,
    readWindows,
    searches: perConnectorPlans.map(({ connectorId, grant, planEntries, manifest }) => ({
      appGrant: isOwner ? null : grant,
      connectorId: (connectorId || manifest.connector_id) as string,
      connectorInstanceId:
        planEntries[0]?.connectorInstanceId ||
        manifest.storage_binding?.connector_instance_id ||
        manifest.connector_instance_id ||
        null,
      manifest,
      planEntries,
    })),
  });

  const perConnectorHits = perConnectorResults.map((r) => r.hits);
  const recallMeta = computeSnapshotRecallMeta(perConnectorResults);

  // Round-robin merge across connectors, preserving each connector's
  // intra-list relevance order.
  const merged = roundRobinMerge(perConnectorHits);

  // Attribute each hit to its canonical connector-instance identity before
  // display-name resolution, so a grouped fragment's hit reports the SAME
  // connection identity Sources/Explore show for that logical account
  // (account-unification wiring; resolves via a single bounded owner-group
  // preload, never a per-hit DB round trip). Ungrouped hits are unaffected
  // (identity function). Owner-mode only: client/grant-scoped search reads
  // resolve identity through the grant's own binding set, not this owner
  // preload.
  if (isOwner) {
    const canonicalIds = await resolveCanonicalConnectorInstanceIdsForBindings({
      connectorInstanceIds: merged.map((hit) => hit.connectorInstanceId ?? null),
      ownerSubjectId: OWNER_AUTH_DEFAULT_SUBJECT_ID,
    });
    for (const hit of merged) {
      const canonicalId = hit.connectorInstanceId ? canonicalIds.get(hit.connectorInstanceId) : undefined;
      if (canonicalId) {
        hit.connectorInstanceId = canonicalId;
      }
    }
  }

  // Decorate each hit with the owner-facing display_name when the store has
  // a non-placeholder label for the binding. Lookups are deduped per
  // connection_id so a snapshot with N hits across K bindings makes at most
  // K store roundtrips. We omit the field rather than guess when no label
  // is available.
  const displayNames = await resolveDisplayNamesForBindings(
    merged.map((hit) => ({
      connectorId: hit.connectorId,
      connectorInstanceId: hit.connectorInstanceId ?? null,
    }))
  );
  for (const hit of merged) {
    const displayName = displayNames.get(hit.connectorInstanceId ?? "");
    if (displayName) {
      hit.displayName = displayName;
    }
  }

  return {
    plan_hash: hashPlan({ isOwner, perConnectorPlans }),
    query: q,
    ...(recallMeta ? { recall_meta: recallMeta } : {}),
    results: merged,
    snapshot_id: generateSnapshotId(),
  };
}

/**
 * Fold per-source FTS facts into the operation-level recall/count disclosure.
 *
 * `perConnectorResults` is one entry per searched source (binding), each:
 *   { hits, rankedCandidateCount, truncated, candidateWindowLimit, indexComplete }
 * where `rankedCandidateCount` is the number of distinct records this source
 * contributed, `truncated` is true when at least one of the source's
 * (stream, field) SQL queries filled its backend's candidate window, and
 * `candidateWindowLimit` is the cap that bounded that backend (SQLite=200,
 * Postgres=effective outer clamp).
 *
 * Honesty rules:
 *   - If NO source truncated and every searched index is complete, the ranked
 *     set is the complete caller-visible match set: count is `exact`, recall is
 *     `all_matches` / complete.
 *   - If NO source truncated but an index is not complete, the count is a
 *     `lower_bound` and recall is `unknown` / incomplete.
 *   - If ANY source truncated, the count is a `lower_bound` (more matches may
 *     exist beyond the window) and recall is `candidate_window` / incomplete.
 *   - Window facts (`ranked_candidate_count`, `candidate_window_limit`,
 *     `sources_searched_count`, `truncated_source_count`) are compact aggregates
 *     only emitted when proven. `truncated_source_count` is omitted unless a
 *     window is active (we never emit a guessed `0`). `candidate_window_limit`
 *     is emitted only when every truncated source shared one cap; if truncated
 *     sources used different caps (mixed backends — not currently possible) we
 *     omit it rather than report a misleading single number.
 */
function computeSnapshotRecallMeta(perConnectorResults: LexicalSearchResult[]): SearchLexicalSnapshot["recall_meta"] {
  const sourcesSearched = perConnectorResults.length;
  const rankedCandidateCount = perConnectorResults.reduce(
    (sum, r) => sum + (Number.isFinite(r.rankedCandidateCount) ? r.rankedCandidateCount : 0),
    0
  );
  const truncatedResults = perConnectorResults.filter((r) => r.truncated);
  const truncatedSourceCount = truncatedResults.length;
  const anyTruncated = truncatedSourceCount > 0;

  if (!(anyTruncated || perConnectorResults.every((r) => r.indexComplete))) {
    // No window cut the matches, but an index that is still being built or
    // repaired can lack some, so this is what was found, not all there is.
    return {
      count: rankedCandidateCount,
      count_accuracy: "lower_bound",
      recall: {
        complete: false,
        ranked_candidate_count: rankedCandidateCount,
        ranking_scope: "unknown",
        sources_searched_count: sourcesSearched,
        truncated: false,
      },
    };
  }

  if (!anyTruncated) {
    // Every searched source returned strictly fewer rows than the cap, so the
    // ranked set IS the complete caller-visible match set. Count is exact.
    return {
      count: rankedCandidateCount,
      count_accuracy: "exact",
      recall: {
        complete: true,
        ranked_candidate_count: rankedCandidateCount,
        ranking_scope: "all_matches",
        sources_searched_count: sourcesSearched,
        truncated: false,
      },
    };
  }

  // All truncated sources share one cap iff they all report the same
  // `candidateWindowLimit`. (Today a single search hits one backend, so this is
  // always true; the guard keeps the field honest if that ever changes.)
  const truncatedCaps = new Set(truncatedResults.map((r) => r.candidateWindowLimit).filter((n) => Number.isFinite(n)));
  const sharedCap = truncatedCaps.size === 1 ? [...truncatedCaps][0] : null;

  // At least one source's candidate set was capped. We ranked a bounded window;
  // the true caller-visible match count is at least what we ranked.
  return {
    count: rankedCandidateCount,
    count_accuracy: "lower_bound",
    recall: {
      complete: false,
      ranked_candidate_count: rankedCandidateCount,
      ranking_scope: "candidate_window",
      truncated: true,
      ...(sharedCap === null ? {} : { candidate_window_limit: sharedCap }),
      sources_searched_count: sourcesSearched,
      truncated_source_count: truncatedSourceCount,
    },
  };
}

/**
 * Run the word search of every connector of one search, each across all of its
 * (stream, field) plan entries. Returns, for each connector, `{ hits, rankedCandidateCount, truncated, candidateWindowLimit }`:
 *   - `hits`: array of collapsed hits sorted by intra-connector relevance;
 *   - `rankedCandidateCount`: number of distinct records this source ranked;
 *   - `truncated`: true when at least one (stream, field) SQL query filled its
 *     backend's candidate window, i.e. the bounded window may have excluded
 *     further caller-visible matches;
 *   - `candidateWindowLimit`: the cap that bounded this backend's queries
 *     (SQLite=`SQLITE_LEXICAL_CANDIDATE_WINDOW_LIMIT`, Postgres=the effective
 *     outer clamp from `postgresEffectiveCandidateWindowLimit()`).
 *
 * For each matching record, we collapse multiple field hits into one hit
 * with a combined matched_fields list and one snippet from the
 * highest-ranked field match.
 *
 * Truncation is observed at the SQL-query level (rows returned >= the cap)
 * rather than after collapse/grant-filtering: a query that filled the window
 * could have more matching rows beyond it, so the honest answer is "may be
 * truncated" even if post-filtering then drops some of those rows.
 */
async function runFtsQueries({
  allowsSnippets,
  q,
  readWindows,
  searches,
}: {
  allowsSnippets: boolean;
  q: string;
  readWindows: ReadSqliteFtsWindows | null;
  searches: readonly LexicalConnectorSearch[];
}): Promise<LexicalSearchResult[]> {
  const isPostgres = isPostgresStorageBackend();
  // The gaps are read before the search: a rebuild that ends in between then only makes the answer more careful.
  const prepared = await mapSearchFanout(
    searches,
    async ({ appGrant, connectorId, connectorInstanceId, manifest, planEntries }) => {
      const resolvedConnectorInstanceId = resolveLexicalConnectorInstanceId(connectorId, connectorInstanceId);
      const gaps = await lexicalStreamGaps({ connectorInstanceId: resolvedConnectorInstanceId, manifest, planEntries });
      const branchArgs = { allowsSnippets, appGrant, connectorId, planEntries, q, resolvedConnectorInstanceId };
      const found = isPostgres ? await runFtsQueryForConnectorPostgres({ ...branchArgs, gaps }) : null;
      return { branchArgs, found, indexComplete: gaps.size === 0 };
    },
    { isPostgres }
  );
  // One walk ranks the matches of the whole index together, which only the owner may see the effect of. An app's search
  // asks for each window alone, where a match is ranked by its own text (SQLITE_OWN_TEXT_SCORE).
  const windows = isPostgres || readWindows === null || searches.some((search) => search.appGrant !== null)
    ? null
    : readWindows({ ftsQuery: ftsUserTextQuery(q), searches: prepared.map((one) => one.branchArgs) });
  return prepared.map(({ branchArgs, found, indexComplete }) => ({
    ...(found ?? runFtsQueryForConnectorSqlite({ ...branchArgs, windows: windows ?? new Map() })),
    indexComplete,
  }));
}

/** One source of a search: what may be read there, and in which streams and fields. */
interface LexicalConnectorSearch {
  /** The grant when an app asks: its hits depend only on what the grant shows. Null for the owner. */
  appGrant: LexicalGrant | null;
  connectorId: string;
  connectorInstanceId: string | null;
  manifest: LexicalManifest;
  planEntries: LexicalQueryPlanEntry[];
}

/** The searched streams whose word index may not hold everything; see `postgresLexicalStreamGaps`. */
export async function lexicalStreamGaps({
  connectorInstanceId,
  manifest,
  planEntries,
}: {
  connectorInstanceId: string;
  manifest: LexicalManifest;
  planEntries: readonly LexicalQueryPlanEntry[];
}): Promise<Map<string, LexicalStreamGap>> {
  const streams = planEntries.map((entry) => {
    const declared = manifest.streams.find((candidate) => candidate.name === entry.streamName) as
      | LexicalManifestStream
      | undefined;
    return {
      fields: entry.searchableFields,
      fingerprint: lexicalIndexFingerprint(declared?.query?.search?.lexical_fields ?? []),
      stream: entry.streamName,
    };
  });
  if (isPostgresStorageBackend()) {
    return await postgresLexicalStreamGaps({ connectorInstanceId, streams });
  }
  const gaps = new Map<string, LexicalStreamGap>();
  for (const { fingerprint, stream } of streams) {
    const saved = getOne<LexicalMetaRow>(referenceQueries.searchMetaGetFingerprintByStream, [connectorInstanceId, stream]);
    const rebuilding = saved !== undefined && saved !== null && saved.fields_fingerprint !== fingerprint;
    if (rebuilding || isSearchIndexScopeUnproven({ connectorInstanceId, stream })) {
      gaps.set(stream, { oldWords: false });
    }
  }
  return gaps;
}

// Both FTS backends can return several field matches for a record. Keep the
// collapse decision in one explicit mutation seam so backend query adapters
// only supply their raw row values and score convention.
function applyFtsHitMatch({
  collapsed,
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
  emittedAt,
  readAuthoredAt,
  field,
  score,
  snippetText,
  unread = false,
  allowsSnippets,
}: {
  collapsed: Map<string, LexicalCollapsedHit>;
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
  emittedAt: string;
  /** Asked only for the first match of a record. */
  readAuthoredAt: () => string | null;
  field: string;
  score: number;
  snippetText: string | null | undefined;
  /** The date and the excerpt are not read yet: the page that shows the hit reads them. */
  unread?: boolean;
  allowsSnippets: boolean;
}): void {
  const later = unread ? { connectorInstanceId, field } : null;
  const key = `${stream}:${recordKey}`;
  const existing = collapsed.get(key);
  if (existing) {
    updateCollapsedFtsHit(existing, { allowsSnippets, field, later, score, snippetText });
    return;
  }
  collapsed.set(
    key,
    makeCollapsedFtsHit({
      allowsSnippets,
      connectorId,
      connectorInstanceId,
      emittedAt,
      field,
      later,
      readAuthoredAt,
      recordKey,
      score,
      snippetText,
      stream,
    })
  );
}

function updateCollapsedFtsHit(
  hit: LexicalCollapsedHit,
  {
    field,
    later,
    score,
    snippetText,
    allowsSnippets,
  }: {
    field: string;
    later: LexicalHit["unread"] | null;
    score: number;
    snippetText: string | null | undefined;
    allowsSnippets: boolean;
  }
): void {
  if (!hit.matchedFields.includes(field)) {
    hit.matchedFields.push(field);
  }
  if (!(score < hit.score)) {
    return;
  }
  hit.score = score;
  if (hit.unread) {
    hit.unread.field = field;
  } else if (later) {
    hit.unread = later;
  } else if (allowsSnippets && snippetText) {
    hit.snippet = { field, text: snippetText };
  }
}

function makeCollapsedFtsHit({
  connectorId,
  connectorInstanceId,
  stream,
  recordKey,
  emittedAt,
  readAuthoredAt,
  field,
  later,
  score,
  snippetText,
  allowsSnippets,
}: {
  connectorId: string;
  connectorInstanceId: string;
  stream: string;
  recordKey: string;
  emittedAt: string;
  /** Asked only for the first match of a record. */
  readAuthoredAt: () => string | null;
  field: string;
  later: LexicalHit["unread"] | null;
  score: number;
  snippetText: string | null | undefined;
  allowsSnippets: boolean;
}): LexicalCollapsedHit {
  return {
    authoredAt: readAuthoredAt(),
    connectorId,
    connectorInstanceId,
    emittedAt,
    matchedFields: [field],
    recordKey,
    stream,
    ...(allowsSnippets && snippetText ? { snippet: { field, text: snippetText } } : {}),
    ...(later ? { unread: later } : {}),
    score,
  };
}

async function resolvePostgresPlanEntryCandidateRecordKeys({
  connectorInstanceId,
  entry,
  oldWords,
  q,
}: {
  connectorInstanceId: string;
  entry: LexicalQueryPlanEntry;
  oldWords: boolean;
  q: string;
}): Promise<string[] | null> {
  if (Array.isArray(entry.candidateRecordKeys)) {
    return entry.candidateRecordKeys;
  }
  if (!entry.postgresCandidateFilter) {
    return null;
  }
  return await buildPostgresCandidateRecordKeys({
    connectorInstanceId,
    oldWords,
    q,
    searchableFields: entry.searchableFields,
    streamName: entry.streamName,
    ...entry.postgresCandidateFilter,
  });
}

async function queryPostgresFtsPlanEntry({
  connectorId,
  connectorInstanceId,
  entry,
  oldWords,
  q,
}: {
  connectorId: string;
  connectorInstanceId: string;
  entry: LexicalQueryPlanEntry;
  oldWords: boolean;
  q: string;
}): Promise<LexicalPostgresQueryResult | null> {
  const candidateRecordKeys = await resolvePostgresPlanEntryCandidateRecordKeys({ connectorInstanceId, entry, oldWords, q });
  if (Array.isArray(candidateRecordKeys) && candidateRecordKeys.length === 0) {
    return null;
  }
  const { rows, windowFilled } = await postgresLexicalSearch({
    connectorId,
    connectorInstanceId,
    // Request the inner candidate-CTE size; `postgresLexicalSearch` clamps
    // the rows it ranks to <=100 (`postgresEffectiveCandidateWindowLimit`).
    limit: postgresLexicalCandidateLimit(),
    oldWords,
    q,
    recordKeys: candidateRecordKeys,
    searchableFields: entry.searchableFields,
    stream: entry.streamName,
  });
  return {
    rows: Array.isArray(candidateRecordKeys)
      ? rows.filter((row) => candidateRecordKeys.includes(row.record_key))
      : rows,
    truncated: windowFilled,
  };
}

// Postgres backend branch of `runFtsQueries`. Consumes the already
// grant-scoped plan entries (candidate record keys / postgres candidate filter
// are computed upstream) and returns the same
// `{ hits, rankedCandidateCount, truncated, candidateWindowLimit }` shape.
async function runFtsQueryForConnectorPostgres({
  appGrant,
  connectorId,
  resolvedConnectorInstanceId,
  gaps,
  planEntries,
  q,
  allowsSnippets,
}: {
  appGrant: LexicalGrant | null;
  connectorId: string;
  gaps: ReadonlyMap<string, LexicalStreamGap>;
  resolvedConnectorInstanceId: string;
  planEntries: LexicalQueryPlanEntry[];
  q: string;
  allowsSnippets: boolean;
}): Promise<Omit<LexicalSearchResult, "indexComplete">> {
  let truncated = false;
  const candidateWindowLimit = postgresEffectiveCandidateWindowLimit();
  const collapsed = new Map<string, LexicalCollapsedHit>();
  const queryResults = await Promise.all(
    planEntries.map(async (entry) => ({
      entry,
      queryResult: await queryPostgresFtsPlanEntry({
        connectorId,
        connectorInstanceId: resolvedConnectorInstanceId,
        entry,
        oldWords: gaps.get(entry.streamName)?.oldWords ?? false,
        q,
      }),
    }))
  );
  for (const { entry, queryResult } of queryResults) {
    if (!queryResult) {
      continue;
    }
    if (queryResult.truncated) {
      truncated = true;
    }
    for (const row of queryResult.rows) {
      applyFtsHitMatch({
        allowsSnippets,
        collapsed,
        connectorId,
        connectorInstanceId: resolvedConnectorInstanceId,
        emittedAt: row.emitted_at,
        field: row.field,
        readAuthoredAt: () => authoredTimestampFromRecordJson(row.record_json, readerFieldsOf(appGrant, entry.streamName)),
        recordKey: row.record_key,
        score: -Number(row.score || 0),
        snippetText: row.snippet_text,
        stream: entry.streamName,
      });
    }
  }
  const hits = Array.from(collapsed.values()).sort((a, b) => a.score - b.score);
  return { candidateWindowLimit, hits, rankedCandidateCount: hits.length, truncated };
}

/**
 * A match by its own text alone: how often it holds the words, against its length. bm25() weighs a word by how rare it is
 * in the whole index, hidden fields and other sources included, so its value would tell an app about data it may not
 * see. Like bm25(), smaller is better. char(1) marks each place that matches; counting the marks counts the places.
 */
const SQLITE_OWN_TEXT_SCORE = `-1.0 / (1.0 + (0.3 + length(lsi.text) / 600.0)
            / max(1, length(highlight(lexical_search_index, 5, char(1), '')) - length(lsi.text)))`;

/** The best matches of each searched (source, stream, field), at most the candidate window of each. */
type SqliteFtsWindows = ReadonlyMap<string, readonly SqliteFtsWindowRow[]>;

interface SqliteFtsWindowsSearch {
  ftsQuery: string;
  searches: readonly { planEntries: readonly LexicalQueryPlanEntry[]; resolvedConnectorInstanceId: string }[];
}

/** Reads the windows of one person's search together. Only a search that knows its person has it. */
type ReadSqliteFtsWindows = (search: SqliteFtsWindowsSearch) => SqliteFtsWindows;

/** A match without its record: a window holds up to 200, a search hundreds of windows, and one record can be large. */
interface SqliteFtsWindowRow {
  record_key: string;
  score: number | string | null;
  /** What only a shown hit needs. Null: `readShownSqliteHits` reads it for the page that shows the hit. */
  shown: { authored_at: string | null; emitted_at: string; snippet_text: string | null } | null;
}

interface SqliteFtsWindow {
  field: string;
  instance: string;
  stream: string;
}

/**
 * Makes a statement read what a word index entry belongs to from the small index that `db.ts` keeps for it. Without that
 * index the same statement reads the text table, slowly.
 */
const sqliteByPlace = (): string =>
  hasRow("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_lexical_search_places'", [])
    ? "INDEXED BY idx_lexical_search_places"
    : "";

const hasRow = (sql: string, binds: string[]): boolean => [...iterateDynamicSqlAcknowledged(sql, binds)].length > 0;

const sqliteFtsWindowKey = (connectorInstanceId: string, stream: string, field: string): string =>
  JSON.stringify([connectorInstanceId, stream, field]);

/**
 * Reads the candidate windows of a whole search with one walk through the matches.
 *
 * FTS5 can look up words, but not the source, stream or field of a row (they are UNINDEXED). It keeps them beside the
 * text, so asking the word index for them reads the text table once for each match: with a common word in a large
 * library that is most of the table. `idx_lexical_search_places` holds only them, and the record's key, by row number.
 * No text and no record is read here; `readShownSqliteHits` reads those of the page that is shown.
 *
 * A window is left out, and the caller asks for it alone, when the plan names the records to look among, or when a
 * deleted record took a place in a full window that another match should have.
 *
 * Only rows of the person's own connections are returned (person-scope.ts).
 */
function readSqliteFtsWindows({
  ftsQuery,
  person,
  searches,
}: SqliteFtsWindowsSearch & { person: PersonScope }): SqliteFtsWindows {
  const wanted = new Map<string, SqliteFtsWindow>();
  for (const { planEntries, resolvedConnectorInstanceId: instance } of searches) {
    const entries = planEntries.filter((entry) => !Array.isArray(entry.candidateRecordKeys));
    for (const { searchableFields, streamName: stream } of entries) {
      for (const field of searchableFields) {
        wanted.set(sqliteFtsWindowKey(instance, stream, field), { field, instance, stream });
      }
    }
  }
  if (wanted.size === 0) {
    return new Map();
  }
  return transaction(() => {
    const ranked = rankSqliteFtsMatches({ ftsQuery, person, wanted: [...wanted.values()] });
    const deleted = deletedSqliteMatches(ranked, person);
    const windows = new Map<string, SqliteFtsWindowRow[]>();
    for (const [key, { instance, stream }] of wanted) {
      const all = ranked.get(key) ?? [];
      const rows = all.filter((row) => !deleted.has(JSON.stringify([instance, stream, row.record_key])));
      if (rows.length === all.length || all.length < SQLITE_LEXICAL_CANDIDATE_WINDOW_LIMIT) {
        windows.set(key, rows);
      }
    }
    return windows;
  });
}

/** The best matches of each wanted window, best first; of equal ones the older entry. */
function rankSqliteFtsMatches({
  ftsQuery,
  person,
  wanted,
}: {
  ftsQuery: string;
  person: PersonScope;
  wanted: readonly SqliteFtsWindow[];
}): Map<string, SqliteFtsWindowRow[]> {
  // The lists of other people are dropped before the walk, so that this is asked once for each list and not for each match.
  const own = sqlitePersonConnectionFilter(person, "value->>'instance'");
  const best = wanted.map(() => bestMatches<{ record_key: string; score: number }>(SQLITE_LEXICAL_CANDIDATE_WINDOW_LIMIT));
  // REVIEWED-DYNAMIC: the name of an index. CROSS JOIN keeps the walk through the matches outermost; it goes up the row
  // numbers. SQLite could keep the best of each window itself (row_number), but sorts all matches for that.
  for (const { number, record_key, score } of iterateDynamicSqlAcknowledged<{
    number: number;
    record_key: string;
    score: number;
  }>(
    `
        WITH wanted AS MATERIALIZED (
          SELECT key AS number, value->>'instance' AS instance_id, value->>'stream' AS stream, value->>'field' AS field
          FROM json_each(?)
          WHERE ${own.sql}
        )
        SELECT wanted.number AS number, place.c3 AS record_key, bm25(lexical_search_index) AS score
        FROM lexical_search_index lsi
        CROSS JOIN lexical_search_index_content place ${sqliteByPlace()} ON place.id = lsi.rowid
        CROSS JOIN wanted
          ON wanted.instance_id = place.c1 AND wanted.stream = place.c2 AND wanted.field = place.c4
        WHERE lsi.text MATCH ?
        ORDER BY lsi.rowid
      `,
    [JSON.stringify(wanted), ...own.binds, ftsQuery]
  )) {
    best[number]?.add({ record_key, score });
  }
  return new Map(
    wanted.map(({ field, instance, stream }, number) => [
      sqliteFtsWindowKey(instance, stream, field),
      (best[number]?.rows() ?? []).map((row) => ({ ...row, shown: null })),
    ])
  );
}

/** Keeps the `limit` rows with the lowest scores; of equal scores the one that was added first. */
function bestMatches<T extends { score: number }>(limit: number) {
  let kept: T[] = [];
  let worst = Number.POSITIVE_INFINITY;
  // Array sorting is stable, so equal scores stay in the order in which they were added.
  const cut = () => {
    kept = kept.sort((a, b) => a.score - b.score).slice(0, limit);
    if (kept.length === limit) {
      worst = (kept[limit - 1] as T).score;
    }
  };
  return {
    add(row: T): void {
      if (row.score < worst && kept.push(row) >= limit * 2) {
        cut();
      }
    },
    rows(): readonly T[] {
      cut();
      return kept;
    },
  };
}

/** The ranked matches whose record is deleted. Only streams that hold deleted records are asked. */
function deletedSqliteMatches(ranked: ReadonlyMap<string, readonly SqliteFtsWindowRow[]>, person: PersonScope): Set<string> {
  const own = sqlitePersonConnectionFilter(person, "r.connector_instance_id");
  const asked = new Map<string, boolean>();
  const keys = new Set<string>();
  for (const [window, rows] of ranked) {
    const [instance, stream] = JSON.parse(window) as [string, string, string];
    const list = JSON.stringify([instance, stream]);
    const holdsDeleted =
      asked.get(list) ??
      hasRow("SELECT 1 FROM records WHERE connector_instance_id = ? AND deleted = 1 AND stream = ? LIMIT 1", [instance, stream]);
    asked.set(list, holdsDeleted);
    for (const { record_key: key } of holdsDeleted ? rows : []) {
      keys.add(JSON.stringify([instance, stream, key]));
    }
  }
  if (keys.size === 0) {
    return keys;
  }
  return new Set(
    [
      ...iterateDynamicSqlAcknowledged<{ connector_instance_id: string; record_key: string; stream: string }>(
        `
        SELECT r.connector_instance_id, r.stream, r.record_key
        FROM json_each(?) asked
        CROSS JOIN records r
          ON r.connector_instance_id = asked.value->>0 AND r.stream = asked.value->>1 AND r.record_key = asked.value->>2
        WHERE r.deleted = 1 AND ${own.sql}
      `,
        [`[${[...keys].join(",")}]`, ...own.binds]
      ),
    ].map((row) => JSON.stringify([row.connector_instance_id, row.stream, row.record_key]))
  );
}

/**
 * Reads what a page shows of its hits: the dates of the record and the excerpt. A record that was deleted since the
 * search leaves the page; one whose text changed and no longer matches stays, without an excerpt.
 */
function readShownSqliteHits(
  hits: readonly SearchLexicalSnapshotResult[],
  { person, q }: { person: PersonScope; q: string }
): SearchLexicalSnapshotResult[] {
  const asked = JSON.stringify(
    hits.map(({ recordKey, stream, unread }) =>
      unread ? { field: unread.field, instance: unread.connectorInstanceId, key: recordKey, stream } : null
    )
  );
  const ownRecords = sqlitePersonConnectionFilter(person, "r.connector_instance_id");
  const ownTexts = sqlitePersonConnectionFilter(person, "place.c1");
  const records = new Map<number, Pick<SearchLexicalSnapshotResult, "authoredAt" | "emittedAt">>();
  for (const row of iterateDynamicSqlAcknowledged<{ emitted_at: string; number: number; record_json: string }>(
    `
      SELECT asked.key AS number, r.emitted_at AS emitted_at, r.record_json AS record_json
      FROM json_each(?) asked
      CROSS JOIN records r
        ON r.connector_instance_id = asked.value->>'instance'
       AND r.stream = asked.value->>'stream'
       AND r.record_key = asked.value->>'key'
      WHERE r.deleted = 0 AND ${ownRecords.sql}
    `,
    [asked, ...ownRecords.binds]
  )) {
    // The owner may see every field.
    records.set(row.number, { authoredAt: authoredTimestampFromRecordJson(row.record_json, null), emittedAt: row.emitted_at });
  }
  const excerpts = new Map<number, string>();
  // One statement finds the entry by its record and reads it, so another entry can not come in under its row number.
  for (const row of iterateDynamicSqlAcknowledged<{ excerpt: string | null; number: number }>(
    `
      SELECT asked.key AS number, ${sqliteFtsSnippet(true)} AS excerpt
      FROM json_each(?) asked
      CROSS JOIN lexical_search_index_content place
        ON place.c1 = asked.value->>'instance'
       AND place.c2 = asked.value->>'stream'
       AND place.c3 = asked.value->>'key'
       AND place.c4 = asked.value->>'field'
      CROSS JOIN lexical_search_index ON lexical_search_index.rowid = place.id
      WHERE lexical_search_index.text MATCH ? AND ${ownTexts.sql}
    `,
    [asked, ftsUserTextQuery(q), ...ownTexts.binds]
  )) {
    if (row.excerpt) {
      excerpts.set(row.number, row.excerpt);
    }
  }
  return hits.flatMap(({ unread, ...hit }, number) => {
    if (!unread) {
      return [hit];
    }
    const record = records.get(number);
    const text = excerpts.get(number);
    return record ? [{ ...hit, ...record, ...(text === undefined ? {} : { snippet: { field: unread.field, text } }) }] : [];
  });
}

const sqliteFtsSnippet = (allowsSnippets: boolean): string =>
  allowsSnippets ? `snippet(lexical_search_index, 5, '<mark>', '</mark>', '…', 48)` : "NULL";

function querySqliteFtsPlanEntry({
  appGrant,
  connectorInstanceId,
  entry,
  field,
  ftsQuery,
  allowsSnippets,
}: {
  connectorInstanceId: string;
  entry: LexicalQueryPlanEntry;
  field: string;
  ftsQuery: string;
  allowsSnippets: boolean;
  appGrant: LexicalGrant | null;
}): SqliteFtsWindowRow[] {
  // bm25(lexical_search_index) returns smaller values for better matches
  // (negative-leaning). The public score exposes that implementation-relative
  // ordering honestly rather than normalizing it.
  const recordKeyConstraint = Array.isArray(entry.candidateRecordKeys)
    ? "AND +place.c3 IN (SELECT value FROM json_each(?))"
    : "";
  // REVIEWED-DYNAMIC: FTS query has conditional snippet/candidate predicates;
  // SQL composed at call time; the bounded candidate window
  // (SQLITE_LEXICAL_CANDIDATE_WINDOW_LIMIT) is interpolated as a numeric
  // literal.
  const sql = `
        SELECT
          place.c3                                AS record_key,
          ${sqliteFtsSnippet(allowsSnippets)}     AS snippet_text,
          ${appGrant ? SQLITE_OWN_TEXT_SCORE : "bm25(lexical_search_index)"} AS score,
          r.emitted_at                            AS emitted_at,
          r.record_json                           AS record_json,
          r.deleted                               AS deleted
        FROM lexical_search_index lsi
        CROSS JOIN lexical_search_index_content place ${sqliteByPlace()} ON place.id = lsi.rowid
        CROSS JOIN records r
          ON r.connector_instance_id = place.c1
         AND r.stream       = place.c2
         AND r.record_key   = place.c3
        WHERE place.c1 = ?
          AND place.c2 = ?
          AND place.c4 = ?
          AND lsi.text MATCH ?
          AND r.deleted = 0
          ${recordKeyConstraint}
        ORDER BY score ASC${appGrant ? ", place.c3 ASC" : ""}
        LIMIT ${SQLITE_LEXICAL_CANDIDATE_WINDOW_LIMIT}
      `;
  const rows: SqliteFtsWindowRow[] = [];
  for (const row of iterateDynamicSqlAcknowledged<LexicalIndexRow>(sql, [
    connectorInstanceId,
    entry.streamName,
    field,
    ftsQuery,
    ...(entry.candidateRecordKeys ? [JSON.stringify(entry.candidateRecordKeys)] : []),
  ])) {
    const authoredAt = authoredTimestampFromRecordJson(row.record_json, readerFieldsOf(appGrant, entry.streamName));
    rows.push({
      record_key: row.record_key,
      score: row.score,
      shown: { authored_at: authoredAt, emitted_at: row.emitted_at, snippet_text: row.snippet_text ?? null },
    });
  }
  return rows;
}

// SQLite backend branch of `runFtsQueries`. Consumes the already
// grant-scoped plan entries and returns the same
// `{ hits, rankedCandidateCount, truncated, candidateWindowLimit }` shape.
function runFtsQueryForConnectorSqlite({
  appGrant,
  connectorId,
  resolvedConnectorInstanceId,
  planEntries,
  q,
  allowsSnippets,
  windows,
}: {
  appGrant: LexicalGrant | null;
  connectorId: string;
  resolvedConnectorInstanceId: string;
  planEntries: LexicalQueryPlanEntry[];
  q: string;
  allowsSnippets: boolean;
  windows: SqliteFtsWindows;
}): Omit<LexicalSearchResult, "indexComplete"> {
  let truncated = false;
  const ftsQuery = ftsUserTextQuery(q);
  const candidateWindowLimit = SQLITE_LEXICAL_CANDIDATE_WINDOW_LIMIT;
  // One window per stream-field plan entry, scoped to this connector and the
  // (stream, field) pair, so a hit can only come from declared+authorized
  // fields. A window that was not read ahead gets a query of its own.
  const collapsed = new Map<string, LexicalCollapsedHit>(); // recordKey → { connectorId, connectorInstanceId, stream, recordKey, emittedAt, matchedFields, snippet?, score }

  for (const entry of planEntries) {
    if (Array.isArray(entry.candidateRecordKeys) && entry.candidateRecordKeys.length === 0) {
      continue;
    }
    for (const field of entry.searchableFields) {
      const rows =
        (Array.isArray(entry.candidateRecordKeys)
          ? undefined
          : windows.get(sqliteFtsWindowKey(resolvedConnectorInstanceId, entry.streamName, field))) ??
        querySqliteFtsPlanEntry({
          allowsSnippets,
          appGrant,
          connectorInstanceId: resolvedConnectorInstanceId,
          entry,
          field,
          ftsQuery,
        });
      if (rows.length >= candidateWindowLimit) {
        truncated = true;
      }
      for (const row of rows) {
        applyFtsHitMatch({
          allowsSnippets,
          collapsed,
          connectorId,
          connectorInstanceId: resolvedConnectorInstanceId,
          emittedAt: row.shown?.emitted_at ?? "",
          field,
          readAuthoredAt: () => row.shown?.authored_at ?? null,
          recordKey: row.record_key,
          score: Number(row.score),
          snippetText: row.shown?.snippet_text,
          unread: row.shown === null,
          stream: entry.streamName,
        });
      }
    }
  }

  // Intra-connector relevance order
  const hits = Array.from(collapsed.values()).sort((a, b) => a.score - b.score);
  return { candidateWindowLimit, hits, rankedCandidateCount: hits.length, truncated };
}

function authoredTimestampFromRecordJson(recordJson: unknown, readerFields: readonly string[] | null): string | null {
  if (!recordJson) {
    return null;
  }
  let data = recordJson;
  if (typeof recordJson === "string") {
    try {
      data = JSON.parse(recordJson);
    } catch {
      return null;
    }
  }
  return authoredTime(data, readerFields);
}

function roundRobinMerge(perConnectorHits: LexicalHit[][]): LexicalHit[] {
  const merged: LexicalHit[] = [];
  let idx = 0;
  let progress = true;
  while (progress) {
    progress = false;
    for (const list of perConnectorHits) {
      if (idx < list.length) {
        const hit = list[idx] as LexicalHit;
        merged.push(hit);
        progress = true;
      }
    }
    idx += 1;
  }
  return merged;
}

// ─── Snapshot persistence ─────────────────────────────────────────────────
//
// `search_result` shaping and cursor encoding live in the canonical
// `rs.search.lexical` operation; only adapter-bound snapshot storage stays
// here.

function generateSnapshotId(): string {
  return `snap_${randomBytes(8).toString("hex")}`;
}

// Deterministic ordering for the per-entry plan summary: by connector instance
// id, then stream. Keeps hashPlan's binding hash stable across enumeration order.
function comparePlanEntrySummary(a: { i: unknown; s: string }, b: { i: unknown; s: string }): number {
  const ia = typeof a.i === "string" ? a.i : "";
  const ib = typeof b.i === "string" ? b.i : "";
  if (ia !== ib) {
    return ia < ib ? -1 : 1;
  }
  if (a.s < b.s) {
    return -1;
  }
  return a.s > b.s ? 1 : 0;
}

// Deterministic ordering for the per-connector plan summary by connector id.
function comparePlanConnectorSummary(a: { c?: string | null }, b: { c?: string | null }): number {
  const left = a.c || "";
  const right = b.c || "";
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function hashPlan({
  perConnectorPlans,
  isOwner,
}: {
  perConnectorPlans: LexicalConnectorPlan[];
  isOwner: boolean;
}): string {
  // Stable hash over the binding set so cursors only survive across requests
  // whose plan covers the same `(connector_id, connector_instance_id,
  // stream, sorted searchable_fields)` topology. A request that adds or
  // removes a binding mid-pagination yields a different hash, invalidating
  // cursor reuse — the natural fall-out is `invalid_cursor` on the next page.
  //
  // We sort the plan summary deterministically (connector_id,
  // connector_instance_id, then stream) so two requests with the same
  // binding set hash equal regardless of enumeration order across owner
  // fan-out and client binding resolution.
  const summary = perConnectorPlans
    .map((p) => ({
      c: p.connectorId,
      e: p.planEntries
        .map((pe) => ({
          f: pe.searchableFields.slice().sort(),
          i: pe.connectorInstanceId || null,
          s: pe.streamName,
        }))
        .sort(comparePlanEntrySummary),
    }))
    .sort(comparePlanConnectorSummary);
  return JSON.stringify({ isOwner, summary });
}

/**
 * Serialize a snapshot's persisted payload into the existing `results_json`
 * column. We avoid a schema migration (the disclosure change is additive) by
 * storing a wrapper `{ results, recall_meta }` rather than a bare results
 * array. `materializeSnapshot` reads both this wrapped shape and the legacy
 * bare-array shape so in-flight pre-upgrade snapshots (5-minute TTL) keep
 * paginating — they just report `not_counted` / `unknown` recall, which is
 * the honest answer for a snapshot built before recall facts were captured.
 */
function serializeSnapshotResultsJson(snapshot: SearchLexicalSnapshot): string {
  return JSON.stringify({
    ...(snapshot.authority_key ? { authority_key: snapshot.authority_key } : {}),
    results: snapshot.results,
    ...(snapshot.recall_meta ? { recall_meta: snapshot.recall_meta } : {}),
  });
}

async function persistSnapshot(snapshot: SearchLexicalSnapshot): Promise<void> {
  const resultsJson = serializeSnapshotResultsJson(snapshot);
  await getSearchIndexStore().persistSnapshot({
    planHash: String(snapshot.plan_hash),
    query: snapshotQueryDigest(snapshot.authority_key ?? "", snapshot.query),
    resultsJson,
    snapshotId: snapshot.snapshot_id,
  });
}

async function loadSnapshot(snapshotId: string, query: string, authority: string): Promise<SearchLexicalSnapshot | null> {
  const row = await getSearchIndexStore().loadSnapshotRow(snapshotId);
  const snapshot = materializeSnapshot(row);
  // A snapshot is only ever returned to the authority and query that created it.
  if (!snapshot || !snapshotQueryMatches(snapshot.query, authority, query)) return null;
  snapshot.query = query;
  return snapshot;
}

function materializeSnapshot(row: LexicalSnapshotRow | null): SearchLexicalSnapshot | null {
  if (!row) {
    return null;
  }
  const createdAt = Date.parse(zoneStoredUtcTimestamp(row.created_at));
  if (Number.isFinite(createdAt) && Date.now() - createdAt > SNAPSHOT_TTL_MS) {
    return null;
  }
  const parsed = JSON.parse(row.results_json);
  // Two persisted shapes coexist during the upgrade window:
  //   - new: { results: [...], recall_meta?: {...} }
  //   - legacy: [...] (bare results array from a pre-upgrade snapshot)
  // Cursor pages reuse the snapshot's recall_meta verbatim so every page
  // reports identical recall facts; a legacy snapshot has none, so the
  // operation falls back to an honest not_counted / unknown envelope.
  const isWrapped = parsed && !Array.isArray(parsed) && Array.isArray(parsed.results);
  const results = isWrapped ? parsed.results : parsed;
  const recallMeta = isWrapped && parsed.recall_meta ? parsed.recall_meta : undefined;
  return {
    ...(isWrapped && typeof parsed.authority_key === "string" ? { authority_key: parsed.authority_key } : {}),
    plan_hash: row.plan_hash,
    query: row.query,
    results,
    snapshot_id: row.snapshot_id,
    ...(recallMeta ? { recall_meta: recallMeta } : {}),
  };
}
