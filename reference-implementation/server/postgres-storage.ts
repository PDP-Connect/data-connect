// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Explicit Postgres runtime storage bootstrap for the final Postgres slice.
 *
 * SQLite remains the default runtime backend. This module only opens a pg pool
 * when `PDPP_STORAGE_BACKEND=postgres` is set or when `PDPP_DATABASE_URL`
 * (or the platform-standard `DATABASE_URL`) is present and no explicit backend
 * opts out.
 *
 * Spec: openspec/changes/add-postgres-runtime-storage/
 */

import { grantDigestOrNull, UNRECORDED_GRANTS_SQL } from "../lib/grant-digest.ts";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { Client, type Pool as PgPool, Pool, type PoolClient, type QueryResultRow } from "pg";
import { appReadBusyError, appReadSignal } from "./app-read-scope.ts";
import {
  CONNECTOR_ID_RENAME_MIGRATION_ID,
  type ConnectorIdRenameResult,
  describeConnectorIdRename,
  migrateRenamedConnectorIdsPostgres,
} from "./connector-id-rename-migration.ts";
import {
  hashKey,
  makeConnectorInstanceId,
  makeConnectorInstanceSourceBindingKey,
  nonEmptyString,
  stableJson,
} from "./connector-instance-utils.ts";
import {
  ConnectorInstanceAdmissionError,
  connectorInstanceAdvisoryLockKey,
  connectorInstanceLockWaitMs,
  connectorInstanceWriteHoldLimitMs,
  ConnectorInstanceStalledError,
  currentConnectorInstanceWriteSignal,
} from "./connector-instance-write-coordinator.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { upgradePostgresStoredAccessTokens } from "./access-token-upgrade.ts";
import {
  GRANT_LIFECYCLE_SCHEMA,
  POSTGRES_GRANT_FIRST_ENDING_FUNCTION,
  POSTGRES_GRANT_FIRST_ENDING_TRIGGER_SCHEMA,
} from "./grant-lifecycle-schema.ts";
import {
  computePostgresBootstrapSchemaFingerprint,
  POSTGRES_TEST_TEMPLATE_INITIAL_SCHEMA_GENERATION,
  type PostgresCatalogQueryable,
  readPostgresTemplateCloneState,
} from "./postgres-bootstrap-fingerprint.ts";
import { RELATION_KEY_INDEX_NAME_PATTERN } from "./relation-key-index-declarations.ts";
import {
  advancePostgresMigrationCursor,
  blockPostgresMigration,
  claimPostgresMigration,
  completePostgresMigration,
  ensurePostgresMigrationLedger,
  LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID,
  RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID,
  readPostgresMigrationLedgerRow,
} from "./postgres-migration-ledger.ts";
import {
  assertTestDatabase,
  assertTestDatabaseMarker,
  claimAlreadyAdmittedTestDatabaseChildAttachment,
  testDatabaseAdmissionRequired,
  testDatabaseGuardActive,
} from "./postgres-test-database-guard.ts";
import {
  hasPostgresSemanticCKeyIndex,
  POSTGRES_SEMANTIC_FRESH_TABLE_SQL,
  SEMANTIC_C_KEY_INDEX,
} from "./postgres-semantic-key-index.ts";
import { requireSystemScope, type SystemScope, systemScope } from "./person-scope.ts";
import { RECORD_REJECTION_GENERATION, recordRejectionReplayKey } from "./record-rejection-replay-key.ts";
import { installPostgresRecordLiveCounts } from "./record-live-counts.ts";
import {
  GRANT_REQUIRED_FIELDS_EVIDENCE_SQL,
  GRANT_REQUIRED_FIELDS_ISSUANCE_SQL,
  GRANT_REQUIRED_FIELDS_MIGRATION_ID,
  type GrantRequiredFieldsEvidence,
  retainedFieldsFor,
  upgradeGrantReplayCopy,
  upgradeGrantReplayResponse,
} from "./required-fields-upgrade-evidence.ts";
import { upgradeGrantRequiredFields } from "./required-fields-upgrade.ts";
import { rewriteRetiredSourceFieldActivation, rewriteRetiredSourceFieldManifest } from "./retired-source-field-migration.ts";
import { type PostgresTransactionBounds, runPostgresTransaction } from "./postgres-transaction.ts";
import { PRE_UPGRADE_SCHEDULE_GENERATION, QUEUED_LEASE_STATUSES_SQL } from "./schedule-generation.ts";
import { bumpStorageGeneration, currentStorageGeneration, isCurrentStorageGeneration } from "./storage-generation.ts";

const VALID_BACKENDS = new Set(["sqlite", "postgres"]);
const LEGACY_SYNC_STATE_OWNER_SUBJECT_ID = "owner_local";
// Distinguishes two boots of the same pid (container restart, pid reuse) in
// the migration ledger's lease_owner. Diagnostic only: the advisory bootstrap
// lock, not this string, is what serializes concurrent boots.
const POSTGRES_MIGRATION_LEASE_OWNER_NONCE = createHash("sha256")
  .update(`${process.pid}:${Date.now()}:${Math.random()}`)
  .digest("hex")
  .slice(0, 12);

type StorageBackend = "postgres" | "sqlite";
type StorageLog = (message: string) => void;
const NOOP_STORAGE_LOG: StorageLog = () => {
  /* no-op */
};

interface ConstraintRow extends QueryResultRow {
  conname: string;
  definition: string;
}

interface IndexDefinitionRow extends QueryResultRow {
  indexdef: string;
}

interface LocalDeviceMigrationRow extends QueryResultRow {
  connector_id: string;
  connector_instance_id: string | null;
  device_id: string;
  local_binding_id: string;
  owner_subject_id: string;
  source_instance_id: string;
}

interface StorageConfig {
  backend: "postgres";
  databaseUrl: string;
}

interface StorageOptions {
  env?: NodeJS.ProcessEnv;
  opts?: {
    databaseUrl?: string;
    storageBackend?: string;
  };
}

let activeBackend: StorageBackend = "sqlite";
let pool: PgPool | null = null;
let appReadPool: PgPool | null = null;
let bulkPool: PgPool | null = null;
let lockPool: PgPool | null = null;
let lockPoolCapacity = 0;
// Database the open pools point at; the background index build opens its own connection to it.
let activeDatabaseUrl: string | null = null;

/**
 * Connection-lane sizing, 2026-08-21. The RI runs the HTTP server, the run
 * scheduler and the connector/embedding runtime in ONE Node process sharing
 * ONE node-postgres Pool that never set `max` — so the library default of 10
 * connections was the entire budget for interactive request handlers AND the
 * background ingest/backfill pipeline together. A burst of bulk work could
 * therefore starve an interactive handler of a connection outright, which is
 * a QUEUEING failure independent of how long any single statement runs (and
 * so is not fixed by the keyset index that precedes this change, nor by the
 * per-statement bound below).
 *
 * Splitting the single pool in two is the node-postgres-layer equivalent of
 * PgBouncer's pool-alias partitioning, without adding PgBouncer to a
 * single-process deployment. The app has four separate read connections and the owner keeps eight.
 * The four pools can hold 8 + 4 + 3 + 1 = 16 connections. Deadline cancellation can use four more
 * outside the pools (bounded-pg-statement.ts), and index maintenance opens its own short-lived sessions.
 */
export const POSTGRES_INTERACTIVE_POOL_MAX = 8;
export const POSTGRES_APP_READ_POOL_MAX = Math.floor(POSTGRES_INTERACTIVE_POOL_MAX / 2);
const POSTGRES_BULK_POOL_MAX = 3;
const APP_READ_BORROW_TIMEOUT_MS = 30_000;

type ConnectCallback = (err: Error | undefined, client: PoolClient | undefined, release: PoolClient["release"]) => void;

class AppReadPool extends Pool {
  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    const borrow = this.borrow();
    if (!callback) return borrow;
    void borrow.then(
      (client) => callback(undefined, client, client.release),
      (error: Error) => callback(error, undefined, () => undefined),
    );
  }

  private async borrow(): Promise<PoolClient> {
    const signal = appReadSignal();
    signal?.throwIfAborted();
    let client: PoolClient;
    try {
      client = await super.connect();
    } catch (cause) {
      signal?.throwIfAborted();
      if (cause instanceof Error && (cause.message === "timeout exceeded when trying to connect" ||
        cause.message === "Connection terminated due to connection timeout")) {
        throw appReadBusyError(cause);
      }
      throw cause;
    }
    // pg-pool cannot remove an individual waiter. Do not hand it to the caller if it disconnected while queued.
    if (signal?.aborted) {
      client.release();
      signal.throwIfAborted();
    }
    return client;
  }
}

/**
 * PostgreSQL notices that a client has gone only when it next reads from the
 * socket, and a long statement such as VACUUM, REINDEX or a bulk DELETE never
 * does. When this process dies, its statements keep their locks and run to
 * completion. Observed in production on v0.7.62: a stopped container left
 * `VACUUM (ANALYZE) semantic_search_blob` running for more than 41 minutes,
 * and the next boot's schema batch waited behind it on an AccessExclusiveLock
 * until an operator cancelled it. `client_connection_check_interval`
 * (PostgreSQL 14+, Linux) makes the server poll the socket while a statement
 * runs and end the backend when the client is gone, so a dead process's work
 * releases its locks within this interval.
 */
const POSTGRES_CLIENT_CONNECTION_CHECK_INTERVAL_MS = 5_000;

/**
 * A pooled client whose backend is terminated (`pg_terminate_backend`,
 * `idle_in_transaction_session_timeout`, a Postgres restart) emits `error`.
 * pg-pool listens only while the client is idle, and then re-emits on the pool.
 * An `error` event with no listener throws, and the process exits. The pool
 * reports it instead: the query in flight already rejects, the client is no
 * longer queryable, and pg-pool discards it on release.
 */
function createPostgresPool(databaseUrl: string, max: number, log: StorageLog, appReads = false): PgPool {
  const config = { connectionString: databaseUrl, max };
  const created = appReads
    ? new AppReadPool({
        ...config,
        connectionTimeoutMillis: APP_READ_BORROW_TIMEOUT_MS,
        onConnect: async (client) => { await client.query("SET max_parallel_workers_per_gather = 0"); },
      })
    : new Pool(config);
  const reportLostConnection = (error: Error) => log(`[postgres] pooled connection lost: ${error.message}`);
  created.on("error", reportLostConnection);
  created.on("connect", (client) => {
    client.on("error", reportLostConnection);
    // Compiling our short queries often costs more than executing them.
    client.query("SET jit = off").catch(() => undefined);
    // Best effort: a server older than PostgreSQL 14, or a platform without
    // socket polling, rejects the setting. Those servers keep the old behavior.
    client
      .query(`SET client_connection_check_interval = ${POSTGRES_CLIENT_CONNECTION_CHECK_INTERVAL_MS}`)
      .catch(() => undefined);
  });
  return created;
}

/**
 * Hard per-statement ceiling for the bulk lane. Postgres cannot preempt a
 * transaction once admitted (see the PostgreSQL wiki's own "Priorities"
 * page: there are no facilities to limit or prioritize resources per
 * user/query), so a client-side pacer can decline to start the NEXT unit of
 * work but can never shorten one already running. `statement_timeout` is the
 * only mechanism that bounds an in-flight statement from outside it.
 *
 * Applied as `SET LOCAL` inside each bulk transaction rather than
 * `ALTER ROLE ... SET`, deliberately: this deployment has exactly ONE role
 * (`pdpp`) serving both interactive and bulk traffic, so a role-scoped
 * timeout would apply the bulk bound to the owner's page loads too. `SET
 * LOCAL` reverts at transaction end and therefore cannot leak onto whichever
 * pooled client picks the connection up next — the same rule
 * `postgresQueryBounded` already documents and its test already proves.
 *
 * 15s, not the 2-5s the design sketch suggested: measured bulk statements on
 * this instance (live pg_stat_activity sampling during a real re-ingest) run
 * ~0.5-1.1s for the semantic and lexical writes once the keyset index lands.
 * A bound must be a BACKSTOP against pathology, not a routine cliff — set it
 * near the routine cost and an ordinary slow page turns a recoverable delay
 * into a failed backfill. 15s is ~14x the observed write cost and still an
 * order of magnitude under the 44.5s incident.
 */
const DEFAULT_POSTGRES_BULK_STATEMENT_TIMEOUT_MS = 15_000;

/**
 * The bulk-lane statement ceiling. `PDPP_POSTGRES_BULK_STATEMENT_TIMEOUT_MS`
 * overrides the default, so an operator can raise it on a slow database
 * without a release. It is read per transaction, so a test can lower it.
 */
export function postgresBulkStatementTimeoutMs(): number {
  const configured = Number(process.env.PDPP_POSTGRES_BULK_STATEMENT_TIMEOUT_MS);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_POSTGRES_BULK_STATEMENT_TIMEOUT_MS;
}
/**
 * Bulk work must not sit in a lock queue either. Kept well under the
 * statement bound so a contended chunk fails fast and is retried on the next
 * pass rather than occupying a bulk-lane connection while it waits.
 */
const POSTGRES_BULK_LOCK_TIMEOUT_MS = 3000;
const POSTGRES_BLOAT_CONTROL_TABLES = ["records", "record_changes", "blobs", "spine_events"] as const;
const POSTGRES_BLOAT_CONTROL_RELATION_OPTIONS = `
  autovacuum_enabled = true,
  autovacuum_vacuum_threshold = 1,
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_insert_threshold = 50,
  autovacuum_vacuum_insert_scale_factor = 0.02,
  autovacuum_analyze_threshold = 50,
  autovacuum_analyze_scale_factor = 0.02,
  toast.autovacuum_enabled = true,
  toast.autovacuum_vacuum_threshold = 1,
  toast.autovacuum_vacuum_scale_factor = 0.01,
  toast.autovacuum_vacuum_insert_threshold = 50,
  toast.autovacuum_vacuum_insert_scale_factor = 0.02
`;

// Semantic embedding storage mode, detected at bootstrap. 'vector' when the
// pgvector extension is available and `semantic_search_blob.embedding` carries
// the pgvector `vector` type; 'jsonb' otherwise (legacy/brute-force fallback).
// See openspec/changes/migrate-postgres-semantic-index-to-pgvector/.
let semanticEmbeddingColumnMode = "jsonb";
// Whether the server supports `hnsw.iterative_scan` (pgvector >= 0.8), so
// filtered HNSW scans keep exact distance order without under-returning.
let semanticIterativeScanSupported = false;
let lexicalPgSearchAvailability = "unavailable";

// Production embedding profile dimensionality (search-semantic.js profiles).
// The HNSW index is a partial expression index pinned at this width — the
// documented pgvector pattern for a dimension-untyped `vector` column. Rows of
// other dimensions (test stub backends) fall outside the partial index and are
// scanned exactly.
const SEMANTIC_VECTOR_INDEXED_DIMENSIONS = 384;
const SEMANTIC_HNSW_INDEX_NAME = "idx_pg_semantic_search_embedding_hnsw";
const SEMANTIC_HOT_HNSW_INDEX_PREFIX = "idx_pg_semantic_hnsw_hot_";
/** Up to this many entries a search compares each one, without an index: about 45 ms for 50,000. */
export const SEMANTIC_EXACT_MAX_ROWS_DEFAULT = 50_000;
/**
 * How densely the index links its entries. Where many texts repeat, a search for an entry's own text
 * missed it 1 time in 17 with pgvector's own values (16, 64), and 1 time in 400 with these. Measured with
 * 170,000 entries, 13 % of them repeated. The index is 30 % larger, the build takes about 5 times as long.
 */
const SEMANTIC_HNSW_DENSE_OPTIONS = { m: 48, ef_construction: 128 } as const;
/** pgvector's own values. */
const SEMANTIC_HNSW_ORDINARY_OPTIONS = { m: 16, ef_construction: 64 } as const;
/**
 * The largest source that gets a dense index. Above it the build could reach its time limit and start again at every
 * start, with the disk space of two indexes meanwhile: a new index gets the ordinary values, and a usable one stays.
 */
const SEMANTIC_HNSW_DENSE_MAX_ROWS = 1_000_000;

/**
 * The catalog shape a semantic HNSW index must have to accelerate the
 * production read path. `indisvalid`/`indisready` plus the substring "hnsw"
 * is not enough: a same-name index built over the wrong dimension, the wrong
 * operator class, or the wrong partial predicate is valid and ready in the
 * catalog while accelerating nothing. Treating it as ready is a silent
 * readiness lie, so repair compares these fields and rebuilds on any mismatch.
 *
 * The comparison is structural rather than a diff of `pg_get_indexdef` text.
 * Generated SQL varies with things that do not change what the index means —
 * a schema needing quotes renders as `"My-Schema".semantic_search_blob`, and
 * an operator-supplied `WITH (m='32')` tuning clause is emitted verbatim.
 * Text equality would drop and rebuild those correct indexes on every startup.
 */
interface SemanticHnswIndexShape {
  accessMethod: string;
  /** Built at least as densely as `SEMANTIC_HNSW_DENSE_OPTIONS`. An index that is not still answers searches. */
  dense: boolean;
  indexExpression: string | null;
  indexPredicate: string | null;
  keyColumnCount: number;
  operatorClass: string | null;
  ready: boolean;
  tableName: string;
  totalColumnCount: number;
  valid: boolean;
}

/**
 * Select the structural shape of a same-name index. Returns at most one row;
 * no row means no index of that name exists in the current schema.
 */
const SEMANTIC_HNSW_INDEX_SHAPE_SELECT = `
  SELECT idx.relname AS index_name,
         ix.indisvalid AS valid,
         ix.indisready AS ready,
         am.amname AS access_method,
         idx.reloptions AS options,
         tbl.relname AS table_name,
         ix.indnkeyatts AS key_column_count,
         ix.indnatts AS total_column_count,
         (SELECT opc.opcname FROM pg_opclass opc WHERE opc.oid = ix.indclass[0]) AS operator_class,
         pg_get_expr(ix.indexprs, ix.indrelid) AS index_expression,
         pg_get_expr(ix.indpred, ix.indrelid) AS index_predicate
    FROM pg_class idx
    JOIN pg_namespace ns ON ns.oid = idx.relnamespace
    JOIN pg_index ix ON ix.indexrelid = idx.oid
    JOIN pg_am am ON am.oid = idx.relam
    JOIN pg_class tbl ON tbl.oid = ix.indrelid
   WHERE ns.nspname = current_schema()`;
const SEMANTIC_HNSW_INDEX_SHAPE_QUERY = `${SEMANTIC_HNSW_INDEX_SHAPE_SELECT} AND idx.relname = $1 LIMIT 1`;

// Any hot index (by name prefix) whose predicate is exactly this connection's, whatever its full name.
const SEMANTIC_INSTANCE_HNSW_SHAPE_QUERY = `${SEMANTIC_HNSW_INDEX_SHAPE_SELECT}
     AND left(idx.relname, length($1)) = $1 AND pg_get_expr(ix.indpred, ix.indrelid) = $2`;

/** Keep SQL NULL distinct from the empty string: a missing predicate is not "". */
function nullableCatalogText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function readSemanticHnswIndexShape(row: Record<string, unknown> | undefined): SemanticHnswIndexShape | null {
  if (!row) {
    return null;
  }
  return {
    accessMethod: String(row.access_method ?? ""),
    dense: Object.entries(SEMANTIC_HNSW_DENSE_OPTIONS).every(([name, least]) =>
      (Array.isArray(row.options) ? row.options : []).some((option) => {
        const [key, value] = String(option).split("=");
        return key === name && Number(value) >= least;
      })
    ),
    indexExpression: nullableCatalogText(row.index_expression),
    indexPredicate: nullableCatalogText(row.index_predicate),
    keyColumnCount: Number(row.key_column_count ?? 0),
    operatorClass: nullableCatalogText(row.operator_class),
    ready: row.ready === true,
    tableName: String(row.table_name ?? ""),
    totalColumnCount: Number(row.total_column_count ?? 0),
    valid: row.valid === true,
  };
}

/**
 * `pg_get_expr` renders the 384-dimension cast as `(embedding)::vector(384)`.
 * Compare against that canonical rendering so a `vector(3)` index, a cast of
 * a different column, or a multi-expression index all fail the check.
 */
const SEMANTIC_HNSW_CANONICAL_EXPRESSION = `(embedding)::vector(${SEMANTIC_VECTOR_INDEXED_DIMENSIONS})`;
const SEMANTIC_HNSW_CANONICAL_OPERATOR_CLASS = "vector_cosine_ops";
const SEMANTIC_HNSW_DIMENSION_PREDICATE = `(vector_dims(embedding) = ${SEMANTIC_VECTOR_INDEXED_DIMENSIONS})`;

/** True when the index accelerates the production semantic read path as built. */
function isSemanticHnswIndexUsable(shape: SemanticHnswIndexShape | null, expectedPredicate: string): boolean {
  if (shape === null) {
    return false;
  }
  return (
    shape.valid &&
    shape.ready &&
    shape.accessMethod === "hnsw" &&
    shape.tableName === "semantic_search_blob" &&
    shape.keyColumnCount === 1 &&
    shape.totalColumnCount === 1 &&
    shape.operatorClass === SEMANTIC_HNSW_CANONICAL_OPERATOR_CLASS &&
    shape.indexExpression === SEMANTIC_HNSW_CANONICAL_EXPRESSION &&
    shape.indexPredicate === expectedPredicate
  );
}


/**
 * Required partial predicate for one hot-source HNSW index. `pg_get_expr`
 * renders the connector filter with an explicit `::text` cast and wraps the
 * conjunction, so the expected text is built to match that rendering.
 */
function semanticHotHnswPredicate(connectorInstanceId: string): string {
  return (
    `((connector_instance_id = '${connectorInstanceId.replaceAll("'", "''")}'::text) ` +
    `AND ${SEMANTIC_HNSW_DIMENSION_PREDICATE})`
  );
}
const POSTGRES_SEMANTIC_HNSW_BUILD_LOCK = [482_571, 152];const POSTGRES_RUN_HISTORY_INDEX_BUILD_LOCK = [482_571, 154];
/** One read-path index built after start-up: `table(columns) INCLUDE (include)`, partial when `where` is set. */
interface ReadPathIndex {
  readonly name: string;
  readonly table: "records" | "run_history" | "spine_events";
  readonly columns: string;
  readonly include?: string;
  readonly where?: string;
}

/**
 * Read-path indexes on run_history (scheduler-store.ts newestRunHistoryPerConnectionSql
 * probes the first once per source; listScheduledFailureStreaks probes the second; listDailySlotHistory the third).
 * Built after start-up with CREATE INDEX CONCURRENTLY, never in schema setup.
 */
export const RUN_HISTORY_INSTANCE_INDEXES = [
  {
    name: "idx_pg_run_history_instance_latest",
    table: "run_history",
    columns: "connector_instance_id, (COALESCE(completed_at, started_at)) DESC, id DESC",
  },
  {
    name: "idx_pg_run_history_instance_completed",
    table: "run_history",
    columns: "connector_instance_id, completed_at DESC, id DESC",
  },
  {
    name: "idx_pg_run_history_instance_inserted",
    table: "run_history",
    columns: "connector_instance_id, id DESC",
    where: "status <> 'skipped'",
  },
] as const satisfies readonly ReadPathIndex[];

/**
 * The key of the Home reads' combination index: what separates one "kind of read" from another, in the order the
 * skip scan in lib/app-history.ts steps through it. `lib/app-history.ts` builds its statements from the same
 * expressions (`SERVED_COMBINATION_KEY`), so the index and the statement cannot drift apart.
 */
export const SERVED_COMBINATION_INDEX_NAME = "idx_pg_spine_events_served_combination";
/** Each column is `v` + the value, or `n` for NULL: an empty string and a missing value are different keys. */
export const SERVED_COMBINATION_KEY_COLUMNS = [
  "coalesce('v' || grant_id, 'n')",
  "coalesce('v' || client_id, 'n')",
  "coalesce('v' || connector_instance_id, 'n')",
  "coalesce('v' || source_id, 'n')",
  "coalesce('v' || source_kind, 'n')",
  "coalesce('v' || subject_id, 'n')",
  "coalesce('v' || (data_json->>'requested_connection_id'), 'n')",
  "coalesce('v' || (data_json->>'query_shape'), 'n')",
] as const;
export const SERVED_TIME_INDEX_NAME = "idx_pg_spine_events_served_time";
export const REVOKED_GRANT_INDEX_NAME = "idx_pg_spine_events_revoked_grant";

/**
 * Read-path indexes on spine_events for the Home reads (lib/app-history.ts, lib/postgres-spine.ts): the combination
 * index (one entry per kind of served read, newest first), the 7-day count and the grant revocations. Built after
 * start-up with CREATE INDEX CONCURRENTLY, never in schema setup; until one is valid the reads use the statements
 * they used before it existed (isPostgresReadIndexValid).
 */
export const SPINE_HOME_READ_INDEXES = [
  {
    name: SERVED_COMBINATION_INDEX_NAME,
    table: "spine_events",
    columns: `${SERVED_COMBINATION_KEY_COLUMNS.join(", ")}, occurred_at DESC`,
    where: "event_type = 'disclosure.served'",
  },
  {
    name: SERVED_TIME_INDEX_NAME,
    table: "spine_events",
    columns: "occurred_at",
    include: "grant_id, connector_instance_id",
    where: "event_type = 'disclosure.served'",
  },
  {
    name: REVOKED_GRANT_INDEX_NAME,
    table: "spine_events",
    columns: "grant_id",
    include: "connector_instance_id, occurred_at",
    where: "event_type = 'grant.revoked'",
  },
] as const satisfies readonly ReadPathIndex[];

/**
 * The run starts that each start of the server looks through for runs the last one left open (lib/controller-boot.ts).
 * Without it that query reads the whole history. Its text is the same with or without the index.
 */
export const RUN_STARTED_INDEXES = [
  {
    name: "idx_pg_spine_events_run_started",
    table: "spine_events",
    columns: "event_seq",
    where: "event_type = 'run.started'",
  },
] as const satisfies readonly ReadPathIndex[];

/** The starts of the server: each start looks up the last one before it listens (lib/controller-boot.ts). */
export const BOOTED_EVENT_INDEXES = [
  {
    name: "idx_pg_spine_events_booted",
    table: "spine_events",
    columns: "event_seq",
    where: "event_type = 'controller.booted'",
  },
] as const satisfies readonly ReadPathIndex[];

/** The index the PostgreSQL Explore reads order by when they place a record by event time, else first-copy time. */
export const PLACEMENT_TIME_INDEX_NAME = "idx_pg_records_placement_time";

/** The partial index of live records with no placement. `rs.explore.record_buckets` counts undated records only once it is valid. */
export const PLACEMENT_MISSING_INDEX_NAME = "idx_pg_records_placement_missing";

export const EXPLORE_PLACEMENT_READ_INDEXES = [
  {
    name: PLACEMENT_TIME_INDEX_NAME,
    table: "records",
    columns: "connector_instance_id, stream, (COALESCE(NULLIF(semantic_time, ''), first_copied_at)) DESC, record_key DESC",
    where: "COALESCE(NULLIF(semantic_time, ''), first_copied_at) IS NOT NULL",
  },
  // Live records with no placement: the bounded undated count (UNDATED_COUNT_CAP) reads this index, never the table.
  // Expected plan: Limit -> Index Only Scan using idx_pg_records_placement_missing, ending at the cap + 1st row.
  {
    name: PLACEMENT_MISSING_INDEX_NAME,
    table: "records",
    columns: "connector_instance_id, stream",
    where: "deleted = FALSE AND COALESCE(NULLIF(semantic_time, ''), first_copied_at) IS NULL",
  },
] as const satisfies readonly ReadPathIndex[];

/**
 * The record list's own order, for streams that order by `emitted_at` (those with no `cursor_field`): newest first,
 * then primary key, over the rows that are not deleted (postgres-records.ts, `queryPostgresRecordPage`). Without it
 * the list reads and sorts every row of the stream to return one page (5.7 s for 1.3 million rows). `emitted_at` is
 * NOT NULL, so the list asks for no NULLS placement and this index serves both directions: a backward scan gives
 * `order=asc`. The list text is the same with or without the index, so a read needs no check that it is valid. Built
 * after start-up with CREATE INDEX CONCURRENTLY, never in schema setup.
 */
export const RECORDS_LIST_ORDER_INDEX_NAME = "idx_pg_records_list_order";
export const RECORDS_LIST_ORDER_INDEXES = [
  {
    name: RECORDS_LIST_ORDER_INDEX_NAME,
    table: "records",
    columns: "connector_instance_id, stream, emitted_at DESC, primary_key_text DESC",
    where: "deleted = FALSE",
  },
] as const satisfies readonly ReadPathIndex[];

/**
 * The order of a change session: canonical record key by code point (postgres-records.ts,
 * `buildPostgresChangeCandidatesSql`). A client's first sync reads every record in this order, a page at a time.
 */
export const RECORDS_KEY_ORDER_INDEXES = [
  {
    name: "idx_pg_records_key_order",
    table: "records",
    columns: 'connector_instance_id, stream, record_key COLLATE "C"',
  },
] as const satisfies readonly ReadPathIndex[];

// The existing after-listen maintenance owns concurrent build, cancellation and invalid-index repair.
const READ_PATH_INDEXES: readonly ReadPathIndex[] = [
  ...RUN_HISTORY_INSTANCE_INDEXES,
  ...SPINE_HOME_READ_INDEXES,
  ...RUN_STARTED_INDEXES,
  ...BOOTED_EVENT_INDEXES,
  ...RECORDS_LIST_ORDER_INDEXES,
  ...RECORDS_KEY_ORDER_INDEXES,
  ...EXPLORE_PLACEMENT_READ_INDEXES,
];

/**
 * Indexes that an earlier version built and that no read needs any more, each with the index that serves its reads.
 * Every one was paid for on each write and on disk. The after-listen maintenance drops one only while the other is
 * valid and has the definition named here, so a server that still lacks the other keeps both.
 */
export const RETIRED_INDEXES = [
  {
    // The same three columns as the unique key, letter for letter.
    name: "idx_pg_records_lookup",
    table: "records",
    coveredBy: { name: "records_connector_instance_id_stream_record_key_key", also: "records_connector_instance_stream_key" },
    fragment: "records USING btree (connector_instance_id, stream, record_key)",
  },
  {
    // Orders by the expression that Explore reads by only while the other is not valid (explore-timeline-substrate.ts).
    name: "idx_pg_records_semantic_time",
    table: "records",
    coveredBy: { name: PLACEMENT_TIME_INDEX_NAME },
    fragment: "COALESCE(NULLIF(semantic_time, ''::text), first_copied_at) DESC, record_key DESC)",
  },
  {
    // record-version-stats.ts also counts record keys, so it reads the rows either way. The history count of a stream
    // (retained-size-read-model.ts) is served by the key: about a tenth slower at two million versions.
    name: "idx_pg_record_changes_emitted",
    table: "record_changes",
    coveredBy: { name: "record_changes_pkey" },
    fragment: "record_changes USING btree (connector_instance_id, stream, version)",
  },
  {
    // Every word search names its connection and stream.
    name: "idx_pg_lexical_search_document",
    table: "lexical_search_index",
    coveredBy: { name: "idx_pg_lexical_search_scope_document" },
    fragment: "lexical_search_index USING gin (connector_instance_id, stream, document)",
  },
  {
    // Four of the five end events that the other holds.
    name: "idx_pg_spine_events_run_terminal",
    table: "spine_events",
    coveredBy: { name: "idx_pg_spine_events_run_actor_terminal" },
    fragment: "spine_events USING btree (run_id, event_seq DESC)",
  },
] as const satisfies readonly {
  readonly coveredBy: { readonly also?: string; readonly name: string };
  readonly fragment: string;
  readonly name: string;
  readonly table: string;
}[];

/** Whether the index that serves the reads of a retired one is there, valid and defined as expected. */
async function isPostgresIndexCovered(
  client: Pick<PoolClient, "query">,
  name: (typeof RETIRED_INDEXES)[number]["name"]
): Promise<boolean> {
  const retired = RETIRED_INDEXES.find((index) => index.name === name);
  if (!retired) return false;
  const names = "also" in retired.coveredBy ? [retired.coveredBy.name, retired.coveredBy.also] : [retired.coveredBy.name];
  for (const other of names) {
    // biome-ignore lint/performance/noAwaitInLoops: two names at most, on one client.
    const found = await readPostgresIndexDefinition(client, retired.table, other);
    if (
      found?.valid &&
      found.ready &&
      normalizePostgresIndexDefinition(found.definition).includes(normalizePostgresIndexDefinition(retired.fragment))
    ) {
      return true;
    }
  }
  return false;
}

// The per-field relationship-key indexes on `records` (relation-key-index-declarations.ts) are declared by the installed
// connectors' manifests and built after start-up (postgres-relation-key-indexes.ts), so the bootstrap fingerprint
// ignores them: only indexes on `records` whose whole name has the shape that module gives them, not every name that
// starts alike.
const POSTGRES_BOOTSTRAP_FINGERPRINT_OPTIONS = {
  ignoredIndexNames: [
    ...READ_PATH_INDEXES.map((index) => index.name),
    ...RETIRED_INDEXES.map((index) => index.name),
    SEMANTIC_HNSW_INDEX_NAME,
  ],
  ignoredIndexLikePatterns: [`${SEMANTIC_HOT_HNSW_INDEX_PREFIX}%`],
  ignoredTableIndexPatterns: [
    { namePattern: RELATION_KEY_INDEX_NAME_PATTERN, table: "records" },
    { namePattern: "^records_child_key_idx$", table: "records" },
  ],
};

/** Fingerprint the schema bootstrap owns, excluding indexes built by later maintenance jobs. */
export async function computePostgresBootstrapSchemaVersion(queryable: PostgresCatalogQueryable): Promise<string> {
  return computePostgresBootstrapSchemaFingerprint(queryable, POSTGRES_BOOTSTRAP_FINGERPRINT_OPTIONS);
}

const POSTGRES_SEMANTIC_HNSW_BUILD_TIMEOUT_ENV = "PDPP_PG_SEMANTIC_HNSW_BUILD_TIMEOUT_MS";
const POSTGRES_SEMANTIC_HNSW_BUILD_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const POSTGRES_SEMANTIC_HNSW_BUILD_HARD_MAX_TIMEOUT_MS = 30 * 60 * 1000;
const POSTGRES_SEMANTIC_HNSW_BUILD_LOCK_TIMEOUT_MS = 15_000;
const RECORDS_BLOB_SEARCH_INDEX_LOCK_ID = "8022352479012001";
const POSTGRES_DIRECT_PRIORITY_IN = /^CHECK \(\(?priority_class IN \([^)]*\)\)?\)$/i;
const POSTGRES_DIRECT_PRIORITY_ANY = /^CHECK \(\(?priority_class = ANY \(ARRAY\[[^\]]*\]\)\)?\)$/i;

const POSTGRES_INDEX_NAME = /^[a-z][a-z0-9_]*$/;

/** The operator's explicit build timeout, or null when unset: an explicit value caps every build. */
export function configuredPostgresSemanticHnswBuildTimeoutMs({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): number | null {
  const configured = Number(env[POSTGRES_SEMANTIC_HNSW_BUILD_TIMEOUT_ENV]);
  return Number.isInteger(configured) && configured > 0 ? Math.min(configured, POSTGRES_SEMANTIC_HNSW_BUILD_HARD_MAX_TIMEOUT_MS) : null;
}

export function resolvePostgresSemanticHnswBuildTimeoutMs({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  return configuredPostgresSemanticHnswBuildTimeoutMs({ env }) ?? POSTGRES_SEMANTIC_HNSW_BUILD_DEFAULT_TIMEOUT_MS;
}

async function sequentially<T>(items: readonly T[], visit: (item: T) => Promise<void>): Promise<void> {
  const item = items.at(0);
  if (item === undefined) {
    return;
  }
  await visit(item);
  await sequentially(items.slice(1), visit);
}

/**
 * High-churn payload tables need per-relation settings so their maintenance
 * cadence stays bounded even when a deployment has permissive cluster-wide
 * autovacuum defaults. Include each table's TOAST relation: JSONB and BYTEA
 * payload churn otherwise leaves the largest dead tuples behind.
 */
const POSTGRES_BLOAT_CONTROL_EXPECTED_RELOPTIONS: Record<string, string> = {
  autovacuum_enabled: "true",
  autovacuum_vacuum_threshold: "1",
  autovacuum_vacuum_scale_factor: "0.01",
  autovacuum_vacuum_insert_threshold: "50",
  autovacuum_vacuum_insert_scale_factor: "0.02",
  autovacuum_analyze_threshold: "50",
  autovacuum_analyze_scale_factor: "0.02",
};
// toast.* options are stored on the TOAST relation's reloptions, without the
// toast. prefix.
const POSTGRES_BLOAT_CONTROL_EXPECTED_TOAST_RELOPTIONS: Record<string, string> = {
  autovacuum_enabled: "true",
  autovacuum_vacuum_threshold: "1",
  autovacuum_vacuum_scale_factor: "0.01",
  autovacuum_vacuum_insert_threshold: "50",
  autovacuum_vacuum_insert_scale_factor: "0.02",
};

function postgresReloptionsCurrent(actual: string[] | null, expected: Record<string, string>): boolean {
  const values = new Map(
    (actual ?? []).map((entry) => {
      const separator = entry.indexOf("=");
      return [entry.slice(0, separator), entry.slice(separator + 1)] as const;
    })
  );
  return Object.entries(expected).every(([key, expectedValue]) => {
    const actualValue = values.get(key);
    if (actualValue === undefined) {
      return false;
    }
    const actualNumber = Number(actualValue);
    const expectedNumber = Number(expectedValue);
    return Number.isNaN(actualNumber) || Number.isNaN(expectedNumber)
      ? actualValue === expectedValue
      : actualNumber === expectedNumber;
  });
}

export async function enforcePostgresBloatControlAutovacuumPolicy(
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  // Check before altering: ALTER TABLE ... SET takes ACCESS EXCLUSIVE even
  // when every option already matches, so a steady-state boot must not issue
  // it. One catalog read covers each table and its TOAST relation.
  const current = await client.query<{
    table_name: string;
    reloptions: string[] | null;
    toast_reloptions: string[] | null;
  }>(
    `SELECT c.relname AS table_name, c.reloptions, t.reloptions AS toast_reloptions
       FROM pg_class c
       LEFT JOIN pg_class t ON t.oid = c.reltoastrelid
      WHERE c.relname = ANY($1::text[]) AND c.relnamespace = current_schema()::regnamespace`,
    [[...POSTGRES_BLOAT_CONTROL_TABLES]]
  );
  const byTable = new Map(current.rows.map((row) => [row.table_name, row]));
  const stale = POSTGRES_BLOAT_CONTROL_TABLES.filter((table) => {
    const row = byTable.get(table);
    return !(
      row &&
      postgresReloptionsCurrent(row.reloptions, POSTGRES_BLOAT_CONTROL_EXPECTED_RELOPTIONS) &&
      postgresReloptionsCurrent(row.toast_reloptions, POSTGRES_BLOAT_CONTROL_EXPECTED_TOAST_RELOPTIONS)
    );
  });
  if (stale.length === 0) {
    return;
  }
  // Commit each table before waiting on the next table's lock.
  const timeouts = { lockTimeoutMs: 5_000, statementTimeoutMs: 30 * 60_000 };
  await sequentially(stale, (table) =>
    retryPostgresRunHistoryMigrationTimeout(
      "bloat-control autovacuum policy",
      timeouts,
      log,
      () => withPostgresMigrationTimeouts(client, timeouts, async () => {
        await client.query(`ALTER TABLE ${table} SET (${POSTGRES_BLOAT_CONTROL_RELATION_OPTIONS})`);
      }),
      { data: "the bloat-control autovacuum policy", tables: table, lockOnly: true }
    )
  );
}

async function ensurePostgresDerivedIndexMaintenanceReceiptTable(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS postgres_derived_index_maintenance_receipts (
      window_key TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
      started_at TIMESTAMPTZ NOT NULL,
      completed_at TIMESTAMPTZ,
      error_text TEXT
    );
    CREATE TABLE IF NOT EXISTS postgres_relation_key_probe_memory (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      signature TEXT NOT NULL,
      fields JSONB NOT NULL
    )
  `);
}

function semanticVectorMigrationBatchSize() {
  const parsed = Number.parseInt(process.env.PDPP_PG_SEMANTIC_MIGRATION_BATCH_SIZE || "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 50_000;
}

function semanticHotHnswMinRows() {
  const parsed = Number.parseInt(process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MIN_ROWS || "", 10);
  // A search below this size never asks the index.
  return Number.isInteger(parsed) && parsed > 0 ? parsed : SEMANTIC_EXACT_MAX_ROWS_DEFAULT;
}


export function isPostgresSemanticVectorEmbedding() {
  return activeBackend === "postgres" && semanticEmbeddingColumnMode === "vector";
}

export function isPostgresSemanticIterativeScanSupported() {
  return semanticIterativeScanSupported;
}

export function postgresLexicalPgSearchRequested({ env = process.env } = {}) {
  const raw = String(env.PDPP_RS_SEARCH_POSTGRES_BM25_BACKEND || "")
    .trim()
    .toLowerCase();
  return raw === "pg_search";
}

export function getPostgresLexicalBackendState({ env = process.env } = {}) {
  const requested = postgresLexicalPgSearchRequested({ env });
  if (activeBackend !== "postgres") {
    return {
      active: "sqlite_fts5",
      configured: requested,
      fallback: false,
      pg_search: {
        available: false,
        state: "not_applicable",
      },
    };
  }
  const available = lexicalPgSearchAvailability === "available";
  const state = (
    {
      "false:false": "unavailable",
      "false:true": "available_disabled",
      "true:false": "fallback_unavailable",
      "true:true": "enabled",
    } as const
  )[`${requested}:${available}` as `${boolean}:${boolean}`];
  return {
    active: requested && available ? "pg_search_bm25" : "postgres_native_fts",
    configured: requested,
    fallback: requested && !available,
    pg_search: {
      available,
      state,
    },
  };
}

function normalizeBackend(value: unknown): StorageBackend {
  const normalized = String(value || "sqlite")
    .trim()
    .toLowerCase();
  if (!VALID_BACKENDS.has(normalized)) {
    throw new Error(`Unsupported PDPP_STORAGE_BACKEND '${value}'. Expected 'sqlite' or 'postgres'.`);
  }
  return normalized as StorageBackend;
}

/**
 * The env var by which a deployment ARTIFACT asserts "records for this
 * deployment live in Postgres". It is an assertion about the surrounding
 * deployment that the runtime cannot observe for itself, in the same vein as
 * `PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT` — and like that flag it
 * is set by the artifact itself, never by the operator-supplied env file whose
 * absence is the failure being guarded against.
 *
 * Deliberately NOT inferred. A `postgres` service sitting in the same compose
 * file, or a `depends_on` on it, does not declare storage intent: the root
 * compose brings that service up for env-gated conformance proofs and its own
 * comment says the reference "falls back to the SQLite default" without the
 * backend vars. Only this explicit declaration counts.
 */
const DEPLOYMENT_STORAGE_CONTRACT_ENV = "PDPP_DEPLOYMENT_STORAGE_CONTRACT";

export function resolveStorageBackend({ env = process.env, opts = {} }: StorageOptions = {}) {
  const databaseUrl = opts.databaseUrl ?? env.PDPP_DATABASE_URL ?? env.DATABASE_URL;
  const explicitBackend = nonEmptyString(opts.storageBackend ?? env.PDPP_STORAGE_BACKEND);
  const backend = normalizeBackend(explicitBackend ?? (nonEmptyString(databaseUrl) ? "postgres" : "sqlite"));
  if (backend === "sqlite") {
    // A deployment whose own artifact declares Postgres must never be served
    // from SQLite. Reaching here with that contract set means the config the
    // contract promised did not arrive — most often a hand-rolled
    // `docker compose up` without the `--env-file` that supplies it. Serving
    // anyway creates an EMPTY database behind the deployment's real URL and
    // returns HTTP 200 over it while the actual records sit untouched in
    // Postgres, which is worse than not starting.
    //
    // Only an explicit contract fails closed. With no contract at all this
    // returns SQLite exactly as before: the single-container product is a
    // legitimate deployment that runs with no storage config, and treating an
    // unset backend as fatal would break it.
    // `explicitBackend` is the operator answering the question deliberately —
    // that is a choice, not the silent fallback. Only ABSENT config trips the
    // guard, which is exactly the ruling's boundary.
    if (!explicitBackend) {
      assertDeploymentStorageContractSatisfied(env);
    }
    return { backend };
  }

  if (!databaseUrl) {
    throw new Error("PDPP_STORAGE_BACKEND=postgres requires PDPP_DATABASE_URL or DATABASE_URL.");
  }
  return { backend, databaseUrl };
}

/**
 * Fail closed when the deployment's artifact declared Postgres but the config
 * that declaration promised is absent. Names the two vars that were expected,
 * because the operator's next action is to supply them (or the `--env-file`
 * carrying them), not to debug the runtime.
 */
function assertDeploymentStorageContractSatisfied(env: NodeJS.ProcessEnv): void {
  const declared = nonEmptyString(env[DEPLOYMENT_STORAGE_CONTRACT_ENV])?.trim().toLowerCase();
  if (declared !== "postgres") {
    return;
  }
  throw new Error(
    `Refusing to start: ${DEPLOYMENT_STORAGE_CONTRACT_ENV}=postgres declares this deployment stores records in Postgres, but neither PDPP_STORAGE_BACKEND=postgres nor PDPP_DATABASE_URL/DATABASE_URL is set, so the runtime would silently fall back to SQLite and serve an empty database behind this deployment's URL. Supply the backend configuration (for the reference stack, that is the '--env-file .env.docker' the canonical 'scripts/reference-stack.sh up' always passes), or remove ${DEPLOYMENT_STORAGE_CONTRACT_ENV} if this deployment really is SQLite-backed.`
  );
}

export function getStorageBackendKind() {
  return activeBackend;
}

export function isPostgresStorageBackend() {
  return activeBackend === "postgres";
}

/** Test seam: a fake pool lets a test drive `withPostgresTransaction` without a database. Pass null to undo. */
export function __setPostgresPoolForTest(fake: PgPool | null): void {
  pool = fake;
}

/** For background work that needs a connection of its own, outside the pools. */
export function getPostgresDatabaseUrl(): string {
  if (!activeDatabaseUrl) {
    throw new Error("Postgres storage has not been initialized.");
  }
  return activeDatabaseUrl;
}

export function getPostgresPool(): PgPool {
  const selected = appReadSignal() ? appReadPool : pool;
  if (!selected) {
    throw new Error("Postgres storage has not been initialized.");
  }
  return selected;
}

/**
 * The bulk lane: ingest/backfill/embedding work. Separate from the
 * interactive pool so a burst of bulk statements cannot exhaust the
 * connections HTTP handlers need. Callers should reach this through
 * `postgresBulkQuery` rather than using the pool directly, so the bulk
 * statement/lock bounds are applied uniformly.
 */
export function getPostgresBulkPool(): PgPool {
  if (!bulkPool) {
    throw new Error("Postgres storage has not been initialized.");
  }
  return bulkPool;
}

export function getPostgresLockPool(): PgPool {
  if (!lockPool) {
    throw new Error("Postgres lock pool has not been initialized.");
  }
  return lockPool;
}

export function getPostgresLockPoolCapacity(): number {
  if (lockPoolCapacity <= 0) {
    throw new Error("Postgres lock pool capacity has not been initialized.");
  }
  return lockPoolCapacity;
}

const POSTGRES_LEASE_PRIORITY_CURRENT = ["interactive", "background"];
const POSTGRES_LEASE_PRIORITY_LEGACY = ["owner_interactive", "scheduled_refresh"];
const POSTGRES_LEASE_PRIORITY_MIXED = ["owner_interactive", "scheduled_refresh", "interactive", "background"];
// Stable, migration-specific key. This serializes only the durable lease
// priority conversion, not unrelated bootstrap work or ordinary lease I/O.
const POSTGRES_LEASE_PRIORITY_MIGRATION_LOCK = [482_571, 151];
// The public initializer also runs older additive migrations which are not
// individually concurrency-safe. Keep their DDL from racing a fully
// bootstrapped legacy-priority starter; the priority migration retains its own
// transaction-scoped lock below so its catalog decision is independently safe.
//
// Derived-index maintenance (VACUUM, REINDEX CONCURRENTLY) holds this same key
// in SHARED mode for its whole run. Maintenance therefore never starts while a
// bootstrap is in progress, and a bootstrap that finds the key held in shared
// mode cancels that maintenance instead of waiting behind it. See
// cancelDerivedIndexMaintenanceBlockingBootstrap.
export const POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK = [482_571, 150];
const POSTGRES_BOOTSTRAP_LOCK_INITIAL_DELAY_MS = 25;
const POSTGRES_BOOTSTRAP_LOCK_MAX_DELAY_MS = 250;
// The bootstrap DDL batch takes an AccessExclusiveLock on tables (connectors,
// connector_instances, ...) that an ordinary connector-registration write
// (persistManifestAndAdvanceGenerations) also touches at row level. Postgres
// can build a genuine wait-for cycle between the two -- the DDL waiting on
// the row lock, the row writer waiting on the table lock the DDL has already
// begun to escalate toward -- and resolves it by aborting one side with
// SQLSTATE 40P01. This is a real rolling/blue-green-restart shape (a fresh
// instance bootstraps schema while an already-running instance still serves
// writes against the same database), not a test-only artifact. The
// serialization advisory lock above only serializes concurrent BOOTSTRAP
// callers against each other; it does nothing against an ordinary write
// transaction that predates the lock acquisition. Retrying the whole
// bootstrap attempt after Postgres aborts one side of the cycle is the
// standard resolution for a detected deadlock -- see
// bootstrapPostgresSchema's retry wrapper below.
const POSTGRES_BOOTSTRAP_DEADLOCK_SQLSTATE = "40P01";
const POSTGRES_BOOTSTRAP_DEADLOCK_MAX_ATTEMPTS = 4;
const POSTGRES_BOOTSTRAP_DEADLOCK_INITIAL_DELAY_MS = 50;
const POSTGRES_BOOTSTRAP_DEADLOCK_MAX_DELAY_MS = 400;
const POSTGRES_BOOTSTRAP_LOCK_TIMEOUT_ENV = "PDPP_POSTGRES_BOOTSTRAP_LOCK_TIMEOUT_MS";
const POSTGRES_BOOTSTRAP_LOCK_EMPTY_DATABASE_TIMEOUT_MS = 2 * 60 * 1000;
const POSTGRES_BOOTSTRAP_LOCK_POPULATED_DATABASE_TIMEOUT_MS = 10 * 60 * 1000;
const POSTGRES_BOOTSTRAP_LOCK_HARD_MAX_TIMEOUT_MS = 30 * 60 * 1000;
const POSTGRES_BOOTSTRAP_LOCK_POPULATED_DATABASE_BYTES = 64 * 1024 * 1024;
const POSTGRES_BOOTSTRAP_LOCK_PROGRESS_INTERVAL_MS = 5 * 1000;
const POSTGRES_BOOTSTRAP_LOCK_TIMEOUT_PATTERN = /^\d+$/;

export interface PostgresBootstrapLockBudget {
  databaseSizeBytes: number | null;
  timeoutMs: number;
}

export function resolvePostgresBootstrapLockTimeoutMs({
  databaseSizeBytes = null,
  env = process.env,
  overrideMs,
}: {
  databaseSizeBytes?: number | null;
  env?: NodeJS.ProcessEnv;
  overrideMs?: number;
} = {}): number {
  const configuredValue = overrideMs ?? env[POSTGRES_BOOTSTRAP_LOCK_TIMEOUT_ENV];
  let configured = Number.NaN;
  if (typeof configuredValue === "number") {
    configured = configuredValue;
  } else if (POSTGRES_BOOTSTRAP_LOCK_TIMEOUT_PATTERN.test(configuredValue?.trim() ?? "")) {
    configured = Number(configuredValue);
  }
  if (Number.isFinite(configured) && configured > 0) {
    return Math.min(configured, POSTGRES_BOOTSTRAP_LOCK_HARD_MAX_TIMEOUT_MS);
  }
  return (databaseSizeBytes ?? POSTGRES_BOOTSTRAP_LOCK_POPULATED_DATABASE_BYTES) >=
    POSTGRES_BOOTSTRAP_LOCK_POPULATED_DATABASE_BYTES
    ? POSTGRES_BOOTSTRAP_LOCK_POPULATED_DATABASE_TIMEOUT_MS
    : POSTGRES_BOOTSTRAP_LOCK_EMPTY_DATABASE_TIMEOUT_MS;
}

function samePostgresEnumMembers(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((value) => expected.includes(value));
}

function postgresCheckLiterals(definition: string): string[] {
  return [...definition.matchAll(/'((?:''|[^'])*)'/g)].map((match) => (match[1] ?? "").replaceAll("''", "'"));
}

// pg_get_constraintdef renders an IN check as either IN (...) or = ANY (ARRAY[...])
// depending on the server version. Accept only those complete, direct enum forms:
// a compound check mentioning priority_class must never be rewritten by this migration.
function postgresDirectPriorityEnum(definition: string): string[] | null {
  const compact = definition
    .replace(/::text\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  const isDirectIn = POSTGRES_DIRECT_PRIORITY_IN.test(compact);
  const isDirectAny = POSTGRES_DIRECT_PRIORITY_ANY.test(compact);
  return isDirectIn || isDirectAny ? postgresCheckLiterals(compact) : null;
}

function quotePostgresIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Shared catalog-first guards for steady-state bootstrap (slice 1: the named
 * tables whose ADD COLUMN / CHECK / nullability sites live outside the
 * bootstrap blob). A plain `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` still
 * takes an ACCESS EXCLUSIVE lock and fires ddl_command_start on every boot
 * even when the column already exists, so each helper reads the catalog
 * first and issues DDL only when the catalog differs. Callers keep their
 * existing lock_timeout/retry wrappers for the changed case. Remaining
 * steady-state DDL after this slice: the blob's CREATE TABLE / CREATE INDEX
 * IF NOT EXISTS statements and its not-yet-extracted ADD COLUMNs, plus
 * CREATE INDEX IF NOT EXISTS at individual ensure sites.
 */
export interface PostgresColumnSpec {
  /** Column definition after the name, e.g. "TEXT" or "BIGINT NOT NULL DEFAULT 0". */
  definition: string;
  name: string;
}

/**
 * The catalog-first helpers take a bare (unqualified) table name only: the
 * catalog read resolves it through search_path ($1::regclass) and the ALTER
 * target is the same name quoted as one identifier, so a schema-qualified
 * name would read one table and alter a differently-named one. Reject it
 * instead of guessing which table the caller meant.
 */
function assertBarePostgresTableName(table: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(table)) {
    throw new Error(`expected a bare table name, got ${JSON.stringify(table)}`);
  }
}

/**
 * The known bootstrap index batch shape: a top-level
 * `CREATE [UNIQUE] INDEX IF NOT EXISTS <bare name> ON [ONLY] <bare table>(...)`
 * statement. Anything else (CONCURRENTLY, quoted or schema-qualified names, a
 * CREATE INDEX inside a comment, string literal or DO body) is not a known
 * shape and is left byte-for-byte untouched rather than mangled by a
 * SQL-unaware regex. The scanner below tokenizes strings, quoted identifiers,
 * comments and dollar-quoted bodies, so a semicolon inside a string literal
 * or comment neither ends nor splits a statement.
 */
interface BootstrapIndexStatement {
  end: number;
  indexName: string;
  start: number;
  tableName: string;
}

const BOOTSTRAP_INDEX_HEAD =
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\s+ON\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*)\s*(?:USING\s+[a-z_][a-z0-9_]*\s*)?\(/iu;

/** End index (exclusive) of the quoted/comment/dollar token starting at `i`, or null. */
function postgresSqlTokenEnd(sql: string, i: number): number | null {
  const ch = sql[i];
  if (ch === "-" && sql[i + 1] === "-") {
    const newline = sql.indexOf("\n", i);
    return newline === -1 ? sql.length : newline;
  }
  if (ch === "/" && sql[i + 1] === "*") {
    let depth = 1;
    let j = i + 2;
    while (j < sql.length && depth > 0) {
      if (sql[j] === "/" && sql[j + 1] === "*") {
        depth += 1;
        j += 2;
      } else if (sql[j] === "*" && sql[j + 1] === "/") {
        depth -= 1;
        j += 2;
      } else {
        j += 1;
      }
    }
    return j;
  }
  if (ch === "'" || ch === '"') {
    const escapeString =
      ch === "'" && (sql[i - 1] === "E" || sql[i - 1] === "e") && !/[A-Za-z0-9_$]/u.test(sql[i - 2] ?? "");
    let j = i + 1;
    while (j < sql.length) {
      if (escapeString && sql[j] === "\\") {
        j += 2;
        continue;
      }
      if (sql[j] === ch) {
        if (sql[j + 1] === ch) {
          j += 2;
          continue;
        }
        return j + 1;
      }
      j += 1;
    }
    return sql.length;
  }
  if (ch === "$") {
    const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u.exec(sql.slice(i))?.[0];
    if (tag) {
      const close = sql.indexOf(tag, i + tag.length);
      return close === -1 ? sql.length : close + tag.length;
    }
  }
  return null;
}

/**
 * Normalize a predicate or index definition for comparison with what
 * pg_get_expr / pg_get_indexdef renders: case and whitespace outside string
 * literals, redundant parentheses, type casts, `IN`/`NOT IN` versus
 * `= ANY (ARRAY[...])` / `<> ALL (ARRAY[...])`, and the schema qualifier and
 * default `USING btree` pg_get_indexdef adds. String literal contents keep
 * their case.
 */
function normalizePostgresDefinitionForCompare(text: string): string {
  return text
    .split(/('(?:''|[^'])*')/gu)
    .map((part, index) => {
      if (index % 2 === 1) return part;
      return part
        .toLowerCase()
        .replace(/--[^\n]*/gu, " ")
        .replace(/::[a-z_][a-z0-9_ ]*?(?=[,)\s]|$)/gu, "")
        .replace(/\b([a-z_][a-z0-9_.]*)\s+not\s+in\s*\(([^()]*)\)/gu, "$1 <> all array[$2]")
        .replace(/\b([a-z_][a-z0-9_.]*)\s+in\s*\(([^()]*)\)/gu, "$1 = any array[$2]")
        .replace(/\busing\s+btree\b/gu, "")
        .replace(/\bon\s+(?:"[^"]+"|[a-z_][a-z0-9_]*)\./gu, "on ")
        .replace(/!=/gu, "<>")
        .replace(/[()]/gu, " ")
        .replace(/\s+/gu, " ")
        .replace(/\s*([,=<>+|])\s*/gu, "$1")
        .trim();
    })
    .join("");
}

function scanBootstrapIndexStatements(sql: string): BootstrapIndexStatement[] {
  const statements: BootstrapIndexStatement[] = [];
  let atBoundary = true;
  let i = 0;
  while (i < sql.length) {
    const tokenEnd = postgresSqlTokenEnd(sql, i);
    if (tokenEnd !== null) {
      // Comments do not end a statement boundary; strings and quoted
      // identifiers are statement content.
      if (!(sql[i] === "-" || sql[i] === "/")) atBoundary = false;
      i = tokenEnd;
      continue;
    }
    const ch = sql[i] ?? "";
    if (ch === ";") {
      atBoundary = true;
      i += 1;
      continue;
    }
    if (/\s/u.test(ch)) {
      i += 1;
      continue;
    }
    if (atBoundary) {
      const head = BOOTSTRAP_INDEX_HEAD.exec(sql.slice(i));
      if (head) {
        // Find the terminating semicolon outside strings/comments/bodies.
        let end = sql.length;
        for (let j = i; j < sql.length; j += 1) {
          const inner = postgresSqlTokenEnd(sql, j);
          if (inner !== null) {
            j = inner - 1;
            continue;
          }
          if (sql[j] === ";") {
            end = j + 1;
            break;
          }
        }
        statements.push({
          end,
          indexName: (head[1] ?? "").toLowerCase(),
          start: i,
          tableName: (head[2] ?? "").toLowerCase(),
        });
        i = end;
        atBoundary = true;
        continue;
      }
    }
    atBoundary = false;
    i += 1;
  }
  return statements;
}

/**
 * Rename an index that has one of our names but belongs to another table, such
 * as a backup: `ALTER TABLE records RENAME TO records_backup` leaves the index
 * names behind. Only the name changes, so that table keeps its index, and a
 * constraint keeps the index it uses. The new name starts with `old`, which no
 * index of this server does, so a later start leaves it alone.
 *
 * Only a member of the role that owns an index may rename it. That is asked
 * first, because a refused statement would end the start's transaction. For an
 * index that only makes reads faster, the answer is then a warning and `false`:
 * the caller goes on without it. A `unique` one decides what may be stored, and
 * writers name it in ON CONFLICT, so the start stops and says what to do.
 */
export async function renameOtherTablesPostgresIndex(
  client: Pick<PoolClient, "query">,
  schema: string,
  name: string,
  log: StorageLog,
  { unique = false }: { unique?: boolean } = {}
): Promise<boolean> {
  const taken = await client.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = to_regnamespace($1) AND c.relname LIKE 'old%'
     UNION ALL
     SELECT con.conname FROM pg_constraint con WHERE con.connamespace = to_regnamespace($1) AND con.conname LIKE 'old%'`,
    [quotePostgresIdentifier(schema)]
  );
  const names = new Set(taken.rows.map((row) => row.name));
  let free = "";
  for (let n = 1; free === "" || names.has(free); n += 1) {
    free = `old${n === 1 ? "" : n}_${name}`.slice(0, 63);
  }
  const rename = `ALTER INDEX ${quotePostgresIdentifier(schema)}.${quotePostgresIdentifier(name)} RENAME TO ${quotePostgresIdentifier(free)}`;
  const access = await client.query<{ allowed: boolean; owner: string; table_name: string }>(
    `SELECT pg_has_role(idx.relowner, 'USAGE') AS allowed, pg_get_userbyid(idx.relowner) AS owner,
            ix.indrelid::regclass::text AS table_name
       FROM pg_class idx JOIN pg_index ix ON ix.indexrelid = idx.oid
      WHERE idx.relnamespace = to_regnamespace($1) AND idx.relname = $2`,
    [quotePostgresIdentifier(schema), name]
  );
  const [holder] = access.rows;
  if (holder?.allowed === false) {
    const problem = `index ${name} belongs to table ${holder.table_name} of database user ${holder.owner}, and this server may not rename it`;
    const step = `As ${holder.owner} or a database administrator, run: ${rename}; then start this server again.`;
    if (unique) {
      throw new Error(`This server cannot start: ${problem}. It needs the name for the index that keeps rows from being saved twice. ${step}`);
    }
    log(`[PDPP] Warning: ${problem}. It goes on without its own index of that name, so some reads can be slow. ${step}`);
    return false;
  }
  await client.query(rename);
  log(`[PDPP] Index ${name} belongs to another table; renamed it to ${free} so that this server can build its own`);
  return true;
}

/**
 * The indexes that a later step looks up, drops or builds by name alone. The
 * plain `CREATE INDEX IF NOT EXISTS` statements are not listed:
 * withoutExistingPostgresIndexes sees each of those with its table.
 */
const INDEXES_FOUND_BY_NAME: readonly { name: string; table: string; unique?: boolean }[] = [
  { name: "idx_pg_acquisition_batches_owner_connector_artifact", table: "acquisition_batches", unique: true },
  { name: "idx_pg_browser_surface_leases_one_pending_connector_profile", table: "browser_surface_leases", unique: true },
  { name: "idx_pg_lexical_search_scope_document", table: "lexical_search_index" },
  { name: "idx_pg_records_canonical_count", table: "records" },
  { name: "idx_pg_records_instance_deleted_id", table: "records" },
  { name: "idx_pg_records_instance_stream_id", table: "records" },
  { name: "idx_pg_scheduler_run_history_connector_completed", table: "scheduler_run_history" },
  { name: "idx_pg_semantic_search_scope", table: "semantic_search_blob" },
  { name: "idx_pg_semantic_search_scope_c", table: "semantic_search_blob" },
  { name: "idx_pg_spine_events_app_history_time", table: "spine_events" },
  { name: "idx_pg_spine_events_client_read_time", table: "spine_events" },
  { name: "idx_pg_spine_events_instance_run_newest", table: "spine_events" },
  { name: "idx_pg_spine_events_instance_run_recent", table: "spine_events" },
  { name: "uniq_pg_run_history_run_id", table: "run_history" },
  { name: SEMANTIC_C_KEY_INDEX, table: "semantic_search_blob" },
  { name: SEMANTIC_HNSW_INDEX_NAME, table: "semantic_search_blob" },
  ...READ_PATH_INDEXES.map(({ name, table }) => ({ name, table })),
];

/**
 * Free the names of INDEXES_FOUND_BY_NAME, and of the per-connection vector
 * indexes, before any step reads them. A table that does not exist yet is
 * created later in this start, in current_schema().
 */
async function freePostgresIndexNames(client: Pick<PoolClient, "query">, log: StorageLog): Promise<void> {
  const others = await client.query<{ name: string; schema: string }>(
    `SELECT idx.relname AS name, ns.nspname AS schema
       FROM pg_index ix
       JOIN pg_class idx ON idx.oid = ix.indexrelid
       JOIN pg_namespace ns ON ns.oid = idx.relnamespace
       LEFT JOIN unnest($1::text[], $2::text[]) AS own(name, table_name) ON own.name = idx.relname
       LEFT JOIN pg_class t ON t.oid = to_regclass(COALESCE(own.table_name, 'semantic_search_blob'))
      WHERE (own.name IS NOT NULL OR starts_with(idx.relname, $3))
        AND idx.relnamespace = COALESCE(t.relnamespace, to_regnamespace(current_schema()))
        AND ix.indrelid IS DISTINCT FROM t.oid`,
    [
      INDEXES_FOUND_BY_NAME.map((index) => index.name),
      INDEXES_FOUND_BY_NAME.map((index) => index.table),
      SEMANTIC_HOT_HNSW_INDEX_PREFIX,
    ]
  );
  for (const { name, schema } of others.rows) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential DDL on one client inside the bootstrap transaction.
    await renameOtherTablesPostgresIndex(client, schema, name, log, {
      unique: INDEXES_FOUND_BY_NAME.some((index) => index.name === name && index.unique),
    });
  }
}

/**
 * Drop the known-shape `CREATE INDEX IF NOT EXISTS` statements of one
 * bootstrap batch whose index already exists correctly. Such a statement
 * takes a SHARE lock on its table before it checks the name, so on a current
 * database it would still wait behind any sync holding an open write.
 *
 * An index counts as present when an index of that name sits on the
 * resolved table (pg_index.indrelid, not merely a same-name index in the
 * schema) and is valid and ready (indisvalid/indisready); its statement is
 * then stripped. The definition is deliberately not compared: a base-batch
 * CREATE is not the authoritative final definition, because a later boot
 * step may deliberately redefine the same index (for example
 * idx_pg_acquisition_batches_owner_connector_artifact, whose predicate a
 * later step narrows), and comparing against the batch text would make
 * boot steps drop and re-create each other's index on every restart. A
 * same-name index on the resolved table that is invalid or not ready (left
 * by a failed concurrent build) is dropped, qualified, and the CREATE
 * statement stays so it is rebuilt. A same-name index on another table is
 * renamed (renameOtherTablesPostgresIndex) and the statement stays, or Postgres
 * would skip it by name; if this server may not rename it, the statement goes. Statements whose table is created earlier in the same
 * batch stay, because the table is not in the catalog yet; any index that has
 * their name is another table's. Identity is keyed by schema + index name, so the same index name on
 * tables in different schemas is decided per schema.
 */
export async function withoutExistingPostgresIndexes(
  client: Pick<PoolClient, "query">,
  sql: string,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<string> {
  const statements = scanBootstrapIndexStatements(sql);
  if (statements.length === 0) {
    return sql;
  }
  const existing = await client.query<{
    index_name: string;
    index_oid: string | null;
    index_table_oid: string | null;
    ready: boolean | null;
    schema: string;
    table_name: string;
    table_oid: string | null;
    valid: boolean | null;
    building: boolean;
  }>(
    `SELECT x.index_name, x.table_name, t.oid::text AS table_oid, ns.nspname AS schema,
            idx.oid::text AS index_oid, ix.indrelid::text AS index_table_oid,
            ix.indisvalid AS valid, ix.indisready AS ready,
            EXISTS (SELECT 1 FROM pg_stat_progress_create_index p
                     WHERE p.index_relid = idx.oid
                       AND p.datid = (SELECT oid FROM pg_database WHERE datname = current_database())) AS building
       FROM unnest($1::text[], $2::text[]) AS x(index_name, table_name)
       LEFT JOIN pg_class t ON t.oid = to_regclass(x.table_name)
       JOIN pg_namespace ns ON ns.oid = COALESCE(t.relnamespace, to_regnamespace(current_schema()))
       LEFT JOIN pg_class idx ON idx.relname = x.index_name
                              AND idx.relnamespace = ns.oid
                              AND idx.relkind IN ('i', 'I')
       LEFT JOIN pg_index ix ON ix.indexrelid = idx.oid`,
    [statements.map((statement) => statement.indexName), statements.map((statement) => statement.tableName)]
  );
  const bySchemaAndName = new Map(existing.rows.map((row) => [`${row.schema}.${row.index_name}`, row]));
  const byTableAndName = new Map(existing.rows.map((row) => [`${row.table_name}.${row.index_name}`, row]));
  const strip = new Set<BootstrapIndexStatement>();
  const repaired = new Set<string>();
  const unavailable = new Set<string>();
  for (const statement of statements) {
    const row = byTableAndName.get(`${statement.tableName}.${statement.indexName}`);
    if (!row || row.index_oid === null) {
      continue;
    }
    if (row.index_table_oid !== row.table_oid) {
      const other = `${row.schema}.${row.index_name}`;
      if (!repaired.has(other)) {
        repaired.add(other);
        // biome-ignore lint/performance/noAwaitInLoops: sequential DDL on one client inside the bootstrap transaction.
        const renamed = await renameOtherTablesPostgresIndex(client, row.schema, row.index_name, log, {
          unique: /^\s*CREATE\s+UNIQUE\b/iu.test(sql.slice(statement.start, statement.end)),
        });
        if (!renamed) unavailable.add(other);
      }
      if (unavailable.has(other)) strip.add(statement);
      continue;
    }
    if ((row.valid === true && row.ready === true) || row.building) {
      // Present, or still being built by another session (a concurrent
      // build is invalid until it finishes): the statement would only wait.
      strip.add(statement);
      continue;
    }
    // Invalid or not ready on the resolved table: drop it (qualified,
    // below) so the CREATE statement that stays rebuilds it.
    const identity = `${row.schema}.${row.index_name}`;
    if (bySchemaAndName.has(identity) && !repaired.has(identity)) {
      repaired.add(identity);
      // biome-ignore lint/performance/noAwaitInLoops: sequential DDL on one client inside the bootstrap transaction.
      await client.query(
        `DROP INDEX ${quotePostgresIdentifier(row.schema)}.${quotePostgresIdentifier(row.index_name)}`
      );
    }
  }
  if (strip.size === 0) {
    return sql;
  }
  let result = "";
  let cursor = 0;
  for (const statement of statements) {
    if (!strip.has(statement)) continue;
    result += sql.slice(cursor, statement.start);
    cursor = statement.end;
  }
  return result + sql.slice(cursor);
}

/**
 * A unique index that cannot be built, because its table (made by hand, or
 * without its indexes) holds the same row twice, stops the start: which row to
 * keep is a person's choice, and writers name the index in ON CONFLICT. Say
 * which table and index, and what to do; any other error passes unchanged.
 */
function explainDuplicateRows(error: unknown, sql: unknown): unknown {
  const { code, constraint, table } = (error ?? {}) as { code?: string; constraint?: string; table?: string };
  if (code !== "23505" || !constraint || typeof sql !== "string") {
    return error;
  }
  const definition = sql
    .match(/CREATE\s+UNIQUE\s+INDEX\b[^;]*/giu)
    ?.find((statement) => new RegExp(`\\b${constraint}\\b`, "u").test(statement));
  if (!definition) {
    return error;
  }
  return Object.assign(
    new Error(
      `This server cannot start: table ${table} holds rows that are the same where its unique index ${constraint} allows only one. ` +
        `Make a backup, delete the extra rows, then start this server again. The index: ${definition.replace(/\s+/gu, " ").trim()}`,
      { cause: error }
    ),
    { code, constraint, table }
  );
}

/**
 * The bootstrap's client, with each batch passed through
 * withoutExistingPostgresIndexes, in every pg query form: plain text,
 * parameterized, config object and callback. A batch left with no
 * statements is not sent. Stripping a parameterless index statement cannot
 * renumber the batch's $n placeholders, which keep their numbers.
 */
function bootstrapClientSkippingExistingIndexes(connection: PoolClient, log: StorageLog): PoolClient {
  const query = async (sql: unknown, ...rest: unknown[]) => {
    const raw = connection.query.bind(connection) as (...args: unknown[]) => unknown;
    const send = async (...args: unknown[]) => {
      try {
        return await raw(...args);
      } catch (error) {
        throw explainDuplicateRows(error, args[0]);
      }
    };
    // Only parameterless text batches are rewritten: stripping a statement
    // from a parameterized or prepared query could leave its values or its
    // prepared name out of step with the text.
    if (typeof sql !== "string" || rest.length > 0 || !/INDEX\s+IF\s+NOT\s+EXISTS/iu.test(sql)) {
      return send(sql, ...rest);
    }
    const remaining = await withoutExistingPostgresIndexes(connection, sql, log);
    if (remaining.replace(/--[^\n]*/gu, "").trim() === "") {
      return { command: "", fields: [], oid: 0, rowCount: 0, rows: [] };
    }
    return send(remaining);
  };
  return new Proxy(connection, {
    get(target, property, receiver) {
      if (property === "query") {
        return query;
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/**
 * Resolve a bare table name once, through search_path, to the schema that
 * actually holds it. Catalog reads and ALTER targets both use this identity,
 * so a table living in a non-public schema on search_path is read and altered
 * as the same relation even when current_schema() names another schema.
 */
async function resolvePostgresTable(
  client: Pick<PoolClient, "query">,
  table: string
): Promise<{ oid: string; qualified: string; schema: string }> {
  assertBarePostgresTableName(table);
  const result = await client.query<{ name: string; oid: string; schema: string }>(
    `SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = to_regclass($1)`,
    [table]
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error(`expected table ${table} to exist before ensuring its schema`);
  }
  return {
    oid: row.oid,
    qualified: `${quotePostgresIdentifier(row.schema)}.${quotePostgresIdentifier(row.name)}`,
    schema: row.schema,
  };
}

/**
 * Add only the missing columns of one table, with one pg_attribute read.
 * Returns the names actually added, so callers can gate one-time backfills
 * on a column having just appeared. `table` must be a bare table name (see
 * assertBarePostgresTableName).
 */
export async function ensurePostgresColumns(
  client: PoolClient,
  table: string,
  columns: readonly PostgresColumnSpec[]
): Promise<string[]> {
  const resolved = await resolvePostgresTable(client, table);
  const existing = await client.query<{ attname: string }>(
    `SELECT attname FROM pg_attribute
      WHERE attrelid = $1::oid AND attnum > 0 AND NOT attisdropped`,
    [resolved.oid]
  );
  const present = new Set(existing.rows.map((row) => row.attname));
  const missing = columns.filter((column) => !present.has(column.name));
  if (missing.length === 0) {
    return [];
  }
  const additions = missing
    .map((column) => `ADD COLUMN IF NOT EXISTS ${quotePostgresIdentifier(column.name)} ${column.definition}`)
    .join(", ");
  await client.query(`ALTER TABLE ${resolved.qualified} ${additions}`);
  return missing.map((column) => column.name);
}

/**
 * Install a CHECK constraint unless a validated CHECK of that name already
 * reads exactly `rendered`: the text pg_get_constraintdef returns for
 * `definition` (a full `CHECK (...)` clause). Exact text cannot compare a
 * regrouped, widened or recast check as equal; a server that renders the same
 * check differently only re-adds it. A matching NOT VALID check is validated
 * in place. A same-name constraint that is not a CHECK is never dropped:
 * startup stops and names it. Returns true when DDL ran. `table` must be a
 * bare table name.
 *
 * A row that breaks `definition` means a newer version allowed more and this
 * one runs again after it. Adding, replacing or validating the check would then
 * refuse the start, so what is in place stays (also no check at all), with a
 * warning, until a later start finds no such row.
 */
export async function ensurePostgresCheckConstraint(
  client: PoolClient,
  table: string,
  name: string,
  definition: string,
  rendered: string,
  log: StorageLog
): Promise<boolean> {
  const resolved = await resolvePostgresTable(client, table);
  const existing = await client.query<{
    conname: string;
    contype: string;
    convalidated: boolean;
    definition: string;
  }>(
    `SELECT conname, contype, convalidated, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
      WHERE conrelid = $1::oid AND (contype = 'c' OR conname = $2)`,
    [resolved.oid, name]
  );
  const row = existing.rows.find((candidate) => candidate.conname === name);
  const target = resolved.qualified;
  const constraint = quotePostgresIdentifier(name);
  if (row !== undefined && row.contype !== "c") {
    throw new Error(
      `${table} has a constraint named ${name} of type ${row.contype}, not a CHECK; refusing to replace it`
    );
  }
  // The one known legacy case: a differently-named narrower CHECK on
  // connector_maintenance_cursor.name (admitting only
  // 'connector_summary_evidence') beside the widened named check would keep
  // rejecting 'run_history_backfill' rows forever, so it is dropped with the
  // repair. This is deliberately not a generic same-columns rule: a second
  // legitimate CHECK over the same columns elsewhere (for example
  // client_event_subscriptions_check beside the authority checks) is a
  // different invariant and must be kept, or a fresh database would no
  // longer match the schema the base batch creates. Only a CHECK on that
  // table whose rendered definition is exactly one of the two known legacy
  // renderings is dropped.
  const legacy =
    table === "connector_maintenance_cursor" && name === "connector_maintenance_cursor_name_check"
      ? existing.rows.filter((candidate) => {
          if (candidate.conname === name || candidate.contype !== "c") {
            return false;
          }
          const definition = candidate.definition.replace(/ NOT VALID$/u, "");
          return (
            definition === "CHECK ((name = 'connector_summary_evidence'::text))" ||
            definition === "CHECK ((name = ANY (ARRAY['connector_summary_evidence'::text])))"
          );
        })
      : [];
  const dropLegacy = legacy.map((candidate) => `DROP CONSTRAINT ${quotePostgresIdentifier(candidate.conname)}`);
  const current = row?.definition.replace(/ NOT VALID$/u, "");
  // Exact text: callers pass the rendering pg_get_constraintdef gives on the
  // supported servers, so a regrouped, widened or recast check never compares
  // equal and is repaired.
  const matches = current === rendered;
  const keep =
    (matches && row?.convalidated === true) ||
    (await keepPostgresCheckForViolatingRow(client, target, name, definition, row !== undefined, log));
  if (matches || keep) {
    if (dropLegacy.length > 0) {
      await client.query(`ALTER TABLE ${target} ${dropLegacy.join(", ")}`);
    }
    if (keep) return dropLegacy.length > 0;
    await client.query(`ALTER TABLE ${target} VALIDATE CONSTRAINT ${constraint}`);
    return true;
  }
  // One statement, so a failed ADD cannot leave the table without the check.
  await client.query(
    `ALTER TABLE ${target} ${[...dropLegacy, ...(row ? [`DROP CONSTRAINT ${constraint}`] : []), `ADD CONSTRAINT ${constraint} ${definition}`].join(", ")}`
  );
  return true;
}

/** True, with a warning, when a row already breaks the wanted `CHECK (...)`. Like the check, it lets NULL pass. */
async function keepPostgresCheckForViolatingRow(
  client: PoolClient,
  target: string,
  name: string,
  definition: string,
  installed: boolean,
  log: StorageLog
): Promise<boolean> {
  const violating = await client.query(
    `SELECT 1 FROM ${target} WHERE NOT ${definition.replace(/^CHECK\s*/u, "")} LIMIT 1`
  );
  if (violating.rows.length === 0) {
    return false;
  }
  log(
    `[PDPP] Warning: ${target} has a row that this version's check ${name} does not allow, probably written by a newer version; ${installed ? "keeping the check that is in place" : "starting without that check"} until the row is gone`
  );
  return true;
}

/**
 * Set or drop a column's NOT NULL only when pg_attribute.attnotnull differs.
 * Returns true when DDL ran.
 */
export async function ensurePostgresColumnNullability(
  client: PoolClient,
  table: string,
  column: string,
  notNull: boolean
): Promise<boolean> {
  const resolved = await resolvePostgresTable(client, table);
  const existing = await client.query<{ attnotnull: boolean }>(
    `SELECT attnotnull FROM pg_attribute
      WHERE attrelid = $1::oid AND attname = $2 AND NOT attisdropped`,
    [resolved.oid, column]
  );
  const current = existing.rows[0]?.attnotnull;
  if (current === undefined) {
    throw new Error(`ensurePostgresColumnNullability: ${table}.${column} does not exist`);
  }
  if (current === notNull) {
    return false;
  }
  await client.query(
    `ALTER TABLE ${resolved.qualified} ALTER COLUMN ${quotePostgresIdentifier(column)} ${notNull ? "SET NOT NULL" : "DROP NOT NULL"}`
  );
  return true;
}

export interface PostgresFunctionSpec {
  argNames: readonly string[] | null;
  body: string;
  createSql: string;
  identityArgs: string;
  language: string;
  name: string;
  returnType: string;
  strict: boolean;
  volatility: "i" | "v";
}

/**
 * Install a function only when pg_proc does not already hold exactly this
 * definition: same name in current_schema() (where an unqualified CREATE
 * FUNCTION lands), argument types and names, return type, language, body
 * (prosrc, verbatim) and the attributes CREATE OR REPLACE would reset.
 * A hand-altered body or a missing function is replaced; a current one
 * issues no CREATE FUNCTION at startup. Extra overloads of the name are
 * dropped (by identity arguments, in current_schema()), so a hand-added
 * overload is removed once instead of making every restart re-run CREATE
 * FUNCTION forever; a dependent object on an extra overload fails the drop
 * loudly, naming that object, rather than being cascaded away.
 */
export async function ensurePostgresFunction(client: PoolClient, spec: PostgresFunctionSpec): Promise<boolean> {
  const existing = await client.query<{
    arg_names: string[] | null;
    args: string;
    body: string;
    config: string[] | null;
    cost: number;
    kind: string;
    language: string;
    leakproof: boolean;
    parallel: string;
    identity_args: string;
    return_matches: boolean;
    schema: string;
    security_definer: boolean;
    strict: boolean;
    volatility: string;
  }>(
    `SELECT p.prosrc AS body,
            pg_catalog.oidvectortypes(p.proargtypes) AS args,
            p.prorettype = to_regtype($2) AS return_matches,
            l.lanname AS language,
            p.provolatile AS volatility,
            p.proisstrict AS strict,
            p.proconfig AS config,
            p.prosecdef AS security_definer,
            p.proparallel AS parallel,
            p.procost AS cost,
            p.proleakproof AS leakproof,
            p.proargnames AS arg_names,
            p.prokind AS kind,
            p.proretset AS returns_set,
            p.proargmodes AS arg_modes,
            p.proargdefaults AS arg_defaults,
            p.pronargdefaults AS arg_default_count,
            pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
            current_schema() AS schema
       FROM pg_proc p
       JOIN pg_language l ON l.oid = p.prolang
      WHERE p.pronamespace = to_regnamespace(current_schema()) AND p.proname = $1`,
    [spec.name, spec.returnType]
  );
  const row = existing.rows.find(
    (candidate) => candidate.args === spec.identityArgs && candidate.kind === "f"
  ) as
    | (typeof existing.rows)[number] & {
        arg_default_count: number;
        arg_defaults: unknown;
        arg_modes: string[] | null;
        returns_set: boolean;
      }
    | undefined;
  const current =
    row !== undefined &&
    row.body === spec.body &&
    row.args === spec.identityArgs &&
    row.return_matches &&
    row.language === spec.language &&
    row.volatility === spec.volatility &&
    row.strict === spec.strict &&
    row.config === null &&
    !row.security_definer &&
    row.parallel === "u" &&
    row.cost === 100 &&
    !row.leakproof &&
    row.kind === "f" &&
    !row.returns_set &&
    row.arg_modes === null &&
    row.arg_defaults === null &&
    row.arg_default_count === 0 &&
    JSON.stringify(row.arg_names) === JSON.stringify(spec.argNames);
  // Only plain-function overloads are dropped. An aggregate or procedure
  // that shares the name was not created by the bootstrap and is left alone;
  // if one holds the maintained signature, CREATE OR REPLACE fails loudly.
  const extras = existing.rows.filter(
    (candidate) => candidate.kind === "f" && candidate.args !== spec.identityArgs
  );
  for (const extra of extras) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential DDL on one client inside the bootstrap transaction.
    await client.query(
      `DROP FUNCTION ${quotePostgresIdentifier(extra.schema)}.${quotePostgresIdentifier(spec.name)}(${extra.identity_args})`
    );
  }
  if (current) {
    return extras.length > 0;
  }
  await client.query(spec.createSql);
  return true;
}

export interface PostgresTriggerSpec {
  createSql: string;
  functionName: string;
  name: string;
  table: string;
  /** pg_trigger tgtype bits: ROW=1, BEFORE=2, INSERT=4, DELETE=8, UPDATE=16, TRUNCATE=32. */
  triggerType: number;
  updateColumns?: readonly string[];
}

/**
 * Install a trigger only when pg_trigger does not already hold exactly this
 * definition on the resolved table: same name, timing/events (tgtype),
 * UPDATE OF columns, function (by oid namespace: the copy in
 * current_schema() that ensurePostgresFunction maintains, not a same-named
 * function in another schema), enabled for ordinary sessions, and no WHEN
 * clause, arguments, constraint or transition tables. A dropped or altered
 * trigger is recreated; a current one issues no DROP/CREATE TRIGGER.
 */
export async function ensurePostgresTrigger(client: PoolClient, spec: PostgresTriggerSpec): Promise<boolean> {
  const resolved = await resolvePostgresTable(client, spec.table);
  const existing = await client.query<{
    arg_count: number;
    columns: string[];
    constraint_oid: string;
    enabled: string;
    function_arg_count: number;
    function_in_current_schema: boolean;
    function_name: string;
    new_table: string | null;
    no_qual: boolean;
    old_table: string | null;
    trigger_type: number;
  }>(
    `SELECT t.tgenabled AS enabled,
            t.tgtype AS trigger_type,
            t.tgqual IS NULL AS no_qual,
            t.tgnargs AS arg_count,
            t.tgconstraint::text AS constraint_oid,
            t.tgoldtable AS old_table,
            t.tgnewtable AS new_table,
            p.proname AS function_name,
            p.pronargs AS function_arg_count,
            p.pronamespace = to_regnamespace(current_schema()) AS function_in_current_schema,
            ARRAY(
              SELECT a.attname::text FROM pg_attribute a
               WHERE a.attrelid = t.tgrelid AND a.attnum = ANY(t.tgattr::smallint[])
               ORDER BY a.attname::text COLLATE "C"
            ) AS columns
       FROM pg_trigger t
       JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = $1::oid AND t.tgname = $2 AND NOT t.tgisinternal`,
    [resolved.oid, spec.name]
  );
  const row = existing.rows[0];
  const expectedColumns = [...(spec.updateColumns ?? [])].sort();
  const current =
    row !== undefined &&
    (row.enabled === "O" || row.enabled === "A") &&
    row.trigger_type === spec.triggerType &&
    row.no_qual &&
    row.arg_count === 0 &&
    row.constraint_oid === "0" &&
    row.old_table === null &&
    row.new_table === null &&
    row.function_name === spec.functionName &&
    row.function_in_current_schema &&
    row.function_arg_count === 0 &&
    JSON.stringify(row.columns) === JSON.stringify(expectedColumns);
  if (current) {
    return false;
  }
  if (row !== undefined) {
    await client.query(
      `DROP TRIGGER IF EXISTS ${quotePostgresIdentifier(spec.name)} ON ${resolved.qualified}`
    );
  }
  await client.query(spec.createSql);
  return true;
}

/** Drop only the named columns that are actually present on the resolved table. */
async function dropPostgresColumnsIfPresent(
  client: PoolClient,
  table: string,
  columns: readonly string[]
): Promise<void> {
  const resolved = await resolvePostgresTable(client, table);
  const existing = await client.query<{ attname: string }>(
    `SELECT attname FROM pg_attribute
      WHERE attrelid = $1::oid AND attname = ANY($2::text[]) AND attnum > 0 AND NOT attisdropped`,
    [resolved.oid, [...columns]]
  );
  if (existing.rows.length === 0) {
    return;
  }
  const drops = existing.rows.map((row) => `DROP COLUMN ${quotePostgresIdentifier(row.attname)}`).join(", ");
  await client.query(`ALTER TABLE ${resolved.qualified} ${drops}`);
}

/**
 * Drop only the named indexes that actually exist on the resolved table
 * (pg_index.indrelid = the table's oid). A same-name index on a different
 * table in the same schema is that table's index, not this one's, and is left
 * alone; if the name is needed again, withoutExistingPostgresIndexes frees it.
 */
async function dropPostgresIndexesIfPresent(
  client: PoolClient,
  table: string,
  indexNames: readonly string[]
): Promise<void> {
  const resolved = await resolvePostgresTable(client, table);
  const existing = await client.query<{ relname: string }>(
    `SELECT idx.relname
       FROM pg_class idx
       JOIN pg_index ix ON ix.indexrelid = idx.oid
      WHERE ix.indrelid = $1::oid AND idx.relname = ANY($2::text[]) AND idx.relkind IN ('i', 'I')`,
    [resolved.oid, [...indexNames]]
  );
  for (const row of existing.rows) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential DDL on one client inside the bootstrap transaction.
    await client.query(
      `DROP INDEX ${quotePostgresIdentifier(resolved.schema)}.${quotePostgresIdentifier(row.relname)}`
    );
  }
}

/** Create an extension only when pg_extension does not already hold it. */
async function ensurePostgresExtension(client: PoolClient, name: string): Promise<void> {
  const existing = await client.query("SELECT 1 FROM pg_extension WHERE extname = $1", [name]);
  if ((existing.rowCount ?? 0) > 0) {
    return;
  }
  await client.query(`CREATE EXTENSION IF NOT EXISTS ${quotePostgresIdentifier(name)}`);
}

/**
 * Migrate only the known, direct priority enum check. Catalog discovery is
 * deliberately narrower than a text search: application-owned compound checks
 * remain untouched, and a current schema takes no priority DDL path at all.
 */
async function migratePostgresBrowserSurfaceLeasePriority(scope: SystemScope, client: PoolClient): Promise<void> {
  requireSystemScope(scope);
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", POSTGRES_LEASE_PRIORITY_MIGRATION_LOCK);
    // Read only after taking the migration lock. A waiting second starter must
    // classify the schema the first starter committed, not stale constraint
    // names it observed before the first ALTER TABLE.
    const table = await client.query("SELECT to_regclass('public.browser_surface_leases') AS table_name");
    if (!table.rows[0]?.table_name) {
      await client.query("COMMIT");
      return;
    }
    const constraints = await client.query<ConstraintRow>(`
      SELECT conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'browser_surface_leases'::regclass AND contype = 'c'
    `);
    const direct = constraints.rows
      .map((constraint) => ({
        ...constraint,
        values: postgresDirectPriorityEnum(constraint.definition),
      }))
      .filter((constraint): constraint is typeof constraint & { values: string[] } => Array.isArray(constraint.values));
    const legacy = direct.filter(
      (constraint) =>
        samePostgresEnumMembers(constraint.values, POSTGRES_LEASE_PRIORITY_LEGACY) ||
        samePostgresEnumMembers(constraint.values, POSTGRES_LEASE_PRIORITY_MIXED)
    );
    const current = direct.filter((constraint) =>
      samePostgresEnumMembers(constraint.values, POSTGRES_LEASE_PRIORITY_CURRENT)
    );
    const oldRows = await client.query(`
      SELECT 1 FROM browser_surface_leases
      WHERE priority_class IN ('owner_interactive', 'scheduled_refresh') LIMIT 1
    `);

    if (legacy.length === 0) {
      if ((oldRows.rowCount ?? 0) > 0 || current.length === 0) {
        throw new Error("Unsupported browser_surface_leases priority CHECK shape; refusing an unsafe migration.");
      }
      await client.query("COMMIT");
      return;
    }
    await legacy.reduce(async (previous, constraint) => {
      await previous;
      await client.query(
        `ALTER TABLE browser_surface_leases DROP CONSTRAINT ${quotePostgresIdentifier(constraint.conname)}`
      );
    }, Promise.resolve());
    await client.query(`
      UPDATE browser_surface_leases
      SET priority_class = CASE priority_class
        WHEN 'owner_interactive' THEN 'interactive'
        WHEN 'scheduled_refresh' THEN 'background'
        ELSE priority_class
      END
      WHERE priority_class IN ('owner_interactive', 'scheduled_refresh')
    `);
    if (current.length === 0) {
      await client.query(`
        ALTER TABLE browser_surface_leases
          ADD CONSTRAINT browser_surface_leases_priority_class_check
          CHECK (priority_class IN ('interactive', 'background'))
      `);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Add the durable next-page limit used by the resumable connector-summary
// repair scan. This is additive scheduling state: existing chunk receipts
// remain valid and use the default page size until their first timeout teaches
// the scan a smaller limit for this database.
async function migratePostgresConnectorSummaryEvidenceRepairChunkPageSize(client: PoolClient): Promise<void> {
  await ensurePostgresColumns(client, "connector_summary_evidence_repair_chunk", [
    { name: "page_size", definition: "INTEGER" },
  ]);
}

// Wrong user codes typed against an owner-device request; existing rows start at zero.
// A NOT NULL column with a constant default is catalog-only (no table rewrite), but the ALTER still needs a
// momentary ACCESS EXCLUSIVE lock, which queues behind any open transaction on the table and blocks everything
// behind it. So it runs only when the column is missing (a booted database never takes the lock again), and
// with a bounded lock wait, like the run_history ALTER at boot: a contended table fails boot with a lock
// timeout instead of stalling live traffic.
async function migratePostgresOwnerDeviceAuthWrongAttempts(client: PoolClient): Promise<void> {
  if (await hasPostgresColumn(client, "owner_device_auth", "wrong_attempts")) {
    return;
  }
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await ensurePostgresColumns(client, "owner_device_auth", [
      { definition: "INTEGER NOT NULL DEFAULT 0", name: "wrong_attempts" },
    ]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function migratePostgresStreamEvidenceRunRegistry(client: PoolClient): Promise<void> {
  // Legacy claims remain spent. Nullable columns are deliberate: an old row
  // cannot be safely upgraded into terminal evidence, so the store rejects it
  // rather than inventing a replay payload.
  await ensurePostgresColumns(client, "stream_evidence_run_registry", [
    { definition: "TEXT", name: "payload_json" },
    { definition: "TEXT", name: "replay_identity_json" },
    { definition: "TEXT", name: "payload_digest" },
    { definition: "TEXT", name: "event_id" },
  ]);
}

async function migratePostgresBrowserSurfaceLeaseLifecycleChecks(client: PoolClient, log: StorageLog): Promise<void> {
  // Exact-text checks: a widened, narrowed or dropped status/wait_reason
  // CHECK is repaired, a current one issues no ALTER TABLE. Both repairs
  // commit together, as the drop-and-re-add pair did before.
  await client.query("BEGIN");
  try {
    await ensurePostgresCheckConstraint(
      client,
      "browser_surface_leases",
      "browser_surface_leases_status_check",
      `CHECK (status IN (
        'waiting_for_browser_surface', 'starting_surface', 'leased', 'released',
        'expired', 'deferred', 'cancelled', 'surface_failed'
      ))`,
      "CHECK ((status = ANY (ARRAY['waiting_for_browser_surface'::text, 'starting_surface'::text, " +
        "'leased'::text, 'released'::text, 'expired'::text, 'deferred'::text, 'cancelled'::text, " +
        "'surface_failed'::text])))",
      log
    );
    await ensurePostgresCheckConstraint(
      client,
      "browser_surface_leases",
      "browser_surface_leases_wait_reason_check",
      `CHECK (wait_reason IS NULL OR wait_reason IN (
        'capacity_full', 'surface_starting', 'surface_unhealthy', 'surface_start_failed',
        'surface_readiness_timeout', 'incompatible_static_profile',
        'launch_precondition_failed', 'lease_wait_timeout', 'retained_capacity_reserved'
      ))`,
      "CHECK (((wait_reason IS NULL) OR (wait_reason = ANY (ARRAY['capacity_full'::text, " +
        "'surface_starting'::text, 'surface_unhealthy'::text, 'surface_start_failed'::text, " +
        "'surface_readiness_timeout'::text, 'incompatible_static_profile'::text, " +
        "'launch_precondition_failed'::text, 'lease_wait_timeout'::text, " +
        "'retained_capacity_reserved'::text]))))",
      log
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Links made before they carried a client id keep none (see `migratePeopleOidcIdentityClient` in db.ts): each is proven
 * by its person signing in through the service under the active client.
 */
async function migratePostgresPeopleOidcIdentityClient(client: PoolClient): Promise<void> {
  await ensurePostgresColumns(client, "people_oidc_identities", [{ name: "client_id", definition: "TEXT" }]);
}

async function ensurePostgresBrowserSurfaceLeaseColumnsAndIndexes(
  scope: SystemScope,
  client: PoolClient
): Promise<void> {
  requireSystemScope(scope);
  await ensurePostgresColumns(client, "browser_surface_leases", [{ definition: "TEXT", name: "surface_subject_id" }]);
  if (!(await hasPostgresColumn(client, "browser_surface_leases", "schedule_generation"))) {
    // The column's presence is what tells a later boot the stamp is done, so the
    // column and the stamp commit together: a crash between them must leave no column.
    await client.query("BEGIN");
    try {
      await ensurePostgresColumns(client, "browser_surface_leases", [
        { definition: "TEXT", name: "schedule_generation" },
      ]);
      await client.query(
        `UPDATE browser_surface_leases SET schedule_generation = $1 WHERE status IN (${QUEUED_LEASE_STATUSES_SQL})`,
        [PRE_UPGRADE_SCHEDULE_GENERATION]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
  const index = await client.query<IndexDefinitionRow>(`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                         WHERE c.oid = to_regclass('browser_surface_leases'))
      AND tablename = 'browser_surface_leases'
      AND indexname = 'idx_pg_browser_surface_leases_one_pending_connector_profile'
  `);
  if ((index.rowCount ?? 0) > 0 && index.rows[0]?.indexdef.includes("surface_subject_id")) {
    return;
  }
  await client.query("BEGIN");
  try {
    if ((index.rowCount ?? 0) > 0) {
      await client.query("DROP INDEX idx_pg_browser_surface_leases_one_pending_connector_profile");
    }
    await client.query(`
      CREATE UNIQUE INDEX idx_pg_browser_surface_leases_one_pending_connector_profile
      ON browser_surface_leases(connector_id, profile_key, COALESCE(surface_subject_id, ''), COALESCE(account_key, ''))
      WHERE status IN ('waiting_for_browser_surface', 'starting_surface')
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Widen the config-revision status CHECK to admit `'rejected'`.
 *
 * An existing deployment carries the four-value constraint, so the owner's
 * refusal would be rejected by the DATABASE even with the store and route in
 * place (reproduced 2026-08-26: `CHECK constraint failed: status IN
 * ('proposed', 'active', 'superseded', 'quarantined')`). Widening only ADDS an
 * allowed value — no existing row can violate the new constraint, so this is
 * safe to run against live data and needs no backfill.
 */
async function migratePostgresConfigRevisionRejectedStatus(client: PoolClient, log: StorageLog): Promise<void> {
  await ensurePostgresCheckConstraint(
    client,
    "connector_instance_config_revisions",
    "connector_instance_config_revisions_status_check",
    "CHECK (status IN ('proposed', 'active', 'superseded', 'quarantined', 'rejected'))",
    "CHECK ((status = ANY (ARRAY['proposed'::text, 'active'::text, 'superseded'::text, " +
      "'quarantined'::text, 'rejected'::text])))",
    log
  );
}

export async function migratePostgresRetainedSizeStoredFigureColumns(client: PoolClient): Promise<void> {
  await ensurePostgresColumns(client, "retained_size_connection", [
    { definition: "BIGINT NOT NULL DEFAULT 0", name: "blob_owned_bytes" },
    { definition: "BIGINT NOT NULL DEFAULT 0", name: "generation" },
    { definition: "INTEGER NOT NULL DEFAULT 0", name: "initialised" },
    { definition: "TEXT", name: "measured_at" },
    { definition: "BIGINT", name: "measured_bytes" },
    { definition: "BIGINT NOT NULL DEFAULT 0", name: "measured_generation" },
  ]);
  await ensurePostgresColumns(client, "retained_size_stream", [
    { definition: "TEXT", name: "earliest_ingested_at" },
    { definition: "TEXT", name: "latest_ingested_at" },
    { definition: "TEXT", name: "earliest_record_time" },
    { definition: "TEXT", name: "latest_record_time" },
    { definition: "TEXT", name: "consent_time_field" },
    { definition: "INTEGER NOT NULL DEFAULT 1", name: "bounds_dirty" },
    { definition: "BIGINT NOT NULL DEFAULT 0", name: "generation" },
  ]);
}

export async function migratePostgresRetainedSizeRejectionColumns(
  scope: SystemScope,
  client: PoolClient
): Promise<void> {
  requireSystemScope(scope);
  // The new column is what tells a later start that existing rejections are
  // already marked for a recount, so the column and the marks commit together:
  // a start that stops between them must leave no column.
  await client.query("BEGIN");
  try {
    let connectionColumnAdded = false;
    for (const table of [
      "retained_size_connection",
      "retained_size_stream",
      "retained_size_record_family",
      "retained_size_top_rows",
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: one PoolClient runs this transaction; pg warns on concurrent queries on the same client.
      const added = await ensurePostgresColumns(client, table, [
        { definition: "BIGINT NOT NULL DEFAULT 0", name: "record_rejection_payload_bytes" },
        { definition: "BIGINT NOT NULL DEFAULT 0", name: "record_rejection_count" },
      ]);
      if (table === "retained_size_connection") {
        connectionColumnAdded = added.includes("record_rejection_payload_bytes");
      }
    }
    if (connectionColumnAdded) {
      await client.query(`
        INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, dirty)
        SELECT connector_instance_id, MAX(connector_id), stream, 1
          FROM record_rejections
         GROUP BY connector_instance_id, stream
        ON CONFLICT(connector_instance_id, stream) DO UPDATE SET dirty = 1;
        INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty)
        SELECT connector_instance_id, MAX(connector_id), 1
          FROM record_rejections
         GROUP BY connector_instance_id
        ON CONFLICT(connector_instance_id) DO UPDATE SET dirty = 1
      `);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export function postgresQuery<Row extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) {
  return getPostgresPool().query<Row>(sql, params);
}

/**
 * Runs one statement with JIT compilation off, scoped to this statement.
 *
 * For a bounded index-probe read the planner can still put a very large cost on a nested loop over a big table
 * (it cannot know the probe returns one row), which is above `jit_above_cost` and so compiles the plan: about a
 * quarter of a second spent to run a statement that takes a millisecond. `SET LOCAL` needs a transaction, and a
 * bare `SET` would leak onto the next caller of the pooled connection, so this opens a short transaction around
 * the one statement, as `postgresQueryBounded` does.
 *
 * `timeoutMs`, when given, also bounds the statement; past it the call throws `PostgresStatementTimeoutError`. There
 * is no default: some callers total a whole history and must finish.
 */
export async function postgresQueryWithoutJit<Row extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = [],
  timeoutMs?: number
): Promise<{ rowCount: number | null; rows: Row[] }> {
  const client = await getPostgresPool().connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL jit = off${timeoutMs ? `; SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}` : ""}`);
    const result = await client.query<Row>(sql, params);
    await client.query("COMMIT");
    return { rowCount: result.rowCount, rows: result.rows };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure must not hide the original statement error.
    }
    throw asPostgresStatementTimeoutError(err) ?? err;
  } finally {
    client.release();
  }
}

export async function migratePostgresRecordRejectionBytePayload(
  scope: SystemScope,
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  requireSystemScope(scope);
  await client.query("BEGIN");
  try {
    await ensurePostgresColumns(client, "record_rejection_quota", [
      {
        definition: "BIGINT NOT NULL DEFAULT 0 CHECK (pending_receipt_count >= 0)",
        name: "pending_receipt_count",
      },
    ]);
    await ensurePostgresColumns(client, "record_rejections", [
      { definition: "BYTEA", name: "payload" },
      { definition: "TEXT NOT NULL DEFAULT 'record-rejection-v1'", name: "rejection_generation" },
      { definition: "TEXT", name: "first_run_id" },
      { definition: "TEXT", name: "latest_run_id" },
      { definition: "TEXT", name: "accepted_run_id" },
      { definition: "TEXT", name: "accepted_record_key" },
      { definition: "TEXT", name: "accepted_at" },
    ]);
    await client.query(
      `UPDATE record_rejections SET first_run_id = COALESCE(first_run_id, run_id), latest_run_id = COALESCE(latest_run_id, run_id)
        WHERE first_run_id IS NULL OR latest_run_id IS NULL`
    );
    await ensurePostgresCheckConstraint(
      client,
      "record_rejections",
      "record_rejections_status_check",
      "CHECK (status IN ('pending', 'stale_after_acceptance'))",
      "CHECK ((status = ANY (ARRAY['pending'::text, 'stale_after_acceptance'::text])))",
      log
    );
    const legacyTextColumn = await client.query(
      `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'record_rejections'
        AND column_name = 'payload_text'
      LIMIT 1`
    );
    if ((legacyTextColumn.rowCount ?? 0) > 0) {
      await client.query(
        "UPDATE record_rejections SET payload = convert_to(payload_text, 'UTF8') WHERE payload IS NULL"
      );
    }
    await client.query(`
    UPDATE record_rejection_quota
       SET pending_payload_bytes = counts.payload_bytes,
           pending_receipt_count = counts.receipt_count
      FROM (
        SELECT owner_subject_id,
               COALESCE(SUM(payload_bytes), 0)::bigint AS payload_bytes,
               COUNT(*)::bigint AS receipt_count
          FROM record_rejections
         GROUP BY owner_subject_id
      ) counts
     WHERE record_rejection_quota.owner_subject_id = counts.owner_subject_id
       AND (
         record_rejection_quota.pending_payload_bytes IS DISTINCT FROM counts.payload_bytes
         OR record_rejection_quota.pending_receipt_count IS DISTINCT FROM counts.receipt_count
       )
  `);
    await ensurePostgresColumnNullability(client, "record_rejections", "payload", true);
    if ((legacyTextColumn.rowCount ?? 0) > 0) {
      await client.query("ALTER TABLE record_rejections DROP COLUMN payload_text");
    }
    const rows = await client.query<{
      connector_instance_id: string;
      owner_subject_id: string;
      payload: Buffer;
      reason_code: string;
      receipt_id: string;
      stream: string;
    }>(
      `SELECT receipt_id, owner_subject_id, connector_instance_id, stream, payload, reason_code
         FROM record_rejections
        WHERE rejection_generation <> $1`,
      [RECORD_REJECTION_GENERATION]
    );
    for (const row of rows.rows) {
      // biome-ignore lint/performance/noAwaitInLoops: Migration updates stay ordered inside the explicit transaction.
      await client.query(
        "UPDATE record_rejections SET replay_key = $1, rejection_generation = $2 WHERE receipt_id = $3",
        [
          recordRejectionReplayKey({
            connectorInstanceId: row.connector_instance_id,
            ownerSubjectId: row.owner_subject_id,
            payload: row.payload,
            reasonCode: row.reason_code,
            stream: row.stream,
          }),
          RECORD_REJECTION_GENERATION,
          row.receipt_id,
        ]
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Postgres SQLSTATE raised when a statement is cancelled by `statement_timeout`.
const POSTGRES_STATEMENT_TIMEOUT_SQLSTATE = "57014";
const POSTGRES_LOCK_TIMEOUT_SQLSTATE = "55P03";

/**
 * Thrown by `postgresQueryBounded` when Postgres itself cancelled the
 * statement because it exceeded the per-unit `SET LOCAL statement_timeout`.
 * Distinct from an ordinary query error: this is the per-unit HARD bound
 * (design review P1-2's second contract) actually firing, not a query
 * defect. Callers in a bounded reconciliation loop should treat it like any
 * other repair/discovery failure for this unit (fail this candidate/pass
 * closed; the row stays dirty and is retried on a later round), never let
 * it propagate as an unhandled rejection.
 */
export class PostgresStatementTimeoutError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "Postgres statement exceeded its per-unit admission allowance and was cancelled by statement_timeout.",
      options
    );
    this.name = "PostgresStatementTimeoutError";
  }
}

/** Translate Postgres's SQLSTATE into the bounded-query contract at every client-query seam. */
export function asPostgresStatementTimeoutError(err: unknown): PostgresStatementTimeoutError | undefined {
  if ((err as { code?: string } | null)?.code !== POSTGRES_STATEMENT_TIMEOUT_SQLSTATE) {
    return undefined;
  }
  return new PostgresStatementTimeoutError({ cause: err });
}

/**
 * Runs exactly one statement under a Postgres-ENFORCED, connection-scoped
 * `SET LOCAL statement_timeout` — the per-unit HARD bound design review
 * P1-2 requires. `postgresQuery`/`pool.query()` above run bare, with no
 * explicit transaction: `SET LOCAL` requires an open transaction to scope
 * to, and a bare (non-`LOCAL`) `SET statement_timeout` on a pooled
 * connection would leak onto whatever OTHER caller the pool hands that same
 * physical connection to next once this call returns it. This function
 * therefore opens its own short-lived `BEGIN`/`COMMIT` around exactly one
 * statement — same connection-acquisition/release shape as
 * `withPostgresTransaction` above, so the timeout is provably confined to
 * this one statement on this one connection and the connection is always
 * released back to the pool (`finally`) regardless of outcome.
 *
 * `timeoutMs` must be derived by the CALLER from its own remaining
 * cooperative admission allowance (`deadline - Date.now()`), never a fixed
 * constant — a unit starting with 40ms left on the round's soft deadline
 * must not get the same server-side ceiling as one starting with 1900ms
 * left. Passing `timeoutMs <= 0` still issues `SET LOCAL statement_timeout`
 * with that value, which Postgres treats as invalid/disabled rather than
 * "expire immediately" — callers must check their own remaining budget
 * before calling this at all, exactly like every other admission point in
 * the bounded sweep; this function does not itself decide whether a unit is
 * still admissible.
 */
export async function postgresQueryBounded<Row extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[],
  timeoutMs: number
): Promise<{ rowCount: number | null; rows: Row[] }> {
  const client = await getPostgresPool().connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
    const result = await client.query<Row>(sql, params);
    await client.query("COMMIT");
    return { rowCount: result.rowCount, rows: result.rows };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure must not hide the original statement/timeout error.
    }
    const statementTimeout = asPostgresStatementTimeoutError(err);
    if (statementTimeout) {
      throw statementTimeout;
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runs one bulk-lane statement: on the BULK pool (so it cannot consume an
 * interactive connection) and under a `SET LOCAL` statement/lock timeout (so
 * it cannot run unbounded once Postgres has admitted it).
 *
 * This is the backstop half of the 2026-08-21 contention fix. The bulk
 * ingest/backfill path was ALREADY chunked before this change — the semantic
 * rebuild pages `records` 500 rows at a time and issues each page's read and
 * write as its own autocommit statement, holding no transaction across
 * pages. What it lacked was a lane of its own and a ceiling: every page
 * competed for the same 10 shared connections as the owner's page loads, and
 * nothing bounded a page that went pathological. Both gaps are what this
 * closes; the dominant COST of those pages was the missing keyset index,
 * fixed in the preceding commit.
 *
 * A `PostgresStatementTimeoutError` here means the bulk bound fired. Bulk
 * callers should treat it as "this chunk did not land, retry it on the next
 * pass" — never as data loss, since each chunk commits independently and the
 * keyset cursor simply does not advance past an uncommitted page.
 */
export async function postgresBulkQuery<Row extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = []
): Promise<{ rowCount: number | null; rows: Row[] }> {
  const client = await getPostgresBulkPool().connect();
  try {
    await client.query("BEGIN");
    // SET LOCAL, never bare SET: it reverts at COMMIT/ROLLBACK and so cannot
    // leak this bulk ceiling onto whichever caller the pool hands this
    // physical connection to next.
    await client.query(`SET LOCAL statement_timeout = ${postgresBulkStatementTimeoutMs()}`);
    await client.query(`SET LOCAL lock_timeout = ${POSTGRES_BULK_LOCK_TIMEOUT_MS}`);
    const result = await client.query<Row>(sql, params);
    await client.query("COMMIT");
    return { rowCount: result.rowCount, rows: result.rows };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure must not hide the original statement/timeout error.
    }
    if ((err as { code?: string } | null)?.code === POSTGRES_STATEMENT_TIMEOUT_SQLSTATE) {
      // biome-ignore lint/style/useErrorCause: cause is threaded through PostgresStatementTimeoutError's own constructor (matches postgresQueryBounded's identical established pattern) — biome cannot trace it through a custom Error subclass.
      throw new PostgresStatementTimeoutError({ cause: err });
    }
    throw err;
  } finally {
    client.release();
  }
}

// ─── Physical storage footprint (read-only operator diagnostics) ─────────────
//
// Surfaces the database's on-disk size so an operator can reconcile the
// logical retained payload (record/history/blob JSON byte length, reported by
// `/_ref/dataset/summary`) against what the database process actually occupies
// on disk. The two are deliberately different measurements: the physical
// number includes index storage (the `lexical_search_*` / `semantic_search_*`
// tables), the operational event log, TOAST overhead, page bloat, and free
// space — none of which the logical projection counts.
//
// Strictly read-only by construction: only the pure `pg_database_size` and
// `pg_total_relation_size` read functions are used. No DDL, no DML, no
// vacuum/analyze/reindex side effect. Surfacing footprint must never change
// footprint.
//
// Spec: openspec/changes/surface-database-physical-footprint/specs/
//       reference-implementation-architecture/spec.md

// Bound the relation list so the payload stays small and the operator gets the
// size drivers, not a full table census. The sizes are an approximate
// composition: they do not sum to pg_database_size (shared catalogs, the free
// space map, and WAL are not attributed per relation).
const PHYSICAL_FOOTPRINT_TOP_RELATIONS = 8;

/**
 * Read the physical on-disk database footprint for a Postgres backend.
 *
 * Returns `{ physical_bytes, top_relations }` where `physical_bytes` is
 * `pg_database_size(current_database())` and `top_relations` is the largest
 * relations by `pg_total_relation_size(relid)` (table + indexes + TOAST),
 * ordered largest-first and bounded to a small top-N.
 *
 * Honest about backend and absence: returns `{ physical_bytes: null,
 * top_relations: null }` on a non-Postgres backend and on any read failure,
 * mirroring the fail-open diagnostics stance. Never fabricates a `0`.
 *
 * @returns {Promise<{ physical_bytes: number | null, top_relations: Array<{ name: string, bytes: number }> | null }>}
 */
export async function collectPhysicalFootprint() {
  if (!isPostgresStorageBackend()) {
    return { physical_bytes: null, top_relations: null };
  }
  try {
    const totalResult = await postgresQuery("SELECT pg_database_size(current_database()) AS bytes");
    const physicalBytes = coerceByteCount(totalResult?.rows?.[0]?.bytes);
    if (physicalBytes === null) {
      // Could not read a usable total — degrade rather than report relations
      // against an unknown whole.
      return { physical_bytes: null, top_relations: null };
    }

    // `relkind = 'r'` restricts to ordinary tables; pg_total_relation_size
    // already folds in each table's indexes and TOAST, so we do not also
    // enumerate index relkinds (that would double-count). Catalog/system
    // relations under pg_catalog / information_schema are excluded so the
    // operator sees their own data relations.
    const relationsResult = await postgresQuery(
      `SELECT c.relname AS name,
              pg_total_relation_size(c.oid) AS bytes
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND n.nspname NOT LIKE 'pg_toast%'
        ORDER BY pg_total_relation_size(c.oid) DESC
        LIMIT $1`,
      [PHYSICAL_FOOTPRINT_TOP_RELATIONS]
    );
    const topRelations: Array<{ bytes: number; name: string }> = [];
    for (const row of relationsResult?.rows ?? []) {
      const name = typeof row?.name === "string" ? row.name : null;
      const bytes = coerceByteCount(row?.bytes);
      if (name === null || bytes === null) {
        continue;
      }
      topRelations.push({ bytes, name });
    }

    return { physical_bytes: physicalBytes, top_relations: topRelations };
  } catch {
    // Read failure (permissions, connection drop, etc.) surfaces as
    // unmeasured, not as a fabricated zero. The rest of diagnostics still
    // renders.
    return { physical_bytes: null, top_relations: null };
  }
}

// pg returns BIGINT as a string to avoid JS precision loss. The sizes here are
// well within Number.MAX_SAFE_INTEGER (a ~51 GB database is ~5.5e10, safe to
// ~9e15), so we coerce to a finite non-negative Number. Anything that does not
// coerce to a finite non-negative number degrades to `null`.
function coerceByteCount(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isFinite(n) || n < 0) {
    return null;
  }
  return n;
}

// Postgres SQLSTATE raised when `SET LOCAL lock_timeout` expires waiting on
// any lock, including `pg_advisory_xact_lock` — see acquireConnectorInstanceXactLock.
const POSTGRES_LOCK_NOT_AVAILABLE_SQLSTATE = "55P03";

/**
 * Acquires a TRANSACTION-scoped connector-instance advisory lock
 * (`pg_advisory_xact_lock`) as the first statement inside an open
 * transaction. Unlike the session-scoped `pg_try_advisory_lock` this
 * subsystem used before, the lock releases itself automatically at this
 * transaction's COMMIT or ROLLBACK — no separate unlock call, no dedicated
 * connection, no risk of leaking a lock if the process holding it dies
 * mid-callback. It rides the SAME connection `withPostgresTransaction`
 * already checked out, so a caller acquiring this lock costs zero additional
 * Postgres pool connections.
 *
 * Bounded wait: `SET LOCAL lock_timeout` (scoped to this transaction only)
 * makes the subsequent blocking `pg_advisory_xact_lock` call fail fast with
 * SQLSTATE 55P03 instead of queuing indefinitely at the Postgres lock
 * manager. Translated to `ConnectorInstanceAdmissionError` so callers keep
 * today's external contract (HTTP 503, `connector_instance_busy`).
 *
 * Concurrent transactions locking the SAME connector instance serialize FIFO
 * at the Postgres lock manager — identical ordering guarantee to the prior
 * session-scoped design, just transaction-scoped instead of session-scoped.
 * See harden-connector-instance-write-fence-transaction-native.
 */
async function acquireConnectorInstanceXactLock(client: PoolClient, connectorInstanceId: string): Promise<void> {
  const key = connectorInstanceAdvisoryLockKey(connectorInstanceId);
  await client.query(`SET LOCAL lock_timeout = '${connectorInstanceLockWaitMs()}ms'`);
  try {
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
  } catch (err) {
    if ((err as { code?: string } | null)?.code === POSTGRES_LOCK_NOT_AVAILABLE_SQLSTATE) {
      // ConnectorInstanceAdmissionError's constructor takes no arguments
      // (matching its every other throw site in
      // connector-instance-write-coordinator.ts), so the original
      // lock_timeout error is not chained via `cause` — it carries no
      // information beyond the SQLSTATE already checked above.
      // The advisory lock is the cross-process form of the writer gate: a live transaction holds it, and every
      // transaction inside a write is bounded by the hold limit (see `withPostgresTransaction`), so this is busy.
      // biome-ignore lint/style/useErrorCause: matches ConnectorInstanceAdmissionError's existing no-arg constructor contract.
      throw new ConnectorInstanceAdmissionError("gate_held");
    }
    throw err;
  }
}

/**
 * Acquire a class of connector-instance locks in one stable order.  A class
 * merge must never acquire A then B while another transaction acquires B then
 * A: sorting the identity values makes that order independent of discovery.
 */
async function acquireConnectorInstanceXactLocks(
  client: PoolClient,
  connectorInstanceIds: readonly string[]
): Promise<void> {
  const ids = [...new Set(connectorInstanceIds)].sort();
  for (const connectorInstanceId of ids) {
    // biome-ignore lint/performance/noAwaitInLoops: advisory locks must be acquired in one deterministic order.
    await acquireConnectorInstanceXactLock(client, connectorInstanceId);
  }
}

/**
 * Test-only direct-invocation seam for `acquireConnectorInstanceXactLock`
 * (2026-08-10 red-team follow-up): the prior dedicated-lock-pool design had
 * a deterministic default-CI test (`__setConnectorInstancePostgresLockPoolForTest`)
 * proving exactly-once advisory-lock acquisition against a fake pool/client.
 * That whole mechanism was removed with the dedicated pool itself, leaving
 * NO default-CI coverage of this module's real acquisition sequence (the
 * `SET LOCAL lock_timeout` statement, the `pg_advisory_xact_lock` call with
 * the derived key, and the `55P03` -> `ConnectorInstanceAdmissionError`
 * translation) — only the dedicated-Postgres-gated tests in
 * connector-instance-write-coordinator.test.ts exercise it, and those are
 * skipped by default. Exporting the function itself (rather than an
 * injectable fake pool) lets a test drive it directly against a fake
 * `PoolClient`-shaped object with no real Postgres connection at all, which
 * is both simpler than resurrecting a fake-pool seam and more precisely
 * targeted at the one thing this module actually still does: the per-call
 * (not per-batch) lock statement sequence.
 */
export function __acquireConnectorInstanceXactLockForTest(
  client: PoolClient,
  connectorInstanceId: string
): Promise<void> {
  return acquireConnectorInstanceXactLock(client, connectorInstanceId);
}

/** The client type `withPostgresTransaction`'s callback receives — shared so callers that thread a client through several functions (e.g. version-gated derived-index publish) don't each redeclare it. */
export type PostgresTransactionClient = PoolClient;

/** Bind a store's queries and transaction callbacks to one already-open transaction when supplied.
 * The outer caller owns locks, commit and rollback. An inner failure propagates to that boundary. */
export function postgresStoreOperations(client?: PostgresTransactionClient) {
  if (!client) return { postgresQuery, withPostgresTransaction };
  return {
    postgresQuery: <Row extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) =>
      client.query<Row>(sql, params),
    withPostgresTransaction: <T>(write: (connection: PostgresTransactionClient) => Promise<T>) => write(client),
  };
}

export async function withPostgresTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  options?: {
    lockConnectorInstanceId?: string;
    lockConnectorInstanceIds?: readonly string[];
    /** Optional client-side bound on every phase; off by default (see `runPostgresTransaction`). */
    bounds?: PostgresTransactionBounds | undefined;
    /** Reports that a failed COMMIT may have persisted the writes. */
    commitInDoubt?: (cause: unknown) => Error;
  }
): Promise<T> {
  // Inside a connector-instance write the transaction shares that write's liveness bound (see
  // `runPostgresTransaction`). Outside a write nothing changes.
  const writeSignal = currentConnectorInstanceWriteSignal();
  return await runPostgresTransaction(getPostgresPool(), fn, {
    bounds: options?.bounds,
    commitInDoubt: options?.commitInDoubt,
    liveness: writeSignal
      ? {
          boundMs: connectorInstanceWriteHoldLimitMs(),
          commitInDoubt: (cause) => {
            // What happened is not known, so this is never reported as "not saved": the caller replays the same
            // write, and a replay of work already committed changes nothing (every durable write here is keyed by
            // its record identity and compared with what is stored).
            console.error(
              `[postgres-transaction] commit outcome unknown after the write was cancelled ${JSON.stringify({ connector_instance_id: options?.lockConnectorInstanceId ?? null })}`
            );
            return new ConnectorInstanceStalledError({ cause, outcome: "unknown" });
          },
          signal: writeSignal,
        }
      : undefined,
    prepare: async (client) => {
      if (options?.lockConnectorInstanceId) {
        await acquireConnectorInstanceXactLock(client, options.lockConnectorInstanceId);
      }
      if (options?.lockConnectorInstanceIds) {
        await acquireConnectorInstanceXactLocks(client, options.lockConnectorInstanceIds);
      }
    },
  });
}

/**
 * Run `fn` against one REPEATABLE READ, read-only snapshot on a single client.
 * Every statement inside sees the same committed state, so a multi-statement
 * read cannot straddle a concurrent writer's commit.
 */
export async function withPostgresSnapshotRead<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPostgresPool().connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure must not hide the original read error.
    }
    throw err;
  } finally {
    client.release();
  }
}

export interface BulkChunkBudget {
  chunkSize: number;
  /** After a cancelled chunk: fast chunks still needed before the size grows again. */
  fastChunksToGrow?: number;
  /** Set it to let a reduced size grow back, up to this, when the database is fast again. */
  maxChunkSize?: number;
}

/** A cancelled chunk costs a whole timeout, so the size grows again only after this many fast chunks in a row. */
const FAST_CHUNKS_AFTER_CANCEL = 8;

/**
 * The refusals of a bulk piece that pass by themselves, all in one place. In each the piece's transaction rolled
 * back or never began, so the same piece can be tried again. `too_slow` asks for a smaller piece; `busy` says
 * nothing about the size. Anything else is a lasting stop, also `ConnectorInstanceStalledError`: its holder is
 * stuck, and waiting for it does not end.
 */
export function passingRefusal(error: unknown): "busy" | "too_slow" | null {
  // The statement limit: translated by the bulk helpers, or raw from a read outside them.
  if (error instanceof PostgresStatementTimeoutError || asPostgresStatementTimeoutError(error)) {
    return "too_slow";
  }
  // No writer slot in this process (`withConnectorInstanceWrite`), or the connection's advisory lock is held by another.
  if (error instanceof ConnectorInstanceAdmissionError) {
    return "busy";
  }
  // Another lock of the transaction, such as the manifest publication's: its limit passed, or PostgreSQL ended a deadlock.
  const code = (error as { code?: string } | null)?.code;
  return code === POSTGRES_LOCK_NOT_AVAILABLE_SQLSTATE || code === POSTGRES_BOOTSTRAP_DEADLOCK_SQLSTATE ? "busy" : null;
}

/**
 * Do one chunk of at most `limit` items, at the size the budget has learned so
 * far, so that each bulk statement stays well under
 * `postgresBulkStatementTimeoutMs()`. A chunk slower than a quarter of the
 * timeout halves the next one, and with a maximum set, one faster than an eighth
 * doubles it. A slow moment of the disk thus costs one small chunk, not a small
 * size for the rest of the pass. A chunk that the timeout cancels is tried again
 * at half its size. For a single item that still times out, and for a `busy`
 * refusal (see `passingRefusal`) at any size, `waitToRetry` says, after a wait
 * of its own, whether to try again; without it the error is rethrown. `run`
 * must commit on its own and be idempotent. It calls `restartClock` when a wait
 * that says nothing about the database is over.
 */
export async function runWithinStatementBudget<R>(
  budget: BulkChunkBudget,
  limit: number,
  run: (size: number, restartClock: () => void) => Promise<R>,
  waitToRetry: (failures: number, refusal: "busy" | "too_slow") => Promise<boolean> = async () => false
): Promise<R> {
  let failures = 0;
  for (;;) {
    const size = Math.max(1, Math.min(limit, budget.chunkSize));
    let startedAt = Date.now();
    let result: R;
    try {
      result = await run(size, () => {
        startedAt = Date.now();
      });
    } catch (error) {
      const refusal = passingRefusal(error);
      if (refusal === "too_slow") {
        budget.fastChunksToGrow = FAST_CHUNKS_AFTER_CANCEL;
        if (size > 1) {
          budget.chunkSize = Math.floor(size / 2);
          continue;
        }
      }
      failures += 1;
      if (refusal === null || !(await waitToRetry(failures, refusal))) {
        throw error;
      }
      continue;
    }
    learnChunkSize(budget, size, Date.now() - startedAt);
    return result;
  }
}

function learnChunkSize(budget: BulkChunkBudget, size: number, elapsedMs: number): void {
  const timeoutMs = postgresBulkStatementTimeoutMs();
  const fast = elapsedMs < timeoutMs / 8;
  if (elapsedMs > timeoutMs / 4) {
    budget.chunkSize = Math.max(1, Math.floor(size / 2));
  }
  if (budget.fastChunksToGrow) {
    budget.fastChunksToGrow = fast ? budget.fastChunksToGrow - 1 : FAST_CHUNKS_AFTER_CANCEL;
  }
  if (fast && !budget.fastChunksToGrow && budget.maxChunkSize !== undefined) {
    // Twice an eighth is still within the quarter, so the larger chunk is not expected to shrink again.
    budget.chunkSize = Math.min(budget.maxChunkSize, budget.chunkSize * 2);
  }
}

/**
 * Run `items` through `runChunk`, each chunk by the rules of
 * `runWithinStatementBudget`, so a crash keeps every committed chunk. The
 * caller keeps one budget across calls, so a learned size carries over to its
 * later pages.
 */
export async function runBulkChunksWithinStatementBudget<T>(
  items: readonly T[],
  budget: BulkChunkBudget,
  runChunk: (chunk: readonly T[]) => Promise<unknown>
): Promise<void> {
  let offset = 0;
  while (offset < items.length) {
    offset += await runWithinStatementBudget(budget, items.length - offset, async (size) => {
      await runChunk(items.slice(offset, offset + size));
      return size;
    });
  }
}

/** Keep a bounded derived-index page on the bulk lane while it shares its manifest fence and write transaction. */
export async function withPostgresBulkTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  options?: { lockConnectorInstanceId?: string }
): Promise<T> {
  const client = await getPostgresBulkPool().connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL statement_timeout = ${postgresBulkStatementTimeoutMs()}`);
    await client.query(`SET LOCAL lock_timeout = ${POSTGRES_BULK_LOCK_TIMEOUT_MS}`);
    if (options?.lockConnectorInstanceId) {
      await acquireConnectorInstanceXactLock(client, options.lockConnectorInstanceId);
    }
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve the write error. */ }
    const timeoutError = asPostgresStatementTimeoutError(err);
    if (timeoutError) {
      throw timeoutError;
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Read an already-initialized deployment without bootstrap DDL or migrations. */
export async function withPostgresReadOnlyTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPostgresPool().connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure must not hide the original transaction error.
    }
    throw err;
  } finally {
    client.release();
  }
}

const REPAIR_REQUIRED_TABLES = [
  "browser_surface_replacement_receipts",
  "browser_surface_replacement_selection_overrides",
  "browser_surface_replacement_selection_override_batches",
  "browser_surface_replacement_selection_override_audit_outbox",
  "spine_events",
] as const;

export const POSTGRES_DETAIL_GAP_REPAIR_REQUIRED_TABLES = ["connector_detail_gaps", "records"] as const;

/**
 * Open only an existing repair schema. Absence of a caller-declared required
 * table fails closed; this intentionally never runs application bootstrap,
 * DDL, extensions, migrations, or indexes.
 */
export async function initExistingPostgresRepairStorage(
  config: StorageConfig | null | undefined,
  { requiredTables = REPAIR_REQUIRED_TABLES }: { requiredTables?: readonly string[] } = {}
) {
  if (config?.backend !== "postgres") {
    throw new Error("existing PostgreSQL repair storage requires a PostgreSQL database URL");
  }
  // A repair opens a populated database on purpose, so this checks the marker
  // only, not that `records` is empty. It needs the same refusal as
  // initPostgresStorage: a test or scratch caller must name a marked database.
  if (testDatabaseAdmissionRequired()) {
    await assertTestDatabaseMarker(config.databaseUrl);
  }
  if (pool) {
    await closePostgresStorage();
  }
  pool = createPostgresPool(config.databaseUrl, POSTGRES_INTERACTIVE_POOL_MAX, NOOP_STORAGE_LOG);
  appReadPool = createPostgresPool(config.databaseUrl, POSTGRES_APP_READ_POOL_MAX, NOOP_STORAGE_LOG, true);
  bulkPool = createPostgresPool(config.databaseUrl, POSTGRES_BULK_POOL_MAX, NOOP_STORAGE_LOG);
  lockPoolCapacity = 1;
  lockPool = createPostgresPool(config.databaseUrl, lockPoolCapacity, NOOP_STORAGE_LOG);
  activeDatabaseUrl = config.databaseUrl;
  activeBackend = "postgres";
  try {
    const result = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name = ANY($1::text[])",
      [requiredTables]
    );
    const present = new Set(result.rows.map((row) => row.table_name));
    const missing = requiredTables.filter((table) => !present.has(table));
    if (missing.length) {
      throw new Error(`existing PostgreSQL repair schema is missing required table(s): ${missing.join(", ")}`);
    }
    return pool;
  } catch (error) {
    await closePostgresStorage();
    throw error;
  }
}

// A verified test-template clone already ran bootstrap against these exact
// migrations. Re-read the live extension/column capabilities that bootstrap
// normally records so request routing uses the same backend choices.
async function initializePostgresRuntimeCapabilitiesFromCurrentSchema(client: PoolClient): Promise<void> {
  lexicalPgSearchAvailability = (await detectPgSearchExtension(client)) ? "available" : "unavailable";

  if (!(await hasPgvectorExtension(client))) {
    semanticEmbeddingColumnMode = "jsonb";
    semanticIterativeScanSupported = false;
    return;
  }

  const embeddingType = await postgresColumnUdtName(client, "semantic_search_blob", "embedding");
  if (embeddingType !== "vector") {
    semanticEmbeddingColumnMode = "jsonb";
    semanticIterativeScanSupported = false;
    return;
  }

  semanticEmbeddingColumnMode = "vector";
  semanticIterativeScanSupported = await detectSemanticIterativeScanSupport(client);
}

export async function initPostgresStorage(
  config: StorageConfig | null | undefined,
  {
    log = () => {
      /* no-op */
    },
    bootstrapLockTimeoutMs,
    testOnlyAlreadyAdmittedChildAttachment,
    testOnlyExpectedSchemaVersion,
    onBootstrapComplete,
  }: {
    log?: StorageLog;
    bootstrapLockTimeoutMs?: number;
    testOnlyAlreadyAdmittedChildAttachment?: string;
    testOnlyExpectedSchemaVersion?: string;
    onBootstrapComplete?: (skipped: boolean) => void;
  } = {}
) {
  if (config?.backend !== "postgres") {
    activeBackend = "sqlite";
    return null;
  }

  // Test-lane admission. Every Postgres-backed test path -- whether it goes
  // through the RI test runner or is invoked directly as `node --test file` --
  // reaches Postgres through THIS function, so this is the one chokepoint
  // where a test can be stopped before it writes into a real database. A test
  // lane must prove its target is a provisioned scratch database; an unmarked
  // database (production included) is refused loudly. Product/production boots
  // do not set the test env vars, and the server's entry point declares itself
  // (declareProductionServerProcess), so they are untouched. A caller that is
  // neither a test lane nor a declared production or owner process -- a scratch
  // or repro script -- is held to the same marker check.
  // See server/postgres-test-database-guard.ts for why this is a sentinel
  // rather than a production-URL blacklist.
  if (testDatabaseAdmissionRequired()) {
    if (testOnlyAlreadyAdmittedChildAttachment === undefined) {
      await assertTestDatabase(config.databaseUrl);
    } else {
      await claimAlreadyAdmittedTestDatabaseChildAttachment(config.databaseUrl, testOnlyAlreadyAdmittedChildAttachment);
    }
  }

  let testOnlyExpectedTemplateSchemaVersion: string | null = null;
  if (testOnlyExpectedSchemaVersion !== undefined) {
    const databaseName = decodeURIComponent(new URL(config.databaseUrl).pathname.slice(1));
    const expectedVersion = process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION;
    const identity = process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY;
    if (
      testDatabaseGuardActive() &&
      /^[a-f0-9]{64}$/.test(identity ?? "") &&
      /^[a-f0-9]{64}$/.test(expectedVersion ?? "") &&
      expectedVersion === testOnlyExpectedSchemaVersion &&
      process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME === databaseName
    ) {
      testOnlyExpectedTemplateSchemaVersion = expectedVersion;
    } else {
      log("test-only PostgreSQL template check is not eligible; running full schema bootstrap");
    }
  }

  if (pool) {
    await closePostgresStorage();
  }

  pool = createPostgresPool(config.databaseUrl, POSTGRES_INTERACTIVE_POOL_MAX, log);
  appReadPool = createPostgresPool(config.databaseUrl, POSTGRES_APP_READ_POOL_MAX, log, true);
  bulkPool = createPostgresPool(config.databaseUrl, POSTGRES_BULK_POOL_MAX, log);
  lockPoolCapacity = 1;
  lockPool = createPostgresPool(config.databaseUrl, lockPoolCapacity, log);
  activeDatabaseUrl = config.databaseUrl;
  activeBackend = "postgres";
  // Storage-lifecycle fence (server/storage-generation.ts): a fresh pool
  // means any deferred work scheduled against a prior pool (this function's
  // own closePostgresStorage() call above, or a prior SQLite epoch) must
  // never touch this new one.
  bumpStorageGeneration();

  let skippedBootstrap = false;
  if (testOnlyExpectedTemplateSchemaVersion !== null) {
    try {
      const state = await readPostgresTemplateCloneState(getPostgresPool());
      const identity = process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY;
      if (
        state?.schema_version === testOnlyExpectedTemplateSchemaVersion &&
        state.template_identity_digest === identity &&
        state.schema_generation === POSTGRES_TEST_TEMPLATE_INITIAL_SCHEMA_GENERATION &&
        state.schema_ddl_tracker_active &&
        state.schema_ddl_tracker_unchanged &&
        state.schema_ddl_function_unchanged &&
        state.migration_ledger_tracker_active &&
        state.migration_ledger_tracker_unchanged &&
        state.migration_ledger_function_unchanged
      ) {
        const client = await getPostgresPool().connect();
        try {
          await initializePostgresRuntimeCapabilitiesFromCurrentSchema(client);
        } finally {
          client.release();
        }
        skippedBootstrap = true;
        log("test-only PostgreSQL template schema matched; skipped schema bootstrap");
      } else {
        log(
          `test-only PostgreSQL template schema generation changed or was unverified; running full schema bootstrap ${JSON.stringify(
            {
              schemaVersionMatched: state?.schema_version === testOnlyExpectedTemplateSchemaVersion,
              identityMatched: state?.template_identity_digest === identity,
              schemaGeneration: state?.schema_generation ?? null,
              ddlTrackerActive: state?.schema_ddl_tracker_active ?? false,
              ddlTrackerUnchanged: state?.schema_ddl_tracker_unchanged ?? false,
              ddlFunctionUnchanged: state?.schema_ddl_function_unchanged ?? false,
              migrationLedgerTrackerActive: state?.migration_ledger_tracker_active ?? false,
              migrationLedgerTrackerUnchanged: state?.migration_ledger_tracker_unchanged ?? false,
              migrationLedgerFunctionUnchanged: state?.migration_ledger_function_unchanged ?? false,
            }
          )}`
        );
      }
    } catch (error) {
      log(`test-only PostgreSQL template schema could not be verified; running full schema bootstrap: ${String(error)}`);
    }
  }
  if (!skippedBootstrap) {
    await bootstrapPostgresSchema({ log, ...(bootstrapLockTimeoutMs === undefined ? {} : { bootstrapLockTimeoutMs }) });
  }
  onBootstrapComplete?.(skippedBootstrap);
  return pool;
}

export async function closePostgresStorage() {
  const current = pool;
  const currentAppReadPool = appReadPool;
  const currentBulkPool = bulkPool;
  const currentLockPool = lockPool;
  pool = null;
  appReadPool = null;
  bulkPool = null;
  lockPool = null;
  lockPoolCapacity = 0;
  activeDatabaseUrl = null;
  activeBackend = "sqlite";
  placementTimeIndexSeenValid = false;
  semanticEmbeddingColumnMode = "jsonb";
  semanticIterativeScanSupported = false;
  // The verified-index cache describes the database being closed, not whatever
  // database a later initPostgresStorage() attaches.
  semanticInstanceHnswVerifiedUsable.clear();
  readPathIndexValidity.clear();
  resetReadPathIndexProbe();
  lexicalPgSearchAvailability = "unavailable";
  // Storage-lifecycle fence: any deferred index-maintenance work scheduled
  // against the pool this just closed must never run against whatever pool
  // a later initPostgresStorage() creates.
  bumpStorageGeneration();
  // Stop the optional index build first: it may be waiting behind an old writer
  // transaction, and each step of stopping it has its own deadline.
  await stopRunHistoryIndexBuilds();
  // Bounded as a whole: a pool whose checked-out client never comes back must
  // not hold a graceful stop forever.
  await withDeadline(
    Promise.allSettled([current?.end(), currentAppReadPool?.end(), currentBulkPool?.end(), currentLockPool?.end()]),
    POSTGRES_POOL_END_DEADLINE_MS
  );
}

/**
 * Runs the full bootstrap DDL/migration batch exactly once, against a fresh
 * checked-out client. Split out of `bootstrapPostgresSchema` so the retry
 * wrapper below can re-run the WHOLE attempt -- including the advisory-lock
 * acquisition and client checkout -- after a detected deadlock, rather than
 * resuming mid-batch against a client Postgres may have already aborted.
 */
async function bootstrapPostgresSchemaOnce(scope: SystemScope, {
  log = (() => {
    /* no-op */
  }) as StorageLog,
  bootstrapLockTimeoutMs,
}: {
  log?: StorageLog;
  bootstrapLockTimeoutMs?: number;
} = {}): Promise<void> {
  requireSystemScope(scope);
  const connection = await getPostgresPool().connect();
  const client = bootstrapClientSkippingExistingIndexes(connection, log);
  let bootstrapLockHeld = false;
  let baseSchemaTransactionOpen = false;
  try {
    const databaseSizeBytes = await readPostgresDatabaseSize(client);
    const lockBudget = {
      databaseSizeBytes,
      timeoutMs: resolvePostgresBootstrapLockTimeoutMs({
        databaseSizeBytes,
        ...(bootstrapLockTimeoutMs === undefined ? {} : { overrideMs: bootstrapLockTimeoutMs }),
      }),
    };
    log(
      `postgres bootstrap lock wait budget: ${lockBudget.timeoutMs}ms (database_size_bytes=${lockBudget.databaseSizeBytes ?? "unknown"}, source=${bootstrapLockTimeoutMs === undefined ? "data-aware/default" : "configured"})`
    );
    await acquirePostgresBootstrapLock(client, { budget: lockBudget, log });
    bootstrapLockHeld = true;
    // pgvector is optional. When available, the boot migration below moves
    // semantic embeddings to the pgvector representation; without it the
    // semantic fallback stores vectors as JSONB and computes distances after
    // grant-scoped candidate narrowing.
    try {
      await ensurePostgresExtension(client, "vector");
    } catch {
      // Optional extension installation is intentionally fail-open.
    }
    try {
      await ensurePostgresExtension(client, "btree_gin");
    } catch {
      // Optional extension installation is intentionally fail-open.
    }
    lexicalPgSearchAvailability = (await detectPgSearchExtension(client)) ? "available" : "unavailable";

    // The base schema below runs as one transaction, as it did when it was a
    // single multi-statement query: the catalog-checked column additions sit
    // between its statements, and a failure anywhere (such as the pairwise
    // primary-key swap) must leave no part of it applied.
    await client.query("BEGIN");
    baseSchemaTransactionOpen = true;
    await freePostgresIndexNames(client, log);
    await client.query(`
      CREATE TABLE IF NOT EXISTS connectors (
        connector_id TEXT PRIMARY KEY,
        manifest JSONB NOT NULL,
        created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      );
    `);
    await ensurePostgresColumns(client, "connectors", [
      { definition: "TEXT NOT NULL DEFAULT gen_random_uuid()::text", name: "definition_incarnation" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS connector_definition_origins (
        connector_id TEXT PRIMARY KEY REFERENCES connectors(connector_id) ON DELETE CASCADE,
        origin TEXT NOT NULL CHECK (origin IN ('shipped', 'added_on_server'))
      );

      CREATE TABLE IF NOT EXISTS connector_accepted_declarations (
        connector_id TEXT NOT NULL,
        declaration_version TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        PRIMARY KEY (connector_id, declaration_version)
      );

      CREATE TABLE IF NOT EXISTS connector_installs (
        connector_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connector_auto_update_state (
        state_key TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connector_lifecycle_locks (
        connector_id TEXT PRIMARY KEY,
        owner_token TEXT NOT NULL,
        owner_pid INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connector_activations (
        connector_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('active', 'repair_required')),
        record_json TEXT NOT NULL,
        canonical_manifest_json TEXT NOT NULL,
        manifest_revision TEXT NOT NULL,
        activation_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        repair_reason TEXT,
        repair_error_json TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connector_activation_source_identity_evidence (
        connector_id TEXT NOT NULL,
        old_activation_id TEXT NOT NULL,
        canonical_manifest_json TEXT NOT NULL,
        preserved_at TEXT NOT NULL,
        PRIMARY KEY (connector_id, old_activation_id)
      );

      CREATE TABLE IF NOT EXISTS connector_install_catalog_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        catalog_high_water TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connector_instances (
        connector_instance_id TEXT PRIMARY KEY,
        owner_subject_id TEXT NOT NULL,
        connector_id TEXT NOT NULL REFERENCES connectors(connector_id) ON DELETE RESTRICT,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked', 'draft')),
        source_kind TEXT NOT NULL CHECK (source_kind IN ('account', 'local_device', 'browser_collector', 'manual')),
        source_binding_key TEXT NOT NULL,
        source_binding_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT,
        manifest_generation BIGINT NOT NULL DEFAULT 0,
        -- Monotonic per-instance receipt advanced by the source-boundary
        -- triggers installed after bootstrap migrations. Readers cast it to
        -- text so BIGINT values never narrow through JavaScript Number.
        source_revision BIGINT NOT NULL DEFAULT 0,
        record_identity_generation BIGINT NOT NULL DEFAULT 0,
        records_renamed_at TEXT,
        UNIQUE(owner_subject_id, connector_id, source_kind, source_binding_key)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_connector_instances_owner_connector_status
        ON connector_instances(owner_subject_id, connector_id, status);
      CREATE INDEX IF NOT EXISTS idx_pg_connector_instances_owner_identity_page
        ON connector_instances(owner_subject_id, connector_id, created_at, connector_instance_id);

      CREATE TABLE IF NOT EXISTS record_rejection_quota (
        owner_subject_id TEXT PRIMARY KEY,
        pending_payload_bytes BIGINT NOT NULL DEFAULT 0 CHECK (pending_payload_bytes >= 0),
        pending_receipt_count BIGINT NOT NULL DEFAULT 0 CHECK (pending_receipt_count >= 0),
        updated_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      );

      CREATE TABLE IF NOT EXISTS record_rejections (
        receipt_id TEXT PRIMARY KEY,
        owner_subject_id TEXT NOT NULL REFERENCES record_rejection_quota(owner_subject_id) ON DELETE RESTRICT,
        connector_instance_id TEXT NOT NULL REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        connector_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        run_id TEXT,
        first_input_index BIGINT NOT NULL CHECK (first_input_index >= 0),
        latest_input_index BIGINT NOT NULL CHECK (latest_input_index >= 0),
        first_run_id TEXT,
        latest_run_id TEXT,
        reason_code TEXT NOT NULL,
        payload BYTEA NOT NULL,
        payload_sha256 TEXT NOT NULL,
        payload_bytes BIGINT NOT NULL CHECK (payload_bytes >= 0),
        rejection_generation TEXT NOT NULL DEFAULT '${RECORD_REJECTION_GENERATION}',
        replay_key TEXT NOT NULL UNIQUE,
        replay_count BIGINT NOT NULL DEFAULT 0 CHECK (replay_count >= 0),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stale_after_acceptance')),
        accepted_run_id TEXT,
        accepted_record_key TEXT,
        accepted_at TEXT,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pg_record_rejections_connection_page
        ON record_rejections(owner_subject_id, connector_instance_id, created_at, receipt_id);
      CREATE INDEX IF NOT EXISTS idx_pg_record_rejections_connection_receipt
        ON record_rejections(owner_subject_id, connector_instance_id, receipt_id);

      -- Durable record that a connector-instance IDENTITY was owner-deleted.
      -- See the SQLite arm (server/db.js) for the full rationale: the
      -- deterministic connector_instance_id/binding key would otherwise let a
      -- later upsert (e.g. device-exporter re-enrollment) silently
      -- resurrect a deleted identity once its row is gone. Identity + a
      -- timestamp only. See openspec/changes/fix-owner-delete-resurrection.
      CREATE TABLE IF NOT EXISTS connector_instance_tombstones (
        connector_instance_id TEXT PRIMARY KEY,
        owner_subject_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_binding_key TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        UNIQUE(owner_subject_id, connector_id, source_kind, source_binding_key)
      );

      -- Postgres mirror of the SQLite connector_instance_groups table (see
      -- server/db.ts for the full rationale). Reversible alias/read-model
      -- grouping only -- never a physical rehome of records or a rewrite of
      -- a fragment's own connector_instance_id.
      CREATE TABLE IF NOT EXISTS connector_instance_groups (
        connector_instance_id TEXT PRIMARY KEY,
        canonical_connector_instance_id TEXT NOT NULL,
        owner_subject_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        evidence TEXT NOT NULL DEFAULT '{}',
        grouped_by TEXT NOT NULL,
        grouped_at TEXT NOT NULL,
        CHECK (connector_instance_id <> canonical_connector_instance_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_connector_instance_groups_owner
        ON connector_instance_groups(owner_subject_id);
      CREATE INDEX IF NOT EXISTS idx_pg_connector_instance_groups_canonical
        ON connector_instance_groups(canonical_connector_instance_id);

      -- Postgres mirror of the SQLite client_domain_verifications table (see
      -- server/db.ts): a recorded re-validation of an https client's metadata.
      CREATE TABLE IF NOT EXISTS client_domain_verifications (
        client_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status = 'domain_control_verified'),
        method TEXT NOT NULL,
        issuer TEXT NOT NULL,
        verified_at TEXT NOT NULL
      );

      -- Reset-safe record-source checkpoint: incremented by a supported
      -- stream/connector-wide reset over the distinct stream namespaces it
      -- touched, in the same transaction as the deletes. Combined with the
      -- per-stream version_counter vector this makes the composite checkpoint
      -- immune to the ABA collision a bare version vector has.
      -- Spec: openspec/changes/reconcile-active-summary-evidence/design.md
    `);
    // The numbering of record names this connection is on, and when an update last changed it: see
    // ensureRecordIdentityGenerationColumns in db.ts. Both are also in CREATE TABLE above, which is what a move
    // from SQLite reads the columns from.
    // Per-connection collection revision: see ensureCollectionRevisionColumns
    // in db.ts and server/stores/collection-revision-store.ts.
    // Run order: see ensureCollectionRevisionColumns in db.ts.
    await ensurePostgresColumns(client, "connector_instances", [
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "record_reset_generation" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "manifest_generation" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "record_identity_generation" },
      { definition: "TEXT", name: "records_renamed_at" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "collection_revision" },
      { definition: "TEXT", name: "collection_revision_event" },
      { definition: "TEXT", name: "collection_revision_run_id" },
      { definition: "TEXT", name: "collection_revision_at" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "run_sequence_issued" },
      { definition: "BIGINT NOT NULL DEFAULT 1", name: "storage_epoch" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "run_order_sequence" },
      { definition: "TEXT", name: "run_order_event" },
      { definition: "TEXT", name: "run_order_run_id" },
      { definition: "BIGINT", name: "run_order_revision" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS collection_run_sequences (
        connector_instance_id TEXT NOT NULL
          REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL,
        run_sequence BIGINT NOT NULL,
        storage_epoch BIGINT NOT NULL,
        device_id TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        PRIMARY KEY (connector_instance_id, run_id)
      );

      -- Existing Postgres deployments may have been bootstrapped before the
      -- static-secret draft lifecycle existed. Widen the status CHECK in place
      -- so the live reference runtime can create invisible draft connections.
      DO $$
      DECLARE
        status_constraint_name TEXT;
        status_constraint_def TEXT;
      BEGIN
        FOR status_constraint_name, status_constraint_def IN
          SELECT conname, pg_get_constraintdef(oid)
            FROM pg_constraint
           WHERE conrelid = 'connector_instances'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%status%'
             AND pg_get_constraintdef(oid) LIKE '%active%'
             AND pg_get_constraintdef(oid) LIKE '%paused%'
             AND pg_get_constraintdef(oid) LIKE '%revoked%'
        LOOP
          IF status_constraint_def NOT LIKE '%draft%' THEN
            EXECUTE format('ALTER TABLE connector_instances DROP CONSTRAINT %I', status_constraint_name);
          END IF;
        END LOOP;

        IF NOT EXISTS (
          SELECT 1
            FROM pg_constraint
           WHERE conrelid = 'connector_instances'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%status%'
             AND pg_get_constraintdef(oid) LIKE '%draft%'
        ) THEN
          ALTER TABLE connector_instances
            ADD CONSTRAINT connector_instances_status_check
            CHECK (status IN ('active', 'paused', 'revoked', 'draft'));
        END IF;
      END $$;

      CREATE TABLE IF NOT EXISTS connector_instance_credentials (
        connector_instance_id TEXT PRIMARY KEY
          REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        owner_subject_id TEXT NOT NULL,
        credential_kind TEXT NOT NULL CHECK (credential_kind IN ('access_token', 'api_key', 'app_password', 'personal_access_token', 'secret_bundle', 'username_password')),
        sealed_secret TEXT NOT NULL,
        fingerprint TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'rejected')),
        captured_at TEXT NOT NULL,
        rotated_at TEXT,
        revoked_at TEXT,
        rejected_at TEXT,
        rejection_reason TEXT,
        state_change_json JSONB,
        saved_after_run BIGINT
      );
    `);
    await ensurePostgresColumns(client, "connector_instance_credentials", [
      { definition: "TEXT", name: "rejected_at" },
      { definition: "TEXT", name: "rejection_reason" },
      { definition: "JSONB", name: "state_change_json" },
      { definition: "BIGINT", name: "saved_after_run" },
    ]);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_connector_instance_credentials_owner_status
        ON connector_instance_credentials(owner_subject_id, status);

      -- Durable, provenance-bearing connector configuration: immutable
      -- per-connection revision ledger + current-pointer. See the matching
      -- comment above connector_instance_config_revisions in db.ts
      -- (SQLite) for the full rationale; kept in sync by hand across both
      -- backends.
      CREATE TABLE IF NOT EXISTS connector_instance_config_revisions (
        connector_instance_id TEXT NOT NULL
          REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        revision BIGINT NOT NULL,
        config_json JSONB NOT NULL,
        config_contract_id TEXT NOT NULL,
        config_contract_version BIGINT NOT NULL,
        option_kind TEXT NOT NULL CHECK (option_kind IN ('collection_scope', 'transport')),
        origin TEXT NOT NULL CHECK (origin IN ('owner', 'agent', 'migration', 'default')),
        is_explicit BOOLEAN NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'active', 'superseded', 'quarantined', 'rejected')),
        collection_boundary_fingerprint TEXT,
        source_of_change TEXT NOT NULL,
        set_by TEXT NOT NULL,
        set_at TEXT NOT NULL,
        confirmed_by TEXT,
        confirmed_at TEXT,
        PRIMARY KEY (connector_instance_id, revision)
      );

      CREATE INDEX IF NOT EXISTS idx_pg_connector_instance_config_revisions_instance
        ON connector_instance_config_revisions(connector_instance_id, revision);

      CREATE TABLE IF NOT EXISTS connector_instance_config_current (
        connector_instance_id TEXT PRIMARY KEY
          REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        active_revision BIGINT NOT NULL,
        storage_epoch BIGINT NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (connector_instance_id, active_revision)
          REFERENCES connector_instance_config_revisions(connector_instance_id, revision)
      );

      -- Existing Postgres deployments may have the original active/revoked
      -- credential status CHECK. Widen it in place so rejected credentials
      -- preserve the same lifecycle contract as the SQLite store.
      DO $$
      DECLARE
        credential_status_constraint_name TEXT;
        credential_status_constraint_def TEXT;
      BEGIN
        FOR credential_status_constraint_name, credential_status_constraint_def IN
          SELECT conname, pg_get_constraintdef(oid)
            FROM pg_constraint
           WHERE conrelid = 'connector_instance_credentials'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%status%'
             AND pg_get_constraintdef(oid) LIKE '%active%'
             AND pg_get_constraintdef(oid) LIKE '%revoked%'
        LOOP
          IF credential_status_constraint_def NOT LIKE '%rejected%' THEN
            EXECUTE format('ALTER TABLE connector_instance_credentials DROP CONSTRAINT %I', credential_status_constraint_name);
          END IF;
        END LOOP;

        IF NOT EXISTS (
          SELECT 1
            FROM pg_constraint
           WHERE conrelid = 'connector_instance_credentials'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%status%'
             AND pg_get_constraintdef(oid) LIKE '%active%'
             AND pg_get_constraintdef(oid) LIKE '%revoked%'
             AND pg_get_constraintdef(oid) LIKE '%rejected%'
        ) THEN
          ALTER TABLE connector_instance_credentials
            ADD CONSTRAINT connector_instance_credentials_status_check
            CHECK (status IN ('active', 'revoked', 'rejected'));
        END IF;
      END $$;

      CREATE TABLE IF NOT EXISTS acquisition_batches (
        batch_id TEXT PRIMARY KEY,
        owner_subject_id TEXT NOT NULL,
        connector_id TEXT NOT NULL REFERENCES connectors(connector_id) ON DELETE RESTRICT,
        connector_instance_id TEXT NOT NULL REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        acquisition_method TEXT NOT NULL CHECK (acquisition_method IN ('provider_api', 'owner_artifact', 'device_sync', 'device_backup', 'browser_polyfill')),
        source_format TEXT,
        parser_version TEXT,
        artifact_sha256 TEXT,
        uploaded_file_name TEXT,
        status TEXT NOT NULL CHECK (status IN ('validated', 'committed', 'duplicate', 'failed')),
        event_time_start TEXT,
        event_time_end TEXT,
        parsed_count INTEGER,
        accepted_count INTEGER NOT NULL DEFAULT 0,
        duplicate_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        media_coverage_json JSONB,
        warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        receipt_json JSONB,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pg_acquisition_batches_connection_created
        ON acquisition_batches(connector_instance_id, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_acquisition_batches_owner_connector_artifact
        ON acquisition_batches(owner_subject_id, connector_id, artifact_sha256)
        WHERE artifact_sha256 IS NOT NULL;

      CREATE TABLE IF NOT EXISTS manual_import_sets (
        set_id TEXT PRIMARY KEY,
        owner_subject_id TEXT NOT NULL,
        connector_id TEXT NOT NULL REFERENCES connectors(connector_id) ON DELETE CASCADE,
        set_hash TEXT NOT NULL,
        connection_id TEXT REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        run_id TEXT UNIQUE,
        expires_at TEXT NOT NULL,
        released INTEGER NOT NULL DEFAULT 0,
        cleaned INTEGER NOT NULL DEFAULT 0
      );
    `);
    await ensurePostgresColumns(client, "manual_import_sets", [
      {
        definition: "TEXT REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE",
        name: "requested_connection_id",
      },
    ]);
    await dropPostgresIndexesIfPresent(client, "manual_import_sets", [
      "idx_manual_import_sets_active_hash",
      "idx_manual_import_sets_new_source_hash",
    ]);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_manual_import_sets_source_hash
        ON manual_import_sets(COALESCE(connection_id, requested_connection_id), set_hash) WHERE released = 0;
      CREATE INDEX IF NOT EXISTS idx_manual_import_sets_connection
        ON manual_import_sets(connection_id);

      CREATE TABLE IF NOT EXISTS manual_upload_artifacts (
        artifact_id TEXT PRIMARY KEY,
        owner_subject_id TEXT NOT NULL,
        connector_id TEXT NOT NULL REFERENCES connectors(connector_id) ON DELETE RESTRICT,
        connector_instance_id TEXT REFERENCES connector_instances(connector_instance_id) ON DELETE SET NULL,
        file_name TEXT NOT NULL,
        staging_path TEXT NOT NULL,
        final_path TEXT,
        file_size_bytes BIGINT NOT NULL DEFAULT 0,
        artifact_sha256 TEXT,
        status TEXT NOT NULL CHECK (status IN ('uploaded', 'validating', 'staged', 'duplicate', 'failed')),
        acquisition_batch_id TEXT REFERENCES acquisition_batches(batch_id) ON DELETE SET NULL,
        validation_json JSONB,
        error_json JSONB,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        owner_epoch TEXT
      );
      -- The boot epoch of the process that owns this in-flight upload; an
      -- artifact whose owner_epoch is not the current one is provably
      -- orphaned. Added via ADD COLUMN IF NOT EXISTS so pre-existing rows
      -- backfill to NULL, which the sweep also treats as orphaned.
    `);
    await ensurePostgresColumns(client, "manual_upload_artifacts", [
      { definition: "TEXT", name: "owner_epoch" },
    ]);
    await client.query(`
      -- Widen legacy upload sizes without taking an ACCESS EXCLUSIVE lock
      -- for this type change again on every boot after the upgrade.
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
            FROM information_schema.columns
           WHERE table_schema = current_schema()
             AND table_name = 'manual_upload_artifacts'
             AND column_name = 'file_size_bytes'
             AND data_type = 'integer'
        ) THEN
          ALTER TABLE manual_upload_artifacts
            ALTER COLUMN file_size_bytes TYPE BIGINT;
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_pg_manual_upload_artifacts_connection_created
        ON manual_upload_artifacts(connector_instance_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS record_acquisition_provenance (
        connector_instance_id TEXT NOT NULL REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        stream TEXT NOT NULL,
        record_key TEXT NOT NULL,
        batch_id TEXT NOT NULL REFERENCES acquisition_batches(batch_id) ON DELETE CASCADE,
        acquisition_method TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(connector_instance_id, stream, record_key, batch_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_record_acquisition_provenance_record
        ON record_acquisition_provenance(connector_instance_id, stream, record_key);

      -- Existing Postgres deployments may carry the original two-kind CHECK.
      -- Widen it in place for sealed multi-field static-secret bundles and
      -- future username/password pairs, without touching stored ciphertext.
      DO $$
      DECLARE
        credential_kind_constraint_name TEXT;
        credential_kind_constraint_def TEXT;
      BEGIN
        FOR credential_kind_constraint_name, credential_kind_constraint_def IN
          SELECT conname, pg_get_constraintdef(oid)
            FROM pg_constraint
           WHERE conrelid = 'connector_instance_credentials'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%credential_kind%'
             AND pg_get_constraintdef(oid) LIKE '%app_password%'
             AND pg_get_constraintdef(oid) LIKE '%personal_access_token%'
        LOOP
          IF credential_kind_constraint_def NOT LIKE '%secret_bundle%'
             OR credential_kind_constraint_def NOT LIKE '%username_password%' THEN
            EXECUTE format('ALTER TABLE connector_instance_credentials DROP CONSTRAINT %I', credential_kind_constraint_name);
          END IF;
        END LOOP;

        IF NOT EXISTS (
          SELECT 1
            FROM pg_constraint
           WHERE conrelid = 'connector_instance_credentials'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%credential_kind%'
             AND pg_get_constraintdef(oid) LIKE '%secret_bundle%'
             AND pg_get_constraintdef(oid) LIKE '%username_password%'
        ) THEN
          ALTER TABLE connector_instance_credentials
            ADD CONSTRAINT connector_instance_credentials_credential_kind_check
            CHECK (credential_kind IN ('app_password', 'personal_access_token', 'secret_bundle', 'username_password'));
        END IF;
      END $$;

      -- Widen again for 'access_token' / 'api_key' — the credential_capture.kind
      -- shapes declared by GroupMe, Steam, and Jellyfin's manifests.
      DO $$
      DECLARE
        credential_kind_constraint_name TEXT;
        credential_kind_constraint_def TEXT;
      BEGIN
        FOR credential_kind_constraint_name, credential_kind_constraint_def IN
          SELECT conname, pg_get_constraintdef(oid)
            FROM pg_constraint
           WHERE conrelid = 'connector_instance_credentials'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%credential_kind%'
             AND pg_get_constraintdef(oid) LIKE '%secret_bundle%'
             AND pg_get_constraintdef(oid) LIKE '%username_password%'
        LOOP
          IF credential_kind_constraint_def NOT LIKE '%access_token%'
             OR credential_kind_constraint_def NOT LIKE '%api_key%' THEN
            EXECUTE format('ALTER TABLE connector_instance_credentials DROP CONSTRAINT %I', credential_kind_constraint_name);
          END IF;
        END LOOP;

        IF NOT EXISTS (
          SELECT 1
            FROM pg_constraint
           WHERE conrelid = 'connector_instance_credentials'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%credential_kind%'
             AND pg_get_constraintdef(oid) LIKE '%access_token%'
             AND pg_get_constraintdef(oid) LIKE '%api_key%'
        ) THEN
          ALTER TABLE connector_instance_credentials
            ADD CONSTRAINT connector_instance_credentials_credential_kind_check
            CHECK (credential_kind IN ('access_token', 'api_key', 'app_password', 'personal_access_token', 'secret_bundle', 'username_password'));
        END IF;
      END $$;

      CREATE TABLE IF NOT EXISTS pdpp_lifecycle_client_assertions (
        client_id TEXT NOT NULL,
        jti_digest TEXT NOT NULL,
        valid_until_seconds BIGINT NOT NULL,
        PRIMARY KEY (client_id, jti_digest)
      );

      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        registration_mode TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL,
        client_secret TEXT,
        metadata_json JSONB NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pg_oauth_clients_registration_mode
        ON oauth_clients(registration_mode, created_at);

      CREATE TABLE IF NOT EXISTS cimd_client_documents (
        document_id TEXT PRIMARY KEY,
        owner_subject_id TEXT,
        client_name TEXT,
        redirect_uris JSONB NOT NULL DEFAULT '[]'::jsonb,
        logo_uri TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    await ensurePostgresColumns(client, "cimd_client_documents", [
      { definition: "TEXT", name: "owner_subject_id" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
        id TEXT PRIMARY KEY,
        device_code TEXT NOT NULL UNIQUE,
        code TEXT UNIQUE,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        state TEXT,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        grant_id TEXT,
        token_id TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        issued_at TEXT,
        consumed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pg_oauth_authorization_codes_code
        ON oauth_authorization_codes(code);
      CREATE INDEX IF NOT EXISTS idx_pg_oauth_authorization_codes_client_status
        ON oauth_authorization_codes(client_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        refresh_token_hash TEXT PRIMARY KEY,
        family_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        parent_generation INTEGER,
        client_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        expires_at TEXT,
        last_used_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pg_oauth_refresh_tokens_grant
        ON oauth_refresh_tokens(grant_id, status);
      CREATE INDEX IF NOT EXISTS idx_pg_oauth_refresh_tokens_client_status
        ON oauth_refresh_tokens(client_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS grants (
        grant_id TEXT PRIMARY KEY,
        subject_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        storage_binding_json JSONB,
        grant_json JSONB NOT NULL,
        trust_signal_json JSONB,
        access_mode TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        consumed BOOLEAN NOT NULL DEFAULT FALSE,
        issued_at TEXT NOT NULL,
        expires_at TEXT,
        trace_id TEXT,
        scenario_id TEXT,
        grant_digest TEXT
      );
      ${GRANT_LIFECYCLE_SCHEMA}
    `);
    await ensurePostgresColumns(client, "pdpp_lifecycle_grants", [
      // When this server got each report; a report stored before these columns has no such time.
      { definition: "TEXT", name: "receipt_recorded_at" },
      { definition: "TEXT", name: "completed_recorded_at" },
      // Who ended the grant. A grant that ended before this column has no recorded cause.
      { definition: "TEXT CHECK (ended_by IN ('owner', 'client', 'server'))", name: "ended_by" },
      // Why this server ended it. An earlier server ending has no recorded reason.
      {
        definition:
          "TEXT CHECK (ended_reason IN ('client_security_changed', 'person_access_ended', 'approval_not_completed'))",
        name: "ended_reason",
      },
      // When the owner answered that the app may keep the data. A deletion instruction, now or later, takes its place.
      { definition: "TEXT", name: "owner_kept_at" },
    ]);
    await ensurePostgresFunction(client, POSTGRES_GRANT_FIRST_ENDING_FUNCTION);
    await client.query(`
      ${POSTGRES_GRANT_FIRST_ENDING_TRIGGER_SCHEMA}

      CREATE TABLE IF NOT EXISTS pairwise_identity_handles (
        issuer TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('subject','grantor','instance')),
        source_id TEXT NOT NULL,
        internal_id TEXT NOT NULL,
        client_sector TEXT,
        scheme TEXT NOT NULL DEFAULT 'legacy' CHECK (scheme IN ('legacy','v1')),
        handle TEXT NOT NULL UNIQUE,
        PRIMARY KEY (issuer,subject_id,client_id,kind,source_id,internal_id,scheme)
      );
    `);
    await ensurePostgresColumns(client, "pairwise_identity_handles", [
      { definition: "TEXT", name: "client_sector" },
      { definition: "TEXT NOT NULL DEFAULT 'legacy' CHECK (scheme IN ('legacy','v1'))", name: "scheme" },
    ]);
    await client.query(`
      -- A legacy row and its v1 successor share the original six-column tuple,
      -- so the key must include scheme. Rows and handles are untouched; this
      -- batch's transaction and the bootstrap lock make the swap atomic.
      DO $$
      DECLARE
        key_name TEXT;
        key_columns TEXT;
      BEGIN
        SELECT c.conname, string_agg(a.attname, ',' ORDER BY k.position)
          INTO key_name, key_columns
          FROM pg_constraint c
          CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, position)
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
         WHERE c.conrelid = 'pairwise_identity_handles'::regclass AND c.contype = 'p'
         GROUP BY c.conname;
        IF key_columns = 'issuer,subject_id,client_id,kind,source_id,internal_id' THEN
          EXECUTE format('ALTER TABLE pairwise_identity_handles DROP CONSTRAINT %I', key_name);
          ALTER TABLE pairwise_identity_handles
            ADD CONSTRAINT pairwise_identity_handles_pkey
            PRIMARY KEY (issuer,subject_id,client_id,kind,source_id,internal_id,scheme);
        ELSIF key_columns IS DISTINCT FROM 'issuer,subject_id,client_id,kind,source_id,internal_id,scheme' THEN
          RAISE EXCEPTION 'Unsupported pairwise_identity_handles primary key; refusing an unsafe migration.';
        END IF;
      END
      $$;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_pairwise_identity_handles_v1_scope
        ON pairwise_identity_handles(issuer, client_sector, kind, subject_id, internal_id)
        WHERE scheme = 'v1';
      CREATE TABLE IF NOT EXISTS pairwise_trusted_client_sectors (
        issuer TEXT NOT NULL,
        client_id TEXT NOT NULL,
        client_sector TEXT NOT NULL,
        PRIMARY KEY (issuer, client_id)
      );
      CREATE TABLE IF NOT EXISTS pairwise_as_instance_authority (
        subject_id TEXT NOT NULL,
        internal_instance_id TEXT NOT NULL,
        canonical_source_id TEXT NOT NULL,
        declaration_version TEXT NOT NULL,
        accepted_legacy_source_aliases_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        PRIMARY KEY (subject_id, internal_instance_id)
      );
      CREATE TABLE IF NOT EXISTS pairwise_as_instance_authority_versions (
        subject_id TEXT NOT NULL,
        internal_instance_id TEXT NOT NULL,
        canonical_source_id TEXT NOT NULL,
        declaration_version TEXT NOT NULL,
        accepted_legacy_source_aliases_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        PRIMARY KEY (subject_id, internal_instance_id, declaration_version)
      );
      CREATE TABLE IF NOT EXISTS pairwise_identity_root_keys (
        issuer TEXT PRIMARY KEY,
        key_version INTEGER NOT NULL CHECK (key_version = 1),
        root_key_hex TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairwise_identity_legacy_backfills (
        issuer TEXT PRIMARY KEY,
        completed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairwise_identity_issuer_migrations (
        from_issuer TEXT NOT NULL,
        to_issuer TEXT NOT NULL,
        migrated_at TEXT NOT NULL,
        PRIMARY KEY (from_issuer, to_issuer)
      );
      CREATE TABLE IF NOT EXISTS pairwise_identity_deployment (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        issuer TEXT NOT NULL
      );
    `);
    await ensurePostgresColumns(client, "grants", [
      { definition: "JSONB", name: "trust_signal_json" },
      { definition: "TEXT", name: "grant_digest" },
    ]);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_grants_client_status
        ON grants(client_id, status, issued_at);
      -- Absent-only grant expiry: grants issued before that normalization
      -- persisted an explicit JSON null expires_at in grant_json. Null and
      -- absent both mean "no expiry", so dropping the member is a
      -- representation change, not an authorization change. Scoped to the
      -- JSON-null case so string expiries are never touched, and idempotent
      -- so repeated startups are no-ops.
      UPDATE grants
        SET grant_json = grant_json - 'expires_at', grant_digest = NULL
        WHERE jsonb_typeof(grant_json->'expires_at') = 'null';

      CREATE TABLE IF NOT EXISTS tokens (
        token_id TEXT PRIMARY KEY,
        grant_id TEXT,
        package_id TEXT,
        refresh_family_id TEXT,
        owner_session_id_hash TEXT,
        internal_owner_bearer BOOLEAN NOT NULL DEFAULT FALSE,
        subject_id TEXT NOT NULL,
        client_id TEXT,
        token_kind TEXT NOT NULL,
        expires_at TEXT,
        revoked BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      );
      CREATE INDEX IF NOT EXISTS idx_pg_tokens_grant_id
        ON tokens(grant_id);
      CREATE INDEX IF NOT EXISTS idx_pg_tokens_client_id
        ON tokens(client_id);
      CREATE TABLE IF NOT EXISTS access_token_aliases (
        token_digest TEXT PRIMARY KEY,
        token_id TEXT NOT NULL REFERENCES tokens(token_id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pg_access_token_aliases_token
        ON access_token_aliases(token_id);
      CREATE TABLE IF NOT EXISTS consent_exchange_codes (
        code_hash TEXT PRIMARY KEY,
        proof_hash TEXT,
        token_id TEXT NOT NULL REFERENCES tokens(token_id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        redeemed_at TEXT
      );
    `);
    await ensurePostgresColumns(client, "consent_exchange_codes", [
      { definition: "TEXT", name: "proof_hash" },
    ]);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_consent_exchange_codes_expiry
        ON consent_exchange_codes(expires_at);

      CREATE TABLE IF NOT EXISTS grant_packages (
        package_id TEXT PRIMARY KEY,
        subject_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        package_json JSONB NOT NULL,
        parent_package_id TEXT,
        trace_id TEXT,
        scenario_id TEXT,
        created_at TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        revoked_at TEXT,
        CONSTRAINT grant_packages_parent_package_fk
          FOREIGN KEY(parent_package_id) REFERENCES grant_packages(package_id) ON DELETE SET NULL
      );
      -- Incremental add-source linkage; cumulative-view/audit metadata only,
      -- carries no source/stream authority. Added via ALTER for DBs created
      -- before the column existed; the explicit FK keeps migrated and fresh
      -- Postgres schemas aligned.
    `);
    await ensurePostgresColumns(client, "grant_packages", [
      { definition: "TEXT", name: "parent_package_id" },
    ]);
    await client.query(`
      UPDATE grant_packages child
         SET parent_package_id = NULL
       WHERE child.parent_package_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1
             FROM grant_packages parent
            WHERE parent.package_id = child.parent_package_id
         );
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
            FROM pg_constraint
           WHERE conrelid = 'grant_packages'::regclass
             AND contype = 'f'
             AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (parent_package_id) REFERENCES grant_packages(package_id)%'
        ) THEN
          ALTER TABLE grant_packages
            ADD CONSTRAINT grant_packages_parent_package_fk
            FOREIGN KEY(parent_package_id)
            REFERENCES grant_packages(package_id)
            ON DELETE SET NULL;
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_pg_grant_packages_client_status
        ON grant_packages(client_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_pg_grant_packages_parent
        ON grant_packages(parent_package_id);

      CREATE TABLE IF NOT EXISTS grant_package_members (
        package_id TEXT NOT NULL REFERENCES grant_packages(package_id) ON DELETE CASCADE,
        grant_id TEXT NOT NULL REFERENCES grants(grant_id) ON DELETE CASCADE,
        token_id TEXT NOT NULL,
        source_json JSONB NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        added_at TEXT NOT NULL,
        revoked_at TEXT,
        PRIMARY KEY(package_id, grant_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_grant_package_members_grant
        ON grant_package_members(grant_id, status);

      CREATE TABLE IF NOT EXISTS pending_consents (
        device_code TEXT PRIMARY KEY,
        user_code TEXT NOT NULL UNIQUE,
        params_json JSONB NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        subject_id TEXT,
        grant_id TEXT,
        token_id TEXT,
        ai_training_consented BOOLEAN,
        request_id TEXT,
        trace_id TEXT,
        scenario_id TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        approved_at TEXT,
        denied_at TEXT,
        interval_seconds INTEGER NOT NULL DEFAULT 2,
        last_polled_at TEXT,
        approval_review_revision TEXT,
        approval_review_digest TEXT,
        approval_review_json JSONB,
        approval_id TEXT UNIQUE
      );
      CREATE INDEX IF NOT EXISTS idx_pg_pending_consents_status_expires
        ON pending_consents(status, expires_at);
    `);
    await ensurePostgresColumns(client, "pending_consents", [
      { definition: "INTEGER NOT NULL DEFAULT 2", name: "interval_seconds" },
      { definition: "TEXT", name: "last_polled_at" },
      { definition: "TEXT", name: "approval_review_revision" },
      { definition: "TEXT", name: "approval_review_digest" },
      { definition: "JSONB", name: "approval_review_json" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS consent_challenges (
        id TEXT PRIMARY KEY,
        owner_subject_id TEXT NOT NULL,
        authorization_request_json JSONB NOT NULL,
        client_json JSONB NOT NULL,
        render_model_inputs_json JSONB NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'expired')),
        decision_digest TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pg_consent_challenges_owner_status_expires
        ON consent_challenges(owner_subject_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS agent_connect_attempts (
        id TEXT PRIMARY KEY,
        request_uri TEXT NOT NULL,
        client_id TEXT,
        polling_code_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        approval_url TEXT NOT NULL,
        token_url TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL DEFAULT 2,
        created_at TEXT NOT NULL,
        expires_at_ms BIGINT NOT NULL,
        completed_at TEXT,
        grant_id TEXT,
        grant_json JSONB,
        token TEXT,
        response_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pg_agent_connect_attempts_request_uri
        ON agent_connect_attempts(request_uri, status);
      CREATE INDEX IF NOT EXISTS idx_pg_agent_connect_attempts_status_expires
        ON agent_connect_attempts(status, expires_at_ms);
    `);
    // Preserve unbound Console bearers for local-open mode; authenticated
    // introspection rejects this credential family without a session.
    await ensurePostgresColumns(client, "tokens", [
      { definition: "TEXT", name: "package_id" },
      { definition: "TEXT", name: "refresh_family_id" },
      { definition: "TEXT", name: "owner_session_id_hash" },
      { definition: "BOOLEAN NOT NULL DEFAULT FALSE", name: "internal_owner_bearer" },
    ]);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_tokens_live_owner_session
        ON tokens(owner_session_id_hash) WHERE owner_session_id_hash IS NOT NULL AND revoked = FALSE;
    `);
    await ensurePostgresColumns(client, "oauth_authorization_codes", [
      { definition: "TEXT", name: "package_id" },
      { definition: "TEXT", name: "issuer" },
      { definition: "TEXT", name: "pushed_request_claimed_at" },
    ]);
    await ensurePostgresColumns(client, "oauth_refresh_tokens", [
      { definition: "TEXT", name: "package_id" },
      { definition: "TEXT", name: "family_id" },
      { definition: "INTEGER", name: "generation" },
      { definition: "INTEGER", name: "parent_generation" },
      { definition: "TEXT", name: "superseded_at" },
    ]);
    await ensurePostgresColumnNullability(client, "oauth_refresh_tokens", "grant_id", false);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_tokens_package_id
        ON tokens(package_id);
      CREATE INDEX IF NOT EXISTS idx_pg_tokens_refresh_family
        ON tokens(refresh_family_id, revoked);
      UPDATE tokens AS bearer
         SET revoked = TRUE
       WHERE bearer.revoked = FALSE
         AND (
           bearer.grant_id IN (
             SELECT legacy.grant_id
               FROM oauth_refresh_tokens AS legacy
              WHERE legacy.grant_id IS NOT NULL
                AND legacy.status <> 'revoked'
                AND NOT EXISTS (
                  SELECT 1 FROM tokens AS linked WHERE linked.refresh_family_id = legacy.family_id
                )
           )
           OR bearer.package_id IN (
             SELECT legacy.package_id
               FROM oauth_refresh_tokens AS legacy
              WHERE legacy.package_id IS NOT NULL
                AND legacy.status <> 'revoked'
                AND NOT EXISTS (
                  SELECT 1 FROM tokens AS linked WHERE linked.refresh_family_id = legacy.family_id
                )
           )
         );
      UPDATE oauth_refresh_tokens AS legacy
         SET status = 'revoked',
             revoked_at = COALESCE(
               legacy.revoked_at,
               TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             )
       WHERE legacy.status <> 'revoked'
         AND NOT EXISTS (
           SELECT 1 FROM tokens AS linked WHERE linked.refresh_family_id = legacy.family_id
         );
      CREATE INDEX IF NOT EXISTS idx_pg_oauth_refresh_tokens_package
        ON oauth_refresh_tokens(package_id, status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_oauth_refresh_tokens_family_generation
        ON oauth_refresh_tokens(family_id, generation);
      CREATE INDEX IF NOT EXISTS idx_pg_oauth_authorization_codes_package
        ON oauth_authorization_codes(package_id, status);

      CREATE TABLE IF NOT EXISTS owner_device_auth (
        device_code TEXT PRIMARY KEY,
        user_code TEXT NOT NULL UNIQUE,
        client_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        subject_id TEXT,
        token_id TEXT,
        interval_seconds INTEGER NOT NULL DEFAULT 5,
        last_polled_at TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        approved_at TEXT,
        denied_at TEXT,
        request_id TEXT,
        trace_id TEXT,
        scenario_id TEXT,
        approval_id TEXT UNIQUE,
        wrong_attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_pg_owner_device_auth_status_expires
        ON owner_device_auth(status, expires_at);

      CREATE TABLE IF NOT EXISTS owner_device_code_guesses (
        owner_subject_id TEXT PRIMARY KEY,
        window_started_at BIGINT NOT NULL,
        reserved INTEGER NOT NULL CHECK (reserved >= 0)
      );

      CREATE TABLE IF NOT EXISTS owner_sessions (
        id_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL UNIQUE,
        subject_id TEXT NOT NULL,
        device_key TEXT,
        label TEXT NOT NULL,
        user_agent TEXT,
        ip_address TEXT,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        last_seen_at BIGINT NOT NULL,
        revoked_at BIGINT,
        UNIQUE(subject_id, device_key)
      );
      CREATE INDEX IF NOT EXISTS idx_owner_sessions_subject_active
        ON owner_sessions(subject_id, revoked_at, expires_at);

      CREATE TABLE IF NOT EXISTS owner_show_on_today_preferences (
        owner_subject_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        show_on_today BOOLEAN NOT NULL,
        PRIMARY KEY (owner_subject_id, connection_id, stream)
      );

      CREATE TABLE IF NOT EXISTS owner_password_verifier (
        singleton SMALLINT PRIMARY KEY CHECK (singleton = 1),
        verifier_json TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS people (
        person_id TEXT PRIMARY KEY,
        subject_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        name_source TEXT NOT NULL DEFAULT 'default' CHECK (name_source IN ('default', 'invite', 'typed', 'provider')),
        sign_in_name TEXT UNIQUE CHECK (sign_in_name IS NULL OR sign_in_name = lower(sign_in_name)),
        verifier_json TEXT,
        recovery_code_hash TEXT,
        is_admin SMALLINT NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        last_signed_in_at BIGINT,
        removed_at BIGINT,
        paused_at BIGINT,
        purged_at BIGINT
      );
    `);
    await ensurePostgresColumns(client, "people", [
      { definition: "BIGINT", name: "paused_at" },
      { definition: "BIGINT", name: "purged_at" },
      { definition: "SMALLINT NOT NULL DEFAULT 0", name: "sign_in_help_on" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "sign_in_help_revision" },
      { definition: "TEXT", name: "sign_in_help_notice_link_id" },
      { definition: "TEXT", name: "sign_in_help_device_hash" },
      { definition: "TEXT", name: "sign_in_help_origin" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "known_browser_revision" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS people_install_state (
        singleton SMALLINT PRIMARY KEY CHECK (singleton = 1),
        adopted_subject_id TEXT,
        inviting_allowed_at BIGINT,
        instance_identity_fingerprint TEXT
      );
    `);
    await ensurePostgresColumns(client, "people_install_state", [
      { definition: "TEXT", name: "instance_identity_fingerprint" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS people_invites (
        invite_id  TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        inviter_id TEXT NOT NULL REFERENCES people(person_id) ON DELETE CASCADE,
        name       TEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        idempotency_key_hash TEXT,
        closed_at  BIGINT
      );
    `);
    // Cancelled or used: kept until it expires, so its attempt key cannot make a new invitation.
    await ensurePostgresColumns(client, "people_invites", [
      { definition: "TEXT", name: "idempotency_key_hash" },
      { definition: "BIGINT", name: "closed_at" },
    ]);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_people_invites_idempotency_hash
        ON people_invites(inviter_id, idempotency_key_hash) WHERE idempotency_key_hash IS NOT NULL;

      CREATE TABLE IF NOT EXISTS people_sign_in_help_links (
        link_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        person_id TEXT NOT NULL REFERENCES people(person_id) ON DELETE CASCADE,
        helper_id TEXT NOT NULL REFERENCES people(person_id) ON DELETE CASCADE,
        help_revision BIGINT NOT NULL,
        issued_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        used_at BIGINT,
        ended_at BIGINT,
        ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('turned_off', 'replaced', 'access_ended', 'admin_role_removed', 'restored'))
      );
      CREATE INDEX IF NOT EXISTS idx_people_sign_in_help_links_person ON people_sign_in_help_links(person_id);
      CREATE INDEX IF NOT EXISTS idx_people_sign_in_help_links_helper ON people_sign_in_help_links(helper_id);

      CREATE TABLE IF NOT EXISTS people_oidc_config (
        slot TEXT PRIMARY KEY CHECK (slot IN ('draft', 'active')),
        revision TEXT NOT NULL,
        issuer TEXT NOT NULL,
        client_id TEXT NOT NULL,
        sealed_client_secret TEXT,
        label TEXT NOT NULL,
        tested_person_id TEXT REFERENCES people(person_id) ON DELETE CASCADE,
        tested_oidc_subject TEXT,
        tested_session_id_hash TEXT,
        tested_until BIGINT,
        tested_name TEXT,
        tested_contact TEXT,
        tested_groups_json TEXT
      );
    `);
    await ensurePostgresColumns(client, "people_oidc_config", [
      { definition: "TEXT", name: "tested_name" },
      { definition: "TEXT", name: "tested_contact" },
      { definition: "TEXT", name: "tested_groups_json" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS people_oidc_identities (
        issuer TEXT NOT NULL,
        oidc_subject TEXT NOT NULL,
        person_id TEXT NOT NULL REFERENCES people(person_id) ON DELETE CASCADE,
        client_id TEXT,
        contact TEXT,
        picture_url TEXT,
        picture_content_type TEXT,
        picture_base64 TEXT,
        name TEXT,
        PRIMARY KEY (issuer, oidc_subject),
        UNIQUE (issuer, person_id)
      );
    `);
    await ensurePostgresColumns(client, "people_oidc_identities", [
      { definition: "TEXT", name: "contact" },
      { definition: "TEXT", name: "picture_url" },
      { definition: "TEXT", name: "picture_content_type" },
      { definition: "TEXT", name: "picture_base64" },
      { definition: "TEXT", name: "name" },
    ]);
    await client.query(`
      -- Who can join through the sign-in service without an invitation (R26). One row; with none, only people invited join.
-- Every time in these five tables is an ISO 8601 instant in UTC written from the server's clock.
      -- The rule belongs to the service at issuer: under another address it reads as invite-only.
      CREATE TABLE IF NOT EXISTS people_oidc_admission (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        issuer TEXT NOT NULL,
        rule TEXT NOT NULL CHECK (rule IN ('invite', 'groups', 'anyone')),
        groups_json TEXT NOT NULL DEFAULT '[]',
        groups_claim TEXT NOT NULL DEFAULT 'groups',
        updated_at TEXT NOT NULL
      );

      -- The groups the service sent at a person's last sign-in through it, replaced at each one (capped when read),
      -- with the registration (address and client) that read them.
      CREATE TABLE IF NOT EXISTS people_oidc_last_groups (
        person_id TEXT PRIMARY KEY REFERENCES people(person_id) ON DELETE CASCADE,
        issuer TEXT NOT NULL,
        client_id TEXT NOT NULL,
        oidc_subject TEXT NOT NULL,
        revision TEXT NOT NULL,
        groups_json TEXT NOT NULL,
        seen_at TEXT NOT NULL
      );

      -- People who joined through the rule rather than an invitation. noticed_at: when an admin first opened People after.
      CREATE TABLE IF NOT EXISTS people_oidc_rule_joins (
        person_id TEXT PRIMARY KEY REFERENCES people(person_id) ON DELETE CASCADE,
        joined_at TEXT NOT NULL,
        noticed_at TEXT,
        groups_json TEXT,
        oidc_subject TEXT NOT NULL,
        revision TEXT NOT NULL,
        service TEXT NOT NULL
      );

      -- The service identities of removed people: the rule never lets them back in. "Allow again", or an invitation they
      -- accept, clears the row.
      CREATE TABLE IF NOT EXISTS people_oidc_not_let_back (
        issuer TEXT NOT NULL,
        oidc_subject TEXT NOT NULL,
        name TEXT NOT NULL,
        removed_at TEXT NOT NULL,
        PRIMARY KEY (issuer, oidc_subject)
      );

      -- Recent sign-ins through the service that were not let in: 7 days and 20 rows at most. who is a hash of the
      -- service's address and the person's ID there, so one person trying again is one row; issuer is that
      -- address, and only the active service's rows are shown.
      CREATE TABLE IF NOT EXISTS people_oidc_turned_away (
        who TEXT PRIMARY KEY,
        issuer TEXT NOT NULL,
        name TEXT,
        reason TEXT NOT NULL CHECK (reason IN ('not_invited', 'not_in_group', 'no_groups', 'groups_unreadable', 'not_let_back')),
        rule_groups_json TEXT NOT NULL DEFAULT '[]',
        at TEXT NOT NULL
      );

      -- Existing names: the install owner's placeholder is the default (the person the install was adopted with,
      -- or before adoption its earliest person, while still called "Admin"). A person with no password of their
      -- own who signs in through a service was made by an invitation, whose name an admin typed ('invite').
      -- Everyone else is 'typed': the invitation record is gone, so a person who joined with a password and kept
      -- the invited name cannot be told from one who typed it, and keeping it is the safe side. Runs once, when
      -- the column is added.
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'people' AND column_name = 'name_source'
        ) THEN
          ALTER TABLE people ADD COLUMN name_source TEXT NOT NULL DEFAULT 'default'
            CHECK (name_source IN ('default', 'invite', 'typed', 'provider'));
          UPDATE people SET name_source = CASE
            WHEN name = 'Admin' AND subject_id = COALESCE(
              (SELECT adopted_subject_id FROM people_install_state WHERE singleton = 1),
              (SELECT subject_id FROM people ORDER BY created_at, person_id LIMIT 1)
            ) THEN 'default'
            WHEN verifier_json IS NULL AND EXISTS (SELECT 1 FROM people_oidc_identities i WHERE i.person_id = people.person_id)
              AND subject_id <> COALESCE(
                (SELECT adopted_subject_id FROM people_install_state WHERE singleton = 1),
                (SELECT subject_id FROM people ORDER BY created_at, person_id LIMIT 1)
              ) THEN 'invite'
            ELSE 'typed' END;
        END IF;
      END $$;

      CREATE TABLE IF NOT EXISTS web_push_subscriptions (
        id TEXT PRIMARY KEY,
        owner_subject_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT,
        last_success_at TEXT,
        last_failure_at TEXT,
        last_failure_reason TEXT,
        last_used_at TEXT,
        user_agent TEXT,
        platform TEXT,
        device_label TEXT,
        owner_session_hash TEXT,
        registration_revision TEXT NOT NULL DEFAULT '',
        web_origin TEXT
      );
    `);
    await ensurePostgresColumns(client, "web_push_subscriptions", [
      { definition: "TEXT", name: "owner_session_hash" },
      { definition: "TEXT NOT NULL DEFAULT ''", name: "registration_revision" },
      { definition: "TEXT", name: "web_origin" },
    ]);
    await client.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'web_push_subscriptions'::regclass AND conname = 'web_push_subscriptions_endpoint_key') THEN
          ALTER TABLE web_push_subscriptions DROP CONSTRAINT web_push_subscriptions_endpoint_key;
        END IF;
      END $$;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_web_push_subscriptions_owner_endpoint
        ON web_push_subscriptions(owner_subject_id, endpoint);
      CREATE INDEX IF NOT EXISTS idx_pg_web_push_subscriptions_owner_active
        ON web_push_subscriptions(owner_subject_id, revoked_at, updated_at);

      CREATE TABLE IF NOT EXISTS device_exporters (
        device_id TEXT PRIMARY KEY,
        owner_subject_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        agent_version TEXT,
        collector_protocol_version TEXT,
        last_heartbeat_at TEXT,
        last_error_json JSONB,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pg_device_exporters_owner_status
        ON device_exporters(owner_subject_id, status, created_at);

      CREATE TABLE IF NOT EXISTS device_ingest_credentials (
        credential_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL REFERENCES device_exporters(device_id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pg_device_ingest_credentials_device_status
        ON device_ingest_credentials(device_id, status);

      CREATE TABLE IF NOT EXISTS device_enrollment_codes (
        enrollment_code_id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        owner_subject_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        local_binding_id TEXT NOT NULL,
        display_name TEXT,
        device_id TEXT REFERENCES device_exporters(device_id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        revoked_at TEXT,
        collection_scope_json JSONB
      );
      CREATE INDEX IF NOT EXISTS idx_pg_device_enrollment_codes_owner_status
        ON device_enrollment_codes(owner_subject_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS device_source_instances (
        source_instance_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL REFERENCES device_exporters(device_id) ON DELETE CASCADE,
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT,
        local_binding_id TEXT NOT NULL,
        source_kind TEXT,
        display_name TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        last_error_json JSONB,
        last_heartbeat_at TEXT,
        last_heartbeat_status TEXT,
        records_pending INTEGER,
        outbox_diagnostics_json JSONB,
        manifest_generation BIGINT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT,
        UNIQUE(device_id, connector_id, local_binding_id),
        UNIQUE(device_id, source_instance_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_device_source_instances_device_status
        ON device_source_instances(device_id, status);

      CREATE TABLE IF NOT EXISTS device_ingest_batch_outcomes (
        device_id TEXT NOT NULL REFERENCES device_exporters(device_id) ON DELETE CASCADE,
        batch_id TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL DEFAULT '',
        connector_id TEXT NOT NULL DEFAULT '',
        batch_seq INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        http_status INTEGER,
        response_json JSONB,
        record_count INTEGER NOT NULL DEFAULT 0,
        durable_prefix_count INTEGER NOT NULL DEFAULT 0,
        manifest_fingerprint TEXT NOT NULL DEFAULT '',
        semantic_capability_identity TEXT NOT NULL DEFAULT '',
        record_positions_json TEXT,
        created_at TEXT NOT NULL,
        accepted_at TEXT,
        CHECK (status IN ('processing', 'accepted')),
        CHECK (durable_prefix_count >= 0 AND durable_prefix_count <= record_count),
        CHECK (status <> 'accepted' OR durable_prefix_count = record_count),
        PRIMARY KEY(device_id, batch_id, body_hash),
        UNIQUE(device_id, batch_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_device_ingest_batch_outcomes_source
        ON device_ingest_batch_outcomes(device_id, source_instance_id, created_at);

      CREATE TABLE IF NOT EXISTS source_webhook_events (
        source_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        received_at TEXT NOT NULL,
        PRIMARY KEY(source_id, event_id)
      );

      CREATE TABLE IF NOT EXISTS source_webhook_run_receipts (
        source_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        owner_subject_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action = 'schedule_run'),
        run_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        automation_mode TEXT,
        automation_summary TEXT,
        started_at TEXT NOT NULL,
        PRIMARY KEY(source_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_source_webhook_run_receipts_run
        ON source_webhook_run_receipts(run_id, connector_instance_id);

      CREATE TABLE IF NOT EXISTS connector_state (
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        state_json JSONB NOT NULL,
        updated_at TEXT NOT NULL,
        manifest_generation BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY(connector_instance_id, stream)
      );

      CREATE TABLE IF NOT EXISTS grant_connector_state (
        grant_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        state_json JSONB NOT NULL,
        updated_at TEXT NOT NULL,
        manifest_generation BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY(grant_id, connector_instance_id, stream)
      );

      CREATE TABLE IF NOT EXISTS connector_detail_gaps (
        gap_id TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        grant_id TEXT,
        source_json JSONB NOT NULL,
        stream TEXT NOT NULL,
        parent_stream TEXT,
        record_key TEXT,
        detail_locator_json JSONB,
        list_cursor_json JSONB,
        scope_json JSONB,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'recovered', 'terminal')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        next_attempt_after TEXT,
        last_error_json JSONB,
        discovered_run_id TEXT,
        last_run_id TEXT,
        recovered_run_id TEXT,
        lease_run_id TEXT,
        lease_id TEXT,
        lease_attempted INTEGER NOT NULL DEFAULT 0,
        lease_expires_at TEXT,
        retryable INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- NOTE: the UNIQUE identity index is created by
      -- migratePostgresConnectorDetailGapInstanceColumns (always runs on init),
      -- which reconciles pre-existing locator-drift duplicates BEFORE building
      -- the index. Creating it here would run before that dedupe and could break
      -- on legacy duplicate rows.
      CREATE INDEX IF NOT EXISTS idx_pg_connector_detail_gaps_pending
        ON connector_detail_gaps(connector_id, grant_id, status, stream, next_attempt_after);

      -- Provider coverage-horizon/provenance disclosure — see the matching
      -- SQLite DDL comment in server/db.ts (connector_coverage_horizons) for
      -- the full rationale. Append-only, reversible-by-supersession; a
      -- horizon never rewrites/deletes retained records and never by itself
      -- marks a connection unhealthy.
      CREATE TABLE IF NOT EXISTS connector_coverage_horizons (
        horizon_id TEXT PRIMARY KEY,
        connector_instance_id TEXT NOT NULL REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        stream TEXT NOT NULL DEFAULT '*',
        earliest_available TEXT,
        confirmed_at TEXT NOT NULL,
        basis TEXT NOT NULL CHECK (basis IN ('provider_stated', 'provider_confirmed', 'inferred_from_stable_boundary')),
        reason TEXT NOT NULL CHECK (reason IN ('provider_retention_policy', 'provider_deleted_history', 'provider_never_had_data', 'consent_window')),
        confirmed_by TEXT NOT NULL,
        note TEXT,
        superseded_at TEXT,
        superseded_by_horizon_id TEXT,
        created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      );

      -- At most one CURRENT (non-superseded) horizon per (connection, stream).
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_connector_coverage_horizons_current
        ON connector_coverage_horizons(connector_instance_id, stream)
        WHERE superseded_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_pg_connector_coverage_horizons_instance
        ON connector_coverage_horizons(connector_instance_id);

      -- Collection Profile v0.2.0 diagnostic record per completed run. See the
      -- matching SQLite DDL comment in server/db.ts (connector_observation_runs).
      -- The store keeps 8 rows per connector_id and prunes in its write transaction.
      CREATE TABLE IF NOT EXISTS connector_observation_runs (
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL,
        recorded_seq BIGINT NOT NULL,
        record_version INTEGER NOT NULL CHECK (record_version = 1),
        recorded_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (connector_id, connector_instance_id, run_id)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_connector_observation_runs_seq
        ON connector_observation_runs(connector_id, recorded_seq);

      -- Cross-invocation STREAM_EVIDENCE duplicate registry — see the
      -- matching SQLite DDL comment in server/db.ts
      -- (stream_evidence_run_registry) for the full rationale. Primary key
      -- is EXACTLY (run_id, stream), matching spec-collection-profile.md
      -- rule 5's scope; connector_instance_id is informational only. No
      -- TTL/reap.
      CREATE TABLE IF NOT EXISTS stream_evidence_run_registry (
        run_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        payload_json TEXT,
        replay_identity_json TEXT,
        payload_digest TEXT,
        event_id TEXT,
        created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        PRIMARY KEY (run_id, stream)
      );

      CREATE INDEX IF NOT EXISTS idx_pg_stream_evidence_run_registry_instance
        ON stream_evidence_run_registry(connector_instance_id);

      -- See the SQLite DDL comment in server/db.ts (connector_checkpoint_withholds).
      CREATE TABLE IF NOT EXISTS connector_checkpoint_withholds (
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        state_stream TEXT NOT NULL,
        reason_key TEXT NOT NULL,
        consecutive_runs INTEGER NOT NULL CHECK(consecutive_runs >= 1),
        last_run_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (connector_id, connector_instance_id, grant_id, state_stream)
      );

      -- See the SQLite DDL comment in server/db.ts (connector_requested_deletions).
      CREATE TABLE IF NOT EXISTS connector_requested_deletions (
        connector_instance_id TEXT NOT NULL,
        stream                TEXT NOT NULL,
        record_key            TEXT NOT NULL,
        state                 TEXT NOT NULL CHECK(state IN ('waiting', 'held', 'approved', 'kept')),
        asked_run_id          TEXT,
        asked_run_sequence    BIGINT,
        emitted_at            TEXT NOT NULL,
        asked_at              TEXT NOT NULL,
        decided_at            TEXT,
        PRIMARY KEY (connector_instance_id, stream, record_key)
      );

      CREATE INDEX IF NOT EXISTS idx_pg_connector_requested_deletions_approved
        ON connector_requested_deletions(connector_instance_id, stream, record_key) WHERE state = 'approved';

      CREATE TABLE IF NOT EXISTS connector_attention_records (
        attention_id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        run_id TEXT,
        reason_code TEXT NOT NULL,
        lifecycle TEXT NOT NULL CHECK (lifecycle IN ('open', 'acknowledged', 'in_progress', 'resolved', 'expired', 'cancelled', 'superseded')),
        sensitivity TEXT NOT NULL CHECK (sensitivity IN ('none', 'non_secret', 'secret')),
        expires_at TEXT,
        record_json JSONB NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pg_connector_attention_open
        ON connector_attention_records(connector_id, connector_instance_id, lifecycle, updated_at);
      CREATE INDEX IF NOT EXISTS idx_pg_connector_attention_dedupe
        ON connector_attention_records(connector_id, connector_instance_id, dedupe_key, lifecycle);

      CREATE TABLE IF NOT EXISTS connector_schedules (
        connector_instance_id TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL,
        jitter_seconds INTEGER NOT NULL DEFAULT 0,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        generation TEXT NOT NULL DEFAULT '',
        owner_assisted BOOLEAN NOT NULL DEFAULT FALSE
      );
    `);
    await ensurePostgresColumns(client, "connector_schedules", [
      { definition: "BOOLEAN NOT NULL DEFAULT FALSE", name: "owner_assisted" },
      { definition: "TEXT NOT NULL DEFAULT ''", name: "generation" },
    ]);
    await client.query(`
      -- The deployment's durable controller identity; see the matching
      -- comment in server/db.ts for why it is a table and not an env var.
      -- Exactly one row (id = 'singleton'), written on the first boot that
      -- finds it empty and read unchanged by every boot after that.
      CREATE TABLE IF NOT EXISTS controller_identity (
        id TEXT PRIMARY KEY,
        controller_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS controller_active_runs (
        connector_instance_id TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        trace_id TEXT NOT NULL,
        scenario_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        run_generation INTEGER NOT NULL DEFAULT 1
      );

      -- run_generation is the per-connection fencing token (Kleppmann): it
      -- increments each time a run is admitted so a reclaimed zombie run from
      -- an earlier generation cannot commit once a newer run is active. Added
      -- via ADD COLUMN IF NOT EXISTS so pre-fencing tables backfill to 1.
    `);
    await ensurePostgresColumns(client, "controller_active_runs", [
      { definition: "INTEGER NOT NULL DEFAULT 1", name: "run_generation" },
    ]);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_controller_active_runs_run_id
        ON controller_active_runs(run_id);

      CREATE TABLE IF NOT EXISTS browser_surfaces (
        surface_id TEXT PRIMARY KEY,
        backend TEXT NOT NULL CHECK (backend IN ('neko')),
        profile_key TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        surface_subject_id TEXT,
        account_key TEXT,
        surface_mode TEXT CHECK (surface_mode IS NULL OR surface_mode IN ('static', 'dynamic')),
        surface_source TEXT,
        cdp_url TEXT NOT NULL,
        stream_base_url TEXT NOT NULL,
        stream_origin TEXT,
        window_settle_endpoint TEXT,
        health TEXT NOT NULL CHECK (health IN ('starting', 'ready', 'unhealthy', 'stopping')),
        container_id TEXT,
        container_name TEXT,
        profile_dir TEXT,
        profile_volume TEXT,
        browser_generation_hash TEXT,
        active_lease_id TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pg_browser_surfaces_profile_health
        ON browser_surfaces(backend, profile_key, health, last_used_at);

      CREATE INDEX IF NOT EXISTS idx_pg_browser_surfaces_active_lease
        ON browser_surfaces(active_lease_id)
        WHERE active_lease_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS presentation_screen_states (
        browser_session_id TEXT PRIMARY KEY,
        surface_id TEXT NOT NULL,
        lease_id TEXT,
        baseline_json JSONB NOT NULL,
        captured_at TEXT NOT NULL,
        resolved_at TEXT,
        resolution TEXT CHECK (resolution IS NULL OR resolution IN ('restored', 'recycled'))
      );

      CREATE INDEX IF NOT EXISTS idx_pg_presentation_screen_states_unrestored
        ON presentation_screen_states(captured_at)
        WHERE resolution IS NULL;

      CREATE TABLE IF NOT EXISTS browser_surface_leases (
        lease_id TEXT PRIMARY KEY,
        surface_id TEXT REFERENCES browser_surfaces(surface_id),
        connector_id TEXT NOT NULL,
        profile_key TEXT NOT NULL,
        surface_subject_id TEXT,
        account_key TEXT,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'waiting_for_browser_surface',
          'starting_surface',
          'leased',
          'released',
          'expired',
          'deferred',
          'cancelled',
          'surface_failed'
        )),
        priority_class TEXT NOT NULL CHECK (priority_class IN ('interactive', 'background')),
        requested_at TEXT NOT NULL,
        leased_at TEXT,
        released_at TEXT,
        expires_at TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        wait_reason TEXT CHECK (wait_reason IS NULL OR wait_reason IN (
          'capacity_full',
          'surface_starting',
          'surface_unhealthy',
          'surface_start_failed',
          'surface_readiness_timeout',
          'incompatible_static_profile',
          'launch_precondition_failed',
          'lease_wait_timeout',
          'retained_capacity_reserved'
        )),
        schedule_generation TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_browser_surface_leases_one_non_terminal_run
        ON browser_surface_leases(run_id)
        WHERE status NOT IN ('released', 'expired', 'deferred', 'cancelled', 'surface_failed');

      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_browser_surface_leases_one_active_surface
        ON browser_surface_leases(surface_id)
        WHERE surface_id IS NOT NULL AND status = 'leased';

      CREATE INDEX IF NOT EXISTS idx_pg_browser_surface_leases_non_terminal
        ON browser_surface_leases(status, priority_class, requested_at);

      CREATE TABLE IF NOT EXISTS browser_surface_replacement_receipts (
        event_seq BIGSERIAL PRIMARY KEY,
        replacement_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        scope TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        connector_id TEXT,
        profile_key TEXT NOT NULL,
        surface_subject_id TEXT,
        run_id TEXT,
        lease_id TEXT,
        surface_id TEXT,
        previous_generation_hash TEXT,
        next_generation_hash TEXT,
        cause TEXT NOT NULL CHECK (cause IN (
          'capacity_pressure',
          'idle_ttl',
          'operator_requested',
          'restart_reconcile',
          'readiness_invalidated',
          'allocator_internal_ensure_surface',
          'same_container_browser_generation_change',
          'external_or_host_loss'
        )),
        phase TEXT NOT NULL CHECK (phase IN ('started', 'completed', 'terminal')),
        terminal_outcome TEXT CHECK (terminal_outcome IS NULL OR terminal_outcome IN ('failed', 'abandoned')),
        observed_at TEXT NOT NULL,
        UNIQUE (idempotency_key, phase),
        UNIQUE (replacement_id, phase),
        CHECK ((phase = 'terminal') = (terminal_outcome IS NOT NULL)),
        CHECK (phase != 'completed' OR next_generation_hash IS NOT NULL)
      );

      CREATE INDEX IF NOT EXISTS idx_pg_browser_surface_replacement_scope_order
        ON browser_surface_replacement_receipts(connection_id, surface_subject_id, event_seq, idempotency_key);

      CREATE INDEX IF NOT EXISTS idx_pg_browser_surface_replacement_surface_order
        ON browser_surface_replacement_receipts(surface_id, event_seq, idempotency_key);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_browser_surface_replacement_one_resolution
        ON browser_surface_replacement_receipts(replacement_id)
        WHERE phase IN ('completed', 'terminal');

      CREATE TABLE IF NOT EXISTS browser_surface_replacement_selection_overrides (
        replacement_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        connector_id TEXT,
        profile_key TEXT NOT NULL,
        surface_subject_id TEXT,
        surface_id TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        prior_failed_replacement_id TEXT NOT NULL,
        replacement_batch_id TEXT,
        applied_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `);
    await ensurePostgresColumns(client, "browser_surface_replacement_selection_overrides", [
      { definition: "TEXT", name: "replacement_batch_id" },
    ]);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_browser_surface_replacement_selection_override_batch
        ON browser_surface_replacement_selection_overrides(replacement_batch_id);
      CREATE TABLE IF NOT EXISTS browser_surface_replacement_selection_override_batches (
        replacement_batch_id TEXT PRIMARY KEY,
        episode_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        connector_id TEXT,
        profile_key TEXT NOT NULL,
        surface_subject_id TEXT,
        prior_failed_replacement_id TEXT NOT NULL,
        reviewed_artifact_sha256 TEXT NOT NULL,
        first_event_seq BIGINT NOT NULL,
        last_event_seq BIGINT NOT NULL,
        first_observed_at TEXT NOT NULL,
        last_observed_at TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `);
    await ensurePostgresColumns(client, "browser_surface_replacement_selection_override_batches", [
      { definition: "TEXT NOT NULL DEFAULT ''", name: "reviewed_artifact_sha256" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS browser_surface_replacement_selection_override_audit_outbox (
        audit_outbox_id TEXT PRIMARY KEY,
        replacement_batch_id TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('apply', 'revoke')),
        reviewed_artifact_sha256 TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        UNIQUE(replacement_batch_id, operation)
      );
    `);
    await ensurePostgresColumns(client, "browser_surfaces", [
      { definition: "TEXT", name: "surface_subject_id" },
      {
        definition: "TEXT CHECK (surface_mode IS NULL OR surface_mode IN ('static', 'dynamic'))",
        name: "surface_mode",
      },
      { definition: "TEXT", name: "surface_source" },
      { definition: "TEXT", name: "stream_origin" },
      { definition: "TEXT", name: "window_settle_endpoint" },
      { definition: "TEXT", name: "container_name" },
      { definition: "TEXT", name: "profile_dir" },
      { definition: "TEXT", name: "profile_volume" },
      { definition: "TEXT", name: "browser_generation_hash" },
      { definition: "TEXT", name: "allocator_metadata_json" },
      { definition: "INTEGER CHECK (retained IS NULL OR retained IN (0, 1))", name: "retained" },
    ]);
    await client.query(`
      -- Kind-neutral, run-grain durable projection. Historically
      -- scheduler-only (scheduler_run_history); generalized so the
      -- general run executor writes one row per run
      -- (scheduled/manual/browser/cancelled) -- see
      -- openspec/changes/generalize-run-history-write-authority.
      -- completed_at is nullable to hold the row created at
      -- run.started (status 'running') before the terminal write
      -- finalizes it; existing scheduler-era readers filter
      -- status <> 'running' so their visible output is unchanged.
      CREATE TABLE IF NOT EXISTS run_history (
        id BIGSERIAL PRIMARY KEY,
        run_id TEXT,
        connector_instance_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        trigger_kind TEXT,
        source_json JSONB NOT NULL,
        status TEXT NOT NULL,
        records_emitted INTEGER NOT NULL DEFAULT 0,
        reported_records_emitted INTEGER,
        checkpoint_summary_json JSONB,
        known_gaps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        connector_error_json JSONB,
        trace_id TEXT,
        failure_reason TEXT,
        terminal_reason TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        error TEXT,
        attempt INTEGER NOT NULL DEFAULT 1,
        facts_json JSONB,
        -- Provenance flag: true only for rows the SCHEDULER's own write
        -- path has touched (server/stores/scheduler-store.ts
        -- appendRunHistory). The run.started/terminal spine-event hook
        -- (server/stores/run-history-writer.ts) sets this false. Scheduler
        -- cadence/backoff readers filter on this column — see
        -- terminal-read-architecture-fable-0730.md R7.5.
        scheduler_managed BOOLEAN NOT NULL DEFAULT false,
        -- Run provenance: the actor_type of the run's terminal spine event, or
        -- 'runtime' for a scheduler append. NULL = not known (still running,
        -- predates the column and not yet backfilled, or spine events but no
        -- terminal one). See the SQLite twin in db.ts.
        actor_type TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_pg_run_history_connector_completed
        ON run_history(connector_id, completed_at, id);

      -- The connection-leading run_history indexes read by
      -- newestRunHistoryPerConnectionSql and listScheduledFailureStreaks are
      -- NOT built here: a plain CREATE INDEX blocks run_history writes for the
      -- whole build on a large table. runPostgresRunHistoryIndexMaintenance
      -- builds them CONCURRENTLY after the listeners bind. Until they are
      -- valid the same statements return the same rows, only slower.

      -- run_id alone is NOT globally unique: two different connections
      -- can independently mint the same run_id (Date.now()-based
      -- generators with no connection-scoped entropy — confirmed live).
      -- (run_id, connector_instance_id) is the real identity. See
      -- openspec/changes/run-history-backfill-list-cutover.
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_pg_run_history_run_id_instance
        ON run_history(run_id, connector_instance_id) WHERE run_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS scheduler_last_run_times (
        connector_instance_id TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        last_run_time_ms BIGINT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS records (
        id BIGSERIAL PRIMARY KEY,
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        record_key TEXT NOT NULL,
        record_json JSONB NOT NULL,
        emitted_at TEXT NOT NULL,
        first_copied_at TEXT,
        -- Record SEMANTIC time (manifest consent_time_field/cursor_field from
        -- record_json, coerced/epoch-aware, fallback emitted_at). Drives the
        -- Explore merged-timeline SORT; pagination/membership stays anchored on
        -- the monotonic id. Never null; defaults to '' at create, set at ingest.
        -- See docs/research/explore-semantic-time-sort-design-2026-06-20.md.
        semantic_time TEXT NOT NULL DEFAULT '',
        version BIGINT NOT NULL DEFAULT 1,
        deleted BOOLEAN NOT NULL DEFAULT FALSE,
        deleted_at TEXT,
        cursor_value TEXT,
        primary_key_text TEXT NOT NULL,
        erased_kept_fields TEXT,
        UNIQUE(connector_instance_id, stream, record_key)
      );
      CREATE TABLE IF NOT EXISTS record_changes (
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        record_key TEXT NOT NULL,
        version BIGINT NOT NULL,
        record_json JSONB,
        emitted_at TEXT NOT NULL,
        deleted BOOLEAN NOT NULL DEFAULT FALSE,
        deleted_at TEXT,
        erased_kept_fields TEXT,
        PRIMARY KEY(connector_instance_id, stream, version)
      );
      CREATE TABLE IF NOT EXISTS version_counter (
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        max_version BIGINT NOT NULL DEFAULT 0,
        changes_floor BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY(connector_instance_id, stream)
      );

      -- One high per UTC day, only for kinds a sync asked to shrink. Even a
      -- server predating this table removes the samples when it clears the kind.
      CREATE TABLE IF NOT EXISTS connector_deletion_peaks (
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        day TEXT NOT NULL,
        peak BIGINT NOT NULL,
        PRIMARY KEY (connector_instance_id, stream, day),
        FOREIGN KEY (connector_instance_id, stream) REFERENCES version_counter(connector_instance_id, stream) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS blobs (
        blob_id TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        record_key TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes BIGINT NOT NULL,
        sha256 TEXT NOT NULL,
        data BYTEA
      );

      -- A published file owns its pieces through one small row. Publishing never rewrites the bytes.
      CREATE TABLE IF NOT EXISTS blob_uploads (
        upload_id TEXT PRIMARY KEY NOT NULL,
        blob_id TEXT UNIQUE REFERENCES blobs(blob_id) ON DELETE SET NULL,
        writer_until BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blob_pieces (
        upload_id TEXT NOT NULL REFERENCES blob_uploads(upload_id),
        position INTEGER NOT NULL,
        data BYTEA NOT NULL,
        PRIMARY KEY (upload_id, position)
      );
      CREATE INDEX IF NOT EXISTS pending_blob_uploads ON blob_uploads(writer_until, upload_id) WHERE blob_id IS NULL;

      -- blob_bindings.json_path: either an RFC 6901 JSON Pointer naming the
      -- record_json leaf the blob replaces (e.g. '/output_preview') or the
      -- reserved pseudo-path '@record' for record-level bindings that
      -- aren't tied to a specific field. See
      -- docs/reference/binary-content-invariant-design-brief.md §4.6.
      CREATE TABLE IF NOT EXISTS blob_bindings (
        blob_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        record_key TEXT NOT NULL,
        json_path TEXT NOT NULL DEFAULT '@record',
        PRIMARY KEY(blob_id, connector_instance_id, stream, record_key, json_path),
        FOREIGN KEY(blob_id) REFERENCES blobs(blob_id) ON DELETE CASCADE,
        CONSTRAINT blob_bindings_json_path_shape
          CHECK (json_path = '@record' OR json_path LIKE '/%')
      );
      -- sha256 uniqueness is implied by the blob_id = 'blob_sha256_<hex>'
      -- naming + PRIMARY KEY on blob_id. Making it explicit at the
      -- schema layer protects against future drift.
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_blobs_sha256
        ON blobs(sha256);

      CREATE TABLE IF NOT EXISTS rs_opaque_cursors (
        token_digest TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('page', 'changes_page', 'changes_since')),
        scope_digest TEXT NOT NULL,
        context_digest TEXT NOT NULL,
        internal_cursor TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        connector_instance_ids TEXT,
        stream TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_rs_opaque_cursors_expiry ON rs_opaque_cursors(expires_at);
      CREATE INDEX IF NOT EXISTS idx_rs_opaque_cursors_scope ON rs_opaque_cursors(scope_digest, kind, created_at);

      CREATE TABLE IF NOT EXISTS spine_events (
        event_id TEXT PRIMARY KEY,
        event_seq BIGSERIAL UNIQUE,
        event_type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        scenario_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        subject_type TEXT,
        subject_id TEXT,
        object_type TEXT NOT NULL,
        object_id TEXT NOT NULL,
        status TEXT NOT NULL,
        request_id TEXT,
        grant_id TEXT,
        run_id TEXT,
        source_kind TEXT,
        source_id TEXT,
        client_id TEXT,
        stream_id TEXT,
        token_id TEXT,
        interaction_id TEXT,
        data_json JSONB NOT NULL,
        version TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_trace
        ON spine_events(trace_id, occurred_at, recorded_at);
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_trace_recent
        ON spine_events(occurred_at DESC, event_seq DESC, trace_id)
        WHERE trace_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_run
        ON spine_events(run_id, occurred_at, recorded_at);
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_run_recent
        ON spine_events(occurred_at DESC, event_seq DESC, run_id)
        WHERE run_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_source_run_summary
        ON spine_events(source_kind, source_id, run_id, occurred_at DESC)
        WHERE run_id IS NOT NULL;
      -- The end of a run, by run_id: all five terminal types. A run has a
      -- handful of these events at most, so a read of some of the types
      -- checks them on the rows it finds.
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_run_actor_terminal
        ON spine_events(run_id, event_seq DESC)
        WHERE run_id IS NOT NULL
          AND event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled', 'run.abandoned');
      -- Boot-epoch reconciliation idempotency: at most one run.abandoned
      -- per orphan run.started.event_id. The constraint name
      -- spine_run_abandoned_cause_unique is referenced by the runtime
      -- error handler (catch by name, not by SQLSTATE 23505 blanket).
      -- See docs/run-reconciliation-design-brief.md section 3.5.
      CREATE UNIQUE INDEX IF NOT EXISTS spine_run_abandoned_cause_unique
        ON spine_events ((data_json->>'caused_by_event_id'))
        WHERE event_type = 'run.abandoned';
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_grant
        ON spine_events(grant_id, occurred_at, recorded_at);
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_grant_recent
        ON spine_events(occurred_at DESC, event_seq DESC, grant_id)
        WHERE grant_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS lexical_search_index (
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        record_key TEXT NOT NULL,
        field TEXT NOT NULL,
        value TEXT NOT NULL,
        document TSVECTOR,
        PRIMARY KEY(connector_instance_id, stream, record_key, field)
      );
      -- The server writes the words (search-words.ts). On a table made before that, the column was
      -- generated: dropping the expression changes the catalog only (no rewrite, values and indexes stay).
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_attribute
           WHERE attrelid = 'lexical_search_index'::regclass AND attname = 'document' AND attgenerated <> ''
        ) THEN
          ALTER TABLE lexical_search_index ALTER COLUMN document DROP EXPRESSION;
        END IF;
      END $$;

      CREATE TABLE IF NOT EXISTS lexical_search_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        query_digest TEXT NOT NULL,
        plan_hash TEXT NOT NULL,
        results_json JSONB NOT NULL,
        created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      );

      CREATE TABLE IF NOT EXISTS lexical_search_meta (
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        fields_fingerprint TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        indexed_through_version BIGINT,
        PRIMARY KEY(connector_instance_id, stream)
      );
    `);
    await ensurePostgresColumns(client, "lexical_search_meta", [
      { definition: "BIGINT", name: "indexed_through_version" },
    ]);
    await client.query(`
      ${POSTGRES_SEMANTIC_FRESH_TABLE_SQL}
    `);
    await ensurePostgresColumns(client, "semantic_search_blob", [
      { definition: "TEXT", name: "input_identity" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS semantic_search_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        query_digest TEXT NOT NULL,
        plan_hash TEXT NOT NULL,
        results_json JSONB NOT NULL,
        created_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      );

      DO $$
      DECLARE snapshot_table TEXT;
      BEGIN
        FOREACH snapshot_table IN ARRAY ARRAY['lexical_search_snapshots', 'semantic_search_snapshots'] LOOP
          IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
                     AND table_name = snapshot_table AND column_name = 'query') THEN
            EXECUTE format('DELETE FROM %I', snapshot_table);
            EXECUTE format('ALTER TABLE %I RENAME COLUMN query TO query_digest', snapshot_table);
          END IF;
        END LOOP;
      END $$;

      CREATE TABLE IF NOT EXISTS semantic_search_meta (
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        fields_fingerprint TEXT NOT NULL,
        model_id TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        distance_metric TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(connector_instance_id, stream)
      );
    `);
    await ensurePostgresColumns(client, "semantic_search_meta", [
      { definition: "BIGINT", name: "verified_through_version" },
      { definition: "BIGINT", name: "verified_dirty_revision" },
      // The entries of every record up to this version are right for
      // indexed_identity (fields, model, storage). NULL: read all records again.
      { definition: "BIGINT", name: "indexed_through_version" },
      { definition: "TEXT", name: "indexed_identity" },
      // The full check (its queue revision) that the last full pass answered.
      { definition: "BIGINT", name: "full_check_revision" },
    ]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS semantic_search_backfill_progress (
        connector_id TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        fields_fingerprint TEXT NOT NULL,
        model_id TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        distance_metric TEXT NOT NULL,
        cursor_key TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(connector_instance_id, stream)
      );
    `);
    // How far the pass is: records up to this version are done, and then
    // cursor_key says how far the removal of leftover entries is.
    await ensurePostgresColumns(client, "semantic_search_backfill_progress", [
      { definition: "BIGINT", name: "indexed_through_version" },
      { definition: "TEXT", name: "indexed_identity" },
      { definition: "BIGINT", name: "full_check_revision" },
    ]);
    // Known canonical scope keys invalidate just their stream. Unknown or
    // malformed spellings invalidate the whole instance, as full proof does.
    // Catalog-first: a current function issues no CREATE FUNCTION at startup.
    const semanticProofScopeBody = `
      DECLARE
        key_parts jsonb;
        stream_name text;
        field_name text;
      BEGIN
        key_parts := raw_key::jsonb;
        IF jsonb_typeof(key_parts) <> 'array' THEN RETURN NULL; END IF;
        IF jsonb_array_length(key_parts) <> 2 OR jsonb_typeof(key_parts->0) <> 'string'
           OR jsonb_typeof(key_parts->1) <> 'string' THEN RETURN NULL; END IF;
        stream_name := key_parts->>0;
        field_name := key_parts->>1;
        IF stream_name = '' OR field_name = '' OR raw_key COLLATE "C" <>
           ('[' || to_json(stream_name)::text || ',' || to_json(field_name)::text || ']') COLLATE "C" THEN
          RETURN NULL;
        END IF;
        RETURN stream_name;
      EXCEPTION WHEN invalid_text_representation OR untranslatable_character THEN
        RETURN NULL;
      END;
      `;
    await ensurePostgresFunction(client, {
      argNames: ["raw_key"],
      body: semanticProofScopeBody,
      createSql: `CREATE OR REPLACE FUNCTION pdpp_semantic_proof_scope_stream(raw_key text) RETURNS text AS $$${semanticProofScopeBody}$$ LANGUAGE plpgsql IMMUTABLE STRICT`,
      identityArgs: "text",
      language: "plpgsql",
      name: "pdpp_semantic_proof_scope_stream",
      returnType: "text",
      strict: true,
      volatility: "i",
    });
    await client.query(`
      -- An older server puts its own version of this function back, and that one
      -- leaves the positions when something else changes entries. So after a way
      -- back to such a server and forward again no position is trusted.
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('pdpp_invalidate_semantic_proof()')
                     AND prosrc NOT LIKE '%indexed_through_version%') THEN
          UPDATE semantic_search_meta SET indexed_through_version = NULL, indexed_identity = NULL
           WHERE indexed_through_version IS NOT NULL;
          UPDATE semantic_search_backfill_progress SET indexed_through_version = NULL
           WHERE indexed_through_version IS NOT NULL;
        END IF;
      END $$;
    `);
    // Entries changed by anything but the server's own index writers: saved
    // positions no longer hold, so the next pass reads all records again.
    // The server's writers say so with pdpp.semantic_index_writer.
    const invalidateSemanticProofBody = `
      DECLARE
        changed RECORD;
      BEGIN
        IF current_setting('pdpp.semantic_index_writer', true) = 'on' THEN
          RETURN NULL;
        END IF;
        IF TG_OP = 'TRUNCATE' THEN
          UPDATE semantic_search_meta
             SET verified_through_version = NULL, verified_dirty_revision = NULL,
                 indexed_through_version = NULL, indexed_identity = NULL;
          UPDATE semantic_search_backfill_progress SET indexed_through_version = NULL;
          RETURN NULL;
        END IF;
        FOR changed IN EXECUTE
          'SELECT DISTINCT connector_instance_id, pdpp_semantic_proof_scope_stream(scope_key) AS stream FROM ' ||
          CASE TG_OP
            WHEN 'INSERT' THEN 'semantic_new_rows'
            WHEN 'DELETE' THEN 'semantic_old_rows'
            ELSE '(SELECT connector_instance_id, scope_key FROM semantic_new_rows
                   UNION SELECT connector_instance_id, scope_key FROM semantic_old_rows) both_rows'
          END
        LOOP
          UPDATE semantic_search_meta m
             SET verified_through_version = NULL, verified_dirty_revision = NULL,
                 indexed_through_version = NULL, indexed_identity = NULL
           WHERE m.connector_instance_id = changed.connector_instance_id
             AND (changed.stream IS NULL OR m.stream = changed.stream);
          UPDATE semantic_search_backfill_progress p SET indexed_through_version = NULL
           WHERE p.connector_instance_id = changed.connector_instance_id
             AND (changed.stream IS NULL OR p.stream = changed.stream);
        END LOOP;
        RETURN NULL;
      END;
      `;
    await ensurePostgresFunction(client, {
      argNames: null,
      body: invalidateSemanticProofBody,
      createSql: `CREATE OR REPLACE FUNCTION pdpp_invalidate_semantic_proof() RETURNS trigger AS $$${invalidateSemanticProofBody}$$ LANGUAGE plpgsql`,
      identityArgs: "",
      language: "plpgsql",
      name: "pdpp_invalidate_semantic_proof",
      returnType: "trigger",
      strict: false,
      volatility: "v",
    });
    // The four semantic_proof_after_* triggers on semantic_search_blob are
    // installed by ensurePostgresSemanticProofTriggers after this batch:
    // dropping and re-creating them here took a SHARE ROW EXCLUSIVE lock
    // four times on every restart, stalling writes for no change.
    await client.query(`

      -- One durable optional-maintenance job for the global and hot-source
      -- HNSW catalog indexes. The row is scheduling/diagnostic state only;
      -- vector reads remain correct while the state is pending or failed.
      CREATE TABLE IF NOT EXISTS semantic_hnsw_index_build (
        build_key TEXT PRIMARY KEY CHECK (build_key = 'semantic_hnsw'),
        state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'ready', 'unavailable', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        started_at TEXT,
        completed_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT INTO semantic_hnsw_index_build(build_key, state, updated_at)
      VALUES ('semantic_hnsw', 'pending', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
      ON CONFLICT (build_key) DO NOTHING;

      -- Retained-size read model (reference-only, owner-facing).
      -- See openspec/changes/add-retained-size-read-model/ for spec delta.
      -- Mirrors the SQLite schema in db.js; same column meaning so the
      -- backend-agnostic projection module can issue the same statements.
      CREATE TABLE IF NOT EXISTS retained_size_global (
        projection_key            TEXT PRIMARY KEY,
        current_record_json_bytes BIGINT NOT NULL DEFAULT 0,
        record_history_json_bytes BIGINT NOT NULL DEFAULT 0,
        blob_bytes                BIGINT NOT NULL DEFAULT 0,
        record_rejection_payload_bytes BIGINT NOT NULL DEFAULT 0,
        record_count              BIGINT NOT NULL DEFAULT 0,
        record_history_count      BIGINT NOT NULL DEFAULT 0,
        blob_count                BIGINT NOT NULL DEFAULT 0,
        record_rejection_count    BIGINT NOT NULL DEFAULT 0,
        dirty                     INTEGER NOT NULL DEFAULT 1,
        computed_at               TEXT,
        metadata_json             JSONB
      );

      CREATE TABLE IF NOT EXISTS retained_size_connection (
        connector_instance_id     TEXT PRIMARY KEY,
        connector_id              TEXT NOT NULL,
        current_record_json_bytes BIGINT NOT NULL DEFAULT 0,
        record_history_json_bytes BIGINT NOT NULL DEFAULT 0,
        blob_bytes                BIGINT NOT NULL DEFAULT 0,
        record_rejection_payload_bytes BIGINT NOT NULL DEFAULT 0,
        record_count              BIGINT NOT NULL DEFAULT 0,
        record_history_count      BIGINT NOT NULL DEFAULT 0,
        blob_count                BIGINT NOT NULL DEFAULT 0,
        record_rejection_count    BIGINT NOT NULL DEFAULT 0,
        dirty                     INTEGER NOT NULL DEFAULT 1,
        computed_at               TEXT,
        measured_at               TEXT,
        measured_bytes            BIGINT,
        measured_generation       BIGINT NOT NULL DEFAULT 0,
        blob_owned_bytes          BIGINT NOT NULL DEFAULT 0,
        generation                BIGINT NOT NULL DEFAULT 0,
        initialised               INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_pg_retained_size_connection_connector
        ON retained_size_connection(connector_id);

      CREATE TABLE IF NOT EXISTS retained_size_stream (
        connector_instance_id     TEXT NOT NULL,
        connector_id              TEXT NOT NULL,
        stream                    TEXT NOT NULL,
        current_record_json_bytes BIGINT NOT NULL DEFAULT 0,
        record_history_json_bytes BIGINT NOT NULL DEFAULT 0,
        blob_bytes                BIGINT NOT NULL DEFAULT 0,
        record_rejection_payload_bytes BIGINT NOT NULL DEFAULT 0,
        record_count              BIGINT NOT NULL DEFAULT 0,
        record_history_count      BIGINT NOT NULL DEFAULT 0,
        blob_count                BIGINT NOT NULL DEFAULT 0,
        record_rejection_count    BIGINT NOT NULL DEFAULT 0,
        dirty                     INTEGER NOT NULL DEFAULT 1,
        computed_at               TEXT,
        earliest_ingested_at      TEXT,
        latest_ingested_at        TEXT,
        earliest_record_time      TEXT,
        latest_record_time        TEXT,
        consent_time_field        TEXT,
        bounds_dirty              INTEGER NOT NULL DEFAULT 1,
        generation                BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY(connector_instance_id, stream)
      );

      CREATE TABLE IF NOT EXISTS retained_size_record_family (
        connector_instance_id     TEXT NOT NULL,
        connector_id              TEXT NOT NULL,
        stream                    TEXT NOT NULL,
        record_family             TEXT NOT NULL,
        current_record_json_bytes BIGINT NOT NULL DEFAULT 0,
        record_history_json_bytes BIGINT NOT NULL DEFAULT 0,
        blob_bytes                BIGINT NOT NULL DEFAULT 0,
        record_rejection_payload_bytes BIGINT NOT NULL DEFAULT 0,
        record_count              BIGINT NOT NULL DEFAULT 0,
        record_history_count      BIGINT NOT NULL DEFAULT 0,
        blob_count                BIGINT NOT NULL DEFAULT 0,
        record_rejection_count    BIGINT NOT NULL DEFAULT 0,
        dirty                     INTEGER NOT NULL DEFAULT 1,
        computed_at               TEXT,
        PRIMARY KEY(connector_instance_id, stream, record_family)
      );

      -- One row. A full rebuild replaces every row it measures, so the row generations restart; this counter does
      -- not. A refresh pass reads it before it reads anything and publishes only if it is unchanged.
      CREATE TABLE IF NOT EXISTS retained_size_epoch (
        id    INTEGER PRIMARY KEY CHECK (id = 1),
        epoch BIGINT NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS retained_size_top_rows (
        scope                     TEXT NOT NULL,
        measure                   TEXT NOT NULL,
        rank                      INTEGER NOT NULL,
        grain_key                 TEXT NOT NULL,
        connector_instance_id     TEXT,
        connector_id              TEXT,
        stream                    TEXT,
        record_key                TEXT,
        blob_id                   TEXT,
        current_record_json_bytes BIGINT NOT NULL DEFAULT 0,
        record_history_json_bytes BIGINT NOT NULL DEFAULT 0,
        blob_bytes                BIGINT NOT NULL DEFAULT 0,
        record_rejection_payload_bytes BIGINT NOT NULL DEFAULT 0,
        total_retained_bytes      BIGINT NOT NULL DEFAULT 0,
        record_count              BIGINT NOT NULL DEFAULT 0,
        record_history_count      BIGINT NOT NULL DEFAULT 0,
        blob_count                BIGINT NOT NULL DEFAULT 0,
        record_rejection_count    BIGINT NOT NULL DEFAULT 0,
        dirty                     INTEGER NOT NULL DEFAULT 1,
        computed_at               TEXT,
        metadata_json             JSONB,
        PRIMARY KEY(scope, measure, rank)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_retained_size_top_rows_lookup
        ON retained_size_top_rows(scope, measure, total_retained_bytes DESC, rank ASC);

      -- Connector-summary evidence read model (reference-only, owner-facing).
      -- See openspec/changes/maintain-connector-summary-read-model/ for spec
      -- delta. Mirrors the SQLite schema in db.js; same column meaning so the
      -- backend-agnostic projection module issues equivalent statements. Stores
      -- DURABLE evidence only — synthesized health/verdict is computed on read.
      CREATE TABLE IF NOT EXISTS connector_summary_evidence (
        connector_instance_id     TEXT PRIMARY KEY,
        connector_id              TEXT NOT NULL,
        display_name              TEXT NOT NULL DEFAULT '',
        status                    TEXT,
        source_kind               TEXT,
        revoked_at                TEXT,
        total_records             BIGINT NOT NULL DEFAULT 0,
        stream_count              BIGINT NOT NULL DEFAULT 0,
        last_record_updated_at    TEXT,
        stream_records_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
        retained_bytes_json       JSONB NOT NULL DEFAULT '{"record_json_bytes":0,"record_changes_json_bytes":0,"blob_bytes":0,"total_bytes":0}'::jsonb,
        total_retained_bytes      BIGINT NOT NULL DEFAULT 0,
        dirty                     INTEGER NOT NULL DEFAULT 1,
        computed_at               TEXT,
        source_event_seq          BIGINT,
        state                     TEXT NOT NULL DEFAULT 'rebuilding',
        last_error                TEXT,
        canonical_evidence_revision BIGINT NOT NULL DEFAULT 0,
        -- NULL is legacy/unknown and is rendered stale until a successful
        -- source-revision-aware repair writes the captured receipt.
        source_revision BIGINT,
        manifest_generation BIGINT NOT NULL DEFAULT 0,
        schedule_checkpoint TEXT NOT NULL DEFAULT 'unobserved',
        run_lifecycle_event_seq BIGINT,
        -- Reason code only: the projection payload columns were removed
        -- 2026-08-28 because their read was gated on a state value nothing
        -- wrote. See the matching SQLite column comment in server/db.ts.
        list_summary_projection_reason_code TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pg_connector_summary_evidence_connector
        ON connector_summary_evidence(connector_id);

      -- Runtime-observed provider-invalidation proofs (see the SQLite DDL in
      -- server/db.ts). repaired_at records replay suppression per proof key.
      CREATE TABLE IF NOT EXISTS provider_invalidation_proofs (
        seq BIGINT GENERATED ALWAYS AS IDENTITY,
        connection_id TEXT NOT NULL REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        repaired_at TEXT,
        PRIMARY KEY (connection_id, run_id)
      );

      -- Scheduling state only: name-keyed cursors resume bounded maintenance
      -- passes after restart without becoming evidence or owner-visible data.
      CREATE TABLE IF NOT EXISTS connector_maintenance_cursor (
        name TEXT PRIMARY KEY CHECK(name IN ('connector_summary_evidence', 'run_history_backfill')),
        resume_after_id TEXT,
        updated_at TEXT NOT NULL,
        generation BIGINT NOT NULL DEFAULT 0,
        lease_token TEXT,
        lease_expires_at TEXT
      );

      -- Durable per-connection resume state for a canonical-count repair scan
      -- that could not finish inside one bounded admission (a "whale"
      -- connection with millions of live records). Keyed by
      -- connector_instance_id, NOT by name like connector_maintenance_cursor
      -- above -- that table models fleet-wide sweep cursors, a different
      -- resource; this one is scoped to exactly the connection whose own
      -- repair is too large for a single statement_timeout admission.
      -- Scheduling/accumulation state only, never evidence about the owner's
      -- data: a row here asserts nothing until the scan completes and
      -- buildRepairedRow's normal upsert publishes it.
      CREATE TABLE IF NOT EXISTS connector_summary_evidence_repair_chunk (
        connector_instance_id TEXT PRIMARY KEY,
        resume_after_id BIGINT,
        accumulator_json JSONB NOT NULL,
        -- The source_revision observed while this boundary was advanced. It
        -- is a diagnostic/final-publication receipt, not resume eligibility:
        -- records triggers invalidate the chunk only when a mutation touches
        -- its proven id prefix, so an append above resume_after_id remains
        -- resumable.
        source_revision TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        -- Next page limit after a statement_timeout. Scheduling state only;
        -- NULL on a legacy row means the scan uses the default first.
        page_size INTEGER
      );

      CREATE TABLE IF NOT EXISTS manifest_write_violations (
        connector_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        manifest_generation BIGINT NOT NULL,
        provenance TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        PRIMARY KEY(connector_instance_id, stream, manifest_generation)
      );

      -- Scope-keyed (never per-record) dirty flag for lexical+semantic
      -- derived index maintenance. See server/db.ts for the SQLite mirror
      -- and full rationale, including why revision (not marked_at) is
      -- the clear's CAS token: two durable marks can land within the same
      -- millisecond and receive an identical marked_at ISO string, but
      -- revision is atomically incremented once per mark and can never
      -- collide.
      CREATE TABLE IF NOT EXISTS search_index_dirty (
        connector_instance_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        dirty INTEGER NOT NULL DEFAULT 1,
        needs_full_check INTEGER NOT NULL DEFAULT 0,
        -- Marks after the newest one that asked for a full check, so that one has the revision
        -- (revision - marks_since_full_check). A server from before this column does not count its
        -- marks: they read as newer full checks, never as ones already done.
        marks_since_full_check BIGINT NOT NULL DEFAULT 0,
        marked_at TEXT NOT NULL,
        revision BIGINT NOT NULL DEFAULT 0,
        reconciled_at TEXT,
        last_error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        operator_parked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(connector_instance_id, stream)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_search_index_dirty_pending
        ON search_index_dirty(dirty);
      -- Pending re-derivation of manifest-derived record columns
      -- (cursor_value, primary_key_text, semantic_time) for one stream of one
      -- connection, queued with a manifest publication. job_id is new on every
      -- queue write and is never reused, so a round holding an older job can
      -- not move or delete a newer one. after_record_key is the durable
      -- resume cursor; the row is deleted once the stream is done.
      CREATE TABLE IF NOT EXISTS record_derived_repair_pending (
        connector_instance_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        job_id TEXT NOT NULL,
        after_record_key TEXT,
        marked_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        last_error TEXT,
        PRIMARY KEY(connector_instance_id, stream)
      );
    `);
    // The job_id again when every stored sort value of the stream is of one field
    // (server/stores/record-derived-repair-store.ts). A row from before this column has none.
    await ensurePostgresColumns(client, "record_derived_repair_pending", [
      { definition: "TEXT", name: "one_sort_field_job_id" },
    ]);
    await ensurePostgresColumns(client, "search_index_dirty", [
      { definition: "INTEGER NOT NULL DEFAULT 0", name: "attempts" },
      { definition: "TEXT", name: "next_attempt_at" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "revision" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "marks_since_full_check" },
      { definition: "BIGINT", name: "words_checked_revision" },
    ]);
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'search_index_dirty' AND column_name = 'needs_full_check') THEN
          ALTER TABLE search_index_dirty ADD COLUMN needs_full_check INTEGER NOT NULL DEFAULT 0;
          UPDATE search_index_dirty SET needs_full_check = 1 WHERE dirty <> 0;
        END IF;
      END $$;
      -- Before the operator-park flag existed nothing could park a scope on
      -- purpose, so every delay from before it is an automatic failure backoff.
      -- Every eligibility query reads operator_parked = 0, so a row left NULL
      -- by an older migration was never retried. The column's NOT NULL state
      -- is the marker that this ran: once it holds, the block does nothing, so
      -- a restart takes no table scan. The ADD COLUMN default is a catalog
      -- change (no table rewrite), and only rows that carry a delay (or a NULL
      -- flag) are written. revision + 1 makes an in-flight attempt on the old
      -- state lose its clear, like a rearm.
      DO $$
      DECLARE flag_nullable TEXT;
      BEGIN
        SELECT is_nullable INTO flag_nullable
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'search_index_dirty'
          AND column_name = 'operator_parked';
        IF flag_nullable IS NULL THEN
          ALTER TABLE search_index_dirty ADD COLUMN operator_parked INTEGER NOT NULL DEFAULT 0;
          UPDATE search_index_dirty
          SET attempts = 0, next_attempt_at = NULL, revision = revision + 1
          WHERE next_attempt_at IS NOT NULL;
        ELSIF flag_nullable = 'YES' THEN
          UPDATE search_index_dirty
          SET operator_parked = 0, attempts = 0, next_attempt_at = NULL, revision = revision + 1
          WHERE operator_parked IS NULL;
          ALTER TABLE search_index_dirty ALTER COLUMN operator_parked SET DEFAULT 0;
          ALTER TABLE search_index_dirty ALTER COLUMN operator_parked SET NOT NULL;
        END IF;
      END $$;
    `);
    // Durable per-stream latest-attempt evidence: raw runtime facts from the
    // newest terminal run that attempted each stream, keyed by stream, plus
    // the highest terminal spine event_seq folded into the map. NULL seq =
    // never folded (pre-change row); the reconcile pass backfills it from
    // terminal events. Raw facts only — coverage is derived on read.
    // Fold-logic version this row's stream_latest_facts_json/stream_facts_event_seq
    // were computed under. NULL/behind-current means the row's fold checkpoint is
    // not trustworthy under the CURRENT fold semantics even though it is a real
    // event_seq — the fold treats it exactly like a NULL checkpoint (re-derive
    // from full history) so a fold-logic fix (e.g. the monotonic-coverage guard)
    // self-heals every existing row on its next reconcile pass, not merely future
    // terminal events. See STREAM_FACTS_FOLD_LOGIC_VERSION in
    // connector-summary-read-model.ts.
    // Orthogonal typed evidence components (reconcile-active-summary-evidence):
    // the exact normalized reset-safe checkpoint this row's record_snapshot
    // was last computed against (for record_checkpoint_mismatch detection),
    // the manifest declaration fingerprint this row's stream declarations
    // were last computed against, and each component's independent
    // current/unobserved/stale/failed state + sanitized reason code. Spec:
    // openspec/changes/reconcile-active-summary-evidence/design.md
    // Terminal-gate revision (2026-07-29): durable repair-receipt
    // checkpoints consumed by the maintenance sweep — see the matching
    // SQLite column comments in server/db.ts for the full rationale.
    await ensurePostgresColumns(client, "connector_summary_evidence", [
      { definition: "TEXT", name: "last_record_updated_at" },
      { definition: "JSONB NOT NULL DEFAULT '[]'::jsonb", name: "stream_records_json" },
      {
        definition: "JSONB NOT NULL DEFAULT '{\"record_json_bytes\":0,\"record_changes_json_bytes\":0,\"blob_bytes\":0,\"total_bytes\":0}'::jsonb",
        name: "retained_bytes_json",
      },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "total_retained_bytes" },
      { definition: "JSONB", name: "stream_latest_facts_json" },
      { definition: "BIGINT", name: "stream_facts_event_seq" },
      { definition: "INTEGER", name: "stream_facts_fold_version" },
      { definition: "JSONB", name: "record_checkpoint_json" },
      { definition: "TEXT", name: "manifest_fingerprint" },
      { definition: "TEXT NOT NULL DEFAULT 'unobserved'", name: "record_snapshot_state" },
      { definition: "TEXT", name: "record_snapshot_reason_code" },
      { definition: "TEXT NOT NULL DEFAULT 'unobserved'", name: "terminal_facts_state" },
      { definition: "TEXT", name: "terminal_facts_reason_code" },
      { definition: "TEXT NOT NULL DEFAULT 'unavailable'", name: "manifest_declaration_state" },
      { definition: "TEXT", name: "manifest_declaration_reason_code" },
      { definition: "TEXT NOT NULL DEFAULT 'unobserved'", name: "retained_bytes_state" },
      { definition: "TEXT", name: "retained_bytes_reason_code" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "canonical_evidence_revision" },
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "manifest_generation" },
      { definition: "TEXT NOT NULL DEFAULT 'unobserved'", name: "schedule_checkpoint" },
      { definition: "BIGINT", name: "run_lifecycle_event_seq" },
      { definition: "TEXT", name: "list_summary_projection_reason_code" },
    ]);
    // Drop the unreachable list-summary projection cache (2026-08-28): its
    // payload read was gated on list_summary_projection_state = 'current',
    // which no write ever produced. Bounded, idempotent DDL — it does not
    // scan or rewrite rows. See the matching SQLite migration in
    // server/db.ts. Catalog-first, so a current table issues no ALTER TABLE.
    await dropPostgresColumnsIfPresent(client, "connector_summary_evidence", [
      "list_summary_projection_json",
      "list_summary_projection_state",
      "list_summary_projection_computed_at",
    ]);
    await ensurePostgresColumns(client, "connector_maintenance_cursor", [
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "generation" },
      { definition: "TEXT", name: "lease_token" },
      { definition: "TEXT", name: "lease_expires_at" },
    ]);
    await ensurePostgresColumns(client, "connector_state", [
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "manifest_generation" },
      { definition: "BIGINT", name: "collection_revision" },
    ]);
    await ensurePostgresColumns(client, "grant_connector_state", [
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "manifest_generation" },
    ]);
    await client.query(`
      -- Terminal-run events are the fold source for per-stream evidence; the
      -- partial index keeps the fold's max-seq and delta reads off the full
      -- spine.
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_terminal_seq
        ON spine_events(event_seq)
        WHERE event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled');
      -- Scoped terminal-fact fold source: a first-class, indexed
      -- connector_instance_id column lets the connector-summary fold
      -- (connector-summary-read-model.ts) filter its terminal high-water and
      -- delta reads to exactly the requested connections at the SQL level
      -- instead of scanning every connection's terminal history in memory.
      -- Additive/nullable — most spine event types legitimately carry no
      -- connection attribution and stay NULL. Populated at write time from
      -- the same data.connector_instance_id/connection_id payload field
      -- addRunConnectionIdentity already stamps onto run.* events. Spec:
      -- openspec/changes/reconcile-active-summary-evidence/specs/
      -- reference-connector-instances/spec.md
    `);
    // Registry mutation takes an update lock on this same connection row;
    // the trigger's share lock gives terminal append and mutation one
    // authoritative serialization order. Legacy rows remain NULL.
    await ensurePostgresColumns(client, "spine_events", [
      { definition: "TEXT", name: "connector_instance_id" },
      { definition: "BIGINT", name: "manifest_generation" },
    ]);
    const stampTerminalManifestBody = `
      DECLARE terminal_instance_id TEXT;
      BEGIN
        IF NEW.manifest_generation IS NULL
          AND NEW.event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled')
        THEN
          terminal_instance_id := COALESCE(
            NULLIF(NEW.connector_instance_id, ''),
            NULLIF(NEW.data_json->>'connector_instance_id', ''),
            NULLIF(NEW.data_json->>'connection_id', '')
          );
          NEW.connector_instance_id := terminal_instance_id;
          -- Do not lock the instance row from this BEFORE INSERT trigger.
          -- Concurrent terminal inserts can otherwise hold share locks while
          -- the source-revision AFTER trigger waits to upgrade the same row,
          -- producing a PostgreSQL 40P01 cycle. The terminal event is already
          -- scoped by its identity; generation reconciliation remains a
          -- disposable read-model concern.
          SELECT manifest_generation
            INTO NEW.manifest_generation
            FROM connector_instances
           WHERE connector_instance_id = terminal_instance_id;
        END IF;
        RETURN NEW;
      END;
      `;
    await ensurePostgresFunction(client, {
      argNames: null,
      body: stampTerminalManifestBody,
      createSql: `CREATE OR REPLACE FUNCTION stamp_terminal_manifest_generation()
      RETURNS trigger AS $$${stampTerminalManifestBody}$$ LANGUAGE plpgsql`,
      identityArgs: "",
      language: "plpgsql",
      name: "stamp_terminal_manifest_generation",
      returnType: "trigger",
      strict: false,
      volatility: "v",
    });
    await ensurePostgresTrigger(client, {
      createSql: `CREATE TRIGGER stamp_terminal_manifest_generation
        BEFORE INSERT ON spine_events
        FOR EACH ROW EXECUTE FUNCTION stamp_terminal_manifest_generation()`,
      functionName: "stamp_terminal_manifest_generation",
      name: "stamp_terminal_manifest_generation",
      table: "spine_events",
      triggerType: 7,
    });
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_terminal_instance_seq
        ON spine_events(connector_instance_id, event_seq)
        WHERE event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled')
          AND connector_instance_id IS NOT NULL;
      -- readPostgresDiscoveryContext's per-connection lifecycle-checkpoint
      -- read (connector-summary-evidence-engine.ts, maxLifecycleSeqResult)
      -- is MAX(event_seq) ... GROUP BY connector_instance_id over EVERY
      -- event type, not just the four terminal outcomes the index above
      -- covers, so that read fell through to a full parallel seq scan on
      -- every discovery pass. Production, 2026-08-18 (immediately after
      -- a5505bb59 removed the redundant records count that had been
      -- masking this): measured 1.5-1.9s / ~117k buffers (~940 MB) via
      -- EXPLAIN (ANALYZE, BUFFERS) against 1.4M spine_events rows, with
      -- the scoped = ANY(...) form no faster than the unscoped one (the
      -- planner cannot prune a scan on an unindexed column). That routinely
      -- exceeded discovery's remaining per-pass admission allowance
      -- (MIN_STATEMENT_TIMEOUT_MS), and -- because readPostgresDiscovery
      -- Context issues its queries with no per-query isolation, unlike
      -- repairCandidate -- the cancellation propagated out of
      -- discoverCandidates and aborted the ENTIRE batch before
      -- classifyCandidate ran for any row (92c9fc83e's existing
      -- discovery-level catch converts this into a clean candidates_
      -- inspected: 0, incomplete: true pass rather than a crash, but a
      -- durably-dirty backlog got zero candidates selected pass after pass
      -- regardless). A general, unfiltered index on the exact
      -- (connector_instance_id, event_seq) shape this query groups by lets
      -- Postgres answer it with a per-group index scan instead of a full
      -- table scan, the same fix already proven for the terminal-scoped
      -- case above.
      CREATE INDEX IF NOT EXISTS idx_pg_spine_events_instance_seq
        ON spine_events(connector_instance_id, event_seq)
        WHERE connector_instance_id IS NOT NULL;
      -- One connection's newest runs (scanRecentCorrelationRows with a
      -- connection scope, lib/postgres-spine.ts) read that connection's
      -- events newest first. Without this index the planner either walks
      -- idx_pg_spine_events_source past every other connection of the same
      -- connector or reads the connection's whole history: 2-9 s per scan
      -- on connections with 360k-580k events. The included columns let the
      -- scan answer from the index alone: with only the key columns, a
      -- 25,600-row scan still lost to a bitmap read of the whole history.
      -- idx_pg_spine_events_instance_run_newest is built by
      -- ensurePostgresSpineEventsRunNewestIndex after this batch with
      -- CREATE INDEX CONCURRENTLY (outside any transaction): a plain build
      -- here blocks writes to spine_events for the whole build on tables
      -- with hundreds of thousands of rows per connection, and the old
      -- idx_pg_spine_events_instance_run_recent is dropped only once the
      -- new index is valid.
      -- Backfill connector_instance_id for pre-existing TERMINAL rows whose
      -- identity already lives in data_json (Sol fourth-verdict P1.1): the
      -- scoped fold filters exclusively on the new column, so a legacy
      -- terminal row with the column NULL is invisible to the real
      -- single-connection route and startup even though its data_json
      -- carries a genuine connector_instance_id/connection_id. Bounded,
      -- set-based UPDATE restricted to the four terminal event types
      -- (the same subset idx_pg_spine_events_terminal_seq indexes) and to
      -- rows the column has not yet reached — naturally idempotent: after
      -- the first successful run this WHERE clause matches zero rows on
      -- every subsequent boot. Precedence matches readEventConnectionId
      -- in connector-summary-read-model.ts exactly:
      -- data->>'connector_instance_id' first, then data->>'connection_id'.
      UPDATE spine_events
         SET connector_instance_id = COALESCE(
           NULLIF(data_json->>'connector_instance_id', ''),
           NULLIF(data_json->>'connection_id', '')
         )
       WHERE connector_instance_id IS NULL
         AND event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled')
         AND (
           data_json->>'connector_instance_id' IS NOT NULL
           OR data_json->>'connection_id' IS NOT NULL
         );

      -- Outbound event subscriptions (RI extension). Client subscriptions are
      -- grant-scoped; trusted owner-agent subscriptions are owner-scoped.
      -- Mirrors the SQLite schema in db.js; the Postgres-backed store applies
      -- the same operation semantics over pg.
      CREATE TABLE IF NOT EXISTS client_event_subscriptions (
        subscription_id        TEXT PRIMARY KEY,
        authority_kind         TEXT NOT NULL DEFAULT 'client_grant' CHECK (
          authority_kind IN ('client_grant', 'trusted_owner_agent')
        ),
        grant_id               TEXT,
        client_id              TEXT NOT NULL,
        subject_id             TEXT NOT NULL,
        callback_url           TEXT NOT NULL,
        secret_hash            TEXT NOT NULL,
        secret_text            TEXT NOT NULL,
        scope_json             JSONB NOT NULL,
        status                 TEXT NOT NULL CHECK (status IN (
          'pending_verification',
          'active',
          'disabled',
          'disabled_failure',
          'disabled_revoked',
          'deleted'
        )),
        verification_challenge TEXT,
        created_at             TEXT NOT NULL,
        updated_at             TEXT NOT NULL,
        disabled_at            TEXT,
        disabled_reason        TEXT,
        CHECK (
          (authority_kind = 'client_grant' AND grant_id IS NOT NULL)
          OR (authority_kind = 'trusted_owner_agent' AND grant_id IS NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS idx_pg_client_event_subscriptions_client
        ON client_event_subscriptions(client_id, status);
      CREATE INDEX IF NOT EXISTS idx_pg_client_event_subscriptions_grant
        ON client_event_subscriptions(grant_id);

      CREATE TABLE IF NOT EXISTS client_event_queue (
        queue_id        BIGSERIAL PRIMARY KEY,
        subscription_id TEXT NOT NULL,
        event_id        TEXT NOT NULL UNIQUE,
        event_type      TEXT NOT NULL,
        payload_json    JSONB NOT NULL,
        enqueued_at     TEXT NOT NULL,
        next_attempt_at TEXT NOT NULL,
        attempt_count   INTEGER NOT NULL DEFAULT 0,
        status          TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'final_failure', 'dropped')),
        last_error      TEXT
      );
    `);
    await ensurePostgresColumns(client, "client_event_queue", [
      { definition: "TEXT", name: "delivery_claim_id" },
      { definition: "TEXT", name: "delivery_claim_until" },
    ]);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_client_event_queue_due
        ON client_event_queue(status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_pg_client_event_queue_subscription
        ON client_event_queue(subscription_id, status);

      CREATE TABLE IF NOT EXISTS client_event_attempts (
        attempt_id       BIGSERIAL PRIMARY KEY,
        queue_id         BIGINT NOT NULL,
        attempted_at     TEXT NOT NULL,
        status_code      INTEGER,
        ok               INTEGER NOT NULL DEFAULT 0,
        latency_ms       INTEGER,
        error            TEXT,
        response_snippet TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pg_client_event_attempts_queue
        ON client_event_attempts(queue_id, attempt_id);
    `);
    await client.query("COMMIT");
    baseSchemaTransactionOpen = false;

    // Online DDL that must not run inside the base-schema transaction
    // above: the semantic-proof triggers are created
    // only when missing or changed, and the newest-runs spine index is
    // built CONCURRENTLY so restarting a large instance does not stall
    // sync writes while the schema is brought up to date.
    await ensurePostgresSemanticProofTriggers(scope, client);
    await ensurePostgresSpineEventsRunNewestIndex(client, log);

    // Deployment-scoped provider app config (e.g. a shared OAuth client
    // id/secret), keyed generically by (identity_group, logical_key) --
    // never by an env-var literal. Mirrors the SQLite `provider_app_config`
    // table (server/db.ts). See provider-app-config-store.ts.
    await client.query(`
      CREATE TABLE IF NOT EXISTS provider_app_config (
        identity_group TEXT NOT NULL,
        logical_key    TEXT NOT NULL,
        sealed_value   TEXT NOT NULL,
        updated_at     TEXT NOT NULL,
        PRIMARY KEY (identity_group, logical_key)
      );

      CREATE TABLE IF NOT EXISTS connector_definition_app_settings (
        identity_group TEXT NOT NULL,
        logical_key TEXT NOT NULL,
        connector_id TEXT NOT NULL REFERENCES connectors(connector_id) ON DELETE CASCADE,
        PRIMARY KEY (identity_group, logical_key),
        FOREIGN KEY (identity_group, logical_key) REFERENCES provider_app_config(identity_group, logical_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS connector_definition_removals (
        id TEXT PRIMARY KEY,
        actor_person_id TEXT REFERENCES people(person_id) ON DELETE SET NULL,
        display_name TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_connector_definition_removals_history
        ON connector_definition_removals(occurred_at DESC, id DESC);
    `);

    await ensurePostgresBrowserSurfaceLeaseColumnsAndIndexes(scope, client);
    await migratePostgresBrowserSurfaceLeaseLifecycleChecks(client, log);
    await migratePostgresBrowserSurfaceLeasePriority(scope, client);
    await migratePostgresRecordRejectionBytePayload(scope, client, log);
    await migratePostgresPeopleOidcIdentityClient(client);
    await migratePostgresConfigRevisionRejectedStatus(client, log);
    await migratePostgresRetainedSizeRejectionColumns(scope, client);
    await migratePostgresRetainedSizeStoredFigureColumns(client);
    await migratePostgresSpineSourceColumns(client);
    await migratePostgresDeviceExporterColumns(scope, client, log);
    await migratePostgresManifestWriteViolations(scope, client);
    await migratePostgresBlobBindingsJsonPath(client, log);
    await migratePostgresConnectorSyncStateInstanceColumns(scope, client);
    await migratePostgresConnectorDetailGapInstanceColumns(scope, client);
    await migratePostgresSchedulerInstanceColumns(scope, client);
    await retryPostgresRunHistoryMigrationTimeout(
      "legacy scheduler run history rename",
      { lockTimeoutMs: 5_000, statementTimeoutMs: 30 * 60_000 },
      log,
      () => migratePostgresRunHistoryRename(scope, client, log),
      { data: "legacy scheduler run history", tables: "run_history, scheduler_run_history", lockOnly: true }
    );
    await migratePostgresRunHistoryCompletedAtNullable(client, log);
    await migratePostgresRunHistorySchedulerManagedDefault(client, { log });
    await migratePostgresConnectorMaintenanceCursorNameCheck(client, log);
    await ensurePostgresRecordColumns(client, { log });
    await retryPostgresRunHistoryMigrationTimeout(
      "record and blob search instance columns",
      { lockTimeoutMs: 5_000, statementTimeoutMs: 30 * 60_000 },
      log,
      () => migratePostgresRecordsBlobSearchInstanceColumns(scope, client, log),
      { data: "record and blob search instance columns", tables: "records, blobs, version_counter", lockOnly: true }
    );
    // Legacy blob tables gain connector_instance_id in the migration above.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_blobs_instance_blob_id
      ON blobs(connector_instance_id, blob_id)`);
    await migratePostgresClientEventSubscriptionAuthority(scope, client, log);
    await removePostgresStoredIdsFromQueuedAppNotices(scope, client);
    // Install the ledger BEFORE the first data migration that consults it.
    // A migration that reads a missing ledger table would have to guess its
    // own completion, which is the defect the ledger exists to remove.
    await ensurePostgresMigrationLedger(client);
    await migratePostgresRetiredCollectionSourceField(client);
    await migratePostgresGrantRequiredFields(client);
    await fillPostgresGrantDigests(client);
    await upgradePostgresStoredAccessTokens(client);
    await ensurePostgresColumns(client, "acquisition_batches", [
      { name: "superseded_by_batch_id", definition: "TEXT REFERENCES acquisition_batches(batch_id) ON DELETE SET NULL" },
    ]);
    const batchIndex = await client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                             WHERE c.oid = to_regclass('acquisition_batches'))
          AND indexname = 'idx_pg_acquisition_batches_owner_connector_artifact'`
    );
    if (!batchIndex.rows[0]?.indexdef.includes("superseded_by_batch_id")) {
      await client.query(`DROP INDEX IF EXISTS idx_pg_acquisition_batches_owner_connector_artifact;
        CREATE UNIQUE INDEX idx_pg_acquisition_batches_owner_connector_artifact
        ON acquisition_batches(owner_subject_id, connector_id, artifact_sha256)
        WHERE artifact_sha256 IS NOT NULL AND superseded_by_batch_id IS NULL`);
    }
    await migratePostgresRenamedConnectorIds(client, { log });
    await migratePostgresLocalDeviceConnectorInstances(scope, client, { log });
    await migratePostgresRunHistoryDeviceRunProvenance(scope, client, { log });
    // After the rename/rebuild migrations and the scheduler_managed repairs
    // above (the rename/rebuild can swap run_history for the legacy table). A nullable ADD COLUMN with no default is
    // catalog-only (no table rewrite), but it still needs a momentary
    // ACCESS EXCLUSIVE lock, so it gets the same bounded lock wait as the
    // scheduler_managed repairs, which run first so a contended run_history
    // fails boot through their own typed, resumable error paths.
    if (!(await hasPostgresColumnOnResolvedTable(client, "run_history", "actor_type"))) {
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SET LOCAL statement_timeout = '30s'");
        await ensurePostgresColumns(client, "run_history", [{ definition: "TEXT", name: "actor_type" }]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    await migratePostgresLegacyConnectorInstancesToDefaultAccount(scope, client);
    await migratePostgresConnectorInstancesSourceKindBrowserCollector(client);
    await migratePostgresConnectorSummaryEvidenceRepairChunkPageSize(client);
    await migratePostgresStreamEvidenceRunRegistry(client);
    await migratePostgresOwnerDeviceAuthWrongAttempts(client);
    await migratePostgresSemanticEmbeddingToVector(scope, client, log);
    await ensurePostgresLexicalScopedGinIndex(client, log);
    await ensurePostgresLexicalScopeStatistics(client, log);
    await ensurePostgresAppHistoryTimeIndex(client, log);
    await ensurePostgresClientReadTimeIndex(client, log);
    await ensurePostgresRecordsCanonicalCountIndex(client, log);
    await ensurePostgresRecordsInstanceStreamIdIndex(client, log);
    await ensurePostgresRecordsInstanceDeletedIdIndex(client, log);
    await ensurePostgresRecordsPlacementStatistics(client, log);
    await ensurePostgresConnectorSummarySourceRevisionPrimitive(scope, client, log);
    await retryPostgresRunHistoryMigrationTimeout(
      "record live counts",
      { lockTimeoutMs: 5_000, statementTimeoutMs: 30 * 60_000 },
      log,
      () => installPostgresRecordLiveCounts(scope, client),
      { data: "record live counts", tables: "records", lockOnly: true }
    );
    await enforcePostgresBloatControlAutovacuumPolicy(client, log);
    await ensurePostgresDerivedIndexMaintenanceReceiptTable(client);
  } finally {
    try {
      if (baseSchemaTransactionOpen) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      if (bootstrapLockHeld) {
        await client.query("SELECT pg_advisory_unlock($1, $2)", POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK);
      }
    } finally {
      connection.release();
    }
  }
}

function bootstrapDeadlockRetryDelay(attempt: number): number {
  return Math.min(
    POSTGRES_BOOTSTRAP_DEADLOCK_MAX_DELAY_MS,
    POSTGRES_BOOTSTRAP_DEADLOCK_INITIAL_DELAY_MS * 2 ** Math.min(attempt, 4)
  );
}

interface BootstrapDeadlockRetryOptions {
  bootstrapLockTimeoutMs?: number;
  log?: StorageLog;
  runOnce?: (opts: { log: StorageLog; bootstrapLockTimeoutMs?: number }) => Promise<void>;
  sleep?: (delayMs: number) => Promise<void>;
}

/**
 * Bounded retry of the WHOLE bootstrap attempt, scoped to exactly one
 * failure mode: SQLSTATE 40P01 (Postgres-detected deadlock) surfacing from
 * `bootstrapPostgresSchemaOnce`'s DDL batch. This happens when the batch's
 * AccessExclusiveLock on connectors/connector_instances forms a wait-for
 * cycle with an ordinary, unrelated connector-registration write already in
 * flight against the same database -- a real shape under rolling/blue-green
 * restarts, where a starting instance's bootstrap can overlap an
 * already-running instance's writes. Postgres resolves the cycle itself by
 * aborting one side; retrying the aborted side is the standard recovery, not
 * a workaround.
 *
 * Every retry re-runs the FULL attempt (fresh client checkout, fresh
 * advisory-lock acquisition, the entire DDL/migration batch) after
 * `bootstrapPostgresSchemaOnce`'s own `finally` has already released the
 * advisory lock and the client back to the pool -- so a retry never resumes
 * mid-batch against a connection Postgres may have already aborted, and
 * never holds the serialization lock across the retry boundary.
 *
 * Any other error -- including every other SQLSTATE -- rethrows immediately
 * on the first attempt. This is not a general-purpose retry: retrying an
 * arbitrary bootstrap failure could mask a real migration defect instead of
 * a transient lock-ordering race.
 */
export async function bootstrapPostgresSchema({
  log = NOOP_STORAGE_LOG,
  bootstrapLockTimeoutMs,
  sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
  runOnce = (options) => bootstrapPostgresSchemaOnce(systemScope("PostgreSQL schema setup and migrations"), options),
}: BootstrapDeadlockRetryOptions = {}): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: bounded retry loop -- each attempt must finish before deciding whether to retry.
      await runOnce({ log, ...(bootstrapLockTimeoutMs === undefined ? {} : { bootstrapLockTimeoutMs }) });
      if (attempt > 0) {
        log(`postgres bootstrap succeeded after ${attempt} deadlock retr${attempt === 1 ? "y" : "ies"}`);
      }
      return;
    } catch (err) {
      const sqlstate = (err as { code?: string } | null)?.code;
      if (sqlstate !== POSTGRES_BOOTSTRAP_DEADLOCK_SQLSTATE) {
        throw err;
      }
      if (attempt + 1 >= POSTGRES_BOOTSTRAP_DEADLOCK_MAX_ATTEMPTS) {
        log(
          `postgres bootstrap deadlock (40P01) on attempt ${attempt + 1}/${POSTGRES_BOOTSTRAP_DEADLOCK_MAX_ATTEMPTS}: retry budget exhausted, rethrowing`
        );
        throw err;
      }
      const delayMs = bootstrapDeadlockRetryDelay(attempt);
      log(
        `postgres bootstrap deadlock (40P01) on attempt ${attempt + 1}/${POSTGRES_BOOTSTRAP_DEADLOCK_MAX_ATTEMPTS}: retrying whole bootstrap attempt in ${delayMs}ms`
      );
      await sleep(delayMs);
    }
  }
}

/**
 * Install the provider-neutral PostgreSQL source-revision boundary after all
 * legacy column migrations. The instance row is the single monotonic receipt;
 * the nullable evidence copy records the revision a built row absorbed. The
 * installation runs as one DDL/data transaction while an access-exclusive
 * lock excludes live writers. Source triggers advance only the canonical
 * receipt; evidence invalidation remains best effort and cannot reject the
 * canonical write that caused it.
 */
export async function ensurePostgresConnectorSummarySourceRevisionPrimitive(
  scope: SystemScope,
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  requireSystemScope(scope);
  // Steady state: already-current catalog -> no BEGIN/LOCK/DDL at boot.
  if (await postgresConnectorSummarySourceRevisionCurrent(scope, client)) {
    return;
  }
  // A change is needed: bound lock acquisition (retrying lock_timeout) so a
  // long-running query cannot hang startup; statement_timeout stays large
  // because a legitimate install on a big table may run long.
  const timeouts = { lockTimeoutMs: 5_000, statementTimeoutMs: 30 * 60_000 };
  await retryPostgresRunHistoryMigrationTimeout(
    "connector summary source-revision primitive",
    timeouts,
    log,
    () => installPostgresConnectorSummarySourceRevisionPrimitive(scope, client),
    { data: "the connector summary source-revision primitive", tables: "records, connector_instances", lockOnly: true }
  );
}

// Exact function bodies this release installs; the steady-state check
// compares pg_proc.prosrc to these verbatim, so any older or partly
// upgraded body is replaced rather than reported current.
const SOURCE_REVISION_ADVANCE_BODY = `
      BEGIN
        IF target_id IS NULL OR target_id = '' THEN
          RETURN;
        END IF;
        UPDATE connector_instances
           SET source_revision = CASE
             WHEN source_revision IS NULL THEN 0
             WHEN source_revision < 9223372036854775807::bigint THEN source_revision + 1
             ELSE 9223372036854775807::bigint
           END
         WHERE connector_instance_id = target_id;
      END;
      `;
const SOURCE_REVISION_SOURCE_ROW_BODY = `
      DECLARE
        new_id TEXT;
        old_id TEXT;
        new_row JSONB;
        old_row JSONB;
      BEGIN
        IF TG_OP <> 'DELETE' THEN
          new_row := to_jsonb(NEW);
          new_id := NULLIF(new_row->>'connector_instance_id', '');
          IF TG_TABLE_NAME = 'spine_events' THEN
            new_id := COALESCE(
              new_id,
              NULLIF(new_row->'data_json'->>'connector_instance_id', ''),
              NULLIF(new_row->'data_json'->>'connection_id', '')
            );
          END IF;
        END IF;
        IF TG_OP <> 'INSERT' THEN
          old_row := to_jsonb(OLD);
          old_id := NULLIF(old_row->>'connector_instance_id', '');
          IF TG_TABLE_NAME = 'spine_events' THEN
            old_id := COALESCE(
              old_id,
              NULLIF(old_row->'data_json'->>'connector_instance_id', ''),
              NULLIF(old_row->'data_json'->>'connection_id', '')
            );
          END IF;
        END IF;
        IF new_id IS NOT NULL THEN
          PERFORM pdpp_advance_connector_summary_source_revision(new_id);
        END IF;
        IF old_id IS NOT NULL AND old_id IS DISTINCT FROM new_id THEN
          PERFORM pdpp_advance_connector_summary_source_revision(old_id);
        END IF;
        IF TG_OP = 'DELETE' THEN
          RETURN OLD;
        END IF;
        RETURN NEW;
      END;
      `;
/** Advance each source that `rows` names once, in one order for all writers, and drop its repair chunk if it is stale. */
const touchSourcesOfRecords = (rows: string) => `
          FOR touched IN
            SELECT connector_instance_id AS source_id, MIN(id) AS first_record_id FROM (${rows}) changed
             GROUP BY connector_instance_id ORDER BY connector_instance_id
          LOOP
            PERFORM pdpp_advance_connector_summary_source_revision(touched.source_id);
            DELETE FROM connector_summary_evidence_repair_chunk
             WHERE connector_instance_id = touched.source_id
               AND touched.first_record_id <= resume_after_id;
          END LOOP;`;
// Records change many at a time, so their trigger runs once for each statement: one new version of the source's row
// for a save of many records, not one for each. A mixed upsert runs it for its inserts and for its updates.
const SOURCE_REVISION_RECORDS_BODY = `
      DECLARE
        touched RECORD;
      BEGIN
        -- A chunk receipt proves only its id prefix. A records append above
        -- the boundary may advance the broad source_revision but leaves that
        -- prefix intact; a mutation at or below it must delete the receipt in
        -- this same writer transaction so the next page restarts from zero.
        IF TG_OP = 'INSERT' THEN${touchSourcesOfRecords("SELECT connector_instance_id, id FROM new_rows")}
        ELSIF TG_OP = 'UPDATE' THEN${touchSourcesOfRecords(
          "SELECT connector_instance_id, id FROM new_rows UNION ALL SELECT connector_instance_id, id FROM old_rows"
        )}
        ELSIF TG_OP = 'DELETE' THEN${touchSourcesOfRecords("SELECT connector_instance_id, id FROM old_rows")}
        ELSE
          -- TRUNCATE names no row: every source and every chunk.
          PERFORM pdpp_advance_connector_summary_source_revision(ci.connector_instance_id)
             FROM (SELECT connector_instance_id FROM connector_instances ORDER BY connector_instance_id) ci;
          DELETE FROM connector_summary_evidence_repair_chunk;
        END IF;
        RETURN NULL;
      END;
      `;
const RECORDS_SOURCE_REVISION_TRIGGERS = [
  { event: "INSERT", name: "pdpp_source_revision_records_insert", newTable: "new_rows", oldTable: null, type: 4 },
  { event: "UPDATE", name: "pdpp_source_revision_records_update", newTable: "new_rows", oldTable: "old_rows", type: 16 },
  { event: "DELETE", name: "pdpp_source_revision_records_delete", newTable: null, oldTable: "old_rows", type: 8 },
  { event: "TRUNCATE", name: "pdpp_source_revision_records_truncate", newTable: null, oldTable: null, type: 32 },
] as const;
const SOURCE_REVISION_INSTANCE_BODY = `
      BEGIN
        PERFORM pdpp_advance_connector_summary_source_revision(NEW.connector_instance_id);
        RETURN NEW;
      END;
      `;
const SOURCE_REVISION_MANIFEST_BODY = `
      DECLARE
        instance_id TEXT;
      BEGIN
        IF TG_OP <> 'DELETE' THEN
          FOR instance_id IN
            SELECT connector_instance_id FROM connector_instances WHERE connector_id = NEW.connector_id
          LOOP
            PERFORM pdpp_advance_connector_summary_source_revision(instance_id);
          END LOOP;
        END IF;
        IF TG_OP = 'DELETE' THEN
          FOR instance_id IN
            SELECT connector_instance_id FROM connector_instances WHERE connector_id = OLD.connector_id
          LOOP
            PERFORM pdpp_advance_connector_summary_source_revision(instance_id);
          END LOOP;
        ELSIF TG_OP = 'UPDATE' AND OLD.connector_id IS DISTINCT FROM NEW.connector_id THEN
          FOR instance_id IN
            SELECT connector_instance_id FROM connector_instances WHERE connector_id = OLD.connector_id
          LOOP
            PERFORM pdpp_advance_connector_summary_source_revision(instance_id);
          END LOOP;
        END IF;
        IF TG_OP = 'DELETE' THEN
          RETURN OLD;
        END IF;
        RETURN NEW;
      END;
      `;

/**
 * Catalog-only steady-state check by exact function and trigger identity, definition and schema.
 * Function ACL, owner and support function (proacl/proowner/prosupport) are
 * intentionally out of scope for this check and for install.
 * Trigger flags are PostgreSQL pg_trigger bits: ROW=1, BEFORE=2, INSERT=4, DELETE=8, UPDATE=16.
 * Any doubt -> false, and the caller falls through to the locked install.
 */
async function postgresConnectorSummarySourceRevisionCurrent(_scope: SystemScope, client: PoolClient): Promise<boolean> {
  const result = await client.query<{ current: boolean }>(`
    SELECT (
      EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'connector_instances'
                 AND column_name = 'source_revision' AND data_type = 'bigint'
                 AND is_nullable = 'NO' AND column_default IN ('0', '0::bigint', '(0)::bigint'))
      AND EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'connector_summary_evidence'
                 AND column_name = 'source_revision' AND data_type = 'bigint' AND is_nullable = 'YES')
      AND (SELECT count(*) FROM pg_proc p
            WHERE p.pronamespace = to_regnamespace(current_schema())
              AND p.proname IN ('pdpp_advance_connector_summary_source_revision',
                                'pdpp_touch_connector_summary_source_row',
                                'pdpp_touch_connector_summary_records',
                                'pdpp_touch_connector_summary_instance',
                                'pdpp_touch_connector_summary_manifest')) = 5
      AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('pdpp_advance_connector_summary_source_revision', 'text', 'void', 'plpgsql',
            ARRAY['target_id']::text[], $1::text),
          ('pdpp_touch_connector_summary_source_row', '', 'trigger', 'plpgsql', NULL::text[], $2::text),
          ('pdpp_touch_connector_summary_instance', '', 'trigger', 'plpgsql', NULL::text[], $3::text),
          ('pdpp_touch_connector_summary_manifest', '', 'trigger', 'plpgsql', NULL::text[], $4::text),
          ('pdpp_touch_connector_summary_records', '', 'trigger', 'plpgsql', NULL::text[], $5::text)
        ) AS expected(name, args, return_type, language, arg_names, body)
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_proc p
          WHERE p.pronamespace = to_regnamespace(current_schema()) AND p.proname = expected.name
            AND pg_catalog.oidvectortypes(p.proargtypes) = expected.args
            AND p.prorettype = to_regtype(expected.return_type)
            AND p.prosrc = expected.body
            AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = expected.language)
            AND p.proconfig IS NULL AND NOT p.prosecdef AND p.provolatile = 'v' AND NOT p.proisstrict
            AND p.proargnames IS NOT DISTINCT FROM expected.arg_names
            AND p.proargdefaults IS NULL AND p.pronargdefaults = 0
            AND p.prokind = 'f' AND NOT p.proretset AND p.proargmodes IS NULL
            AND p.proparallel = 'u' AND p.procost = 100 AND p.prorows = 0 AND NOT p.proleakproof
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM (VALUES
          ('connector_instances', 'pdpp_source_revision_connector_instances_update', 'pdpp_touch_connector_summary_instance', 17,
            ARRAY['connector_id','created_at','display_name','manifest_generation','owner_subject_id','record_identity_generation',
                  'record_reset_generation','revoked_at','source_binding_json','source_binding_key','source_kind','status','updated_at']::text[]),
          ('connectors', 'pdpp_source_revision_connectors_update', 'pdpp_touch_connector_summary_manifest', 17, ARRAY['connector_id','manifest']::text[]),
          ('connectors', 'pdpp_source_revision_connectors_insert', 'pdpp_touch_connector_summary_manifest', 5, ARRAY[]::text[]),
          ('connectors', 'pdpp_source_revision_connectors_delete', 'pdpp_touch_connector_summary_manifest', 9, ARRAY[]::text[]),
          ('version_counter', 'pdpp_source_revision_version_counter', 'pdpp_touch_connector_summary_source_row', 29, ARRAY[]::text[]),
          ('connector_schedules', 'pdpp_source_revision_connector_schedules', 'pdpp_touch_connector_summary_source_row', 29, ARRAY[]::text[]),
          ('controller_active_runs', 'pdpp_source_revision_controller_active_runs', 'pdpp_touch_connector_summary_source_row', 29, ARRAY[]::text[]),
          ('retained_size_connection', 'pdpp_source_revision_retained_size_connection', 'pdpp_touch_connector_summary_source_row', 29, ARRAY[]::text[]),
          ('retained_size_stream', 'pdpp_source_revision_retained_size_stream', 'pdpp_touch_connector_summary_source_row', 29, ARRAY[]::text[]),
          ('manifest_write_violations', 'pdpp_source_revision_manifest_write_violations', 'pdpp_touch_connector_summary_source_row', 29, ARRAY[]::text[]),
          ('spine_events', 'pdpp_source_revision_spine_events', 'pdpp_touch_connector_summary_source_row', 15, ARRAY[]::text[])
        ) AS expected(relation, name, function_name, trigger_type, column_names)
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE c.relnamespace = to_regnamespace(current_schema()) AND c.relname = expected.relation
            AND t.tgname = expected.name AND NOT t.tgisinternal AND t.tgenabled = 'O'
            AND t.tgtype = expected.trigger_type AND t.tgqual IS NULL AND t.tgnargs = 0
            AND t.tgconstraint = 0 AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
            AND p.pronamespace = c.relnamespace AND p.proname = expected.function_name AND p.pronargs = 0
            AND ARRAY(
              SELECT a.attname::text FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attnum = ANY(t.tgattr::smallint[])
              ORDER BY a.attname::text COLLATE "C"
            ) = expected.column_names
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset($6::jsonb) AS expected(name text, type int, "oldTable" text, "newTable" text)
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_proc p ON p.oid = t.tgfoid
          WHERE c.relnamespace = to_regnamespace(current_schema()) AND c.relname = 'records'
            AND t.tgname = expected.name AND NOT t.tgisinternal AND t.tgenabled = 'O'
            AND t.tgtype = expected.type AND t.tgqual IS NULL AND t.tgnargs = 0
            AND t.tgconstraint = 0 AND t.tgattr::text = ''
            AND t.tgoldtable IS NOT DISTINCT FROM expected."oldTable"
            AND t.tgnewtable IS NOT DISTINCT FROM expected."newTable"
            AND p.pronamespace = c.relnamespace AND p.proname = 'pdpp_touch_connector_summary_records' AND p.pronargs = 0
        )
      )
      AND NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                       WHERE NOT t.tgisinternal AND c.relnamespace = to_regnamespace(current_schema())
                         AND c.relname IN ('records','record_changes','blobs','blob_bindings','run_history',
                                           'retained_size_record_family','retained_size_top_rows')
                         AND t.tgname = 'pdpp_source_revision_' || c.relname)
    ) AS current`, [
      SOURCE_REVISION_ADVANCE_BODY,
      SOURCE_REVISION_SOURCE_ROW_BODY,
      SOURCE_REVISION_INSTANCE_BODY,
      SOURCE_REVISION_MANIFEST_BODY,
      SOURCE_REVISION_RECORDS_BODY,
      JSON.stringify(RECORDS_SOURCE_REVISION_TRIGGERS),
    ]);
  return result.rows[0]?.current === true;
}

async function installPostgresConnectorSummarySourceRevisionPrimitive(scope: SystemScope, client: PoolClient): Promise<void> {
  // The repair advances every connection's source revision, which is install-wide work.
  requireSystemScope(scope);
  const sourceTables = [
    "version_counter",
    "connector_schedules",
    "controller_active_runs",
    // Spine rows are append/delete lifecycle facts. The terminal manifest
    // stamp is an internal INSERT-time correction, so UPDATE is excluded to
    // keep it from double-touching the receipt (SQLite has the same boundary).
    "spine_events",
    "retained_size_connection",
    "retained_size_stream",
    "manifest_write_violations",
  ] as const;
  const legacySourceTables = [
    "records", // Its row trigger; the statement triggers have other names.
    "record_changes",
    "blobs",
    "blob_bindings",
    "run_history",
    "retained_size_record_family",
    "retained_size_top_rows",
  ] as const;
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '30min'");
    await client.query(`
      LOCK TABLE
        connector_instances,
        connector_summary_evidence,
        connectors,
        records,
        version_counter,
        connector_schedules,
        controller_active_runs,
        spine_events,
        retained_size_connection,
        retained_size_stream,
        manifest_write_violations
      IN ACCESS EXCLUSIVE MODE;
    `);
    // Catalog-first inside the locked block: only a missing column alters.
    await ensurePostgresColumns(client, "connector_instances", [
      { definition: "BIGINT NOT NULL DEFAULT 0", name: "source_revision" },
    ]);
    await ensurePostgresColumns(client, "connector_summary_evidence", [
      { definition: "BIGINT", name: "source_revision" },
    ]);
    await client.query("UPDATE connector_instances SET source_revision = 0 WHERE source_revision IS NULL");
    const markerPath = process.env.PDPP_TEST_SOURCE_REVISION_INSTALL_LOCK_PATH;
    if (markerPath) {
      writeFileSync(markerPath, `${process.pid}\n`, "utf8");
    }

    await client.query(`
      DO $do$
      DECLARE
        extra record;
        dependent text;
        drop_kind text;
        trig record;
      BEGIN
        -- Repair every pg_proc row carrying an expected name. Extra overloads
        -- are dropped by prokind; an expected-signature row whose argument
        -- names/defaults/modes or return type drifted cannot be repaired by
        -- CREATE OR REPLACE, so it is dropped (after this install's own
        -- dependent triggers, recreated below) and created fresh. No CASCADE:
        -- any other dependent object fails the install naming that object.
        FOR extra IN
          SELECT p.oid, p.proname, p.prokind,
                 pg_catalog.oidvectortypes(p.proargtypes) AS args,
                 pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
                 (pg_catalog.oidvectortypes(p.proargtypes) = expected.args) AS is_expected_signature,
                 (p.prokind <> 'f'
                  OR p.prorettype <> to_regtype(expected.return_type)
                  OR p.proretset
                  OR p.proargnames IS DISTINCT FROM expected.arg_names
                  OR p.proargmodes IS NOT NULL
                  OR p.proargdefaults IS NOT NULL
                  OR p.pronargdefaults <> 0) AS signature_drifted
            FROM pg_proc p
            JOIN (VALUES
              ('pdpp_advance_connector_summary_source_revision', 'text', 'void', ARRAY['target_id']::text[]),
              ('pdpp_touch_connector_summary_source_row', '', 'trigger', NULL::text[]),
              ('pdpp_touch_connector_summary_records', '', 'trigger', NULL::text[]),
              ('pdpp_touch_connector_summary_instance', '', 'trigger', NULL::text[]),
              ('pdpp_touch_connector_summary_manifest', '', 'trigger', NULL::text[])
            ) AS expected(name, args, return_type, arg_names) ON expected.name = p.proname
           WHERE p.pronamespace = to_regnamespace(current_schema())
             AND (pg_catalog.oidvectortypes(p.proargtypes) <> expected.args
                  OR p.prokind <> 'f'
                  OR p.prorettype <> to_regtype(expected.return_type)
                  OR p.proretset
                  OR p.proargnames IS DISTINCT FROM expected.arg_names
                  OR p.proargmodes IS NOT NULL
                  OR p.proargdefaults IS NOT NULL
                  OR p.pronargdefaults <> 0)
        LOOP
          SELECT found.dependent INTO dependent FROM (
            SELECT pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid) AS dependent
              FROM pg_depend d
             WHERE d.refclassid = 'pg_proc'::regclass
               AND d.refobjid = extra.oid
               AND d.deptype IN ('n', 'e', 'a')
               AND NOT (d.classid = 'pg_proc'::regclass AND d.objid = extra.oid)
               AND NOT (d.classid = 'pg_trigger'::regclass AND EXISTS (
                 SELECT 1 FROM pg_trigger t
                   JOIN pg_class c ON c.oid = t.tgrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE t.oid = d.objid AND n.nspname = current_schema()
                    AND (c.relname, t.tgname) IN (('connector_instances', 'pdpp_source_revision_connector_instances_update'),
                                                ('connectors', 'pdpp_source_revision_connectors_update'),
                                                ('connectors', 'pdpp_source_revision_connectors_insert'),
                                                ('connectors', 'pdpp_source_revision_connectors_delete'),
                                                ('records', 'pdpp_source_revision_records'), ${RECORDS_SOURCE_REVISION_TRIGGERS.map(({ name }) => `('records', '${name}')`).join(", ")},
                                                ('version_counter', 'pdpp_source_revision_version_counter'),
                                                ('connector_schedules', 'pdpp_source_revision_connector_schedules'),
                                                ('controller_active_runs', 'pdpp_source_revision_controller_active_runs'),
                                                ('retained_size_connection', 'pdpp_source_revision_retained_size_connection'),
                                                ('retained_size_stream', 'pdpp_source_revision_retained_size_stream'),
                                                ('manifest_write_violations', 'pdpp_source_revision_manifest_write_violations'),
                                                ('spine_events', 'pdpp_source_revision_spine_events'))))
            UNION ALL
            SELECT 'extension ' || e.extname
              FROM pg_depend d
              JOIN pg_extension e ON e.oid = d.refobjid
             WHERE d.classid = 'pg_proc'::regclass AND d.objid = extra.oid
               AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
          ) found
           LIMIT 1;
          IF dependent IS NOT NULL THEN
            RAISE EXCEPTION 'cannot repair drifted function %(%) in schema %: dependent object % must be removed first',
              extra.proname, extra.args, current_schema(), dependent;
          END IF;
          IF extra.is_expected_signature AND extra.signature_drifted THEN
            -- Drop only this install's own triggers on the drifted function;
            -- they are recreated below in this same transaction.
            BEGIN
              FOR trig IN
                SELECT t.tgname, c.relname, n.nspname AS schema_name
                  FROM pg_trigger t
                  JOIN pg_class c ON c.oid = t.tgrelid
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE t.tgfoid = extra.oid AND NOT t.tgisinternal
                   AND n.nspname = current_schema()
                   AND (c.relname, t.tgname) IN (('connector_instances', 'pdpp_source_revision_connector_instances_update'),
                                                ('connectors', 'pdpp_source_revision_connectors_update'),
                                                ('connectors', 'pdpp_source_revision_connectors_insert'),
                                                ('connectors', 'pdpp_source_revision_connectors_delete'),
                                                ('records', 'pdpp_source_revision_records'), ${RECORDS_SOURCE_REVISION_TRIGGERS.map(({ name }) => `('records', '${name}')`).join(", ")},
                                                ('version_counter', 'pdpp_source_revision_version_counter'),
                                                ('connector_schedules', 'pdpp_source_revision_connector_schedules'),
                                                ('controller_active_runs', 'pdpp_source_revision_controller_active_runs'),
                                                ('retained_size_connection', 'pdpp_source_revision_retained_size_connection'),
                                                ('retained_size_stream', 'pdpp_source_revision_retained_size_stream'),
                                                ('manifest_write_violations', 'pdpp_source_revision_manifest_write_violations'),
                                                ('spine_events', 'pdpp_source_revision_spine_events'))
              LOOP
                EXECUTE format('DROP TRIGGER %I ON %I.%I', trig.tgname, trig.schema_name, trig.relname);
              END LOOP;
            END;
          END IF;
          drop_kind := CASE extra.prokind
            WHEN 'a' THEN 'AGGREGATE'
            WHEN 'p' THEN 'PROCEDURE'
            ELSE 'FUNCTION'
          END;
          EXECUTE format('DROP %s %I.%I(%s)', drop_kind, current_schema(), extra.proname,
          -- A zero-argument aggregate has an empty identity, and DROP AGGREGATE spells it (*).
          CASE WHEN extra.prokind = 'a' AND extra.identity_args = '' THEN '*' ELSE extra.identity_args END);
        END LOOP;
      END
      $do$;

      CREATE OR REPLACE FUNCTION pdpp_advance_connector_summary_source_revision(target_id TEXT)
      RETURNS VOID
      LANGUAGE plpgsql
      AS $function$${SOURCE_REVISION_ADVANCE_BODY}$function$;

      CREATE OR REPLACE FUNCTION pdpp_touch_connector_summary_source_row()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $function$${SOURCE_REVISION_SOURCE_ROW_BODY}$function$;

      CREATE OR REPLACE FUNCTION pdpp_touch_connector_summary_records()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $function$${SOURCE_REVISION_RECORDS_BODY}$function$;

      CREATE OR REPLACE FUNCTION pdpp_touch_connector_summary_instance()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $function$${SOURCE_REVISION_INSTANCE_BODY}$function$;

      CREATE OR REPLACE FUNCTION pdpp_touch_connector_summary_manifest()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $function$${SOURCE_REVISION_MANIFEST_BODY}$function$;

      ALTER FUNCTION pdpp_advance_connector_summary_source_revision(TEXT) VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE COST 100 NOT LEAKPROOF;
      ALTER FUNCTION pdpp_advance_connector_summary_source_revision(TEXT) RESET ALL;
      ALTER FUNCTION pdpp_touch_connector_summary_source_row() VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE COST 100 NOT LEAKPROOF;
      ALTER FUNCTION pdpp_touch_connector_summary_source_row() RESET ALL;
      ALTER FUNCTION pdpp_touch_connector_summary_records() VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE COST 100 NOT LEAKPROOF;
      ALTER FUNCTION pdpp_touch_connector_summary_records() RESET ALL;
      ALTER FUNCTION pdpp_touch_connector_summary_instance() VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE COST 100 NOT LEAKPROOF;
      ALTER FUNCTION pdpp_touch_connector_summary_instance() RESET ALL;
      ALTER FUNCTION pdpp_touch_connector_summary_manifest() VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE COST 100 NOT LEAKPROOF;
      ALTER FUNCTION pdpp_touch_connector_summary_manifest() RESET ALL;
    `);

    // Trigger names intentionally enumerate the source boundary. The instance
    // trigger excludes source_revision itself, preventing recursive self-touches.
    await client.query(`
      DROP TRIGGER IF EXISTS pdpp_source_revision_connector_instances_update ON connector_instances;
      CREATE TRIGGER pdpp_source_revision_connector_instances_update
        AFTER UPDATE OF owner_subject_id, connector_id, display_name, status,
          source_kind, source_binding_key, source_binding_json, created_at,
          updated_at, revoked_at, manifest_generation, record_reset_generation,
          record_identity_generation
        ON connector_instances
        FOR EACH ROW EXECUTE FUNCTION pdpp_touch_connector_summary_instance();

      DROP TRIGGER IF EXISTS pdpp_source_revision_connectors_update ON connectors;
      DROP TRIGGER IF EXISTS pdpp_source_revision_connectors_insert ON connectors;
      DROP TRIGGER IF EXISTS pdpp_source_revision_connectors_delete ON connectors;
      CREATE TRIGGER pdpp_source_revision_connectors_update
        AFTER UPDATE OF connector_id, manifest ON connectors
        FOR EACH ROW EXECUTE FUNCTION pdpp_touch_connector_summary_manifest();
      CREATE TRIGGER pdpp_source_revision_connectors_insert
        AFTER INSERT ON connectors
        FOR EACH ROW EXECUTE FUNCTION pdpp_touch_connector_summary_manifest();
      CREATE TRIGGER pdpp_source_revision_connectors_delete
        AFTER DELETE ON connectors
        FOR EACH ROW EXECUTE FUNCTION pdpp_touch_connector_summary_manifest();
    `);

    for (const table of sourceTables) {
      const trigger = `pdpp_source_revision_${table}`;
      const timing = table === "spine_events" ? "BEFORE" : "AFTER";
      const operations = table === "spine_events" ? "INSERT OR DELETE" : "INSERT OR UPDATE OR DELETE";
      // biome-ignore lint/performance/noAwaitInLoops: trigger DDL must run sequentially inside one transaction.
      await client.query(`
        DROP TRIGGER IF EXISTS ${trigger} ON ${table};
        CREATE TRIGGER ${trigger}
          ${timing} ${operations} ON ${table}
          FOR EACH ROW EXECUTE FUNCTION pdpp_touch_connector_summary_source_row();
      `);
    }

    for (const { event, name, newTable, oldTable } of RECORDS_SOURCE_REVISION_TRIGGERS) {
      const tables = [oldTable && `OLD TABLE AS ${oldTable}`, newTable && `NEW TABLE AS ${newTable}`].filter(Boolean);
      // biome-ignore lint/performance/noAwaitInLoops: trigger DDL must run sequentially inside one transaction.
      await client.query(`
        DROP TRIGGER IF EXISTS ${name} ON records;
        CREATE TRIGGER ${name}
          AFTER ${event} ON records ${tables.length > 0 ? `REFERENCING ${tables.join(" ")}` : ""}
          FOR EACH STATEMENT EXECUTE FUNCTION pdpp_touch_connector_summary_records();
      `);
    }

    for (const table of legacySourceTables) {
      // biome-ignore lint/performance/noAwaitInLoops: obsolete trigger cleanup is part of one ordered migration transaction.
      await client.query(`DROP TRIGGER IF EXISTS pdpp_source_revision_${table} ON ${table}`);
    }

    // A complete reinstall is itself a knowledge boundary. Existing evidence
    // must be rebuilt after the last trigger is present; otherwise a writer
    // could have landed in an installation gap and left a clean-looking row.
    // This install only runs when the steady-state check found drift, so
    // advancing every instance here (saturating like the advance function)
    // invalidates evidence computed while a touch/advance function or
    // trigger was broken, without touching revisions on a steady-state boot.
    // source_revision is excluded from the instance trigger's column list,
    // so this update does not re-enter the touch function.
    await client.query(`
      UPDATE connector_instances
         SET source_revision = CASE
           WHEN source_revision IS NULL THEN 0
           WHEN source_revision < 9223372036854775807::bigint THEN source_revision + 1
           ELSE 9223372036854775807::bigint
         END
    `);
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure must not hide the migration error.
    }
    throw error;
  }
}

function bootstrapLockDelay(attempt: number): number {
  return Math.min(
    POSTGRES_BOOTSTRAP_LOCK_MAX_DELAY_MS,
    POSTGRES_BOOTSTRAP_LOCK_INITIAL_DELAY_MS * 2 ** Math.min(attempt, 4)
  );
}

async function readPostgresDatabaseSize(client: PoolClient): Promise<number | null> {
  try {
    const result = await client.query("SELECT pg_database_size(current_database()) AS bytes");
    const bytes = Number(result.rows[0]?.bytes);
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    // The size probe is advisory. A restricted Postgres role can still run the
    // schema bootstrap, so an unavailable probe must not turn into a boot
    // failure. The resolver uses the populated-database budget when unknown.
    return null;
  }
}

/**
 * Names who is holding the bootstrap lock, for the timeout error only.
 *
 * A bare "timed out" tells an operator nothing actionable: the server exits,
 * the supervisor restarts it, and the next attempt times out on the same
 * unnamed holder. Observed cost, 2026-08-17: a wedged `DELETE FROM records`
 * left over from a killed process held a conflicting lock on
 * `connector_instances`, so every boot queued behind it and the reference
 * listener never bound. Rolling the image back did not help, because the
 * blocker lived in Postgres rather than in the container. Diagnosing it by
 * hand took ~20 minutes of downtime; Postgres could have answered in one
 * query.
 *
 * Best-effort and deliberately non-fatal: this runs on a path that is
 * already failing, so a diagnostic that throws would replace a useful error
 * with a worse one. Truncated, and reports only pid/state/wait event and how
 * long the statement has run -- never query text, which can carry record
 * values.
 */
async function describeBootstrapLockHolders(client: PoolClient): Promise<string> {
  try {
    const result = await client.query(
      `SELECT a.pid, a.state, a.wait_event_type, round(extract(epoch FROM now() - a.query_start)) AS seconds
       FROM pg_locks l JOIN pg_stat_activity a USING (pid)
       WHERE l.locktype = 'advisory' AND l.objid = $2 AND l.granted AND a.pid <> pg_backend_pid()
       LIMIT 5`,
      POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK
    );
    if (result.rows.length === 0) {
      return " No advisory-lock holder was visible; the contention may be a table-level lock from another session.";
    }
    const held = result.rows
      .map(
        (row) =>
          `pid ${row.pid} (${row.state ?? "unknown"}${row.wait_event_type ? `, waiting on ${row.wait_event_type}` : ""}, ${row.seconds ?? "?"}s)`
      )
      .join(", ");
    return ` Held by: ${held}. Terminate the blocking session, or wait for it to finish, before restarting.`;
  } catch {
    return "";
  }
}

/**
 * Cancels derived-index maintenance that holds the bootstrap key in shared
 * mode, in this database only. Maintenance is rebuildable work and records the
 * cancellation as a failed window; the schema bootstrap gates the listener.
 * Observed cost of waiting instead: a 41-minute VACUUM of a 14 GB
 * semantic_search_blob held its ShareUpdateExclusiveLock, the boot batch
 * queued for an AccessExclusiveLock on the same table, and the app served 503
 * for six minutes until an operator cancelled the VACUUM.
 *
 * Called on every failed poll: a cancel that reaches a maintenance session
 * between two statements has no effect, and the next poll repeats it.
 */
interface MaintenanceCancellationLog {
  cancelledPids: Set<number>;
  failureLogged: boolean;
}

async function cancelDerivedIndexMaintenanceBlockingBootstrap(
  client: PoolClient,
  log: StorageLog,
  logged: MaintenanceCancellationLog
): Promise<void> {
  try {
    // The holders are filtered in a materialized CTE so pg_cancel_backend runs
    // only on rows that passed every predicate.
    const result = await client.query<{ cancelled: boolean; pid: number }>(
      `WITH holders AS MATERIALIZED (
         SELECT l.pid
           FROM pg_locks AS l
          WHERE l.locktype = 'advisory'
            AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND l.classid = $1::int::oid
            AND l.objid = $2::int::oid
            AND l.objsubid = 2
            AND l.mode = 'ShareLock'
            AND l.granted
            AND l.pid <> pg_backend_pid()
       )
       SELECT pid, pg_cancel_backend(pid) AS cancelled FROM holders`,
      POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK
    );
    for (const row of result.rows.filter((holder) => holder.cancelled && !logged.cancelledPids.has(holder.pid))) {
      logged.cancelledPids.add(row.pid);
      log(`postgres bootstrap cancelled derived-index maintenance in backend pid ${row.pid} to proceed`);
    }
  } catch (error) {
    // A role without permission to signal the holder keeps the old behavior:
    // wait for the lock within the bootstrap budget.
    if (!logged.failureLogged) {
      logged.failureLogged = true;
      const reason = error instanceof Error ? error.message : String(error);
      log(`postgres bootstrap could not cancel derived-index maintenance: ${reason}`);
    }
  }
}

interface BootstrapLockWaitOptions {
  budget: PostgresBootstrapLockBudget;
  log?: StorageLog;
  now?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
}

async function acquirePostgresBootstrapLock(
  client: PoolClient,
  {
    budget,
    log = NOOP_STORAGE_LOG,
    now = () => performance.now(),
    sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
  }: BootstrapLockWaitOptions
): Promise<void> {
  const startedAt = now();
  const deadline = startedAt + budget.timeoutMs;
  let attempt = 0;
  let nextProgressAt = startedAt;
  const maintenanceCancellationLog: MaintenanceCancellationLog = { cancelledPids: new Set(), failureLogged: false };

  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: This is the bounded polling loop whose deadline is the behavior under test.
    const result = await client.query(
      "SELECT pg_try_advisory_lock($1, $2) AS locked",
      POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK
    );
    if (result.rows[0]?.locked === true) {
      log(`postgres bootstrap lock acquired after ${now() - startedAt}ms (attempt=${attempt})`);
      return;
    }

    await cancelDerivedIndexMaintenanceBlockingBootstrap(client, log, maintenanceCancellationLog);

    // pg_try_advisory_lock completes before this application-side sleep. A
    // contender therefore has no active virtual transaction that could block
    // CREATE/DROP INDEX CONCURRENTLY in the lock holder.
    const current = now();
    const remainingMs = deadline - current;
    if (remainingMs <= 0) {
      break;
    }
    if (current >= nextProgressAt) {
      log(
        `postgres bootstrap lock waiting (attempt=${attempt}, elapsed_ms=${current - startedAt}, remaining_ms=${remainingMs}, database_size_bytes=${budget.databaseSizeBytes ?? "unknown"})`
      );
      nextProgressAt = current + POSTGRES_BOOTSTRAP_LOCK_PROGRESS_INTERVAL_MS;
    }
    await sleep(Math.min(bootstrapLockDelay(attempt), remainingMs));
    attempt += 1;
  }

  throw new Error(
    `Timed out waiting for PostgreSQL bootstrap serialization lock after ${budget.timeoutMs}ms.${await describeBootstrapLockHolders(client)}`
  );
}

/** Test-only seam for the real deadline loop; production uses bootstrapPostgresSchema. */
export function __acquirePostgresBootstrapLockForTest(
  client: PoolClient,
  options: BootstrapLockWaitOptions
): Promise<void> {
  return acquirePostgresBootstrapLock(client, options);
}

async function hasPgvectorExtension(client: PoolClient): Promise<boolean> {
  const result = await client.query("SELECT 1 FROM pg_extension WHERE extname = 'vector' LIMIT 1");
  return (result.rowCount ?? 0) > 0;
}

async function detectPgSearchExtension(client: PoolClient): Promise<boolean> {
  try {
    const result = await client.query("SELECT 1 FROM pg_available_extensions WHERE name = 'pg_search' LIMIT 1");
    return (result.rowCount ?? 0) > 0;
  } catch {
    return false;
  }
}

async function postgresColumnUdtName(client: PoolClient, table: string, column: string): Promise<string | null> {
  const result = await client.query(
    `SELECT udt_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = $1
        AND column_name = $2
      LIMIT 1`,
    [table, column]
  );
  return result.rows[0]?.udt_name ?? null;
}

async function detectSemanticIterativeScanSupport(client: PoolClient): Promise<boolean> {
  // `hnsw.iterative_scan` exists from pgvector 0.8. SET + RESET outside a
  // transaction is harmless on this short-lived bootstrap client.
  try {
    await client.query("SET hnsw.iterative_scan = strict_order");
    await client.query("RESET hnsw.iterative_scan");
    return true;
  } catch {
    return false;
  }
}

async function setSemanticHnswStatementTimeout(client: PoolClient, deadline: number): Promise<void> {
  const remainingMs = Math.floor(deadline - Date.now());
  if (remainingMs <= 0) {
    throw new Error("semantic HNSW maintenance attempt deadline exceeded");
  }
  await client.query(`SET statement_timeout = ${remainingMs}`);
}

async function retireGlobalSemanticEmbeddingHnswIndex(
  client: PoolClient,
  log: StorageLog,
  metadataBudgetMs: number,
  initialRowsPerSecond: number | null,
  buildFailures: SemanticHnswBuildFailures
): Promise<void> {
  let deadline = Date.now() + metadataBudgetMs;
  await setSemanticHnswStatementTimeout(client, deadline);
  const current = await client.query(SEMANTIC_HNSW_INDEX_SHAPE_QUERY, [SEMANTIC_HNSW_INDEX_NAME]);
  const global = readSemanticHnswIndexShape(current.rows[0]);
  if (!global) return; // A fresh database never builds the global index, or pays for this inventory.
  if (global.tableName !== "semantic_search_blob") {
    throw new Error("global semantic index name belongs to another table; left unchanged");
  }
  if (process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MAX_CONNECTIONS?.trim() === "0") {
    log("[PDPP] Semantic index maintenance: kept global index because the per-connection builder is disabled");
    return;
  }

  const inventory = () => client.query<{ connector_instance_id: string; indexed_rows: string }>(
    `SELECT connector_instance_id, COUNT(*)::text AS indexed_rows FROM semantic_search_blob
      WHERE vector_dims(embedding) = ${SEMANTIC_VECTOR_INDEXED_DIMENSIONS}
      GROUP BY connector_instance_id HAVING COUNT(*) >= $1::bigint
      ORDER BY connector_instance_id`,
    [semanticHotHnswMinRows()]
  );
  // The builder uses a retention estimate. Retire only after an exact vector
  // inventory check, not because the estimate and build receipts looked good.
  // The estimate can also miss an eligible connection entirely (its size rows
  // say 0 while its vectors are real), and the builder runs once per startup,
  // so a missing partial found here is built here, through the same
  // per-connection build the candidate loop uses, with the exact count as the
  // size estimate. The exact inventory stays the authority: retirement still
  // requires every connection it names to verify afterwards.
  await setSemanticHnswStatementTimeout(client, deadline);
  const before = (await inventory()).rows;
  const missing: typeof before = [];
  await before.reduce(async (previous, row) => {
    await previous;
    await setSemanticHnswStatementTimeout(client, deadline);
    const predicate = semanticHotHnswPredicate(row.connector_instance_id);
    const indexes = await client.query(SEMANTIC_INSTANCE_HNSW_SHAPE_QUERY, [SEMANTIC_HOT_HNSW_INDEX_PREFIX, predicate]);
    if (!indexes.rows.some((index) => isSemanticHnswIndexUsable(readSemanticHnswIndexShape(index), predicate))) {
      missing.push(row);
    }
  }, Promise.resolve());

  let after: string[];
  if (missing.length > 0) {
    log(
      `[PDPP] Semantic index maintenance: building missing per-connection indexes before retiring the global index: ${missing
        .map((row) => row.connector_instance_id)
        .join(", ")}`
    );
    const names = new Map<string, number>();
    for (const row of before) {
      const name = semanticHotHnswIndexName(row.connector_instance_id);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    // Builds run one at a time on this client, under the maintenance advisory
    // lock the caller holds, outside any transaction (CREATE INDEX
    // CONCURRENTLY requires that). The session lock_timeout bounds each lock
    // wait; each build gets the candidate budget for its exact row count
    // rather than whatever is left of the inventory deadline, and each
    // metadata phase gets a fresh metadata deadline, as in the candidate loop.
    let rowsPerSecond = initialRowsPerSecond;
    const failures: { instance: string; error: unknown }[] = [];
    await missing.reduce(async (previous, row) => {
      await previous;
      try {
        rowsPerSecond = await ensureSemanticHotHnswIndex(client, log, {
          instance: row.connector_instance_id,
          estimatedRows: row.indexed_rows,
          metadataBudgetMs,
          rowsPerSecond,
          buildFailures,
          nameCollision: (names.get(semanticHotHnswIndexName(row.connector_instance_id)) ?? 0) > 1,
        });
      } catch (error) {
        failures.push({ instance: row.connector_instance_id, error });
        log(
          `[PDPP] Semantic index maintenance: hot-source index ${semanticHotHnswIndexName(row.connector_instance_id)} pending retry: ${postgresMaintenanceErrorMessage(error)}`
        );
      }
    }, Promise.resolve());

    deadline = Date.now() + metadataBudgetMs;
    await setSemanticHnswStatementTimeout(client, deadline);
    const afterRows = (await inventory()).rows;
    after = afterRows.map((row) => row.connector_instance_id);
    const stillMissing: string[] = [];
    await afterRows.reduce(async (previous, row) => {
      await previous;
      await setSemanticHnswStatementTimeout(client, deadline);
      const predicate = semanticHotHnswPredicate(row.connector_instance_id);
      const indexes = await client.query(SEMANTIC_INSTANCE_HNSW_SHAPE_QUERY, [SEMANTIC_HOT_HNSW_INDEX_PREFIX, predicate]);
      if (!indexes.rows.some((index) => isSemanticHnswIndexUsable(readSemanticHnswIndexShape(index), predicate))) {
        stillMissing.push(row.connector_instance_id);
      }
    }, Promise.resolve());
    if (stillMissing.length > 0) {
      const firstFailure = failures[0]
        ? `; first build failure (${failures[0].instance}): ${postgresMaintenanceErrorMessage(failures[0].error)}`
        : "";
      log(
        `[PDPP] Semantic index maintenance: kept global index; eligible connections still lack a verified partial: ${stillMissing.join(", ")}`
      );
      throw new Error(
        `kept global semantic index because an eligible connection lacks a verified partial: ${stillMissing.join(", ")}${firstFailure}`
      );
    }
  } else {
    await setSemanticHnswStatementTimeout(client, deadline);
    after = (await inventory()).rows.map((row) => row.connector_instance_id);
  }

  const beforeIds = before.map((row) => row.connector_instance_id);
  const changed = [
    ...beforeIds.filter((instance) => !after.includes(instance)),
    ...after.filter((instance) => !beforeIds.includes(instance)),
  ];
  if (changed.length > 0) {
    log(
      `[PDPP] Semantic index maintenance: kept global index; eligible connections changed during verification: ${changed.join(", ")}`
    );
    throw new Error(
      `kept global semantic index because eligible connections changed during verification: ${changed.join(", ")}`
    );
  }

  await setSemanticHnswStatementTimeout(client, deadline);
  await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${sqlIdentifier(SEMANTIC_HNSW_INDEX_NAME)}`);
  log(`[PDPP] Semantic index maintenance: retired the global index after verifying ${after.length} connection indexes`);
}

function sqlIdentifier(value: string): string {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function sqlLiteral(value: string): string {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function semanticHotHnswIndexName(connectorInstanceId: string): string {
  return `${SEMANTIC_HOT_HNSW_INDEX_PREFIX}${createHash("md5").update(connectorInstanceId).digest("hex").slice(0, 16)}`;
}

function semanticHotWorkMemKiB(rows: number): number {
  const rawCeiling = process.env.PDPP_PG_SEMANTIC_INDEX_MAINTENANCE_WORK_MEM ?? "1GB";
  const match = /^(\d+)(kB|MB|GB)$/.exec(rawCeiling);
  const unit = match?.[2] === "GB" ? 1024 * 1024 : match?.[2] === "MB" ? 1024 : 1;
  const configured = match ? Number(match[1]) * unit : 1024 * 1024;
  // PostgreSQL caps maintenance_work_mem at 2147483647 kB.
  const ceiling = configured > 2_147_483_647 ? 2_147_483_647 : configured > 0 ? configured : 1024 * 1024;
  // Budget 3.1 kB per vector plus 20%, rounding to KiB. Aim for at least 256 MiB without exceeding the explicit ceiling.
  const estimate = Math.ceil((rows * 3720) / 1024);
  return Math.min(Math.max(estimate, 256 * 1024), ceiling);
}

const SEMANTIC_HNSW_BUILD_BUDGET_CAP_MS = 12 * 60 * 60 * 1_000;

export function semanticHnswCandidateBudgetMs(rows: number, measured: number | null, floor: number): number {
  const rate = measured !== null && Number.isFinite(measured) && measured > 0 ? Math.max(1, measured) : 400;
  return Math.min(SEMANTIC_HNSW_BUILD_BUDGET_CAP_MS, Math.max(floor, Math.ceil((Math.max(0, rows) / rate) * 2_000)));
}

/** One connection's remembered build timeouts: how many, and when the next try may start. */
export interface SemanticHnswBuildFailure {
  failures: number;
  nextAttemptAtMs: number;
}

type SemanticHnswBuildFailures = Map<string, SemanticHnswBuildFailure>;

const SEMANTIC_HNSW_TIMEOUT_WAIT_BASE_MS = 60 * 60 * 1_000;
const SEMANTIC_HNSW_TIMEOUT_WAIT_CAP_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * After `failures` builds that ran out of time, how long to wait before the
 * next try and how long that try may take. The wait doubles from an hour to
 * a week; the budget doubles from the row-sized budget until the cap (an
 * explicit operator timeout is that cap, so then only the wait grows). A
 * build that is cancelled at the same budget at every start otherwise burns
 * the same hours at every start and can never finish.
 */
export function semanticHnswBuildRetryPlan({
  baseBudgetMs,
  capMs,
  failures,
}: {
  baseBudgetMs: number;
  capMs: number;
  failures: number;
}): { budgetMs: number; waitMs: number } {
  const count = Number.isFinite(failures) ? Math.max(0, Math.floor(failures)) : 0;
  return {
    budgetMs: Math.min(capMs, baseBudgetMs * 2 ** Math.min(count, 20)),
    waitMs:
      count === 0
        ? 0
        : Math.min(
            SEMANTIC_HNSW_TIMEOUT_WAIT_CAP_MS,
            SEMANTIC_HNSW_TIMEOUT_WAIT_BASE_MS * 2 ** Math.min(count - 1, 20)
          ),
  };
}

function isSemanticHnswStatementTimeout(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return code === "57014" || /statement timeout|canceling statement/i.test(message);
}

/**
 * The timeout memory lives in one JSONB column on the existing
 * `semantic_hnsw_index_build` row, added by the same ensure-columns step
 * that added `build_rows_per_second`; no new table.
 */
async function readSemanticHnswBuildFailures(client: PoolClient): Promise<SemanticHnswBuildFailures> {
  const result = await client.query<{ build_failures: unknown }>(
    "SELECT build_failures FROM semantic_hnsw_index_build WHERE build_key = 'semantic_hnsw'"
  );
  const raw = result.rows[0]?.build_failures;
  const failures: SemanticHnswBuildFailures = new Map();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [instance, entry] of Object.entries(raw as Record<string, unknown>)) {
      if (entry && typeof entry === "object") {
        const { failures: count, nextAttemptAtMs } = entry as { failures?: unknown; nextAttemptAtMs?: unknown };
        if (
          typeof count === "number" &&
          Number.isFinite(count) &&
          count > 0 &&
          typeof nextAttemptAtMs === "number" &&
          Number.isFinite(nextAttemptAtMs)
        ) {
          failures.set(instance, { failures: Math.floor(count), nextAttemptAtMs });
        }
      }
    }
  }
  return failures;
}

async function writeSemanticHnswBuildFailures(
  client: PoolClient,
  failures: SemanticHnswBuildFailures
): Promise<void> {
  await client.query(
    "UPDATE semantic_hnsw_index_build SET build_failures = $1::jsonb WHERE build_key = 'semantic_hnsw'",
    [JSON.stringify(Object.fromEntries(failures))]
  );
}

/** Bytes one indexed vector takes in the new index, the work-memory estimate's per-row figure. */
const SEMANTIC_HNSW_INDEX_BYTES_PER_ROW = 3720;

/**
 * Room for the new index beside the old one, which stays until the new one
 * verifies. `freeBytes` is null when the volume cannot be measured from
 * here; then nothing changes but one log line, because a build that might
 * fit is better than no index for certain.
 */
export function semanticHnswDiskRoomDecision({
  estimatedRows,
  freeBytes,
}: {
  estimatedRows: number;
  freeBytes: number | null;
}): { action: "build" | "defer" | "unknown"; requiredBytes: number } {
  const requiredBytes = Math.ceil(Math.max(0, estimatedRows) * SEMANTIC_HNSW_INDEX_BYTES_PER_ROW);
  if (freeBytes === null || !Number.isFinite(freeBytes)) {
    return { action: "unknown", requiredBytes };
  }
  return { action: freeBytes >= requiredBytes ? "build" : "defer", requiredBytes };
}

/**
 * Free bytes on the database's data volume, as far as this process can
 * tell: `PDPP_PG_DISK_PATH` when set, else the server's `data_directory`
 * when the server shows it and the path is visible here (the relation-key
 * builder measures the same way). Null when it cannot be told.
 */
export async function postgresFreeDiskBytes(client: Pick<PoolClient, "query"> = getPostgresPool()): Promise<number | null> {
  let dataDir = process.env.PDPP_PG_DISK_PATH ?? null;
  if (!dataDir) {
    const shown = await client
      .query<{ data_directory: string }>("SHOW data_directory")
      .catch(() => null);
    dataDir = shown?.rows[0]?.data_directory ?? null;
  }
  if (!dataDir) {
    return null;
  }
  try {
    const stats = await statfs(dataDir);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

/** The catalog facts the orphan sweep judges one hot-prefix index by. */
export interface SemanticHnswHotIndexCatalogRow {
  accessMethod: string;
  indexExpression: string | null;
  keyColumnCount: number;
  name: string;
  operatorClass: string | null;
  predicate: string | null;
  tableName: string;
  totalColumnCount: number;
}

function semanticHotHnswPredicateInstance(predicate: string | null): string | null {
  if (!predicate) {
    return null;
  }
  const match = new RegExp(
    `^\\(\\(connector_instance_id = '((?:[^']|'')*)'::text\\) AND \\(vector_dims\\(embedding\\) = ${SEMANTIC_VECTOR_INDEXED_DIMENSIONS}\\)\\)$`
  ).exec(predicate);
  return match?.[1] ? match[1].replaceAll("''", "'") : null;
}

/**
 * Hot indexes this builder made for a connection that no longer exists.
 * Only an index whose name, table, method, expression, operator class and
 * predicate are exactly the builder's own for that connection is named;
 * anything else is left alone. A connection that only shrank is still in
 * `existingInstanceIds`, so its index stays: it may grow again.
 */
export function semanticHnswOrphanHotIndexNames(
  rows: readonly SemanticHnswHotIndexCatalogRow[],
  existingInstanceIds: ReadonlySet<string>
): string[] {
  return rows.flatMap((row) => {
    const instance = semanticHotHnswPredicateInstance(row.predicate);
    if (!instance || existingInstanceIds.has(instance)) {
      return [];
    }
    const expected = semanticHotHnswIndexName(instance);
    const builderMade =
      (row.name === expected || row.name === `${expected}_dense`) &&
      row.tableName === "semantic_search_blob" &&
      row.accessMethod === "hnsw" &&
      row.keyColumnCount === 1 &&
      row.totalColumnCount === 1 &&
      row.operatorClass === SEMANTIC_HNSW_CANONICAL_OPERATOR_CLASS &&
      row.indexExpression === SEMANTIC_HNSW_CANONICAL_EXPRESSION &&
      row.predicate === semanticHotHnswPredicate(instance);
    return builderMade ? [row.name] : [];
  });
}

const SEMANTIC_HNSW_ORPHAN_DROP_LIMIT = 50;

/**
 * Remove hot indexes whose connection is gone, a bounded number per start.
 * A connection counts as existing while it is in the instance or size
 * tables or still has stored rows; only when none of those knows it is the
 * index dropped, so an uncertain case keeps its index.
 */
async function sweepOrphanSemanticHotHnswIndexes(
  scope: SystemScope,
  client: PoolClient,
  log: StorageLog,
  metadataBudgetMs: number
): Promise<unknown[]> {
  requireSystemScope(scope);
  const failures: unknown[] = [];
  await setSemanticHnswStatementTimeout(client, Date.now() + metadataBudgetMs);
  const catalog = await client.query(
    `${SEMANTIC_HNSW_INDEX_SHAPE_SELECT} AND left(idx.relname, length($1)) = $1 ORDER BY idx.relname`,
    [SEMANTIC_HOT_HNSW_INDEX_PREFIX]
  );
  if (catalog.rows.length === 0) {
    return failures;
  }
  await setSemanticHnswStatementTimeout(client, Date.now() + metadataBudgetMs);
  const known = await client.query<{ connector_instance_id: string }>(
    `SELECT connector_instance_id FROM connector_instances
     UNION SELECT connector_instance_id FROM retained_size_stream
     UNION SELECT connector_instance_id FROM retained_size_connection`
  );
  const existing = new Set(known.rows.map((row) => row.connector_instance_id));
  const rows: SemanticHnswHotIndexCatalogRow[] = catalog.rows.map((row) => {
    const shape = readSemanticHnswIndexShape(row);
    return {
      accessMethod: shape?.accessMethod ?? "",
      indexExpression: shape?.indexExpression ?? null,
      keyColumnCount: shape?.keyColumnCount ?? 0,
      name: String(row.index_name),
      operatorClass: shape?.operatorClass ?? null,
      predicate: shape?.indexPredicate ?? null,
      tableName: shape?.tableName ?? "",
      totalColumnCount: shape?.totalColumnCount ?? 0,
    };
  });
  const orphans: string[] = [];
  await semanticHnswOrphanHotIndexNames(rows, existing).reduce(async (previous, name) => {
    await previous;
    const instance = semanticHotHnswPredicateInstance(rows.find((row) => row.name === name)?.predicate ?? null);
    if (!instance) {
      return;
    }
    await setSemanticHnswStatementTimeout(client, Date.now() + metadataBudgetMs);
    const stored = await client.query("SELECT 1 FROM semantic_search_blob WHERE connector_instance_id = $1 LIMIT 1", [
      instance,
    ]);
    if ((stored.rowCount ?? 0) === 0) {
      orphans.push(name);
    }
  }, Promise.resolve());
  const dropping = orphans.slice(0, SEMANTIC_HNSW_ORPHAN_DROP_LIMIT);
  await dropping.reduce(async (previous, name) => {
    await previous;
    try {
      await setSemanticHnswStatementTimeout(client, Date.now() + metadataBudgetMs);
      log(`[PDPP] Semantic index maintenance: dropping hot-source index ${name}: its connection no longer exists`);
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${sqlIdentifier(name)}`);
    } catch (error) {
      failures.push(error);
      log(
        `[PDPP] Semantic index maintenance: could not drop orphan hot-source index ${name}: ${postgresMaintenanceErrorMessage(error)}`
      );
    }
  }, Promise.resolve());
  if (orphans.length > dropping.length) {
    log(
      `[PDPP] Semantic index maintenance: ${orphans.length - dropping.length} more orphan hot-source indexes left for a later start (bounded sweep)`
    );
  }
  return failures;
}

/**
 * Build (or verify) one connection's partial HNSW index. This is the single
 * build path for both callers: the candidate loop, which sizes candidates
 * from the retention estimate, and the global-index retirer, which sizes the
 * connections its exact inventory found missing from that exact count.
 * A usable index that is not dense keeps answering searches until its dense
 * successor is ready, and for good in a source over the limit. Returns the updated measured build rate.
 */
async function ensureSemanticHotHnswIndex(
  client: PoolClient,
  log: StorageLog,
  {
    instance,
    estimatedRows,
    metadataBudgetMs,
    rowsPerSecond,
    buildFailures,
    nameCollision,
  }: {
    instance: string;
    estimatedRows: string;
    metadataBudgetMs: number;
    rowsPerSecond: number | null;
    buildFailures: SemanticHnswBuildFailures;
    nameCollision: boolean;
  }
): Promise<number | null> {
  const indexName = semanticHotHnswIndexName(instance);
  const predicate = semanticHotHnswPredicate(instance);
  const estimated = Number(estimatedRows);
  const wantsDense = estimated <= SEMANTIC_HNSW_DENSE_MAX_ROWS;
  const buildOptions = wantsDense ? SEMANTIC_HNSW_DENSE_OPTIONS : SEMANTIC_HNSW_ORDINARY_OPTIONS;
  let deadline = Date.now() + metadataBudgetMs;
  // A verified index clears the timeout memory: the next build, if one is
  // ever needed again, starts from the row-sized budget.
  const clearFailure = async () => {
    if (!buildFailures.delete(instance)) {
      return;
    }
    deadline = Date.now() + metadataBudgetMs;
    await setSemanticHnswStatementTimeout(client, deadline);
    await writeSemanticHnswBuildFailures(client, buildFailures);
  };
  await setSemanticHnswStatementTimeout(client, deadline);
  const readMatching = () => client.query(SEMANTIC_INSTANCE_HNSW_SHAPE_QUERY, [SEMANTIC_HOT_HNSW_INDEX_PREFIX, predicate]);
  const candidates = await readMatching();
  const usable = candidates.rows.flatMap((row) => {
    const shape = readSemanticHnswIndexShape(row);
    return isSemanticHnswIndexUsable(shape, predicate) ? [{ dense: shape?.dense === true, name: String(row.index_name) }] : [];
  });
  const thin = usable.filter((index) => !index.dense).map((index) => index.name);
  const dropAll = (names: readonly string[], why: string) =>
    names.reduce(async (preceding, name) => {
      await preceding;
      await setSemanticHnswStatementTimeout(client, deadline);
      log(`[PDPP] Semantic index maintenance: dropping ${why.replace("%", `hot-source index ${name}`)}`);
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${sqlIdentifier(name)}`);
    }, Promise.resolve());
  const replaced = "%, a denser one replaces it";
  if (usable.length > thin.length) {
    await dropAll(thin, replaced); // Left when the server stopped between a build and this drop.
    await clearFailure();
    return rowsPerSecond; // A verified old name is already enough.
  }
  if (nameCollision) {
    throw new Error(`hot index name collision at ${indexName}; existing indexes left unchanged`);
  }
  const expectedByName = await client.query(SEMANTIC_HNSW_INDEX_SHAPE_QUERY, [indexName]);
  const existing = readSemanticHnswIndexShape(expectedByName.rows[0]);
  if (existing && existing.tableName !== "semantic_search_blob") {
    throw new Error(`index name ${indexName} is already used by another table; it was not dropped`);
  }
  const leftovers = new Set<string>();
  if (existing && !thin.includes(indexName)) leftovers.add(indexName);
  for (const item of candidates.rows) {
    const shape = readSemanticHnswIndexShape(item);
    const name = item.index_name;
    if (shape?.tableName === "semantic_search_blob" && typeof name === "string" && name.startsWith(SEMANTIC_HOT_HNSW_INDEX_PREFIX) && !thin.includes(name)) {
      leftovers.add(name);
    }
  }
  await dropAll([...leftovers], "unusable % (shape or predicate mismatch)");
  if (thin.length > 0 && !wantsDense) {
    await clearFailure();
    return rowsPerSecond;
  }
  const buildName = thin.includes(indexName) ? `${indexName}_dense` : indexName;
  const workMem = semanticHotWorkMemKiB(estimated);
  const failure = buildFailures.get(instance);
  if (failure && failure.nextAttemptAtMs > Date.now()) {
    const message =
      `hot-source index ${buildName} build ran out of time ${failure.failures} time(s); ` +
      `not tried again until ${new Date(failure.nextAttemptAtMs).toISOString()}`;
    log(`[PDPP] Semantic index maintenance: ${message}`);
    throw new Error(message);
  }
  const configuredTimeout = configuredPostgresSemanticHnswBuildTimeoutMs();
  const baseBudgetMs =
    configuredTimeout ?? semanticHnswCandidateBudgetMs(estimated, rowsPerSecond, metadataBudgetMs);
  const budgetCapMs = configuredTimeout ?? SEMANTIC_HNSW_BUILD_BUDGET_CAP_MS;
  const budgetMs = semanticHnswBuildRetryPlan({
    baseBudgetMs,
    capMs: budgetCapMs,
    failures: failure?.failures ?? 0,
  }).budgetMs;
  deadline = Date.now() + metadataBudgetMs;
  await setSemanticHnswStatementTimeout(client, deadline);
  const disk = semanticHnswDiskRoomDecision({
    estimatedRows: estimated,
    freeBytes: await postgresFreeDiskBytes(client),
  });
  if (disk.action === "unknown") {
    log(
      `[PDPP] Semantic index maintenance: free disk space for hot-source index ${buildName} cannot be told from here; building anyway`
    );
  } else if (disk.action === "defer") {
    const message =
      `hot-source index ${buildName} build put off: the new index beside the old one is estimated at ` +
      `${disk.requiredBytes} bytes and less than that is free on the data volume`;
    log(`[PDPP] Semantic index maintenance: ${message}`);
    throw new Error(message);
  }
  log(
    `[PDPP] Semantic index maintenance: building hot-source index ${buildName} (${estimatedRows} rows, maintenance_work_mem=${workMem}kB, budget=${budgetMs}ms)`
  );
  let buildError: unknown;
  let buildElapsed = 0;
  try {
    await client.query(`SET maintenance_work_mem = '${workMem}kB'`);
    await client.query("SET max_parallel_maintenance_workers = 0");
    const buildStarted = Date.now();
    await setSemanticHnswStatementTimeout(client, buildStarted + budgetMs);
    await client.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${sqlIdentifier(buildName)}
         ON semantic_search_blob
         USING hnsw ((embedding::vector(${SEMANTIC_VECTOR_INDEXED_DIMENSIONS})) vector_cosine_ops)
         WITH (m = ${buildOptions.m}, ef_construction = ${buildOptions.ef_construction})
         WHERE connector_instance_id = ${sqlLiteral(instance)}
           AND vector_dims(embedding) = ${SEMANTIC_VECTOR_INDEXED_DIMENSIONS}`
    );
    buildElapsed = Math.max(1, Date.now() - buildStarted);
  } catch (error) {
    buildError = error;
  } finally {
    try {
      await client.query("RESET max_parallel_maintenance_workers");
    } finally {
      await client.query("RESET maintenance_work_mem");
    }
  }
  if (buildError && isSemanticHnswStatementTimeout(buildError)) {
    // Remember the timeout before anything else can fail: the next start
    // waits, then tries with a longer budget if the cap allows.
    const count = (failure?.failures ?? 0) + 1;
    const waitMs = semanticHnswBuildRetryPlan({ baseBudgetMs, capMs: budgetCapMs, failures: count }).waitMs;
    const nextAttemptAtMs = Date.now() + waitMs;
    buildFailures.set(instance, { failures: count, nextAttemptAtMs });
    deadline = Date.now() + metadataBudgetMs;
    await setSemanticHnswStatementTimeout(client, deadline).catch(() => undefined);
    await writeSemanticHnswBuildFailures(client, buildFailures).catch((error: unknown) => {
      log(
        `[PDPP] Semantic index maintenance: could not remember the timed-out build of ${buildName}: ${postgresMaintenanceErrorMessage(error)}`
      );
    });
    log(
      `[PDPP] Semantic index maintenance: hot-source index ${buildName} build ran out of time ` +
        `(budget ${budgetMs}ms, failure ${count}); next try at ${new Date(nextAttemptAtMs).toISOString()} ` +
        `with a longer budget if the cap allows`
    );
  }
  deadline = Date.now() + metadataBudgetMs;
  await setSemanticHnswStatementTimeout(client, deadline);
  const built = await readMatching();
  const result = built.rows.find((r) => r.index_name === buildName && r.table_name === "semantic_search_blob");
  const builtShape = readSemanticHnswIndexShape(result);
  if (!(isSemanticHnswIndexUsable(builtShape, predicate) && (builtShape?.dense || !wantsDense))) {
    if (result) {
      await setSemanticHnswStatementTimeout(client, deadline);
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${sqlIdentifier(buildName)}`);
    }
    throw buildError ?? new Error(`hot-source index ${buildName} did not pass the read gate after build`);
  }
  await dropAll(thin, replaced);
  await clearFailure();
  if (buildElapsed > 0 && estimated > 0 && Number.isFinite(estimated)) {
    const measured = estimated / (buildElapsed / 1_000);
    // Keep the slower observed rate; a tiny build must not reset the
    // budget for a candidate large enough to spill to disk.
    const updatedRowsPerSecond = rowsPerSecond === null ? measured : Math.min(rowsPerSecond, measured);
    await client.query("UPDATE semantic_hnsw_index_build SET build_rows_per_second = $1 WHERE build_key = 'semantic_hnsw'", [updatedRowsPerSecond]);
    log(`[PDPP] Semantic index maintenance: completed ${buildName}: ~${estimated} rows in ${(buildElapsed / 1_000).toFixed(1)}s (~${measured.toFixed(1)} rows/s)`);
    return updatedRowsPerSecond;
  }
  return rowsPerSecond;
}

async function ensureSemanticHotHnswIndexes(
  scope: SystemScope,
  client: PoolClient,
  log: StorageLog,
  metadataBudgetMs: number,
  initialRowsPerSecond: number | null,
  buildFailures: SemanticHnswBuildFailures
): Promise<number | null> {
  requireSystemScope(scope);
  // An explicit zero is the off setting. A positive legacy count cap no longer limits coverage.
  if (process.env.PDPP_PG_SEMANTIC_HOT_INDEX_MAX_CONNECTIONS?.trim() === "0" || !(await hasPgvectorExtension(client))) {
    return initialRowsPerSecond;
  }
  let rowsPerSecond = initialRowsPerSecond;
  const failures: unknown[] = await sweepOrphanSemanticHotHnswIndexes(scope, client, log, metadataBudgetMs);
  const minRows = semanticHotHnswMinRows();
  await setSemanticHnswStatementTimeout(client, Date.now() + metadataBudgetMs);
  // Candidates start from the per-stream size table, not a count over
  // semantic_search_blob: that count reads the whole vector table on every
  // boot. But the estimate can miss a connection (its size rows say 0 while
  // its vectors are real), and when no global index remains the retirer
  // never looks exactly, so "ready" rested on the estimate alone. Every
  // known connection below the estimate threshold therefore gets one
  // bounded exact look: is there a row number `minRows` of this connection,
  // read through the existing scope index, never a count over everything.
  // A look that cannot decide is a failure, not a quiet "ready". While a
  // global index remains, the retirer's exact inventory already decides, so
  // the probe runs only when no global index is left.
  await setSemanticHnswStatementTimeout(client, Date.now() + metadataBudgetMs);
  const globalIndex = await client.query(SEMANTIC_HNSW_INDEX_SHAPE_QUERY, [SEMANTIC_HNSW_INDEX_NAME]);
  const probeMissed = globalIndex.rows.length === 0;
  const known = await client.query<{ connector_instance_id: string; indexed_rows: string }>(
    `SELECT known.connector_instance_id,
            COALESCE(SUM(rss.record_count), 0)::text AS indexed_rows
       FROM (SELECT connector_instance_id FROM connector_instances
             UNION SELECT connector_instance_id FROM retained_size_stream
             UNION SELECT connector_instance_id FROM retained_size_connection) known
       LEFT JOIN retained_size_stream rss
         ON rss.connector_instance_id = known.connector_instance_id
      GROUP BY known.connector_instance_id
      ORDER BY COALESCE(SUM(rss.record_count), 0) ASC, known.connector_instance_id ASC`
  );
  const hot: { connector_instance_id: string; indexed_rows: string }[] = [];
  await known.rows.reduce(async (previous, row) => {
    await previous;
    if (Number(row.indexed_rows) >= minRows) {
      hot.push(row);
      return;
    }
    if (!probeMissed) {
      return;
    }
    try {
      await setSemanticHnswStatementTimeout(client, Date.now() + metadataBudgetMs);
      const probe = await client.query(
        "SELECT 1 FROM semantic_search_blob WHERE connector_instance_id = $1 OFFSET $2 LIMIT 1",
        [row.connector_instance_id, minRows - 1]
      );
      if ((probe.rowCount ?? 0) > 0) {
        // The probe proves at least `minRows` rows; that lower bound sizes
        // the build, and a timeout grows the budget from there.
        hot.push({ connector_instance_id: row.connector_instance_id, indexed_rows: String(minRows) });
      }
    } catch (error) {
      failures.push(error);
      log(
        `[PDPP] Semantic index maintenance: could not look exactly at connection ${row.connector_instance_id}: ${postgresMaintenanceErrorMessage(error)}`
      );
    }
  }, Promise.resolve());
  hot.sort(
    (a, b) =>
      Number(a.indexed_rows) - Number(b.indexed_rows) || a.connector_instance_id.localeCompare(b.connector_instance_id)
  );
  const names = new Map<string, number>();
  for (const row of hot) {
    const name = semanticHotHnswIndexName(row.connector_instance_id);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  await hot.reduce(async (previous, row) => {
    await previous;
    try {
      rowsPerSecond = await ensureSemanticHotHnswIndex(client, log, {
        instance: row.connector_instance_id,
        estimatedRows: row.indexed_rows,
        metadataBudgetMs,
        rowsPerSecond,
        buildFailures,
        nameCollision: (names.get(semanticHotHnswIndexName(row.connector_instance_id)) ?? 0) > 1,
      });
    } catch (error) {
      failures.push(error);
      log(`[PDPP] Semantic index maintenance: hot-source index ${semanticHotHnswIndexName(row.connector_instance_id)} pending retry: ${postgresMaintenanceErrorMessage(error)}`);
    }
  }, Promise.resolve());
  if (failures.length > 0) {
    throw new Error(`${failures.length} hot-source index checks failed; first: ${postgresMaintenanceErrorMessage(failures[0])}`);
  }
  return rowsPerSecond;
}

interface PostgresSemanticHnswMaintenanceOptions {
  log?: StorageLog;
}

async function updateSemanticHnswBuildState(
  client: PoolClient,
  values: {
    state: "pending" | "running" | "ready" | "unavailable" | "failed";
    incrementAttempts?: boolean;
    startedAt?: string | null;
    completedAt?: string | null;
    lastError?: string | null;
  }
): Promise<void> {
  await client.query(
    `UPDATE semantic_hnsw_index_build
        SET state = $1,
            attempts = attempts + CASE WHEN $2 THEN 1 ELSE 0 END,
            started_at = COALESCE($3, started_at),
            completed_at = $4,
            last_error = $5,
            updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      WHERE build_key = 'semantic_hnsw'`,
    [
      values.state,
      values.incrementAttempts === true,
      values.startedAt ?? null,
      values.completedAt ?? null,
      values.lastError ?? null,
    ]
  );
}

function postgresMaintenanceErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 2000);
}

/**
 * Run one bounded, durable HNSW attempt. This function is intentionally
 * separate from bootstrap: the graph is a catalog acceleration, while the
 * vector column and its read semantics are required storage state.
 */
export async function runPostgresSemanticHnswMaintenance({
  log = NOOP_STORAGE_LOG,
}: PostgresSemanticHnswMaintenanceOptions = {}): Promise<void> {
  if (!isPostgresStorageBackend()) {
    return;
  }
  const scope = systemScope("rank hot semantic index candidates across the installation");
  const client = await getPostgresLockPool().connect();
  let lockHeld = false;
  let sessionSettingsApplied = false;
  try {
    const lock = await client.query("SELECT pg_try_advisory_lock($1, $2) AS locked", POSTGRES_SEMANTIC_HNSW_BUILD_LOCK);
    if (lock.rows[0]?.locked !== true) {
      log("[PDPP] Semantic index maintenance: HNSW builder already owned by another process");
      return;
    }
    lockHeld = true;

    const startedAt = new Date().toISOString();
    await updateSemanticHnswBuildState(client, { incrementAttempts: true, startedAt, state: "running" });
    if (!(await hasPgvectorExtension(client))) {
      await updateSemanticHnswBuildState(client, {
        completedAt: null,
        lastError: null,
        state: "unavailable",
      });
      log("[PDPP] Semantic index maintenance: pgvector is unavailable; exact semantic reads remain active");
      return;
    }

    const timeoutMs = resolvePostgresSemanticHnswBuildTimeoutMs();
    await client.query(`SET statement_timeout = ${timeoutMs}`);
    sessionSettingsApplied = true;
    await client.query(`SET lock_timeout = ${POSTGRES_SEMANTIC_HNSW_BUILD_LOCK_TIMEOUT_MS}`);
    const vectorTable = await client.query("SELECT to_regclass('semantic_search_blob') IS NOT NULL AS available");
    if (vectorTable.rows[0]?.available !== true) throw new Error("relation semantic_search_blob does not exist");
    await ensurePostgresColumns(client, "semantic_hnsw_index_build", [
      { definition: "DOUBLE PRECISION", name: "build_rows_per_second" },
      { definition: "JSONB", name: "build_failures" },
    ]);
    const measured = await client.query<{ build_rows_per_second: number | null }>("SELECT build_rows_per_second FROM semantic_hnsw_index_build WHERE build_key = 'semantic_hnsw'");
    const buildFailures = await readSemanticHnswBuildFailures(client);
    const rowsPerSecond = await ensureSemanticHotHnswIndexes(
      scope,
      client,
      log,
      timeoutMs,
      measured.rows[0]?.build_rows_per_second ?? null,
      buildFailures
    );
    await retireGlobalSemanticEmbeddingHnswIndex(client, log, timeoutMs, rowsPerSecond, buildFailures);
    await updateSemanticHnswBuildState(client, {
      completedAt: new Date().toISOString(),
      lastError: null,
      state: "ready",
    });
    log("[PDPP] Semantic index maintenance: HNSW builder completed");
  } catch (error) {
    const message = postgresMaintenanceErrorMessage(error);
    await updateSemanticHnswBuildState(client, {
      completedAt: null,
      lastError: message,
      state: "failed",
    }).catch(() => undefined);
    log(`[PDPP] Semantic index maintenance: HNSW builder failed (retryable): ${message}`);
  } finally {
    if (sessionSettingsApplied) {
      await client.query("RESET statement_timeout").catch(() => undefined);
      await client.query("RESET lock_timeout").catch(() => undefined);
    }
    if (lockHeld) {
      await client.query("SELECT pg_advisory_unlock($1, $2)", POSTGRES_SEMANTIC_HNSW_BUILD_LOCK).catch(() => undefined);
    }
    client.release();
  }
}

/**
 * Positive cache for isPostgresSemanticInstanceHnswUsable. A verified partial
 * is dropped only by this module's maintenance, so caching `true` cannot
 * outlive the index; a negative answer is never cached, so a search issued
 * while the builder runs picks the index up after the build commits.
 */
const semanticInstanceHnswVerifiedUsable = new Set<string>();

export function __resetPostgresSemanticHnswReadinessCacheForTest(): void {
  semanticInstanceHnswVerifiedUsable.clear();
}

/** A same-dimension, ready partial for this exact connection, even with no global index. */
export async function isPostgresSemanticInstanceHnswUsable(connectorInstanceId: string): Promise<boolean> {
  if (!isPostgresStorageBackend()) return false;
  if (semanticInstanceHnswVerifiedUsable.has(connectorInstanceId)) return true;
  const predicate = semanticHotHnswPredicate(connectorInstanceId);
  try {
    const result = await postgresQuery(SEMANTIC_INSTANCE_HNSW_SHAPE_QUERY, [SEMANTIC_HOT_HNSW_INDEX_PREFIX, predicate]);
    const usable = result.rows.some((row) => isSemanticHnswIndexUsable(readSemanticHnswIndexShape(row), predicate));
    if (usable) semanticInstanceHnswVerifiedUsable.add(connectorInstanceId);
    return usable;
  } catch {
    // As for the global index: a catalog read failure keeps the exact path.
    return false;
  }
}

const READ_PATH_INDEX_VALIDITY_TTL_MS = 30_000;
const readPathIndexValidity = new Map<string, { valid: boolean; checkedAt: number }>();

/** `(columns) [INCLUDE (...)] [WHERE ...]`: the part of the index's definition that follows its name and table. */
function readPathIndexBody(index: ReadPathIndex): string {
  return `(${index.columns})${index.include ? ` INCLUDE (${index.include})` : ""}${index.where ? ` WHERE ${index.where}` : ""}`;
}

/** The definition from `USING` on: the name and the table are left out, as they differ between an index and its probe. */
function indexDefinitionTail(definition: string): string {
  const at = definition.indexOf(" USING ");
  return at < 0 ? definition : definition.slice(at);
}

/**
 * What PostgreSQL reports (`pg_get_indexdef`) for each read-path index once it is built as written, found by building
 * each on an empty temporary copy of its table inside a transaction that is rolled back. The server normalizes the
 * expressions, so the text of an index in the database can only be compared with one the server itself produced.
 * Run it on a connection that is closed afterwards (the transaction is rolled back, but the connection is not reused).
 */
async function probeReadPathIndexDefinitions(client: Pick<Client, "query">): Promise<Map<string, string>> {
  await readPathIndexProbeHook?.(client);
  const expected = new Map<string, string>();
  await client.query("BEGIN");
  try {
    const copied = new Set<string>();
    for (const [position, index] of READ_PATH_INDEXES.entries()) {
      const copy = `pdpp_index_probe_${index.table}`;
      if (!copied.has(index.table)) {
        copied.add(index.table);
        // biome-ignore lint/performance/noAwaitInLoops: a handful of statements in one transaction.
        await client.query(`CREATE TEMP TABLE ${copy} (LIKE ${index.table}) ON COMMIT DROP`);
      }
      const probeName = `pdpp_index_probe_${position}`;
      await client.query(`CREATE INDEX ${probeName} ON ${copy}${readPathIndexBody(index)}`);
      const row = await client.query<{ definition: string }>("SELECT pg_get_indexdef(to_regclass($1)) AS definition", [`pg_temp.${probeName}`]);
      const definition = row.rows[0]?.definition;
      if (!definition) {
        throw new Error(`could not read the definition of probe index ${probeName}`);
      }
      expected.set(index.name, indexDefinitionTail(definition));
    }
  } finally {
    // The caller's connection ends with the probe, so a rollback that fails changes nothing that outlives it.
    await client.query("ROLLBACK").catch(() => undefined);
  }
  return expected;
}

/** Test seam: runs first in every definition probe, so a test can make the probe slow or never finish. */
let readPathIndexProbeHook: ((client: Pick<Client, "query">) => Promise<void>) | null = null;
export function __setReadPathIndexProbeHookForTest(hook: typeof readPathIndexProbeHook): void {
  readPathIndexProbeHook = hook;
}

/** The definitions once a probe has finished for the current PostgreSQL storage session. */
let knownReadPathIndexDefinitions: Map<string, string> | null = null;
let readPathIndexProbeInFlight: Promise<Map<string, string>> | null = null;
let readPathIndexProbeFailedAt = 0;
const READ_PATH_INDEX_PROBE_RETRY_MS = 30_000;
/** A probe gives up on a lock or a slow server quickly; it reads only the table's definition. */
const READ_PATH_INDEX_PROBE_LOCK_TIMEOUT_MS = 2000;
const READ_PATH_INDEX_PROBE_STATEMENT_TIMEOUT_MS = 5000;
const READ_PATH_INDEX_PROBE_CONNECT_TIMEOUT_MS = 5000;
/** The server-side limits do not help when a reply never arrives, so the client also gives up after this long. */
let readPathIndexProbeDeadlineMs = 15_000;
const READ_PATH_INDEX_PROBE_APPLICATION_NAME = "pdpp_read_index_probe";

function resetReadPathIndexProbe(): void {
  knownReadPathIndexDefinitions = null;
  readPathIndexProbeInFlight = null;
  readPathIndexProbeFailedAt = 0;
}
/** Forget the known definitions (tests that need a probe to run again). */
export function __forgetReadPathIndexDefinitionsForTest(): void {
  resetReadPathIndexProbe();
}
/** Test seam: shorten the client-side deadline. */
export function __setReadPathIndexProbeDeadlineMsForTest(ms: number | null): void {
  readPathIndexProbeDeadlineMs = ms ?? 15_000;
}
/** Test seam: whether a probe is in flight, and the application name its connection carries. */
export function __readPathIndexProbeStateForTest(): { applicationName: string; inFlight: boolean; known: boolean } {
  return { applicationName: READ_PATH_INDEX_PROBE_APPLICATION_NAME, inFlight: readPathIndexProbeInFlight !== null, known: knownReadPathIndexDefinitions !== null };
}

/** Destroy the socket of a connection that must not be waited for, and ask it to end without waiting. */
function tearDownClient(client: Client): void {
  try {
    (client as unknown as { connection?: { stream?: { destroy: () => void } } }).connection?.stream?.destroy();
  } catch {
    // Nothing more to do for a socket that is already gone.
  }
  client.end().catch(() => undefined);
}

/**
 * One probe on its own connection, outside every pool, with the lock and statement limits in force from the first
 * statement (connection options, not SETs) and a client-side deadline: if a reply never arrives, the connection is
 * torn down and the probe fails, so nothing waits on it forever. The connection is closed when the probe ends, so
 * nothing it set or left open is reused.
 */
async function runReadPathIndexProbe(databaseUrl: string): Promise<Map<string, string>> {
  const client = new Client({
    application_name: READ_PATH_INDEX_PROBE_APPLICATION_NAME,
    connectionString: databaseUrl,
    connectionTimeoutMillis: READ_PATH_INDEX_PROBE_CONNECT_TIMEOUT_MS,
    lock_timeout: READ_PATH_INDEX_PROBE_LOCK_TIMEOUT_MS,
    statement_timeout: READ_PATH_INDEX_PROBE_STATEMENT_TIMEOUT_MS,
  });
  client.on("error", () => undefined);
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    const work = (async () => {
      await client.connect();
      return await probeReadPathIndexDefinitions(client);
    })();
    work.catch(() => undefined);
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        tearDownClient(client);
        reject(new Error(`read index definition probe: no answer within ${readPathIndexProbeDeadlineMs} ms`));
      }, readPathIndexProbeDeadlineMs);
    });
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (!timedOut) {
      const closed = await withDeadline(client.end(), RUN_HISTORY_INDEX_CANCEL_DEADLINE_MS);
      if (!closed) {
        tearDownClient(client);
      }
    }
  }
}

/**
 * The one place a definition probe starts: whoever asks while one is in flight gets that one (a read and the
 * background builder never probe at the same time). `force` skips the 30 s wait after a failure, for the builder, which
 * is background work that wants an answer. A read starts it with `startReadPathIndexProbeInBackground` and never awaits.
 */
function readPathIndexDefinitions(force: boolean): Promise<Map<string, string>> {
  if (knownReadPathIndexDefinitions) {
    return Promise.resolve(knownReadPathIndexDefinitions);
  }
  if (readPathIndexProbeInFlight) {
    return readPathIndexProbeInFlight;
  }
  const databaseUrl = activeDatabaseUrl;
  if (!databaseUrl) {
    return Promise.reject(new Error("Postgres storage has not been initialized."));
  }
  if (!force && Date.now() - readPathIndexProbeFailedAt < READ_PATH_INDEX_PROBE_RETRY_MS) {
    return Promise.reject(new Error("read index definition probe failed recently"));
  }
  const flight: Promise<Map<string, string>> = runReadPathIndexProbe(databaseUrl)
    .then(
      (definitions) => {
        // A close detaches this flight. Its result belongs only to the database it opened.
        if (readPathIndexProbeInFlight === flight) {
          knownReadPathIndexDefinitions = definitions;
        }
        return definitions;
      },
      (error) => {
        if (readPathIndexProbeInFlight === flight) {
          readPathIndexProbeFailedAt = Date.now();
        }
        throw error;
      }
    )
    .finally(() => {
      if (readPathIndexProbeInFlight === flight) {
        readPathIndexProbeInFlight = null;
      }
    });
  readPathIndexProbeInFlight = flight;
  return flight;
}

/** A read's way to learn the definitions: start (or join) the probe and do not wait for it. */
function startReadPathIndexProbeInBackground(): void {
  readPathIndexDefinitions(false).catch(() => undefined);
}

/**
 * Whether a read-path index exists, is valid and has the definition this code builds, so a read that needs it can fall
 * back to its older statement until the background build finishes. An index of the same name with other columns or
 * another predicate (made by hand, left by an older release, or built before a key changed) would send the skip scan
 * through the table, so it does not count. Remembered for 30 s (an answer either way); a failed look-up counts as "not
 * valid", which only ever means the older, slower statement runs. The expected definitions come from a probe that this
 * function never waits for: while they are unknown the answer is "not valid", is given before any query, and is not
 * remembered.
 */
export async function isPostgresReadIndexValid(name: string): Promise<boolean> {
  const known = readPathIndexValidity.get(name);
  if (known && Date.now() - known.checkedAt < READ_PATH_INDEX_VALIDITY_TTL_MS) {
    return known.valid;
  }
  const expected = knownReadPathIndexDefinitions;
  if (!expected) {
    // Not known yet: start finding out, and answer without touching the pool (the answer is not remembered).
    startReadPathIndexProbeInBackground();
    return false;
  }
  const generation = currentStorageGeneration();
  let valid = false;
  try {
    const index = READ_PATH_INDEXES.find((candidate) => candidate.name === name);
    if (index) {
      const result = await postgresQuery<{ indisvalid: boolean; indisready: boolean; on_table: boolean; definition: string }>(
        `SELECT i.indisvalid, i.indisready, i.indrelid = to_regclass($2) AS on_table, pg_get_indexdef(i.indexrelid) AS definition
           FROM pg_index i WHERE i.indexrelid = to_regclass($1)`,
        [name, index.table]
      );
      const [row] = result.rows;
      valid = row?.indisvalid === true && row.indisready === true && row.on_table === true && indexDefinitionTail(row.definition) === expected.get(name);
    }
  } catch {
    valid = false;
  }
  if (!isCurrentStorageGeneration(generation)) {
    return false;
  }
  readPathIndexValidity.set(name, { valid, checkedAt: Date.now() });
  return valid;
}

/**
 * True once this process saw the index on first-copy time valid: at its start, or when it dropped the older index for
 * it. Explore then never goes back to the older order, whose index is gone or about to go.
 */
let placementTimeIndexSeenValid = false;
export function wasPlacementTimeIndexSeenValid(): boolean {
  return placementTimeIndexSeenValid;
}

/** Forget what isPostgresReadIndexValid remembered (tests that build or drop an index). */
export function forgetPostgresReadIndexValidity(): void {
  placementTimeIndexSeenValid = false;
  readPathIndexValidity.clear();
}

async function runHistoryIndexState(
  client: Client,
  index: ReadPathIndex,
  expected: Map<string, string>
): Promise<"absent" | "valid" | "invalid" | "different"> {
  const result = await client.query<{ indisvalid: boolean; on_table: boolean; definition: string }>(
    `SELECT indisvalid, indrelid = to_regclass($2) AS on_table, pg_get_indexdef(indexrelid) AS definition
       FROM pg_index WHERE indexrelid = to_regclass($1)`,
    [index.name, index.table]
  );
  const row = result.rows[0];
  if (!row) {
    return "absent";
  }
  if (!row.indisvalid) {
    return "invalid";
  }
  return row.on_table && indexDefinitionTail(row.definition) === expected.get(index.name) ? "valid" : "different";
}

/**
 * Build one read-path index without blocking writers. An interrupted
 * CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS would treat as
 * present, so an invalid one is dropped and the build is tried once more.
 */
async function ensureRunHistoryIndex(
  client: Client,
  index: ReadPathIndex,
  log: StorageLog,
  stop: RunHistoryIndexBuildHandle
): Promise<void> {
  let lastError: unknown = null;
  // The builder is background work: it may wait for the probe, and it joins one a read already started.
  const expected = await readPathIndexDefinitions(true);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (stop.requested) {
      throw new Error("read index build stopped for shutdown");
    }
    const state = await runHistoryIndexState(client, index, expected);
    if (state === "valid") {
      return;
    }
    if (state === "invalid" || state === "different") {
      // A different definition under the name (made by hand, or left by an older release) would be kept by IF NOT EXISTS.
      log(`[PDPP] read index maintenance: dropping ${state === "invalid" ? "invalid" : "differently defined"} index ${index.name}`);
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${sqlIdentifier(index.name)}`);
      readPathIndexValidity.delete(index.name);
    }
    try {
      const startedAt = Date.now();
      await client.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${sqlIdentifier(index.name)} ON ${index.table}${readPathIndexBody(index)}`
      );
      readPathIndexValidity.delete(index.name);
      log(`[PDPP] read index maintenance: built ${index.name} in ${Date.now() - startedAt}ms`);
    } catch (error) {
      if ((error as { code?: string }).code === "57014" || stop.requested) {
        // Cancelled by a schema bootstrap: step aside instead of retrying.
        throw error;
      }
      lastError = error;
    }
  }
  if ((await runHistoryIndexState(client, index, expected)) === "valid") {
    return;
  }
  throw lastError ?? new Error(`read index ${index.name} is not valid after rebuild`);
}

/**
 * Create the read-path indexes (run_history, and the Home reads on spine_events) in the background. Holds the bootstrap
 * key in shared mode, as derived-index maintenance does, so a schema bootstrap
 * cancels this run instead of waiting behind its locks. Failure is logged and
 * retried on the next start.
 */
export function runPostgresRunHistoryIndexMaintenance(options: PostgresSemanticHnswMaintenanceOptions = {}): Promise<void> {
  if (!(isPostgresStorageBackend() && activeDatabaseUrl)) {
    return Promise.resolve();
  }
  const handle: RunHistoryIndexBuildHandle = { client: null, databaseUrl: activeDatabaseUrl, done: Promise.resolve(), requested: false };
  handle.done = buildRunHistoryIndexes(handle, options.log ?? NOOP_STORAGE_LOG).finally(() => {
    runHistoryIndexBuilds.delete(handle);
  });
  runHistoryIndexBuilds.add(handle);
  return handle.done;
}

/**
 * One in-flight background build. It runs on its own connection, outside every
 * pool: the build can wait behind an old writer transaction for as long as
 * that lasts, and a pooled client would hold the single lock-pool slot (and,
 * to cancel it, need a PID looked up through a pool whose sessions get reused).
 * `client` is set only while that connection is open and still the builder's.
 */
interface RunHistoryIndexBuildHandle {
  client: Client | null;
  databaseUrl: string;
  done: Promise<void>;
  requested: boolean;
}
const runHistoryIndexBuilds = new Set<RunHistoryIndexBuildHandle>();
const RUN_HISTORY_INDEX_CANCEL_DEADLINE_MS = 2000;
const RUN_HISTORY_INDEX_STOP_DEADLINE_MS = 3000;
const POSTGRES_POOL_END_DEADLINE_MS = 5000;

/**
 * Send a cancel request for exactly this builder's session. The request names
 * the connection's own process id and secret key (the wire protocol's cancel
 * request), so it cannot reach another session, and nothing is looked up
 * through a shared pool.
 */
function cancelRunHistoryIndexBuildSession(target: Client, databaseUrl: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const canceller = new Client({ connectionString: databaseUrl });
    const connection = (canceller as unknown as { connection: { once(event: string, fn: () => void): void; end(): void } })
      .connection;
    connection.once("end", () => resolve());
    connection.once("error", () => resolve());
    try {
      (canceller as unknown as { cancel(client: Client, query: unknown): void }).cancel(
        target,
        (target as unknown as { activeQuery: unknown }).activeQuery
      );
    } catch {
      resolve();
    }
  });
}

let runHistoryIndexCancelHook: ((cancel: () => Promise<void>) => Promise<void>) | null = null;
/** Test seam: wrap or delay the cancel request. */
export function __setRunHistoryIndexCancelHookForTest(hook: typeof runHistoryIndexCancelHook): void {
  runHistoryIndexCancelHook = hook;
}

function withDeadline(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.then(
      () => true,
      () => false
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Stop any in-flight read-path index build so shutdown cannot wait on it. The
 * build waits behind older writer transactions with no statement timeout. Each
 * step has its own deadline: cancel the session, wait for the build to settle,
 * then drop the connection. A cancelled CONCURRENTLY build leaves an INVALID
 * index that the next start rebuilds.
 */
export async function stopRunHistoryIndexBuilds(): Promise<void> {
  const builds = [...runHistoryIndexBuilds];
  for (const build of builds) {
    build.requested = true;
  }
  await Promise.all(
    builds.map(async (build) => {
      const target = build.client;
      if (target) {
        const send = () => cancelRunHistoryIndexBuildSession(target, build.databaseUrl);
        await withDeadline(runHistoryIndexCancelHook ? runHistoryIndexCancelHook(send) : send(), RUN_HISTORY_INDEX_CANCEL_DEADLINE_MS);
      }
      await withDeadline(build.done, RUN_HISTORY_INDEX_STOP_DEADLINE_MS);
      // Still running (cancel lost or stalled): drop its connection so nothing waits on it.
      (build.client as unknown as { connection?: { stream?: { destroy(): void } } } | null)?.connection?.stream?.destroy();
    })
  );
}

async function buildRunHistoryIndexes(handle: RunHistoryIndexBuildHandle, log: StorageLog): Promise<void> {
  const client = new Client({ connectionString: handle.databaseUrl });
  client.on("error", () => undefined);
  try {
    await client.connect();
    handle.client = client;
    if (handle.requested) {
      return;
    }
    await client.query("SET statement_timeout = 0");
    await client.query(`SET client_connection_check_interval = ${POSTGRES_CLIENT_CONNECTION_CHECK_INTERVAL_MS}`).catch(() => undefined);
    const lock = await client.query("SELECT pg_try_advisory_lock($1, $2) AS locked", POSTGRES_RUN_HISTORY_INDEX_BUILD_LOCK);
    const lockHeld = lock.rows[0]?.locked === true;
    if (!lockHeld) {
      log("[PDPP] read index maintenance: builder already owned by another process");
      return;
    }
    const bootstrapExclusion = await client.query(
      "SELECT pg_try_advisory_lock_shared($1, $2) AS locked",
      POSTGRES_BOOTSTRAP_SERIALIZATION_LOCK
    );
    const bootstrapExclusionHeld = bootstrapExclusion.rows[0]?.locked === true;
    if (!bootstrapExclusionHeld) {
      log("[PDPP] read index maintenance: schema bootstrap in progress; will retry on next start");
      return;
    }
    if (!handle.requested) {
      try {
        // Retiring a redundant index is optional maintenance, never a boot gate.
        await client.query("SET lock_timeout = '2s'");
        await client.query("SET statement_timeout = '15s'");
        const primary = await readPostgresIndexDefinition(client, "semantic_search_blob", "semantic_search_blob_pkey");
        if (primary?.valid && primary.ready &&
          normalizePostgresIndexDefinition(primary.definition).includes(
            normalizePostgresIndexDefinition("semantic_search_blob USING btree (connector_instance_id, scope_key, record_key)")
          )) {
          await client.query("DROP INDEX CONCURRENTLY IF EXISTS idx_pg_semantic_search_scope");
        }
      } catch (error) {
        if (handle.requested) throw error;
        log(`[PDPP] Redundant semantic scope index cleanup will retry on next start: ${postgresMaintenanceErrorMessage(error)}`);
      } finally {
        await client.query("RESET lock_timeout");
        await client.query("SET statement_timeout = 0");
      }
    }
    for (const index of READ_PATH_INDEXES) {
      if (handle.requested) {
        break;
      }
      try {
        // biome-ignore lint/performance/noAwaitInLoops: indexes build one at a time to bound I/O.
        await ensureRunHistoryIndex(client, index, log, handle);
      } catch (error) {
        if ((error as { code?: string }).code === "57014" || handle.requested) {
          // Cancelled for shutdown or a schema bootstrap: step aside, as ensureRunHistoryIndex does.
          throw error;
        }
        // One index failing must not leave the others unbuilt; each is retried on the next start.
        log(`[PDPP] read index maintenance: ${index.name} failed (retryable): ${postgresMaintenanceErrorMessage(error)}`);
      }
    }
    // After the builds, because some of them serve the reads of an index that goes here.
    await dropRetiredIndexes(client, handle, log);
  } catch (error) {
    log(`[PDPP] read index maintenance failed (retryable): ${postgresMaintenanceErrorMessage(error)}`);
  } finally {
    // The session ends here, which releases its advisory locks and settings.
    handle.client = null;
    await withDeadline(client.end(), RUN_HISTORY_INDEX_CANCEL_DEADLINE_MS);
  }
}

const RETIRED_INDEX_DROP_WAIT_MS = 60_000;

/**
 * Drop the indexes of RETIRED_INDEXES whose reads another index serves. DROP INDEX CONCURRENTLY blocks no read or
 * write while it waits for older transactions. The wait is long on purpose: a drop that gives up leaves an index that
 * serves nothing and still costs every write. Such a one is tried again at the next start.
 */
async function dropRetiredIndexes(client: Client, handle: RunHistoryIndexBuildHandle, log: StorageLog): Promise<void> {
  await client.query(`SET lock_timeout = ${RETIRED_INDEX_DROP_WAIT_MS}`);
  try {
    for (const index of RETIRED_INDEXES) {
      if (handle.requested) return;
      try {
        // biome-ignore lint/performance/noAwaitInLoops: one drop at a time on the builder's connection.
        const present = await readPostgresIndexDefinition(client, index.table, index.name);
        if (!present || present.building || !(await isPostgresIndexCovered(client, index.name))) continue;
        // Set before the drop: a read that starts from here on must not order by the index that goes.
        if (index.name === "idx_pg_records_semantic_time") placementTimeIndexSeenValid = true;
        await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${sqlIdentifier(index.name)}`);
        log(`[PDPP] read index maintenance: dropped ${index.name}; ${index.coveredBy.name} serves its reads`);
      } catch (error) {
        if ((error as { code?: string }).code === "57014" || handle.requested) throw error;
        log(`[PDPP] read index maintenance: ${index.name} stays until the next start: ${postgresMaintenanceErrorMessage(error)}`);
      }
    }
  } finally {
    await client.query("RESET lock_timeout").catch(() => undefined);
  }
}

/** Schedule the read-path index build outside the readiness await chain. */
export function schedulePostgresRunHistoryIndexMaintenance({
  log = NOOP_STORAGE_LOG,
  run = runPostgresRunHistoryIndexMaintenance,
}: PostgresSemanticHnswMaintenanceOptions & {
  run?: (options: PostgresSemanticHnswMaintenanceOptions) => Promise<void>;
} = {}): Promise<void> {
  log("[PDPP] read index maintenance: builder scheduled after AS/RS listen");
  return new Promise((resolve) => setImmediate(resolve))
    .then(() => run({ log }))
    .catch((error) => {
      log(`[PDPP] read index maintenance: scheduler failed after listeners (retryable): ${error}`);
    });
}

/** Schedule the optional builder without adding it to the readiness await chain. */
export function schedulePostgresSemanticHnswMaintenance({
  log = NOOP_STORAGE_LOG,
  run = runPostgresSemanticHnswMaintenance,
}: PostgresSemanticHnswMaintenanceOptions & {
  run?: (options: PostgresSemanticHnswMaintenanceOptions) => Promise<void>;
} = {}): Promise<void> {
  log("[PDPP] Semantic index maintenance: HNSW builder scheduled after AS/RS listen");
  return new Promise((resolve) => setImmediate(resolve))
    .then(() => run({ log }))
    .catch((error) => {
      log(`[PDPP] Semantic index maintenance: HNSW scheduler failed after listeners (retryable): ${error}`);
    });
}

/** Test-only seam for proving the scheduler is outside the readiness chain. */
export function __schedulePostgresSemanticHnswMaintenanceForTest(options: {
  log: StorageLog;
  run: (options: PostgresSemanticHnswMaintenanceOptions) => Promise<void>;
}): Promise<void> {
  return schedulePostgresSemanticHnswMaintenance(options);
}

/**
 * Boot migration: move `semantic_search_blob.embedding` from the legacy JSONB
 * float-array representation to pgvector `vector` so semantic queries can use
 * the database's cosine-distance operator and HNSW index instead of fetching
 * candidate embeddings and scoring them in JS.
 *
 * Idempotent and resume-safe: every backfill batch is its own statement, the
 * column swap is one transaction, and re-running after an interruption picks
 * up at the remaining unconverted rows. When the pgvector extension is not
 * available the JSONB representation (and the JS brute-force read path) stays
 * in place unchanged.
 *
 * Spec: openspec/changes/migrate-postgres-semantic-index-to-pgvector/
 */
async function migratePostgresSemanticEmbeddingToVector(
  scope: SystemScope,
  client: PoolClient,
  log: StorageLog = () => {
    /* no-op */
  }
): Promise<void> {
  requireSystemScope(scope);
  if (!(await hasPgvectorExtension(client))) {
    semanticEmbeddingColumnMode = "jsonb";
    semanticIterativeScanSupported = false;
    return;
  }

  const udtName = await postgresColumnUdtName(client, "semantic_search_blob", "embedding");
  if (udtName === "vector") {
    semanticEmbeddingColumnMode = "vector";
    semanticIterativeScanSupported = await detectSemanticIterativeScanSupport(client);
    return;
  }
  if (udtName !== "jsonb") {
    // Unknown shape — leave it alone and keep the brute-force path honest.
    semanticEmbeddingColumnMode = "jsonb";
    semanticIterativeScanSupported = false;
    return;
  }

  // Index rows are derived data (rebuilt by the semantic backfill machinery),
  // so rows that cannot cast to a vector — non-array payloads or arrays
  // containing null — are dropped rather than wedging boot forever.
  const garbage = await client.query(
    `DELETE FROM semantic_search_blob
      WHERE jsonb_typeof(embedding) <> 'array' OR embedding @> 'null'::jsonb`
  );
  if ((garbage.rowCount ?? 0) > 0) {
    log(
      `[PDPP] Semantic index migration: dropped ${garbage.rowCount ?? 0} non-castable embedding rows (they will be rebuilt by the semantic backfill)`
    );
  }

  const totalResult = await client.query("SELECT COUNT(*) AS n FROM semantic_search_blob");
  const total = Number(totalResult.rows[0]?.n || 0);
  if (total > 0) {
    log(`[PDPP] Semantic index migration: converting semantic_search_blob.embedding JSONB → pgvector (${total} rows)`);
  }

  await ensurePostgresColumns(client, "semantic_search_blob", [{ definition: "vector", name: "embedding_vec" }]);

  const batchSize = semanticVectorMigrationBatchSize();
  let migrated = 0;
  const migrateBatch = async (): Promise<void> => {
    const batch = await client.query(
      `UPDATE semantic_search_blob
          SET embedding_vec = (embedding::text)::vector
        WHERE ctid IN (
          SELECT ctid FROM semantic_search_blob WHERE embedding_vec IS NULL LIMIT $1
        )`,
      [batchSize]
    );
    if ((batch.rowCount ?? 0) === 0) {
      return;
    }
    migrated += batch.rowCount ?? 0;
    log(`[PDPP] Semantic index migration: backfilled ${migrated} embeddings`);
    await migrateBatch();
  };
  await migrateBatch();

  await client.query("BEGIN");
  try {
    await client.query("ALTER TABLE semantic_search_blob DROP COLUMN embedding");
    await client.query("ALTER TABLE semantic_search_blob RENAME COLUMN embedding_vec TO embedding");
    await client.query("ALTER TABLE semantic_search_blob ALTER COLUMN embedding SET NOT NULL");
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure must not hide the original migration error.
    }
    throw err;
  }

  semanticEmbeddingColumnMode = "vector";
  semanticIterativeScanSupported = await detectSemanticIterativeScanSupport(client);
  if (total > 0) {
    log("[PDPP] Semantic index migration: complete — semantic queries now use pgvector cosine distance");
  }
}

async function hasPostgresTable(client: PoolClient, table: string): Promise<boolean> {
  const result = await client.query(
    `SELECT 1
       FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name = $1
      LIMIT 1`,
    [table]
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Column presence on the table search_path actually resolves, via the same
 * regclass/pg_attribute lookup ensurePostgresColumns uses. Unlike
 * hasPostgresColumn (information_schema, current_schema() only), this agrees
 * with the ALTER target when the table lives in a later search_path schema,
 * and returns false instead of throwing when the table does not resolve.
 */
async function hasPostgresColumnOnResolvedTable(
  client: PoolClient,
  table: string,
  column: string
): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 FROM pg_attribute
      WHERE attrelid = to_regclass($1) AND attname = $2 AND attnum > 0 AND NOT attisdropped
      LIMIT 1`,
    [table, column]
  );
  return (result.rowCount ?? 0) > 0;
}

/** `removeStoredIdsFromQueuedAppNotices` in db.ts, on this database. */
async function removePostgresStoredIdsFromQueuedAppNotices(scope: SystemScope, client: PoolClient): Promise<void> {
  requireSystemScope(scope);
  await client.query(
    `UPDATE client_event_queue
        SET payload_json = payload_json #- '{data,connection_id}'
      WHERE status = 'pending'
        AND subscription_id IN (SELECT subscription_id FROM client_event_subscriptions WHERE authority_kind = 'client_grant')
        AND left(payload_json #>> '{data,connection_id}', 8) <> 'inst_v1_'`
  );
}

async function hasPostgresColumn(client: PoolClient, table: string, column: string): Promise<boolean> {
  // Resolved-table lookup (see hasPostgresColumnOnResolvedTable): the table
  // search_path resolves is the table every ALTER target names, in whatever
  // schema it lives; information_schema + current_schema() disagreed with
  // that whenever the table sat in a later search_path schema.
  return hasPostgresColumnOnResolvedTable(client, table, column);
}

export async function migratePostgresClientEventSubscriptionAuthority(
  scope: SystemScope,
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  requireSystemScope(scope);
  await ensurePostgresColumns(client, "client_event_subscriptions", [
    { definition: "TEXT NOT NULL DEFAULT 'client_grant'", name: "authority_kind" },
  ]);
  await client.query(
    `UPDATE client_event_subscriptions
        SET authority_kind = 'client_grant'
      WHERE authority_kind IS NULL`
  );
  await ensurePostgresColumnNullability(client, "client_event_subscriptions", "grant_id", false);
  await ensurePostgresCheckConstraint(
    client,
    "client_event_subscriptions",
    "client_event_subscriptions_authority_kind_check",
    "CHECK (authority_kind IN ('client_grant', 'trusted_owner_agent'))",
    "CHECK ((authority_kind = ANY (ARRAY['client_grant'::text, 'trusted_owner_agent'::text])))",
    log
  );
  await ensurePostgresCheckConstraint(
    client,
    "client_event_subscriptions",
    "client_event_subscriptions_authority_grant_check",
    `CHECK (
         (authority_kind = 'client_grant' AND grant_id IS NOT NULL)
         OR (authority_kind = 'trusted_owner_agent' AND grant_id IS NULL)
       )`,
    "CHECK ((((authority_kind = 'client_grant'::text) AND (grant_id IS NOT NULL)) OR " +
      "((authority_kind = 'trusted_owner_agent'::text) AND (grant_id IS NULL))))",
    log
  );
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_pg_client_event_subscriptions_authority
       ON client_event_subscriptions(authority_kind, subject_id, client_id, status)`
  );
}

async function defaultConnectorInstanceIdForBackfill(
  scope: SystemScope,
  client: PoolClient,
  connectorId: string
): Promise<string> {
  requireSystemScope(scope);
  const result = await client.query(
    `SELECT connector_instance_id
       FROM connector_instances
      WHERE connector_id = $1
      ORDER BY connector_instance_id`,
    [connectorId]
  );
  const multiplePeople = (await hasPostgresTable(client, "people")) &&
    (await client.query("SELECT 1 FROM people LIMIT 1 OFFSET 1")).rows.length > 0;
  if (result.rows.length === 1 && !multiplePeople) {
    return result.rows[0].connector_instance_id;
  }
  if (multiplePeople) {
    return `cin_unattributed_${hashKey(connectorId).slice(0, 24)}`;
  }
  return makeConnectorInstanceId(LEGACY_SYNC_STATE_OWNER_SUBJECT_ID, connectorId, "account", "default");
}

async function migratePostgresConnectorSyncStateInstanceColumns(scope: SystemScope, client: PoolClient): Promise<void> {
  requireSystemScope(scope);
  const hasOwnerColumn = await hasPostgresColumn(client, "connector_state", "connector_instance_id");
  const hasGrantColumn = await hasPostgresColumn(client, "grant_connector_state", "connector_instance_id");
  if (hasOwnerColumn && hasGrantColumn) {
    return;
  }

  await client.query("BEGIN");
  try {
    const ownerRows = hasOwnerColumn
      ? { rows: [] }
      : await client.query(
          `SELECT connector_id, stream, state_json, updated_at
             FROM connector_state
            ORDER BY connector_id, stream`
        );
    const grantRows = hasGrantColumn
      ? { rows: [] }
      : await client.query(
          `SELECT grant_id, connector_id, stream, state_json, updated_at
             FROM grant_connector_state
            ORDER BY grant_id, connector_id, stream`
        );
    const instanceIds = new Map();
    const resolveInstanceId = async (connectorId: string): Promise<string> => {
      if (!instanceIds.has(connectorId)) {
        instanceIds.set(connectorId, await defaultConnectorInstanceIdForBackfill(scope, client, connectorId));
      }
      return instanceIds.get(connectorId);
    };

    if (!hasOwnerColumn) {
      await client.query("ALTER TABLE connector_state DROP CONSTRAINT IF EXISTS connector_state_pkey");
      await client.query("ALTER TABLE connector_state ADD COLUMN connector_instance_id TEXT");
      await sequentially(ownerRows.rows, async (row) => {
        await client.query(
          `UPDATE connector_state
              SET connector_instance_id = $1
            WHERE connector_id = $2 AND stream = $3`,
          [await resolveInstanceId(row.connector_id), row.connector_id, row.stream]
        );
      });
      await client.query("ALTER TABLE connector_state ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE connector_state ADD CONSTRAINT connector_state_pkey PRIMARY KEY (connector_instance_id, stream)"
      );
    }

    if (!hasGrantColumn) {
      await client.query("ALTER TABLE grant_connector_state DROP CONSTRAINT IF EXISTS grant_connector_state_pkey");
      await client.query("ALTER TABLE grant_connector_state ADD COLUMN connector_instance_id TEXT");
      await sequentially(grantRows.rows, async (row) => {
        await client.query(
          `UPDATE grant_connector_state
              SET connector_instance_id = $1
            WHERE grant_id = $2 AND connector_id = $3 AND stream = $4`,
          [await resolveInstanceId(row.connector_id), row.grant_id, row.connector_id, row.stream]
        );
      });
      await client.query("ALTER TABLE grant_connector_state ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE grant_connector_state ADD CONSTRAINT grant_connector_state_pkey PRIMARY KEY (grant_id, connector_instance_id, stream)"
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Optional cleanup is fail-open during additive migration.
    }
    throw err;
  }
}

async function migratePostgresConnectorDetailGapInstanceColumns(scope: SystemScope, client: PoolClient): Promise<void> {
  requireSystemScope(scope);
  // A pre-lease schema can contain interrupted in_progress rows with no owner
  // tuple. Bootstrap is the bounded recovery point: deployment requires zero
  // active runs and a single-version restart, not mixed-version operation.
  const needsLeaseMigration = !(
    (await hasPostgresColumn(client, "connector_detail_gaps", "lease_run_id")) &&
    (await hasPostgresColumn(client, "connector_detail_gaps", "lease_id")) &&
    (await hasPostgresColumn(client, "connector_detail_gaps", "lease_attempted")) &&
    (await hasPostgresColumn(client, "connector_detail_gaps", "lease_expires_at"))
  );
  if (needsLeaseMigration) {
    const activeRuns = await client.query("SELECT COUNT(*)::integer AS count FROM controller_active_runs");
    if (Number(activeRuns.rows[0]?.count || 0) > 0) {
      throw new Error(
        "detail-gap lease migration requires zero active connector runs; drain runs and perform a single-version restart"
      );
    }
  }
  await ensurePostgresColumns(client, "connector_detail_gaps", [
    { definition: "TEXT", name: "lease_run_id" },
    { definition: "TEXT", name: "lease_id" },
    { definition: "INTEGER NOT NULL DEFAULT 0", name: "lease_attempted" },
    { definition: "TEXT", name: "lease_expires_at" },
    // Additive, nullable, never backfilled: NULL = legacy / unclassified keeps its old eligibility.
    { definition: "INTEGER", name: "retryable" },
  ]);
  await client.query(`
    UPDATE connector_detail_gaps
    SET status = 'pending', lease_attempted = 0
    WHERE status = 'in_progress'
      AND lease_run_id IS NULL AND lease_id IS NULL AND lease_expires_at IS NULL
  `);
  // The column is nullable only until every row has its connection. An older start added it and filled the rows in
  // separate commits, so a crash could leave it present, nullable and partly empty: the missing NOT NULL is what says
  // that the filling is not finished, not the missing column.
  const instanceColumn = await client.query<{ filled: boolean }>(
    `SELECT attnotnull AS filled FROM pg_attribute
      WHERE attrelid = to_regclass('connector_detail_gaps') AND attname = 'connector_instance_id' AND NOT attisdropped`
  );
  if (instanceColumn.rows[0]?.filled !== true) {
    await client.query("BEGIN");
    try {
      await ensurePostgresColumns(client, "connector_detail_gaps", [
        { definition: "TEXT", name: "connector_instance_id" },
      ]);
      // A gap may have been saved again, with its connection, since the crash. The index would refuse the filled row;
      // the step below removes the duplicate and builds the index again.
      await dropPostgresIndexesIfPresent(client, "connector_detail_gaps", ["uniq_pg_connector_detail_gaps_identity"]);
      const connectors = await client.query<{ connector_id: string }>(
        "SELECT DISTINCT connector_id FROM connector_detail_gaps WHERE connector_instance_id IS NULL ORDER BY connector_id"
      );
      await sequentially(connectors.rows, async ({ connector_id: connectorId }) => {
        await client.query(
          "UPDATE connector_detail_gaps SET connector_instance_id = $1 WHERE connector_id = $2 AND connector_instance_id IS NULL",
          [await defaultConnectorInstanceIdForBackfill(scope, client, connectorId), connectorId]
        );
      });
      await client.query("ALTER TABLE connector_detail_gaps ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }

  // Drop the identity index BEFORE reconciling duplicates so the DELETE can
  // collapse rows that would violate the new (locator-free) identity, then
  // recreate it. Wrapped in a transaction so the dedupe and index recreation are
  // atomic. The new identity excludes the volatile locator when a record_key is
  // present, so pre-existing rows differing ONLY in detail_locator_json (the
  // locator-schema-drift orphan class) now collide. When both indexes already
  // hold the current definitions the unique identity index itself proves no
  // duplicates exist, so the drop/dedupe/recreate cycle is skipped entirely:
  // a steady-state restart issues no DROP/CREATE INDEX here.
  const gapIndexes = await client.query<{ definition: string; index_name: string; ready: boolean; valid: boolean }>(
    `SELECT idx.relname AS index_name, pg_get_indexdef(idx.oid) AS definition, ix.indisvalid AS valid, ix.indisready AS ready
       FROM pg_class idx
       JOIN pg_namespace ns ON ns.oid = idx.relnamespace
       JOIN pg_index ix ON ix.indexrelid = idx.oid
       JOIN pg_class tbl ON tbl.oid = ix.indrelid
      WHERE tbl.oid = to_regclass('connector_detail_gaps')
        AND idx.relname IN ('uniq_pg_connector_detail_gaps_identity', 'idx_pg_connector_detail_gaps_pending')`
  );
  const gapIndexByName = new Map(gapIndexes.rows.map((row) => [row.index_name, row]));
  const identityIndex = gapIndexByName.get("uniq_pg_connector_detail_gaps_identity");
  const pendingIndex = gapIndexByName.get("idx_pg_connector_detail_gaps_pending");
  // Exact definition comparison (normalized only for rendering: schema
  // qualifier, USING btree, casts, redundant parentheses), including the
  // absence of a predicate. Substring matching let a partial unique index,
  // a COALESCE(grant_id, 'x') variant, a missing parent_stream/loc branch or
  // extra key columns pass as current forever, skipping the dedupe below.
  const identityCurrent =
    identityIndex?.valid === true &&
    identityIndex.ready === true &&
    normalizePostgresDefinitionForCompare(identityIndex.definition) ===
      normalizePostgresDefinitionForCompare(
        "CREATE UNIQUE INDEX uniq_pg_connector_detail_gaps_identity ON connector_detail_gaps(connector_instance_id, COALESCE(grant_id, ''), stream, COALESCE(parent_stream, ''), (CASE WHEN NULLIF(record_key, '') IS NOT NULL THEN 'key:' || record_key ELSE 'loc:' || COALESCE(detail_locator_json::text, '') END))"
      );
  const pendingCurrent =
    pendingIndex?.valid === true &&
    pendingIndex.ready === true &&
    normalizePostgresDefinitionForCompare(pendingIndex.definition) ===
      normalizePostgresDefinitionForCompare(
        "CREATE INDEX idx_pg_connector_detail_gaps_pending ON connector_detail_gaps(connector_instance_id, grant_id, status, stream, next_attempt_after)"
      );
  await client.query("BEGIN");
  try {
    if (!(identityCurrent && pendingCurrent)) {
        await dropPostgresIndexesIfPresent(client, "connector_detail_gaps", [
          "uniq_pg_connector_detail_gaps_identity",
          "idx_pg_connector_detail_gaps_pending",
        ]);
      // Reconcile pre-existing duplicate rows under the NEW identity: keep the most
      // resolved sibling per identity group (terminal > recovered > in_progress >
      // pending, then newest updated_at, then gap_id) and delete the rest. This
      // closes the immortal orphan pending rows recovered/terminalized under a
      // new-shape locator. NULL grant_id / parent_stream / record_key are
      // COALESCE/NULLIF-normalized so NULLs are not a uniqueness loophole (Postgres
      // treats bare NULLs as distinct in a UNIQUE index).
      await client.query(`
        DELETE FROM connector_detail_gaps
        WHERE gap_id IN (
          SELECT gap_id FROM (
            SELECT gap_id,
              ROW_NUMBER() OVER (
                PARTITION BY connector_instance_id, COALESCE(grant_id, ''), stream, COALESCE(parent_stream, ''),
                  CASE WHEN NULLIF(record_key, '') IS NOT NULL THEN 'key:' || record_key ELSE 'loc:' || COALESCE(detail_locator_json::text, '') END
                ORDER BY
                  CASE status
                    WHEN 'terminal' THEN 0
                    WHEN 'recovered' THEN 1
                    WHEN 'in_progress' THEN 2
                    ELSE 3
                  END,
                  updated_at DESC,
                  gap_id
              ) AS rank
            FROM connector_detail_gaps
          ) ranked
          WHERE rank > 1
        )
      `);
      await client.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uniq_pg_connector_detail_gaps_identity
          ON connector_detail_gaps(connector_instance_id, COALESCE(grant_id, ''), stream, COALESCE(parent_stream, ''), (CASE WHEN NULLIF(record_key, '') IS NOT NULL THEN 'key:' || record_key ELSE 'loc:' || COALESCE(detail_locator_json::text, '') END))
      `);
      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_pg_connector_detail_gaps_pending
          ON connector_detail_gaps(connector_instance_id, grant_id, status, stream, next_attempt_after)
      `);
    }
    // Newest pending retryable gap per stream (latestPendingGapReasonsByStream).
    // The gap instants are text, and text-to-timestamptz is only STABLE, so an
    // index needs this IMMUTABLE parse. It is total: only strict ISO 8601
    // (YYYY-MM-DDTHH:MM:SS[.fff] with Z or +-HH:MM) parses, so no session
    // setting changes the result; anything else, or an impossible date that
    // passes the pattern, is NULL instead of an error, so a bad stored value
    // can never stop start-up. NULL instants sort last (NULLS LAST in every
    // use), as SQLite's julianday NULL does under DESC. The exception block
    // costs a subtransaction per call, and makes the function parallel-unsafe.
    const gapInstantBody = `
      BEGIN
        IF value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
          RETURN NULL;
        END IF;
        RETURN value::timestamptz;
      EXCEPTION WHEN OTHERS THEN
        RETURN NULL;
      END
      `;
    await ensurePostgresFunction(client, {
      argNames: ["value"],
      body: gapInstantBody,
      createSql: `CREATE OR REPLACE FUNCTION pdpp_gap_instant(value TEXT) RETURNS TIMESTAMPTZ
      LANGUAGE plpgsql IMMUTABLE STRICT AS $$${gapInstantBody}$$`,
      identityArgs: "text",
      language: "plpgsql",
      name: "pdpp_gap_instant",
      returnType: "timestamp with time zone",
      strict: true,
      volatility: "i",
    });
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pg_connector_detail_gaps_latest_pending
        ON connector_detail_gaps(connector_id, connector_instance_id, stream, (pdpp_gap_instant(COALESCE(last_attempt_at, updated_at))) DESC NULLS LAST, gap_id DESC)
        WHERE status = 'pending' AND (retryable IS NULL OR retryable <> 0)
    `);
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Optional cleanup is fail-open during additive migration.
    }
    throw err;
  }
}

async function migratePostgresSchedulerInstanceColumns(scope: SystemScope, client: PoolClient): Promise<void> {
  requireSystemScope(scope);
  // A fresh install's run_history table (created directly by the CREATE
  // TABLE IF NOT EXISTS above) already has connector_instance_id NOT NULL
  // from the start — this legacy scheduler_run_history-specific backfill
  // block only applies when that old table name still exists.
  const legacyHistoryTableExists = await hasPostgresTable(client, "scheduler_run_history");
  const scheduleHasInstance = await hasPostgresColumn(client, "connector_schedules", "connector_instance_id");
  const activeRunHasInstance = await hasPostgresColumn(client, "controller_active_runs", "connector_instance_id");
  const historyHasInstance = legacyHistoryTableExists
    ? await hasPostgresColumn(client, "scheduler_run_history", "connector_instance_id")
    : true;
  const lastRunHasInstance = await hasPostgresColumn(client, "scheduler_last_run_times", "connector_instance_id");
  if (scheduleHasInstance && activeRunHasInstance && historyHasInstance && lastRunHasInstance) {
    return;
  }

  await client.query("BEGIN");
  try {
    const instanceIds = new Map();
    const resolveInstanceId = async (connectorId: string): Promise<string> => {
      if (!instanceIds.has(connectorId)) {
        instanceIds.set(connectorId, await defaultConnectorInstanceIdForBackfill(scope, client, connectorId));
      }
      return instanceIds.get(connectorId);
    };

    if (!scheduleHasInstance) {
      const rows = await client.query("SELECT connector_id FROM connector_schedules ORDER BY connector_id");
      await client.query("ALTER TABLE connector_schedules DROP CONSTRAINT IF EXISTS connector_schedules_pkey");
      await client.query("ALTER TABLE connector_schedules ADD COLUMN connector_instance_id TEXT");
      await sequentially(rows.rows, async (row) => {
        await client.query("UPDATE connector_schedules SET connector_instance_id = $1 WHERE connector_id = $2", [
          await resolveInstanceId(row.connector_id),
          row.connector_id,
        ]);
      });
      await client.query("ALTER TABLE connector_schedules ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE connector_schedules ADD CONSTRAINT connector_schedules_pkey PRIMARY KEY (connector_instance_id)"
      );
    }

    if (!activeRunHasInstance) {
      const rows = await client.query("SELECT connector_id FROM controller_active_runs ORDER BY connector_id");
      await client.query("ALTER TABLE controller_active_runs DROP CONSTRAINT IF EXISTS controller_active_runs_pkey");
      await client.query("ALTER TABLE controller_active_runs ADD COLUMN connector_instance_id TEXT");
      await sequentially(rows.rows, async (row) => {
        await client.query("UPDATE controller_active_runs SET connector_instance_id = $1 WHERE connector_id = $2", [
          await resolveInstanceId(row.connector_id),
          row.connector_id,
        ]);
      });
      await client.query("ALTER TABLE controller_active_runs ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE controller_active_runs ADD CONSTRAINT controller_active_runs_pkey PRIMARY KEY (connector_instance_id)"
      );
    }

    if (!historyHasInstance) {
      const rows = await client.query("SELECT id, connector_id FROM scheduler_run_history ORDER BY id");
      await client.query("ALTER TABLE scheduler_run_history ADD COLUMN connector_instance_id TEXT");
      await sequentially(rows.rows, async (row) => {
        await client.query("UPDATE scheduler_run_history SET connector_instance_id = $1 WHERE id = $2", [
          await resolveInstanceId(row.connector_id),
          row.id,
        ]);
      });
      await client.query("ALTER TABLE scheduler_run_history ALTER COLUMN connector_instance_id SET NOT NULL");
    }

    if (!lastRunHasInstance) {
      const rows = await client.query("SELECT connector_id FROM scheduler_last_run_times ORDER BY connector_id");
      await client.query(
        "ALTER TABLE scheduler_last_run_times DROP CONSTRAINT IF EXISTS scheduler_last_run_times_pkey"
      );
      await client.query("ALTER TABLE scheduler_last_run_times ADD COLUMN connector_instance_id TEXT");
      await sequentially(rows.rows, async (row) => {
        await client.query("UPDATE scheduler_last_run_times SET connector_instance_id = $1 WHERE connector_id = $2", [
          await resolveInstanceId(row.connector_id),
          row.connector_id,
        ]);
      });
      await client.query("ALTER TABLE scheduler_last_run_times ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE scheduler_last_run_times ADD CONSTRAINT scheduler_last_run_times_pkey PRIMARY KEY (connector_instance_id)"
      );
    }

    await dropPostgresIndexesIfPresent(client, "scheduler_run_history", ["idx_pg_scheduler_run_history_connector_completed"]);
    await client.query(
      "CREATE INDEX IF NOT EXISTS idx_pg_scheduler_run_history_connector_completed ON scheduler_run_history(connector_instance_id, completed_at, id)"
    );
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Optional cleanup is fail-open during additive migration.
    }
    throw err;
  }
}

// Rename `scheduler_run_history` -> `run_history` and add the columns the
// generalized run-grain writer needs. Must run after
// `migratePostgresSchedulerInstanceColumns` (which still assumes the
// legacy name). A pure rename plus `ADD COLUMN` is safe and lossless.
// Guarded so it is a no-op once the legacy table no longer exists (fresh
// installs get `run_history` directly from the CREATE TABLE IF NOT EXISTS
// above; a DB already migrated has nothing left under the old name).
//
// The legacy-table check MUST come first: the CREATE TABLE IF NOT EXISTS
// run_history above always runs earlier in the same schema-bootstrap
// pass, so on a database that still has `scheduler_run_history`, that
// statement will have already created a second, EMPTY `run_history` by
// the time this function runs. If this function bailed out on
// `run_history` existing, the real data would be stranded under the old
// name forever. Instead, drop that empty placeholder (verified empty
// first) and proceed with the rename.
// SECOND LIVE CANARY REVISE (2026-07-30): an interrupted migration attempt
// can leave a database with BOTH scheduler_run_history (still receiving
// live scheduler writes from a rolled-back-to older revision that has no
// idea run_history/the rename ever existed) AND a non-empty run_history
// (frozen at whatever the interrupted candidate's brief live window
// produced — a rename + backfill + some live writer rows). This is a
// genuine, provable, lossless-mergeable state, not an anomaly to refuse:
// scheduler_run_history's rows are reconciled INTO run_history via the
// SAME (run_id, connector_instance_id) upsert contract
// insert-run-history.sql already establishes for "a scheduler row meets an
// existing run_history row" (scheduler-owned fields win via
// excluded.field; facts_json/trigger_kind, which scheduler_run_history
// never carried, are left untouched) — see reconcilePostgresLegacySchedulerRunHistory.
// scheduler_run_history's own numeric `id` values are NEVER reused (they
// collide with run_history's own id sequence on a real interrupted
// migration — confirmed live) — every merged row gets a fresh run_history
// id from that table's own sequence.
//
// Crash/idempotency: the caller wraps this merge, the verification below,
// and the eventual DROP TABLE scheduler_run_history in ONE transaction.
// Either everything commits together, or Postgres rolls the whole
// transaction back and scheduler_run_history is untouched for the next
// boot to retry fresh. Table existence itself is therefore the only
// idempotency marker needed — no persisted provenance marker on
// run_history rows, and no run_id-IS-NULL special case: a rolled-back
// attempt leaves nothing partially merged to re-guard against.
async function reconcilePostgresLegacySchedulerRunHistory(scope: SystemScope, client: PoolClient): Promise<void> {
  requireSystemScope(scope);
  // Snapshot run_history's OWN pre-existing run_id-IS-NULL row count
  // before the merge — needed below to isolate exactly how many NULL rows
  // this merge itself added, since run_history may already carry its own
  // NULL-run_id rows (e.g. from the interrupted candidate's own
  // backfill/live writes) that predate this reconciliation entirely.
  const preMergeNullCount = await client.query<{ n: string }>(
    "SELECT COUNT(*)::text AS n FROM run_history WHERE run_id IS NULL"
  );
  const rhNullCountBefore = Number(preMergeNullCount.rows[0]?.n ?? "0");

  // Composite-identity rows (run_id IS NOT NULL): reuse the exact upsert
  // contract insert-run-history.sql already defines for this conflict
  // shape. FOURTH-PASS GATE FIX (2026-07-30): scheduler_run_history itself
  // can contain MULTIPLE rows sharing the identical (run_id,
  // connector_instance_id) pair — the pre-generalization scheduler writer
  // at the rolled-back revision (1392a386f) does a plain INSERT with no
  // ON CONFLICT clause at all, so a retried/duplicate scheduled-run
  // completion under that currently-live writer produces exactly this
  // shape. Postgres's INSERT ... SELECT ... ON CONFLICT DO UPDATE throws
  // "ON CONFLICT DO UPDATE command cannot affect row a second time"
  // whenever two rows in the SAME statement's source set target the same
  // conflict key — this is a hard Postgres restriction, unrelated to
  // ORDER BY. The source is therefore pre-deduplicated via SELECT
  // DISTINCT ON, keeping only the highest `id` (the latest write) per
  // composite key — the same "scheduler's newer write wins" semantics
  // this merge already establishes for the cross-table overlap case
  // (ON CONFLICT DO UPDATE), extended to the intra-table case.
  await client.query(`
    INSERT INTO run_history(
      connector_instance_id, connector_id, source_json, status, records_emitted,
      reported_records_emitted, checkpoint_summary_json, known_gaps_json,
      connector_error_json, run_id, trace_id, failure_reason, terminal_reason,
      started_at, completed_at, error, attempt, scheduler_managed
    )
    SELECT
      connector_instance_id, connector_id, source_json, status, records_emitted,
      reported_records_emitted, checkpoint_summary_json, known_gaps_json,
      connector_error_json, run_id, trace_id, failure_reason, terminal_reason,
      started_at, completed_at, error, attempt, true
    FROM (
      SELECT DISTINCT ON (run_id, connector_instance_id) *
      FROM scheduler_run_history
      WHERE run_id IS NOT NULL
      ORDER BY run_id, connector_instance_id, id DESC
    ) deduped
    ORDER BY id ASC
    ON CONFLICT(run_id, connector_instance_id) WHERE run_id IS NOT NULL DO UPDATE SET
      source_json = excluded.source_json,
      status = excluded.status,
      records_emitted = excluded.records_emitted,
      reported_records_emitted = excluded.reported_records_emitted,
      checkpoint_summary_json = excluded.checkpoint_summary_json,
      known_gaps_json = excluded.known_gaps_json,
      connector_error_json = excluded.connector_error_json,
      trace_id = excluded.trace_id,
      failure_reason = excluded.failure_reason,
      terminal_reason = excluded.terminal_reason,
      completed_at = excluded.completed_at,
      error = excluded.error,
      attempt = excluded.attempt,
      scheduler_managed = true
  `);

  // run_id IS NULL rows (e.g. skipped runs never assigned a run_id) can
  // never conflict under a WHERE run_id IS NOT NULL partial unique index,
  // so they always insert as new rows — exactly once, since this whole
  // function only ever runs inside the caller's single all-or-nothing
  // transaction.
  await client.query(`
    INSERT INTO run_history(
      connector_instance_id, connector_id, source_json, status, records_emitted,
      reported_records_emitted, checkpoint_summary_json, known_gaps_json,
      connector_error_json, run_id, trace_id, failure_reason, terminal_reason,
      started_at, completed_at, error, attempt, scheduler_managed
    )
    SELECT
      connector_instance_id, connector_id, source_json, status, records_emitted,
      reported_records_emitted, checkpoint_summary_json, known_gaps_json,
      connector_error_json, run_id, trace_id, failure_reason, terminal_reason,
      started_at, completed_at, error, attempt, true
    FROM scheduler_run_history
    WHERE run_id IS NULL
    ORDER BY id ASC
  `);

  // Verify the invariant before the caller is permitted to drop
  // scheduler_run_history — a genuine count-based proof, not an
  // assumption that the two INSERTs above "must have worked":
  //  - every run_id IS NOT NULL legacy row must be traceable by composite
  //    identity in run_history (the ON CONFLICT upsert guarantees exactly
  //    one row per distinct (run_id, connector_instance_id) pair, so an
  //    existence check is exact, not merely a count).
  //  - every run_id IS NULL legacy row was copied by an unconditional,
  //    unfiltered INSERT ... SELECT (no WHERE NOT EXISTS narrowing — see
  //    the header above for why that is safe here), so the exact number
  //    of NULL rows this merge added to run_history (its post-merge NULL
  //    count minus the pre-merge snapshot taken above) must equal
  //    scheduler_run_history's own NULL row count.
  const unreconciledNamed = await client.query<{ n: string }>(`
    SELECT COUNT(*)::text AS n
    FROM scheduler_run_history srh
    WHERE srh.run_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM run_history rh
        WHERE rh.run_id = srh.run_id AND rh.connector_instance_id = srh.connector_instance_id
      )
  `);
  const unreconciledNamedCount = Number(unreconciledNamed.rows[0]?.n ?? "1");
  if (unreconciledNamedCount > 0) {
    throw new Error(
      `reconcilePostgresLegacySchedulerRunHistory: ${unreconciledNamedCount} scheduler_run_history row(s) with a run_id could not be verified present in run_history after the merge — refusing to drop scheduler_run_history with unreconciled data. This should never happen (the merge INSERT above covers every run_id IS NOT NULL row); investigate before retrying.`
    );
  }

  const postMergeNullCount = await client.query<{ n: string }>(
    "SELECT COUNT(*)::text AS n FROM run_history WHERE run_id IS NULL"
  );
  const rhNullCountAfter = Number(postMergeNullCount.rows[0]?.n ?? "0");
  const srhNullCount = await client.query<{ n: string }>(
    "SELECT COUNT(*)::text AS n FROM scheduler_run_history WHERE run_id IS NULL"
  );
  const srhNullCountValue = Number(srhNullCount.rows[0]?.n ?? "0");
  const nullRowsAddedByThisMerge = rhNullCountAfter - rhNullCountBefore;
  if (nullRowsAddedByThisMerge !== srhNullCountValue) {
    throw new Error(
      `reconcilePostgresLegacySchedulerRunHistory: this merge added ${nullRowsAddedByThisMerge} run_id-IS-NULL row(s) to run_history but scheduler_run_history has ${srhNullCountValue} — refusing to drop scheduler_run_history with unreconciled data. This should never happen (the merge INSERT above is unconditional and unfiltered); investigate before retrying.`
    );
  }
}

async function migratePostgresRunHistoryRename(scope: SystemScope, client: PoolClient, log: StorageLog): Promise<void> {
  requireSystemScope(scope);
  const legacyExists = await hasPostgresTable(client, "scheduler_run_history");
  if (!legacyExists) {
    return;
  }

  await client.query("BEGIN");
  try {
    // Bound lock acquisition only; the merge/rename may legitimately run long.
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '30min'");
    const runHistoryExists = await hasPostgresTable(client, "run_history");
    if (runHistoryExists) {
      const countResult = await client.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM run_history");
      const rowCount = Number(countResult.rows[0]?.n ?? "0");
      if (rowCount > 0) {
        // Interrupted-migration state: both tables carry real data.
        // Reconcile losslessly (below) rather than refuse — see
        // reconcilePostgresLegacySchedulerRunHistory's own header for the
        // full incident/design rationale. run_history already carries the
        // full current column set (it exists and is non-empty, so its own
        // CREATE TABLE IF NOT EXISTS or an earlier completed rename
        // already established it) — only the merge and the legacy DROP
        // are needed here, not the ALTER/ADD COLUMN/index-rename steps
        // the fresh-rename branch below performs on a table that just
        // became run_history for the first time.
        await reconcilePostgresLegacySchedulerRunHistory(scope, client);
        await client.query("DROP TABLE scheduler_run_history");
      } else {
        await client.query("DROP TABLE run_history");
        await client.query("ALTER TABLE scheduler_run_history RENAME TO run_history");
        await ensurePostgresColumns(client, "run_history", [
          { definition: "TEXT", name: "trigger_kind" },
          { definition: "JSONB", name: "facts_json" },
          { definition: "BOOLEAN NOT NULL DEFAULT true", name: "scheduler_managed" },
        ]);
        // Every pre-existing row was written exclusively by the scheduler's
        // own appendRunHistory (the generalized writer did not exist yet)
        // — mark them scheduler_managed=true so cadence/backoff readers
        // keep seeing exactly the rows they saw before this migration.
        await dropPostgresIndexesIfPresent(client, "run_history", ["idx_pg_scheduler_run_history_connector_completed"]);
        await client.query(
          "CREATE INDEX IF NOT EXISTS idx_pg_run_history_connector_completed ON run_history(connector_id, completed_at, id)"
        );
      }
    } else {
      await client.query("ALTER TABLE scheduler_run_history RENAME TO run_history");
      await ensurePostgresColumns(client, "run_history", [
        { definition: "TEXT", name: "trigger_kind" },
        { definition: "JSONB", name: "facts_json" },
        { definition: "BOOLEAN NOT NULL DEFAULT true", name: "scheduler_managed" },
      ]);
      // completed_at nullability is repaired separately by
      // migratePostgresRunHistoryCompletedAtNullable, called
      // unconditionally (not gated on legacyExists) right after this
      // function — see that function's own header for why the repair
      // cannot live inside this legacy-table-gated branch.
      await dropPostgresIndexesIfPresent(client, "run_history", ["idx_pg_scheduler_run_history_connector_completed"]);
      await client.query(
        "CREATE INDEX IF NOT EXISTS idx_pg_run_history_connector_completed ON run_history(connector_id, completed_at, id)"
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure must not hide the original migration error.
    }
    throw err;
  }

  // Separate, non-transactional step, mirroring the original migration's
  // shape. run_id alone is NOT globally unique — two different
  // connections can legitimately share a run_id (confirmed live; a
  // production instance hit exactly this: two connections' runs sharing
  // a run_id caused this CREATE UNIQUE INDEX to fail with 42P10, and every
  // subsequent ON CONFLICT(run_id) writer/backfill insert then failed the
  // same way — see openspec/changes/run-history-backfill-list-cutover).
  // The real identity, and the only key this index can be built on
  // without colliding on legitimate historical data, is (run_id,
  // connector_instance_id). Unlike the bare-run_id index this replaces,
  // this is NOT wrapped in a swallow-and-log try/catch: a duplicate
  // (run_id, connector_instance_id) pair would be a genuine data anomaly
  // (the same connection's same run recorded twice under different
  // rows), which must fail the migration loudly rather than leave the
  // writer's ON CONFLICT target unindexed and silently degraded.
  // Bound lock acquisition (retrying lock_timeout) so a long-running query
  // cannot hang startup behind the index drop/build; statement_timeout stays
  // large because building the index on a big table may legitimately run long.
  const timeouts = { lockTimeoutMs: 5_000, statementTimeoutMs: 30 * 60_000 };
  await retryPostgresRunHistoryMigrationTimeout(
    "run_history run_id instance unique index",
    timeouts,
    log,
    () =>
      withPostgresMigrationTimeouts(client, timeouts, async () => {
        await dropPostgresIndexesIfPresent(client, "run_history", ["uniq_pg_run_history_run_id"]);
        await client.query(
          "CREATE UNIQUE INDEX IF NOT EXISTS uniq_pg_run_history_run_id_instance ON run_history(run_id, connector_instance_id) WHERE run_id IS NOT NULL"
        );
      }),
    { data: "the run_history run_id instance unique index", tables: "run_history", lockOnly: true }
  );
}

// REVISE fix (fleet-migration gap, 2026-07-30 second gate pass): the
// completed_at nullable repair e44bf3391 added lived INSIDE
// migratePostgresRunHistoryRename's `legacyExists`-gated branch, which
// returns immediately once `scheduler_run_history` no longer exists
// (line ~2871 above). A database whose scheduler_run_history -> run_history
// rename already executed under an EARLIER deployment of this migration
// (i.e. before e44bf3391 shipped the completed_at fix) is permanently
// stuck on the legacy NOT NULL constraint: the repair's own guard
// (`legacyExists`) is false by the time that fix ships, so the repair
// never reaches it, and every run.started write throws forever on that
// database. This is a distinct, unconditional repair: it runs whenever
// `run_history` exists and its completed_at column is still NOT NULL,
// independent of whether scheduler_run_history exists. Idempotent (a
// second run finds completed_at already nullable and no-ops); a no-op on
// fresh installs (run_history is created nullable from the start, so the
// `information_schema` check below is false immediately).
async function migratePostgresRunHistoryCompletedAtNullable(client: PoolClient, log: StorageLog): Promise<void> {
  const runHistoryExists = await hasPostgresTable(client, "run_history");
  if (!runHistoryExists) {
    return;
  }
  const result = await client.query<{ is_nullable: string }>(
    `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'run_history' AND column_name = 'completed_at'`
  );
  const isNullable = result.rows[0]?.is_nullable;
  if (isNullable !== "NO") {
    // Nullable already (the common case), or the column is missing
    // entirely (should not happen once run_history exists, but fail open
    // rather than throw on an unexpected shape) — nothing to repair.
    return;
  }
  // Bound the ACCESS EXCLUSIVE lock wait (retrying lock_timeout) so a
  // long-running query cannot hang startup; statement_timeout stays large.
  const timeouts = { lockTimeoutMs: 5_000, statementTimeoutMs: 30 * 60_000 };
  await retryPostgresRunHistoryMigrationTimeout(
    "run_history completed_at nullable",
    timeouts,
    log,
    () =>
      withPostgresMigrationTimeouts(client, timeouts, async () => {
        await client.query("ALTER TABLE run_history ALTER COLUMN completed_at DROP NOT NULL");
      }),
    { data: "the run_history completed_at repair", tables: "run_history", lockOnly: true }
  );
}

// `run_history.scheduler_managed` is false for every row the spine-driven
// writer inserts (fresh schemas default it to false). A database that
// predates the column got it through ADD COLUMN ... DEFAULT true, and that
// default outlived the backfill it was written for: the spine writer, which
// leaves the column unset, then stamped true on every run it recorded. Set the
// default to the fresh-schema value. Only the default changes; rows are
// repaired by migratePostgresRunHistoryDeviceRunProvenance. The ALTER takes
// an exclusive table lock, so it runs only when the default differs.
const PG_RUN_HISTORY_PROVENANCE_BATCH_ROWS = 2000;
const PG_RUN_HISTORY_PROVENANCE_LEASE_MS = 15 * 60 * 1000;
const PG_RUN_HISTORY_MIGRATION_RETRY_ATTEMPTS = 3;
const PG_RUN_HISTORY_MIGRATION_RETRY_INITIAL_DELAY_MS = 100;
const PG_RUN_HISTORY_MIGRATION_RETRY_MAX_DELAY_MS = 500;
const PG_RUN_HISTORY_DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const PG_RUN_HISTORY_DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
const PG_RUN_HISTORY_PROVENANCE_LOCK_TIMEOUT_MS = 1_000;
const PG_RUN_HISTORY_PROVENANCE_STATEMENT_TIMEOUT_MS = 30_000;

interface PostgresMigrationTimeouts {
  readonly lockTimeoutMs: number;
  readonly statementTimeoutMs: number;
}

const PG_RUN_HISTORY_DEFAULT_TIMEOUTS: PostgresMigrationTimeouts = {
  lockTimeoutMs: PG_RUN_HISTORY_DEFAULT_LOCK_TIMEOUT_MS,
  statementTimeoutMs: PG_RUN_HISTORY_DEFAULT_STATEMENT_TIMEOUT_MS,
};

const PG_RUN_HISTORY_PROVENANCE_TIMEOUTS: PostgresMigrationTimeouts = {
  lockTimeoutMs: PG_RUN_HISTORY_PROVENANCE_LOCK_TIMEOUT_MS,
  statementTimeoutMs: PG_RUN_HISTORY_PROVENANCE_STATEMENT_TIMEOUT_MS,
};

async function withPostgresMigrationTimeouts<T>(
  client: PoolClient,
  timeouts: PostgresMigrationTimeouts,
  operation: () => Promise<T>
): Promise<T> {
  await client.query("BEGIN");
  try {
    // SET LOCAL reverts on COMMIT and ROLLBACK, so bootstrap never changes the
    // session settings of the pooled connection it releases afterwards.
    await client.query(`SET LOCAL lock_timeout = ${timeouts.lockTimeoutMs}`);
    await client.query(`SET LOCAL statement_timeout = ${timeouts.statementTimeoutMs}`);
    const result = await operation();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Rollback failure must not hide the original migration error.
    }
    throw err;
  }
}

function postgresMigrationTimeoutKind(err: unknown): "lock_timeout" | "statement_timeout" | null {
  const code = (err as { code?: string } | null)?.code;
  if (code === POSTGRES_LOCK_TIMEOUT_SQLSTATE) {
    return "lock_timeout";
  }
  return code === POSTGRES_STATEMENT_TIMEOUT_SQLSTATE ? "statement_timeout" : null;
}

function postgresRunHistoryMigrationRetryDelayMs(attempt: number): number {
  return Math.min(
    PG_RUN_HISTORY_MIGRATION_RETRY_MAX_DELAY_MS,
    PG_RUN_HISTORY_MIGRATION_RETRY_INITIAL_DELAY_MS * 2 ** (attempt - 1)
  );
}

async function retryPostgresRunHistoryMigrationTimeout<T>(
  operationName: string,
  timeouts: PostgresMigrationTimeouts,
  log: StorageLog,
  operation: () => Promise<T>,
  blocked: { readonly data: string; readonly tables: string; readonly lockOnly?: boolean } = { data: "run_history ownership data", tables: "run_history or spine_events" }
): Promise<T> {
  for (let attempt = 1; attempt <= PG_RUN_HISTORY_MIGRATION_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      const timeoutKind = postgresMigrationTimeoutKind(err);
      if (!timeoutKind || (blocked.lockOnly && timeoutKind !== "lock_timeout")) {
        throw err;
      }
      if (attempt === PG_RUN_HISTORY_MIGRATION_RETRY_ATTEMPTS) {
        throw new Error(
          `Postgres boot migration ${operationName} timed out after ${attempt} attempts (${timeoutKind}; lock_timeout=${timeouts.lockTimeoutMs}ms; statement_timeout=${timeouts.statementTimeoutMs}ms). The timed-out transaction rolled back and the last committed migration cursor remains intact. Bootstrap stopped to avoid serving with incomplete ${blocked.data}. Resolve transactions blocking ${blocked.tables} (inspect pg_stat_activity/pg_locks), then restart.`,
          { cause: err }
        );
      }
      const delayMs = postgresRunHistoryMigrationRetryDelayMs(attempt);
      log(
        `[PDPP] ${operationName}: ${timeoutKind} on attempt ${attempt}/${PG_RUN_HISTORY_MIGRATION_RETRY_ATTEMPTS}; retrying in ${delayMs}ms`
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(`Postgres boot migration ${operationName} exhausted its retry loop unexpectedly.`);
}

/**
 * The columns Explore places a record by: `records.semantic_time` (DEFAULT '', so O(1): no mass UPDATE on the live
 * table; the chunked backfill fills real values) and `records.first_copied_at` (nullable, no default, so existing rows
 * stay NULL). Both ADD COLUMNs are catalog-only (no rewrite), but each needs ACCESS EXCLUSIVE on `records`, and
 * `ADD COLUMN IF NOT EXISTS` takes that lock even when the column is already there. A request for it queues every
 * later read and write on `records` behind it, so with a long transaction on `records` an unbounded wait keeps the
 * service from starting. So the ALTER runs only when the column is missing, and then under the bounded lock wait and
 * retry of the run_history repairs: a contended `records` stops boot with a typed, resumable error. Ingest and the
 * placement reads need the columns, so boot does not serve without them. `erased_kept_fields` on `records` and
 * `record_changes` (nullable, so existing rows stay NULL: never erased) and the two position columns of
 * `rs_opaque_cursors` are added the same way.
 */
async function ensurePostgresRecordColumns(
  client: PoolClient,
  { log = NOOP_STORAGE_LOG }: { log?: StorageLog } = {}
): Promise<void> {
  const columns = [
    { column: "semantic_time", definition: "TEXT NOT NULL DEFAULT ''", table: "records" },
    { column: "first_copied_at", definition: "TEXT", table: "records" },
    { column: "erased_kept_fields", definition: "TEXT", table: "records" },
    { column: "erased_kept_fields", definition: "TEXT", table: "record_changes" },
    { column: "connector_instance_ids", definition: "TEXT", table: "rs_opaque_cursors" },
    { column: "stream", definition: "TEXT", table: "rs_opaque_cursors" },
  ] as const;
  for (const { column, definition, table } of columns) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential catalog changes at boot.
    if (await hasPostgresColumn(client, table, column)) {
      continue;
    }
    // biome-ignore lint/performance/noAwaitInLoops: sequential catalog changes at boot.
    await retryPostgresRunHistoryMigrationTimeout(
      `${table} ${column} column`,
      PG_RUN_HISTORY_DEFAULT_TIMEOUTS,
      log,
      () =>
        withPostgresMigrationTimeouts(client, PG_RUN_HISTORY_DEFAULT_TIMEOUTS, async () => {
          await ensurePostgresColumns(client, table, [{ definition, name: column }]);
        }),
      { data: "the added columns", tables: table }
    );
  }
}

async function migratePostgresRunHistorySchedulerManagedDefault(
  client: PoolClient,
  { log = NOOP_STORAGE_LOG }: { log?: StorageLog } = {}
): Promise<void> {
  await retryPostgresRunHistoryMigrationTimeout(
    "run_history scheduler_managed default repair",
    PG_RUN_HISTORY_DEFAULT_TIMEOUTS,
    log,
    () =>
      withPostgresMigrationTimeouts(client, PG_RUN_HISTORY_DEFAULT_TIMEOUTS, async () => {
        const result = await client.query<{ column_default: string | null }>(
          `SELECT pg_get_expr(d.adbin, d.adrelid) AS column_default
             FROM pg_attribute a
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
            WHERE a.attrelid = to_regclass('run_history') AND a.attname = 'scheduler_managed'
              AND NOT a.attisdropped`
        );
        const columnDefault = result.rows[0]?.column_default;
        if (columnDefault === undefined || columnDefault === "false") {
          return;
        }
        await client.query("ALTER TABLE run_history ALTER COLUMN scheduler_managed SET DEFAULT false");
      })
  );
}

/**
 * Correct `scheduler_managed` on the run_history rows a device wrote.
 *
 * A device terminal commit writes a spine event with `actor_type =
 * 'local_device'`; the run-history writer turns it into the run_history row.
 * While the column default was true (see the default migration above) every
 * such row was stamped true, and the coverage projection read it as scheduler
 * history. A row is set false when a `local_device` spine event names the same
 * (run_id, connector_instance_id): run_id alone is not unique across
 * connections.
 *
 * Server rows are not touched. A row for a server-side run was stamped true by
 * the default whether or not the scheduler wrote it, and nothing stored
 * separates a scheduler run from a manual one, so no correct value can be
 * rebuilt for it.
 *
 * Pages run in id order, and each page is its own short transaction that also
 * advances the ledger cursor, so a crash resumes at the last committed page.
 * Each page probes the run_id/event_type terminal-event partial index once per
 * still-true row; a COMPLETE receipt skips the whole pass on later boots.
 */
async function migratePostgresRunHistoryDeviceRunProvenance(
  scope: SystemScope,
  client: PoolClient,
  { log = NOOP_STORAGE_LOG }: { log?: StorageLog } = {}
): Promise<{ changedRows: number; skippedByReceipt: boolean }> {
  requireSystemScope(scope);
  const claim = await claimPostgresMigration(client, RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID, {
    leaseDurationMs: PG_RUN_HISTORY_PROVENANCE_LEASE_MS,
    leaseOwner: `${process.pid}@${POSTGRES_MIGRATION_LEASE_OWNER_NONCE}`,
    nowIso: new Date().toISOString(),
  });
  if (!claim) {
    return { changedRows: 0, skippedByReceipt: true };
  }
  let cursor = claim.cursor ?? "0";
  let changedRows = 0;
  for (;;) {
    try {
      // Pages are sequential by contract: each cursor is valid only after the previous page committed.
      const page = await retryPostgresRunHistoryMigrationTimeout(
        `run_history device-run provenance page after id ${cursor}`,
        PG_RUN_HISTORY_PROVENANCE_TIMEOUTS,
        log,
        () =>
          withPostgresMigrationTimeouts(client, PG_RUN_HISTORY_PROVENANCE_TIMEOUTS, async () => {
            const pageRows = await client.query<{ upper_id: string | null }>(
              `SELECT MAX(id)::text AS upper_id
                 FROM (SELECT id FROM run_history WHERE id > $1::bigint ORDER BY id LIMIT $2) page`,
              [cursor, PG_RUN_HISTORY_PROVENANCE_BATCH_ROWS]
            );
            const upperId = pageRows.rows[0]?.upper_id;
            if (!upperId) {
              return null;
            }
            const updated = await client.query(
              `UPDATE run_history rh
                  SET scheduler_managed = false
                WHERE rh.id > $1::bigint AND rh.id <= $2::bigint
                  AND rh.scheduler_managed
                  AND rh.run_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM spine_events s
                     WHERE s.run_id = rh.run_id
                       AND s.event_type IN ('run.completed', 'run.failed', 'run.cancelled', 'run.abandoned')
                       AND s.actor_type = 'local_device'
                       AND COALESCE(
                         NULLIF(s.connector_instance_id, ''),
                         NULLIF(s.data_json->>'connector_instance_id', ''),
                         NULLIF(s.data_json->>'connection_id', '')
                       ) = rh.connector_instance_id
                  )`,
              [cursor, upperId]
            );
            const batchChangedRows = updated.rowCount ?? 0;
            await advancePostgresMigrationCursor(client, RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID, {
              changedRows: batchChangedRows,
              cursor: upperId,
              nowIso: new Date().toISOString(),
            });
            return { upperId, batchChangedRows };
          })
      );
      if (!page) {
        break;
      }
      cursor = page.upperId;
      changedRows += page.batchChangedRows;
    } catch (err) {
      try {
        await withPostgresMigrationTimeouts(client, PG_RUN_HISTORY_PROVENANCE_TIMEOUTS, () =>
          blockPostgresMigration(client, RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID, {
            error: err instanceof Error ? err.message : String(err),
            nowIso: new Date().toISOString(),
          })
        );
      } catch {
        // A ledger write failure must not hide the original migration error.
      }
      throw err;
    }
  }
  await completePostgresMigration(client, RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID, {
    nowIso: new Date().toISOString(),
  });
  if (changedRows > 0) {
    log(`[PDPP] run_history device-run provenance: ${changedRows} device runs set scheduler_managed = false`);
  }
  return { changedRows, skippedByReceipt: false };
}

// Widens `connector_maintenance_cursor.name`'s CHECK to admit the
// `run_history_backfill` cursor row alongside the existing
// `connector_summary_evidence` one. No-op once the constraint already
// admits both names (checked via pg_get_constraintdef, since the
// auto-generated constraint name is stable but its definition is what
// actually matters here).
async function migratePostgresConnectorMaintenanceCursorNameCheck(client: PoolClient, log: StorageLog): Promise<void> {
  await ensurePostgresCheckConstraint(
    client,
    "connector_maintenance_cursor",
    "connector_maintenance_cursor_name_check",
    "CHECK (name IN ('connector_summary_evidence', 'run_history_backfill'))",
    "CHECK ((name = ANY (ARRAY['connector_summary_evidence'::text, 'run_history_backfill'::text])))",
    log
  );
}

async function migratePostgresRecordsBlobSearchInstanceColumns(scope: SystemScope, client: PoolClient, log: StorageLog): Promise<void> {
  requireSystemScope(scope);
  const checks: boolean[] = [];
  await sequentially(
    [
      "records",
      "record_changes",
      "version_counter",
      "blobs",
      "blob_bindings",
      "lexical_search_index",
      "lexical_search_meta",
      "semantic_search_blob",
      "semantic_search_meta",
      "semantic_search_backfill_progress",
    ],
    async (table) => {
      checks.push(await hasPostgresColumn(client, table, "connector_instance_id"));
    }
  );
  // Check before ALTER: ADD COLUMN IF NOT EXISTS still takes an unbounded
  // ACCESS EXCLUSIVE lock on every steady-state boot.
  if (!(await hasPostgresColumn(client, "semantic_search_backfill_progress", "fields_fingerprint"))) {
    const timeouts = { lockTimeoutMs: 5_000, statementTimeoutMs: 30 * 60_000 };
    await retryPostgresRunHistoryMigrationTimeout(
      "semantic_search_backfill_progress fields_fingerprint column",
      timeouts,
      log,
      () =>
        withPostgresMigrationTimeouts(client, timeouts, async () => {
          await ensurePostgresColumns(client, "semantic_search_backfill_progress", [
            { definition: "TEXT", name: "fields_fingerprint" },
          ]);
        }),
      { data: "the semantic search backfill fields_fingerprint column", tables: "semantic_search_backfill_progress", lockOnly: true }
    );
  }
  if (checks.every(Boolean)) {
    await ensurePostgresChangesFloor(scope, client);
    await ensurePostgresRecordsBlobSearchInstanceIndexes(client, log);
    return;
  }

  await client.query("BEGIN");
  try {
    // Bound lock acquisition only; backfills may legitimately run long.
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '30min'");
    const instanceIds = new Map();
    const resolveInstanceId = async (connectorId: string): Promise<string> => {
      if (!instanceIds.has(connectorId)) {
        instanceIds.set(connectorId, await defaultConnectorInstanceIdForBackfill(scope, client, connectorId));
      }
      return instanceIds.get(connectorId);
    };

    const backfillTableByConnector = async (table: string, connectorColumn = "connector_id"): Promise<void> => {
      const rows = await client.query(
        `SELECT DISTINCT ${connectorColumn} AS connector_id FROM ${table} WHERE connector_instance_id IS NULL ORDER BY ${connectorColumn}`
      );
      await sequentially(rows.rows, async (row) => {
        await client.query(
          `UPDATE ${table} SET connector_instance_id = $1 WHERE ${connectorColumn} = $2 AND connector_instance_id IS NULL`,
          [await resolveInstanceId(row.connector_id), row.connector_id]
        );
      });
    };

    if (!checks[0]) {
      await client.query("ALTER TABLE records DROP CONSTRAINT IF EXISTS records_connector_id_stream_record_key_key");
      await client.query("ALTER TABLE records ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("records");
      await client.query("ALTER TABLE records ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE records ADD CONSTRAINT records_connector_instance_stream_key UNIQUE(connector_instance_id, stream, record_key)"
      );
    }

    if (!checks[1]) {
      await client.query("ALTER TABLE record_changes DROP CONSTRAINT IF EXISTS record_changes_pkey");
      await client.query("ALTER TABLE record_changes ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("record_changes");
      await client.query("ALTER TABLE record_changes ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE record_changes ADD CONSTRAINT record_changes_pkey PRIMARY KEY(connector_instance_id, stream, version)"
      );
    }

    if (!checks[2]) {
      await client.query("ALTER TABLE version_counter DROP CONSTRAINT IF EXISTS version_counter_pkey");
      await client.query("ALTER TABLE version_counter ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("version_counter");
      await client.query("ALTER TABLE version_counter ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE version_counter ADD CONSTRAINT version_counter_pkey PRIMARY KEY(connector_instance_id, stream)"
      );
    }

    if (!checks[3]) {
      await client.query("ALTER TABLE blobs ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("blobs");
      await client.query("ALTER TABLE blobs ALTER COLUMN connector_instance_id SET NOT NULL");
    }

    if (!checks[4]) {
      await client.query("ALTER TABLE blob_bindings DROP CONSTRAINT IF EXISTS blob_bindings_pkey");
      await client.query("ALTER TABLE blob_bindings ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("blob_bindings");
      await client.query("ALTER TABLE blob_bindings ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE blob_bindings ADD CONSTRAINT blob_bindings_pkey PRIMARY KEY(blob_id, connector_instance_id, stream, record_key, json_path)"
      );
    }

    if (!checks[5]) {
      await client.query("ALTER TABLE lexical_search_index DROP CONSTRAINT IF EXISTS lexical_search_index_pkey");
      await client.query("ALTER TABLE lexical_search_index ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("lexical_search_index");
      await client.query("ALTER TABLE lexical_search_index ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE lexical_search_index ADD CONSTRAINT lexical_search_index_pkey PRIMARY KEY(connector_instance_id, stream, record_key, field)"
      );
    }

    if (!checks[6]) {
      await client.query("ALTER TABLE lexical_search_meta DROP CONSTRAINT IF EXISTS lexical_search_meta_pkey");
      await client.query("ALTER TABLE lexical_search_meta ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("lexical_search_meta");
      await client.query("ALTER TABLE lexical_search_meta ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE lexical_search_meta ADD CONSTRAINT lexical_search_meta_pkey PRIMARY KEY(connector_instance_id, stream)"
      );
    }

    if (!checks[7]) {
      await client.query("ALTER TABLE semantic_search_blob DROP CONSTRAINT IF EXISTS semantic_search_blob_pkey");
      await client.query("ALTER TABLE semantic_search_blob ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("semantic_search_blob");
      await client.query("ALTER TABLE semantic_search_blob ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE semantic_search_blob ADD CONSTRAINT semantic_search_blob_pkey PRIMARY KEY(connector_instance_id, scope_key, record_key)"
      );
    }

    if (!checks[8]) {
      await client.query("ALTER TABLE semantic_search_meta DROP CONSTRAINT IF EXISTS semantic_search_meta_pkey");
      await client.query("ALTER TABLE semantic_search_meta ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("semantic_search_meta");
      await client.query("ALTER TABLE semantic_search_meta ALTER COLUMN connector_instance_id SET NOT NULL");
      await client.query(
        "ALTER TABLE semantic_search_meta ADD CONSTRAINT semantic_search_meta_pkey PRIMARY KEY(connector_instance_id, stream)"
      );
    }

    if (!checks[9]) {
      await client.query(
        "ALTER TABLE semantic_search_backfill_progress DROP CONSTRAINT IF EXISTS semantic_search_backfill_progress_pkey"
      );
      await client.query("ALTER TABLE semantic_search_backfill_progress ADD COLUMN connector_instance_id TEXT");
      await backfillTableByConnector("semantic_search_backfill_progress");
      await client.query(
        "ALTER TABLE semantic_search_backfill_progress ALTER COLUMN connector_instance_id SET NOT NULL"
      );
      await client.query(
        "ALTER TABLE semantic_search_backfill_progress ADD CONSTRAINT semantic_search_backfill_progress_pkey PRIMARY KEY(connector_instance_id, stream)"
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Optional cleanup is fail-open during additive migration.
    }
    throw err;
  }
  await ensurePostgresChangesFloor(scope, client);
  await ensurePostgresRecordsBlobSearchInstanceIndexes(client, log);
}

// Oldest reconstructible changes_since watermark. A database that predates the
// column may already have pruned or compacted history, which the floor cannot
// tell, so seed each stream's floor at its head: every older token expires once
// and the client re-syncs from `beginning`. The column and its seed commit in one
// transaction, so an interrupted seed cannot leave a column that makes the next
// startup skip it. Runs after the instance-namespace migration so both tables
// carry connector_instance_id.
async function ensurePostgresChangesFloor(scope: SystemScope, client: PoolClient): Promise<void> {
  requireSystemScope(scope);
  if (await hasPostgresColumn(client, "version_counter", "changes_floor")) {
    return;
  }
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '30min'");
    // Serialize concurrent starters: the loser re-checks after the winner commits.
    await client.query("LOCK TABLE version_counter IN ACCESS EXCLUSIVE MODE");
    if (!(await hasPostgresColumn(client, "version_counter", "changes_floor"))) {
      await client.query("ALTER TABLE version_counter ADD COLUMN changes_floor BIGINT NOT NULL DEFAULT 0");
      await client.query(
        `UPDATE version_counter
            SET changes_floor = GREATEST(
              max_version,
              COALESCE((SELECT MAX(rc.version) FROM record_changes rc
                         WHERE rc.connector_instance_id = version_counter.connector_instance_id
                           AND rc.stream = version_counter.stream), 0),
              COALESCE((SELECT MAX(r.version) FROM records r
                         WHERE r.connector_instance_id = version_counter.connector_instance_id
                           AND r.stream = version_counter.stream), 0))`
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The original error is what the caller needs.
    }
    throw err;
  }
}

async function ensurePostgresRecordsBlobSearchInstanceIndexes(
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  await withPostgresAdvisoryLock(client, RECORDS_BLOB_SEARCH_INDEX_LOCK_ID, async () => {
    // semantic_time and first_copied_at are added by `ensurePostgresRecordColumns`, under a bounded lock wait.
    // Existing rows keep semantic_time ''; the substrate read COALESCEs '' -> emitted_at, so the merged-timeline sort is
    // no worse than the prior order until the chunked per-record semantic backfill (Step B) populates the real values.
    // New writes set semantic_time at ingest.
    await ensurePostgresIndexDefinition(client, {
      createSql:
        "CREATE INDEX IF NOT EXISTS idx_pg_records_stream_version ON records(connector_instance_id, stream, version)",
      expectedFragments: ["records USING btree (connector_instance_id, stream, version)"],
      name: "idx_pg_records_stream_version",
    }, log);
    await ensurePostgresIndexDefinition(client, {
      createSql:
        "CREATE INDEX IF NOT EXISTS idx_pg_records_stream_cursor ON records(connector_instance_id, stream, deleted, cursor_value, primary_key_text)",
      expectedFragments: [
        "records USING btree (connector_instance_id, stream, deleted, cursor_value, primary_key_text)",
      ],
      name: "idx_pg_records_stream_cursor",
    }, log);
    await ensurePostgresIndexDefinition(client, {
      createSql:
        "CREATE INDEX IF NOT EXISTS idx_pg_records_connector_stream_deleted ON records(connector_id, stream, deleted)",
      expectedFragments: ["records USING btree (connector_id, stream, deleted)"],
      name: "idx_pg_records_connector_stream_deleted",
    }, log);
    // EXPRESSION index matching the Explore read ORDER BY EXACTLY. The read sorts
    // by COALESCE(NULLIF(semantic_time, ''), emitted_at) (un-backfilled rows fall
    // back to emitted_at) — a plain semantic_time index does NOT back that
    // expression, so the planner would Seq Scan + Sort the whole records table on
    // every page. The expression index keeps the hot path index-backed BEFORE the
    // Step-B backfill. Verified via EXPLAIN: Index Scan, no Sort.
    // Only until the index on first-copy time is valid: from then on no read orders by this expression, and
    // RETIRED_INDEXES drops it.
    placementTimeIndexSeenValid = await isPostgresIndexCovered(client, "idx_pg_records_semantic_time");
    if (!placementTimeIndexSeenValid) {
      await ensurePostgresIndexDefinition(client, {
        createSql:
          "CREATE INDEX IF NOT EXISTS idx_pg_records_semantic_time ON records(connector_instance_id, stream, (COALESCE(NULLIF(semantic_time, ''), emitted_at)) DESC, record_key DESC)",
        expectedFragments: [
          "records USING btree (connector_instance_id, stream, COALESCE(NULLIF(semantic_time, ''::text), emitted_at) DESC, record_key DESC)",
        ],
        name: "idx_pg_records_semantic_time",
      }, log);
    }
    await ensurePostgresIndexDefinition(client, {
      createSql:
        "CREATE INDEX IF NOT EXISTS idx_pg_record_changes_record ON record_changes(connector_instance_id, stream, record_key, version)",
      expectedFragments: ["record_changes USING btree (connector_instance_id, stream, record_key, version)"],
      name: "idx_pg_record_changes_record",
    }, log);
    await ensurePostgresIndexDefinition(client, {
      createSql:
        "CREATE INDEX IF NOT EXISTS idx_pg_blob_bindings_record ON blob_bindings(connector_instance_id, stream, record_key)",
      expectedFragments: ["blob_bindings USING btree (connector_instance_id, stream, record_key)"],
      name: "idx_pg_blob_bindings_record",
    }, log);
    // Do not resurrect the old byte-ordered index after cutover.
    if (!(await hasPostgresSemanticCKeyIndex(client))) {
      await ensurePostgresIndexDefinition(client, {
        createSql:
          'CREATE INDEX IF NOT EXISTS idx_pg_semantic_search_scope_c ON semantic_search_blob(connector_instance_id, (scope_key COLLATE "C"), (record_key COLLATE "C"))',
        expectedFragments: [
          'semantic_search_blob USING btree (connector_instance_id, scope_key COLLATE "C", record_key COLLATE "C")',
        ],
        name: "idx_pg_semantic_search_scope_c",
      }, log);
    }
  });
}

async function withPostgresAdvisoryLock(
  client: PoolClient,
  lockId: string,
  fn: () => Promise<unknown>
): Promise<unknown> {
  await client.query("SELECT pg_advisory_lock($1::bigint)", [lockId]);
  try {
    return await fn();
  } finally {
    await client.query("SELECT pg_advisory_unlock($1::bigint)", [lockId]).catch(() => {
      // The session is being released; unlock failure is intentionally ignored.
    });
  }
}

function normalizePostgresIndexDefinition(value: unknown): string {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function assertSafePostgresIndexName(indexName: string): void {
  if (!POSTGRES_INDEX_NAME.test(indexName)) {
    throw new Error(`unsafe postgres index name: ${indexName}`);
  }
}

interface PostgresIndexDefinition {
  building: boolean;
  definition: string;
  ready: boolean;
  valid: boolean;
}

/**
 * The named index on the resolved table only (pg_index.indrelid = the
 * table's oid). A same-name index on a stale table in another search_path
 * schema is not this table's index and must not satisfy the check.
 */
async function readPostgresIndexDefinition(
  client: Pick<PoolClient, "query">,
  table: string,
  indexName: string
): Promise<PostgresIndexDefinition | null> {
  const resolved = await resolvePostgresTable(client, table);
  const existing = await client.query<PostgresIndexDefinition>(
    `SELECT pg_get_indexdef(idx.oid) AS definition, ix.indisvalid AS valid, ix.indisready AS ready,
            EXISTS (SELECT 1 FROM pg_stat_progress_create_index p
                     WHERE p.index_relid = idx.oid
                       AND p.datid = (SELECT oid FROM pg_database WHERE datname = current_database())) AS building
       FROM pg_class idx
       JOIN pg_index ix ON ix.indexrelid = idx.oid
      WHERE ix.indrelid = $1::oid
        AND idx.relname = $2`,
    [resolved.oid, indexName]
  );
  return existing.rows[0] ?? null;
}

export async function ensurePostgresIndexDefinition(
  client: PoolClient,
  { name, createSql, expectedFragments }: { name: string; createSql: string; expectedFragments: readonly string[] },
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  assertSafePostgresIndexName(name);
  const table = /\bON\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*)\s*(?:USING\s+[a-z_][a-z0-9_]*\s*)?\(/iu.exec(createSql)?.[1];
  if (!table) {
    throw new Error(`ensurePostgresIndexDefinition: cannot resolve table from ${JSON.stringify(createSql)}`);
  }
  const resolved = await resolvePostgresTable(client, table);
  const existing = await readPostgresIndexDefinition(client, table, name);
  const normalizedDefinition = normalizePostgresIndexDefinition(existing?.definition);
  const matchesExpected =
    existing?.valid === true &&
    existing?.ready === true &&
    expectedFragments.every((fragment) => normalizedDefinition.includes(normalizePostgresIndexDefinition(fragment)));

  if (matchesExpected) {
    return;
  }
  if (existing?.building) {
    // Another session is still building this index (CREATE INDEX
    // CONCURRENTLY leaves it invalid/not ready until it finishes): leave
    // it alone and let that build finish instead of dropping it and
    // re-creating it non-concurrently under a SHARE lock. Warn, so an
    // operator reading the restart log can see the index was left to the
    // in-progress build rather than verified or repaired here.
    const definitionMatches = expectedFragments.every((fragment) =>
      normalizedDefinition.includes(normalizePostgresIndexDefinition(fragment))
    );
    log(
      `[PDPP] Warning: index ${resolved.schema}.${name} is still being built by another session; ` +
        `leaving it to the in-progress build and the next restart will re-check it ` +
        `(its definition ${definitionMatches ? "already matches" : "does not yet match"} the expected fragments)`
    );
    return;
  }
  // Drop the wrong index on this table. A same-name index on another table in
  // this schema would make CREATE INDEX IF NOT EXISTS skip by name, so it gets
  // another name. One in another schema does not block creation here.
  const blocking = await client.query<{ on_table: boolean; relname: string }>(
    `SELECT idx.relname, ix.indrelid = $1::oid AS on_table
       FROM pg_class idx
       JOIN pg_index ix ON ix.indexrelid = idx.oid
      WHERE idx.relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = $1::oid)
        AND idx.relname = $2 AND idx.relkind IN ('i', 'I')`,
    [resolved.oid, name]
  );
  for (const row of blocking.rows) {
    if (!row.on_table) {
      // biome-ignore lint/performance/noAwaitInLoops: sequential DDL on one client inside the bootstrap transaction.
      if (!(await renameOtherTablesPostgresIndex(client, resolved.schema, row.relname, log))) return;
      continue;
    }
    await client.query(
      `DROP INDEX ${quotePostgresIdentifier(resolved.schema)}.${quotePostgresIdentifier(row.relname)}`
    );
  }
  await client.query(createSql);
}

async function ensurePostgresLexicalScopedGinIndex(
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  // This includes both the invalid-index DROP CONCURRENTLY recovery path and
  // the CREATE CONCURRENTLY path. Both execute under bootstrap's polling lock.
  const extension = await client.query("SELECT 1 FROM pg_extension WHERE extname = 'btree_gin' LIMIT 1");
  if (extension.rowCount === 0) {
    log("[PDPP] Lexical search scoped GIN index skipped: btree_gin extension is unavailable");
    // Word search then has this index alone. With the scoped one it is never read (RETIRED_INDEXES).
    await ensurePostgresIndexDefinition(client, {
      createSql: "CREATE INDEX IF NOT EXISTS idx_pg_lexical_search_document ON lexical_search_index USING GIN(document)",
      expectedFragments: ["lexical_search_index USING gin (document)"],
      name: "idx_pg_lexical_search_document",
    }, log);
    return;
  }
  const existing = await client.query(
    `SELECT ix.indisvalid AS valid
       FROM pg_class idx
       JOIN pg_namespace ns ON ns.oid = idx.relnamespace
       JOIN pg_index ix ON ix.indexrelid = idx.oid
      WHERE ns.nspname = current_schema()
        AND idx.relname = 'idx_pg_lexical_search_scope_document'
      LIMIT 1`
  );
  if ((existing.rowCount ?? 0) > 0 && existing.rows[0]?.valid === true) {
    return;
  }
  if ((existing.rowCount ?? 0) > 0) {
    log("[PDPP] Lexical search migration: dropping invalid scoped GIN index before rebuild");
    await client.query("DROP INDEX CONCURRENTLY IF EXISTS idx_pg_lexical_search_scope_document");
  }

  // Existing deployments can have millions of lexical rows. Build
  // concurrently so startup does not hold a table-wide write lock while the
  // reference remains otherwise readable.
  log("[PDPP] Lexical search migration: building scoped GIN index idx_pg_lexical_search_scope_document");
  const startedAt = Date.now();
  await client.query(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pg_lexical_search_scope_document
       ON lexical_search_index
       USING GIN (connector_instance_id, stream, document)`
  );
  log(`[PDPP] Lexical search migration: scoped GIN index ready in ${Math.round((Date.now() - startedAt) / 1000)}s`);
}

const LEXICAL_SCOPE_STATISTICS_TARGET = 300;

/**
 * Tell PostgreSQL that connection, stream and field go together. It otherwise
 * multiplies three separate estimates, expects a handful of rows in a scope
 * that holds 100,000, and reads the whole scope through the primary key
 * instead of asking the word index. Statistics exist only after an ANALYZE.
 * One runs here once, for two minutes at most, and never stops the start; if it
 * does not finish, autovacuum or the nightly VACUUM (ANALYZE) fills them in, and
 * search works as before until then.
 */
export async function ensurePostgresLexicalScopeStatistics(
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  const existing = await client.query<{ target: number | null; filled: boolean }>(
    `SELECT e.stxstattarget AS target,
            EXISTS (SELECT 1 FROM pg_stats_ext s
                     WHERE s.statistics_schemaname = current_schema()
                       AND s.statistics_name = e.stxname) AS filled
       FROM pg_statistic_ext e
      WHERE e.stxnamespace = current_schema()::regnamespace
        AND e.stxname = 'lexical_search_index_scope_stats'`
  );
  const [statistics] = existing.rows;
  if (statistics?.target === LEXICAL_SCOPE_STATISTICS_TARGET && statistics.filled) {
    return;
  }
  const startedAt = Date.now();
  try {
    // Two transactions: an ANALYZE that runs out of time must not take the definition with it.
    // An empty table never gets filled statistics, so a definition in place must not be made again at every start.
    if (statistics?.target !== LEXICAL_SCOPE_STATISTICS_TARGET) {
      await inBoundedTransaction(client, [
        `CREATE STATISTICS IF NOT EXISTS lexical_search_index_scope_stats (dependencies, mcv)
           ON connector_instance_id, stream, field FROM lexical_search_index`,
        `ALTER STATISTICS lexical_search_index_scope_stats SET STATISTICS ${LEXICAL_SCOPE_STATISTICS_TARGET}`,
      ]);
    }
    await inBoundedTransaction(client, ["ANALYZE lexical_search_index"]);
    log(`[PDPP] Lexical search statistics ready in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  } catch (error) {
    log(
      `[PDPP] Lexical search statistics are not ready, the next database maintenance or start completes them: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Tell PostgreSQL how the time Explore places records by is spread. It does not use the statistics of a partial index
 * (idx_pg_records_placement_time) for an estimate, so it takes one third of a source for "later than now" and, with a
 * few million records, reads the whole table to count the upcoming ones, where the index has the answer at once.
 * The expression is the one Explore reads by. Nothing is added to a write; only ANALYZE reads it. As with the word
 * index above, an ANALYZE that does not finish is left to autovacuum and never stops the start.
 */
export async function ensurePostgresRecordsPlacementStatistics(
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  const existing = await client.query<{ filled: boolean; made: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_statistic_ext
                     WHERE stxnamespace = current_schema()::regnamespace
                       AND stxname = 'records_placement_time_stats') AS made,
            EXISTS (SELECT 1 FROM pg_stats_ext
                     WHERE statistics_schemaname = current_schema()
                       AND statistics_name = 'records_placement_time_stats') AS filled`
  );
  const { filled = false, made = false } = existing.rows[0] ?? {};
  if (filled) {
    return;
  }
  const startedAt = Date.now();
  try {
    if (!made) {
      await inBoundedTransaction(client, [
        `CREATE STATISTICS IF NOT EXISTS records_placement_time_stats
           ON (COALESCE(NULLIF(semantic_time, ''), first_copied_at)) FROM records`,
      ]);
    }
    await inBoundedTransaction(client, ["ANALYZE records"]);
    log(`[PDPP] Record time statistics ready in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  } catch (error) {
    log(
      `[PDPP] Record time statistics are not ready, the next database maintenance or start completes them: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

async function inBoundedTransaction(client: PoolClient, statements: readonly string[]): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '120s'");
    for (const statement of statements) {
      // biome-ignore lint/performance/noAwaitInLoops: one transaction runs its statements in order.
      await client.query(statement);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * The semantic-proof invalidation triggers on semantic_search_blob. Each
 * definition pattern matches what pg_get_triggerdef renders for the wanted
 * trigger (allowing a schema qualifier on the table/function), so an
 * unchanged trigger is recognised exactly and left alone.
 */
const SEMANTIC_PROOF_TRIGGERS = [
  {
    name: "semantic_proof_after_insert",
    createSql: `CREATE TRIGGER semantic_proof_after_insert AFTER INSERT ON semantic_search_blob
      REFERENCING NEW TABLE AS semantic_new_rows FOR EACH STATEMENT EXECUTE FUNCTION pdpp_invalidate_semantic_proof()`,
    definitionPattern:
      /^create trigger semantic_proof_after_insert after insert on (?:(?:"[^"]+"|[a-z_][a-z0-9_]*)\.)?"?semantic_search_blob"? referencing new table as semantic_new_rows for each statement execute function (?:(?:"[^"]+"|[a-z_][a-z0-9_]*)\.)?"?pdpp_invalidate_semantic_proof"?\(\)$/,
  },
  {
    name: "semantic_proof_after_update",
    createSql: `CREATE TRIGGER semantic_proof_after_update AFTER UPDATE ON semantic_search_blob
      REFERENCING OLD TABLE AS semantic_old_rows NEW TABLE AS semantic_new_rows
      FOR EACH STATEMENT EXECUTE FUNCTION pdpp_invalidate_semantic_proof()`,
    definitionPattern:
      /^create trigger semantic_proof_after_update after update on (?:(?:"[^"]+"|[a-z_][a-z0-9_]*)\.)?"?semantic_search_blob"? referencing old table as semantic_old_rows new table as semantic_new_rows for each statement execute function (?:(?:"[^"]+"|[a-z_][a-z0-9_]*)\.)?"?pdpp_invalidate_semantic_proof"?\(\)$/,
  },
  {
    name: "semantic_proof_after_delete",
    createSql: `CREATE TRIGGER semantic_proof_after_delete AFTER DELETE ON semantic_search_blob
      REFERENCING OLD TABLE AS semantic_old_rows FOR EACH STATEMENT EXECUTE FUNCTION pdpp_invalidate_semantic_proof()`,
    definitionPattern:
      /^create trigger semantic_proof_after_delete after delete on (?:(?:"[^"]+"|[a-z_][a-z0-9_]*)\.)?"?semantic_search_blob"? referencing old table as semantic_old_rows for each statement execute function (?:(?:"[^"]+"|[a-z_][a-z0-9_]*)\.)?"?pdpp_invalidate_semantic_proof"?\(\)$/,
  },
  {
    name: "semantic_proof_after_truncate",
    createSql: `CREATE TRIGGER semantic_proof_after_truncate AFTER TRUNCATE ON semantic_search_blob
      FOR EACH STATEMENT EXECUTE FUNCTION pdpp_invalidate_semantic_proof()`,
    definitionPattern:
      /^create trigger semantic_proof_after_truncate after truncate on (?:(?:"[^"]+"|[a-z_][a-z0-9_]*)\.)?"?semantic_search_blob"? for each statement execute function (?:(?:"[^"]+"|[a-z_][a-z0-9_]*)\.)?"?pdpp_invalidate_semantic_proof"?\(\)$/,
  },
] as const;

/**
 * Create each semantic-proof trigger only when it is missing or its
 * definition differs. Dropping and re-creating all four on every bootstrap
 * took a SHARE ROW EXCLUSIVE lock on semantic_search_blob four times per
 * restart; an unchanged second bootstrap now issues no DROP/CREATE TRIGGER.
 * The definition pattern alone accepts any schema qualifier, so the bound
 * function's namespace is also checked by oid: it must be the copy in
 * current_schema() that ensurePostgresFunction maintains, not a same-named
 * no-op in another schema.
 */
export async function ensurePostgresSemanticProofTriggers(
  scope: SystemScope,
  client: Pick<PoolClient, "query">
): Promise<void> {
  requireSystemScope(scope);
  const existing = await client.query<{ tgname: string; definition: string; function_in_current_schema: boolean; tgenabled: string }>(
    `SELECT t.tgname, pg_get_triggerdef(t.oid) AS definition, t.tgenabled,
            p.pronamespace = to_regnamespace(current_schema()) AS function_in_current_schema
       FROM pg_trigger t
       JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = 'semantic_search_blob'::regclass
        AND NOT t.tgisinternal
        AND t.tgname = ANY($1)`,
    [SEMANTIC_PROOF_TRIGGERS.map((trigger) => trigger.name)]
  );
  const byName = new Map(existing.rows.map((row) => [row.tgname, row]));
  const changed = SEMANTIC_PROOF_TRIGGERS.filter((trigger) => {
    const row = byName.get(trigger.name);
    const normalized = row?.definition.trim().toLowerCase().replace(/\s+/g, " ").replace(/;$/, "");
    // A trigger that does not fire in an ordinary session is changed even
    // when its definition matches, or proofs go stale across every restart:
    // 'D' (disabled for maintenance, a restore, or a bulk load) and 'R'
    // (fires only under session_replication_role = replica). 'O' and 'A'
    // (always) both fire, so an operator's 'A' is kept.
    return (
      normalized === undefined ||
      (row?.tgenabled !== "O" && row?.tgenabled !== "A") ||
      row?.function_in_current_schema !== true ||
      !trigger.definitionPattern.test(normalized)
    );
  });
  if (changed.length === 0) {
    return;
  }
  // Drop+create in one explicit transaction so no write can slip between a
  // DROP and its CREATE (or past a crash in that gap) without firing the
  // invalidation; clearing verified proof in the same transaction covers
  // writes that landed while a trigger was missing, changed, or disabled.
  await client.query("BEGIN");
  try {
    for (const trigger of changed) {
      if (byName.has(trigger.name)) {
        // biome-ignore lint/performance/noAwaitInLoops: one client, sequential DDL under the bootstrap lock.
        await client.query(`DROP TRIGGER IF EXISTS ${trigger.name} ON semantic_search_blob`);
      }
      // biome-ignore lint/performance/noAwaitInLoops: one client, sequential DDL under the bootstrap lock.
      await client.query(trigger.createSql);
    }
    await client.query(
      `UPDATE semantic_search_meta
          SET verified_through_version = NULL, verified_dirty_revision = NULL,
              indexed_through_version = NULL, indexed_identity = NULL
        WHERE verified_through_version IS NOT NULL OR verified_dirty_revision IS NOT NULL
           OR indexed_through_version IS NOT NULL`
    );
    await client.query(
      `UPDATE semantic_search_backfill_progress SET indexed_through_version = NULL
        WHERE indexed_through_version IS NOT NULL`
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

const SPINE_RUN_NEWEST_INDEX = "idx_pg_spine_events_instance_run_newest";
const SPINE_RUN_RECENT_INDEX = "idx_pg_spine_events_instance_run_recent";

/** pg_get_indexdef after " USING ", which names neither the schema nor the table. */
const SPINE_RUN_NEWEST_INDEX_BODY =
  "btree (connector_instance_id, occurred_at desc, event_seq desc) include (run_id, source_kind, source_id) where ((run_id is not null) and (connector_instance_id is not null))";
/** The same for the index it supersedes, as #1800 created it. */
const SPINE_RUN_RECENT_INDEX_BODY =
  "btree (connector_instance_id, occurred_at desc, event_seq desc) where ((run_id is not null) and (connector_instance_id is not null))";

/**
 * Build idx_pg_spine_events_instance_run_newest without blocking writes:
 * CREATE INDEX CONCURRENTLY as its own statement (never inside a
 * transaction or the multi-statement bootstrap batch), and drop the
 * superseded idx_pg_spine_events_instance_run_recent only after the new
 * index is verified, so reads keep an index throughout the upgrade.
 *
 * Only an INVALID leftover on spine_events (an interrupted concurrent
 * build) is ever dropped and rebuilt. A valid same-named index that is not
 * the intended one (another table, other columns, UNIQUE, another
 * predicate) is left alone and reported: dropping it could remove the only
 * index a deployment has, so that needs a person. One attempt per boot; a
 * build that ends invalid is retried on the next restart, with the
 * predecessor kept meanwhile.
 */
export async function ensurePostgresSpineEventsRunNewestIndex(
  client: Pick<PoolClient, "query">,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  interface IndexState {
    valid: boolean;
    /** On spine_events, not unique, and the exact definition this server builds under that name. */
    knownShape: boolean;
    intended: boolean;
  }
  const readState = async (): Promise<Map<string, IndexState>> => {
    const result = await client.query<{
      relname: string;
      valid: boolean;
      definition: string;
      on_spine_events: boolean;
      is_unique?: boolean;
    }>(
      `SELECT idx.relname, (ix.indisvalid AND ix.indisready AND ix.indislive) AS valid,
              pg_get_indexdef(idx.oid) AS definition, ix.indisunique AS is_unique,
              (ix.indrelid = 'spine_events'::regclass) AS on_spine_events
         FROM pg_class idx
         JOIN pg_namespace ns ON ns.oid = idx.relnamespace
         JOIN pg_index ix ON ix.indexrelid = idx.oid
        WHERE ns.nspname = current_schema()
          AND idx.relname = ANY($1)`,
      [[SPINE_RUN_NEWEST_INDEX, SPINE_RUN_RECENT_INDEX]]
    );
    return new Map(
      result.rows.map((row) => {
        const body = (row.definition ?? "").split(" USING ").slice(1).join(" USING ").trim().toLowerCase().replace(/\s+/g, " ");
        const valid = row.valid === true;
        const knownShape =
          row.on_spine_events === true &&
          row.is_unique !== true &&
          body === (row.relname === SPINE_RUN_RECENT_INDEX ? SPINE_RUN_RECENT_INDEX_BODY : SPINE_RUN_NEWEST_INDEX_BODY);
        return [
          row.relname,
          { valid, knownShape, intended: valid && knownShape },
        ];
      })
    );
  };
  let state = await readState();
  let newest = state.get(SPINE_RUN_NEWEST_INDEX);
  if (newest && !newest.intended) {
    if (!newest.knownShape) {
      log(
        `[PDPP] Spine migration: ${SPINE_RUN_NEWEST_INDEX} exists but is not the expected index on spine_events; ` +
          "leaving it and the previous index in place. Drop it by hand to let the server rebuild it."
      );
      return;
    }
    log("[PDPP] Spine migration: dropping invalid newest-runs index before rebuild");
    if (!(await dropIndexOrLog(client, SPINE_RUN_NEWEST_INDEX, log))) {
      return;
    }
    newest = undefined;
  }
  if (!newest) {
    log("[PDPP] Spine migration: building newest-runs index concurrently");
    const startedAt = Date.now();
    await client.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${SPINE_RUN_NEWEST_INDEX}
         ON spine_events(connector_instance_id, occurred_at DESC, event_seq DESC)
         INCLUDE (run_id, source_kind, source_id)
         WHERE run_id IS NOT NULL AND connector_instance_id IS NOT NULL`
    );
    state = await readState();
    if (!state.get(SPINE_RUN_NEWEST_INDEX)?.intended) {
      log("[PDPP] Spine migration: newest-runs index is not valid yet; keeping the previous index until the next restart");
      return;
    }
    log(`[PDPP] Spine migration: newest-runs index ready in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  }
  const recent = state.get(SPINE_RUN_RECENT_INDEX);
  if (recent?.knownShape) {
    await dropIndexOrLog(client, SPINE_RUN_RECENT_INDEX, log);
  } else if (recent) {
    log(`[PDPP] Spine migration: ${SPINE_RUN_RECENT_INDEX} is not the index this server built; leaving it in place`);
  }
}

/**
 * Drop an index this migration owns. If something else depends on it (a
 * constraint an operator added, say), leave it and log instead of failing
 * every boot: the server works with or without it.
 */
async function dropIndexOrLog(client: Pick<PoolClient, "query">, name: string, log: StorageLog): Promise<boolean> {
  try {
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    return true;
  } catch (error) {
    log(`[PDPP] Spine migration: could not drop ${name}, leaving it in place: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Build without blocking writes to an existing, potentially large spine. */
async function ensurePostgresAppHistoryTimeIndex(client: PoolClient, log: StorageLog = NOOP_STORAGE_LOG): Promise<void> {
  const existing = await client.query(`SELECT ix.indisvalid AS valid FROM pg_class idx
    JOIN pg_namespace ns ON ns.oid=idx.relnamespace JOIN pg_index ix ON ix.indexrelid=idx.oid
    WHERE ns.nspname=current_schema() AND idx.relname='idx_pg_spine_events_app_history_time'`);
  if (existing.rows[0]?.valid === true) return;
  if (existing.rows.length) await client.query("DROP INDEX CONCURRENTLY IF EXISTS idx_pg_spine_events_app_history_time");
  log("[PDPP] Spine migration: building app-history time index");
  await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pg_spine_events_app_history_time
    ON spine_events (occurred_at) WHERE event_type IN ('disclosure.served','query.rejected','consent.approved','consent.denied','grant.issued','grant.revoked','grant_package.issued','grant_package.revoked','client.deleted')`);
}

/** An interrupted concurrent build leaves an invalid index that must be rebuilt. */
async function ensurePostgresClientReadTimeIndex(client: PoolClient, log: StorageLog = NOOP_STORAGE_LOG): Promise<void> {
  const existing = await client.query(`SELECT ix.indisvalid AS valid FROM pg_class idx
    JOIN pg_namespace ns ON ns.oid=idx.relnamespace JOIN pg_index ix ON ix.indexrelid=idx.oid
    WHERE ns.nspname=current_schema() AND idx.relname='idx_pg_spine_events_client_read_time'`);
  if (existing.rows[0]?.valid === true) return;
  if (existing.rows.length) await client.query("DROP INDEX CONCURRENTLY IF EXISTS idx_pg_spine_events_client_read_time");
  log("[PDPP] Spine migration: building client read index");
  await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pg_spine_events_client_read_time
    ON spine_events (client_id, occurred_at DESC) WHERE event_type='disclosure.served' AND client_id IS NOT NULL`);
}

/**
 * Production incident, 2026-08-18 (found chasing a5505bb59/this branch's own
 * discovery-side fix): `repairCandidatePostgres`'s per-connection canonical
 * read -- `SELECT stream, COUNT(*)::int, MAX(emitted_at) FROM records WHERE
 * connector_instance_id = $1 AND deleted = FALSE GROUP BY stream`
 * (connector-summary-evidence-engine.ts, `canonicalResult`) -- was judged
 * "legitimate, necessary, cheap" earlier in this same investigation without
 * measuring it against a real multi-million-row connection. It is not cheap:
 * measured directly against production (READ-ONLY, `EXPLAIN (ANALYZE,
 * BUFFERS)`) for the fleet's two largest connections (2.42M and 1.30M live
 * records out of 5.46M total), this query took 3.67-4.07 SECONDS each,
 * `Parallel Seq Scan`-ing ~584k buffers (~4.5 GB) -- none of `records`'
 * existing seven indexes cover `(connector_instance_id, deleted)` without a
 * `stream` predicate this GROUP-BY query cannot supply. Both connections
 * were repeatedly selected as repair candidates, cancelled by the per-unit
 * `statement_timeout` floor every pass, and left `dirty` forever: the
 * existing per-connection catch (`reasonCodeForRepairFailure`/
 * `logRepairFailure`) correctly avoids marking evidence `failed` on a
 * cancellation, but "correctly deferred, forever, on the same two rows" is
 * still an unbounded backlog, not a fix.
 *
 * REJECTED alternatives (see connector-summary-evidence-lifecycle-seq-index
 * test file's sibling investigation and this commit's message for the full
 * comparison): raising `MIN_STATEMENT_TIMEOUT_MS`, or giving repair a larger
 * bound than discovery, both re-trap on the NEXT connection to cross
 * whatever new ceiling is picked -- this query's cost is O(row count) with
 * no upper bound, so any fixed timeout is a matter of when, not if. A
 * maintained counter (`retained_size_stream.record_count`, already
 * incrementally upserted on every write) was close but rejected as the
 * primary fix: it carries no `last_updated`/`MAX(emitted_at)` column at all
 * (a schema change of its own), and its row-presence semantics differ from
 * this sparse `GROUP BY` in a way `buildRepairedRow`'s `known_zero` vs
 * `unobserved` distinction depends on -- reusing it would change repair's
 * classification logic, a larger and riskier change than closing an
 * honestly-measured index gap.
 *
 * This index closes the gap the SAME way as this table's other five
 * `connector_instance_id`-leading indexes above: `(connector_instance_id,
 * deleted, stream)` matches the query's WHERE + GROUP BY columns exactly,
 * `INCLUDE (emitted_at)` lets the MAX() aggregate read directly from the
 * index without a further heap lookup for that column. Verified directly
 * (production-representative selectivity: one connection at ~4.4% of a
 * 5.46M-row table, matching the real `cin_2be5dfb2b022e9a722296240`/total
 * ratio, seeded and measured in a throwaway scratch database, never
 * production DDL): the SAME query plans a `Bitmap Heap Scan` off this
 * index post-VACUUM at 83.7ms, versus the 4.07s unindexed `Parallel Seq
 * Scan` measured on live production data -- and no change to
 * `canonicalResult`'s shape or `buildRepairedRow`'s consumption of it.
 *
 * SCOPE OF THAT MEASUREMENT, stated honestly: the 83.7ms figure is at ONE
 * connection holding ~4.4% of the table. This index helps in proportion to
 * how SELECTIVE the connection is, and a covering index stops being the
 * cheaper plan once a single connection owns a large fraction of `records`
 * -- past roughly a third, the planner correctly prefers a sequential scan
 * and this index will simply be ignored. That is not a defect in the index;
 * it is the point at which "read this one connection's rows" and "read the
 * whole table" converge. So this closes the gap for the fleet's normal
 * shape (many connections, each a small slice) and does NOT by itself
 * guarantee every future connection stays inside
 * `MIN_STATEMENT_TIMEOUT_MS`. A connection that grows to dominate the table
 * needs a bounded/resumable read, not a wider index or a bigger timeout.
 * Built `CONCURRENTLY` for the same reason as
 * `idx_pg_lexical_search_scope_document` above: `records` already holds
 * millions of rows in production, and a plain `CREATE INDEX` would hold a
 * table-wide write lock for the whole build.
 */
const RECORDS_CANONICAL_COUNT_INDEX_LOCK_ID = "8022352479012002";

async function ensurePostgresRecordsCanonicalCountIndex(
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  await withPostgresAdvisoryLock(client, RECORDS_CANONICAL_COUNT_INDEX_LOCK_ID, async () => {
    const existing = await client.query(
      `SELECT ix.indisvalid AS valid
         FROM pg_class idx
         JOIN pg_namespace ns ON ns.oid = idx.relnamespace
         JOIN pg_index ix ON ix.indexrelid = idx.oid
        WHERE ns.nspname = current_schema()
          AND idx.relname = 'idx_pg_records_canonical_count'
        LIMIT 1`
    );
    if ((existing.rowCount ?? 0) > 0 && existing.rows[0]?.valid === true) {
      return;
    }
    if ((existing.rowCount ?? 0) > 0) {
      log("[PDPP] Records migration: dropping invalid canonical-count index before rebuild");
      await client.query("DROP INDEX CONCURRENTLY IF EXISTS idx_pg_records_canonical_count");
    }

    // Existing deployments can have millions of records rows. Build
    // concurrently so startup does not hold a table-wide write lock while
    // the reference remains otherwise readable — same reasoning as
    // idx_pg_lexical_search_scope_document above.
    log("[PDPP] Records migration: building canonical-count index idx_pg_records_canonical_count");
    const startedAt = Date.now();
    await client.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pg_records_canonical_count
         ON records(connector_instance_id, deleted, stream)
         INCLUDE (emitted_at)`
    );
    log(`[PDPP] Records migration: canonical-count index ready in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  });
}

/**
 * Production incident, 2026-08-21: the owner's source-detail page took 44.5s
 * wall-clock while a Google Maps re-ingest ran concurrently. Two independent
 * defects compounded; this index closes the larger, and it closes it on BOTH
 * sides of that incident, which is the part worth stating plainly.
 *
 * The keyset-pagination shape `WHERE connector_instance_id = $1 AND stream =
 * $2 AND deleted = FALSE AND id > $3 ORDER BY id ASC LIMIT $4` had no index
 * that could serve it. `records`' seven existing indexes all lead with
 * `connector_instance_id` but none carries `id` as the column immediately
 * after the equality predicates, so none can satisfy the ORDER BY. The
 * closest, `idx_pg_records_stream_cursor`, is `(connector_instance_id,
 * stream, deleted, cursor_value, primary_key_text)` — its fourth column is
 * `cursor_value`, not `id`. The planner therefore fell back to `records_pkey`
 * (already `id`-ordered, so the sort is free) and filtered every
 * non-matching row away one at a time.
 *
 * Measured directly against production (READ-ONLY, `EXPLAIN (ANALYZE,
 * BUFFERS)`) for `cin_885a4c5ca22a4afd945711aa`/`messages` — 140,689 live
 * rows in a 5.61M-row table: 27.4 SECONDS to return 50 rows, `Index Scan
 * using records_pkey`, `Rows Removed by Filter: 3,031,420`, reading 514,958
 * buffers from disk (~4 GB against a 512 MB `shared_buffers`). The row count
 * removed is the whole story: the scan must walk every row with a lower `id`
 * than the target connection's first row before it can return anything.
 *
 * This is NOT only a page-load defect. `postgresSemanticRecordsPage`
 * (postgres-search.ts) — the coverage-scan SELECT that feeds the semantic
 * backfill — issues the IDENTICAL query shape with `LIMIT 500`, and live
 * `pg_stat_activity` sampling during a real re-ingest caught it at 1.2s,
 * 1.6s, 1.9s, 7.0s, 12.2s, 17.2s, 22.3s and 27.4s on successive pages. So
 * the "bulk ingest freezes the console" symptom and the "source detail page
 * is slow" symptom were substantially the same missing index, hit from two
 * call sites — the bulk pager was not merely competing for resources, it was
 * itself running multi-second statements for the same reason. Fixing the
 * index bounds both.
 *
 * Verified in a throwaway scratch database (never production DDL), seeded to
 * production-representative shape — 3,031,420 rows belonging to other
 * connections occupying the low `id` range, then 140,689 target rows, which
 * reproduces the exact `Rows Removed by Filter: 3031420` from the live plan:
 * the `LIMIT 50` page query goes 558ms -> 0.089ms, and the `LIMIT 500` bulk
 * coverage page goes to 1.4ms, both switching to `Index Scan using
 * idx_pg_records_instance_stream_id` with all four predicates absorbed into
 * `Index Cond` and zero rows removed by filter.
 *
 * SCOPE, stated honestly: the scratch measurement's absolute numbers are
 * smaller than production's because the scratch table has narrow rows and a
 * warm cache; what transfers is the PLAN CHANGE and the elimination of
 * `Rows Removed by Filter`, not the millisecond figure. The improvement is
 * proportional to how deep the target connection's rows sit in the `id`
 * space — a connection whose rows start near `id = 0` was never slow and
 * gains little. Correspondingly, this index does not help any query that
 * cannot supply both `connector_instance_id` and `stream` as equalities.
 *
 * REDUNDANCY: none. The indexes of `records` that others cover are in
 * `RETIRED_INDEXES`. This index is additive — it does not prefix-subsume `idx_pg_records_stream_cursor`
 * (that one's `cursor_value`/`primary_key_text` tail serves a different
 * pagination) nor `idx_pg_records_canonical_count` (different column ORDER:
 * `(instance, deleted, stream)`, plus `INCLUDE (emitted_at)`).
 *
 * Built `CONCURRENTLY` for the same reason as
 * `idx_pg_records_canonical_count` above: `records` holds 5.6M rows / 4.6 GB
 * on production, and a plain `CREATE INDEX` would hold a table-wide write
 * lock for the entire build against the owner's live instance.
 */
const RECORDS_INSTANCE_STREAM_ID_INDEX_LOCK_ID = "8022352479012003";

async function ensurePostgresRecordsInstanceStreamIdIndex(
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  await withPostgresAdvisoryLock(client, RECORDS_INSTANCE_STREAM_ID_INDEX_LOCK_ID, async () => {
    const existing = await client.query(
      `SELECT ix.indisvalid AS valid
         FROM pg_class idx
         JOIN pg_namespace ns ON ns.oid = idx.relnamespace
         JOIN pg_index ix ON ix.indexrelid = idx.oid
        WHERE ns.nspname = current_schema()
          AND idx.relname = 'idx_pg_records_instance_stream_id'
        LIMIT 1`
    );
    if ((existing.rowCount ?? 0) > 0 && existing.rows[0]?.valid === true) {
      return;
    }
    if ((existing.rowCount ?? 0) > 0) {
      // A previous CONCURRENTLY build was interrupted. Postgres leaves the
      // index behind marked invalid, and `IF NOT EXISTS` will NOT rebuild it
      // — so the next boot would silently keep the slow plan forever. Drop
      // it (also concurrently, so this recovery path takes no write lock
      // either) and rebuild.
      log("[PDPP] Records migration: dropping invalid instance/stream/id index before rebuild");
      await client.query("DROP INDEX CONCURRENTLY IF EXISTS idx_pg_records_instance_stream_id");
    }

    log("[PDPP] Records migration: building keyset index idx_pg_records_instance_stream_id");
    const startedAt = Date.now();
    await client.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pg_records_instance_stream_id
         ON records(connector_instance_id, stream, deleted, id)`
    );
    log(`[PDPP] Records migration: keyset index ready in ${Math.round((Date.now() - startedAt) / 1000)}s`);
  });
}

// The summary-evidence repair scans one connection across every stream. Its
// keyset predicate cannot use the stream-qualified index above because `stream`
// is not constrained, so keep the matching access path separate.
const RECORDS_INSTANCE_DELETED_ID_INDEX_LOCK_ID = "8022352479012004";

async function ensurePostgresRecordsInstanceDeletedIdIndex(
  client: PoolClient,
  log: StorageLog = NOOP_STORAGE_LOG
): Promise<void> {
  await withPostgresAdvisoryLock(client, RECORDS_INSTANCE_DELETED_ID_INDEX_LOCK_ID, async () => {
    const existing = await client.query(
      `SELECT ix.indisvalid AS valid
         FROM pg_class idx
         JOIN pg_namespace ns ON ns.oid = idx.relnamespace
         JOIN pg_index ix ON ix.indexrelid = idx.oid
        WHERE ns.nspname = current_schema()
          AND idx.relname = 'idx_pg_records_instance_deleted_id'
        LIMIT 1`
    );
    if ((existing.rowCount ?? 0) > 0 && existing.rows[0]?.valid === true) {
      return;
    }
    if ((existing.rowCount ?? 0) > 0) {
      log("[PDPP] Records migration: dropping invalid instance/deleted/id index before rebuild");
      await client.query("DROP INDEX CONCURRENTLY IF EXISTS idx_pg_records_instance_deleted_id");
    }

    log("[PDPP] Records migration: building keyset index idx_pg_records_instance_deleted_id");
    const startedAt = Date.now();
    await client.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pg_records_instance_deleted_id
         ON records(connector_instance_id, deleted, id)
         INCLUDE (stream, emitted_at)`
    );
    log(
      `[PDPP] Records migration: instance/deleted/id keyset index ready in ${Math.round((Date.now() - startedAt) / 1000)}s`
    );
  });
}

function localDeviceConnectorId(connectorId: string): string {
  return `local-device:${encodeURIComponent(connectorId)}`;
}

function legacyLocalDeviceConnectorId(connectorId: string, sourceInstanceId: string): string {
  return `${localDeviceConnectorId(connectorId)}:${encodeURIComponent(sourceInstanceId)}`;
}

/** A state change that is on its way is sent again, so a merge of connections does not count or move it. */
async function discardPostgresStateChanges(
  scope: SystemScope,
  client: PoolClient,
  connectorInstanceIds: readonly string[]
): Promise<void> {
  requireSystemScope(scope);
  await client.query(
    `DELETE FROM connector_state
      WHERE connector_instance_id = ANY($1::text[]) AND (stream LIKE '$changes/%' OR stream = '$last_changes')`,
    [connectorInstanceIds]
  );
}

async function mergeEquivalentPostgresConnectorInstances(
  scope: SystemScope,
  client: PoolClient,
  legacyId: string,
  canonicalId: string,
  { skipDeviceSourceInstanceRewrite = false }: { skipDeviceSourceInstanceRewrite?: boolean } = {}
): Promise<void> {
  requireSystemScope(scope);
  if (legacyId === canonicalId) {
    return;
  }
  await discardPostgresStateChanges(scope, client, [legacyId, canonicalId]);

  const existingTables: string[] = [];
  await sequentially(PG_LEGACY_REWRITE_INSTANCE_REFERENCE_TABLES, async (table) => {
    if (skipDeviceSourceInstanceRewrite && table === "device_source_instances") {
      return;
    }
    if (await hasPostgresColumn(client, table, "connector_instance_id")) {
      existingTables.push(table);
    }
  });

  // A connector-instance id can be referenced by tables introduced after this
  // migration. Do not delete the legacy row unless every such reference is
  // either handled below or proven absent. This makes an unknown schema/data
  // combination fail closed instead of silently dropping an identity.
  const references = await client.query(
    `SELECT table_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND column_name = 'connector_instance_id'
        AND table_name <> 'connector_instances'`
  );
  await sequentially(references.rows, async ({ table_name: table }) => {
    if (existingTables.includes(table) || (skipDeviceSourceInstanceRewrite && table === "device_source_instances")) {
      return;
    }
    const present = await client.query(
      `SELECT 1 FROM ${pgIdentifier(table)} WHERE connector_instance_id = $1 LIMIT 1`,
      [legacyId]
    );
    if ((present.rowCount ?? 0) > 0) {
      throw new Error(
        `Cannot coalesce local-device connector instance ${legacyId} → ${canonicalId}: unhandled reference in ${table}; manual reconciliation required.`
      );
    }
  });

  await sequentially(existingTables, async (table) => {
    // These rows are derived from canonical records/manifests (or from the
    // canonical summary authorities), never an authority themselves. A
    // legacy-only projection is discarded and repaired later, preserving the
    // boot path's no-inline-rewrite contract. When both identities already
    // hold rebuildable rows, the canonical rows are the stale duplicate cache:
    // clear them first so the legacy cache can be retained under the
    // canonical id without a uniqueness conflict.
    if (PG_REBUILDABLE_INSTANCE_REFERENCE_TABLES.has(table)) {
      const both = await client.query(
        `SELECT
           EXISTS(SELECT 1 FROM ${table} WHERE connector_instance_id = $1) AS legacy_present,
           EXISTS(SELECT 1 FROM ${table} WHERE connector_instance_id = $2) AS canonical_present`,
        [legacyId, canonicalId]
      );
      if (both.rows[0].legacy_present && both.rows[0].canonical_present) {
        await client.query(`DELETE FROM ${table} WHERE connector_instance_id = $1`, [canonicalId]);
        await client.query(`UPDATE ${table} SET connector_instance_id = $1 WHERE connector_instance_id = $2`, [
          canonicalId,
          legacyId,
        ]);
        return;
      }
      await client.query(`DELETE FROM ${table} WHERE connector_instance_id = $1`, [legacyId]);
      return;
    }
    const uniqueCols = pgUniqueColumnsForLegacyRewrite(table);
    if (uniqueCols === null) {
      await client.query(`UPDATE ${table} SET connector_instance_id = $1 WHERE connector_instance_id = $2`, [
        canonicalId,
        legacyId,
      ]);
      return;
    }
    if (uniqueCols.length === 0) {
      const both = await client.query(
        `SELECT
           EXISTS(SELECT 1 FROM ${table} WHERE connector_instance_id = $1) AS legacy_present,
           EXISTS(SELECT 1 FROM ${table} WHERE connector_instance_id = $2) AS canonical_present`,
        [legacyId, canonicalId]
      );
      if (both.rows[0].legacy_present && both.rows[0].canonical_present) {
        throw new Error(
          `Cannot coalesce local-device connector instance ${legacyId} → ${canonicalId}: both ids hold a row in ${table}; manual reconciliation required.`
        );
      }
      if (both.rows[0].legacy_present) {
        await client.query(`UPDATE ${table} SET connector_instance_id = $1 WHERE connector_instance_id = $2`, [
          canonicalId,
          legacyId,
        ]);
      }
      return;
    }
    if (PG_ANY_TWO_OWNERS_TABLES.has(table)) {
      // connector_state and grant_connector_state fail closed on any
      // two-sided ownership, not only a same-stream collision: a legacy row
      // on one stream and a canonical row on a different stream are both
      // authoritative state that was never reconciled, and must not be
      // silently combined. This matches the class-level preflight above and
      // holds even if this function is ever called outside that preflight.
      const both = await client.query(
        `SELECT
           EXISTS(SELECT 1 FROM ${table} WHERE connector_instance_id = $1) AS legacy_present,
           EXISTS(SELECT 1 FROM ${table} WHERE connector_instance_id = $2) AS canonical_present`,
        [legacyId, canonicalId]
      );
      if (both.rows[0].legacy_present && both.rows[0].canonical_present) {
        throw new Error(
          `Cannot coalesce local-device connector instance ${legacyId} → ${canonicalId}: ${table} has colliding owned state; manual reconciliation required.`
        );
      }
      await client.query(`UPDATE ${table} SET connector_instance_id = $1 WHERE connector_instance_id = $2`, [
        canonicalId,
        legacyId,
      ]);
      return;
    }
    const keys = await client.query(`SELECT ${uniqueCols.join(", ")} FROM ${table} WHERE connector_instance_id = $1`, [
      legacyId,
    ]);
    await sequentially(keys.rows, async (key) => {
      const params = [canonicalId, ...uniqueCols.map((column) => key[column])];
      const where = uniqueCols.map((column, index) => `${column} IS NOT DISTINCT FROM $${index + 2}`).join(" AND ");
      const conflict = await client.query(
        `SELECT 1 FROM ${table} WHERE connector_instance_id = $1 AND ${where} LIMIT 1`,
        params
      );
      if ((conflict.rowCount ?? 0) > 0) {
        throw new Error(
          `Cannot coalesce local-device connector instance ${legacyId} → ${canonicalId}: ${table} has colliding owned state; manual reconciliation required.`
        );
      }
    });
    await client.query(`UPDATE ${table} SET connector_instance_id = $1 WHERE connector_instance_id = $2`, [
      canonicalId,
      legacyId,
    ]);
  });
  await client.query("DELETE FROM connector_instances WHERE connector_instance_id = $1", [legacyId]);
}

async function resolveLocalDeviceMigrationIdentity(
  scope: SystemScope,
  client: PoolClient,
  row: LocalDeviceMigrationRow,
  connectorKey: string,
  oldConnectorId: string,
  sourceBinding: Record<string, string>,
  sourceBindingKey: string
): Promise<{ existingBindingInstanceId: string | null; legacyInstanceId: string | null } | null> {
  requireSystemScope(scope);
  const legacyIds = await client.query<{ connector_instance_id: string }>(
    `SELECT DISTINCT connector_instance_id
       FROM (
         SELECT connector_instance_id FROM records WHERE connector_id = $1
         UNION SELECT connector_instance_id FROM connector_state WHERE connector_id = $1
         UNION SELECT connector_instance_id FROM connector_schedules WHERE connector_id = $1
         UNION SELECT connector_instance_id FROM controller_active_runs WHERE connector_id = $1
         UNION SELECT connector_instance_id FROM run_history WHERE connector_id = $1
         UNION SELECT connector_instance_id FROM scheduler_last_run_times WHERE connector_id = $1
       ) legacy_ids
      WHERE connector_instance_id IS NOT NULL
      ORDER BY connector_instance_id
      LIMIT 2`,
    [oldConnectorId]
  );
  if (legacyIds.rows.length > 1 && !row.connector_instance_id) {
    throw new Error(`Ambiguous local-device connector instance migration for ${oldConnectorId}`);
  }
  const existingBinding = await client.query<{ connector_instance_id: string }>(
    `SELECT connector_instance_id FROM connector_instances
      WHERE owner_subject_id = $1 AND connector_id = $2 AND source_kind = 'local_device'
        AND source_binding_key = $3 LIMIT 1`,
    [row.owner_subject_id, connectorKey, sourceBindingKey]
  );
  const legacyInstanceId = legacyIds.rows[0]?.connector_instance_id || null;
  const existingBindingInstanceId = existingBinding.rows[0]?.connector_instance_id || null;
  const legacyBinding = await client.query<{ connector_instance_id: string }>(
    `SELECT connector_instance_id FROM connector_instances
      WHERE owner_subject_id = $1 AND connector_id = $2 AND source_kind = 'local_device'
        AND source_binding_key <> $3 AND source_binding_json = $4::jsonb LIMIT 2`,
    [row.owner_subject_id, connectorKey, sourceBindingKey, JSON.stringify(sourceBinding)]
  );
  if (legacyBinding.rows.length > 1) {
    throw new Error(`Conflicting local-device connector instance migration for ${oldConnectorId}`);
  }
  const legacyBindingInstanceId = legacyBinding.rows[0]?.connector_instance_id || null;
  if (legacyBindingInstanceId && existingBindingInstanceId && legacyBindingInstanceId !== existingBindingInstanceId) {
    if (
      row.connector_instance_id &&
      row.connector_instance_id !== legacyBindingInstanceId &&
      row.connector_instance_id !== existingBindingInstanceId
    ) {
      throw new Error(`Conflicting local-device connector instance migration for ${oldConnectorId}`);
    }
    await mergeEquivalentPostgresConnectorInstances(scope, client, legacyBindingInstanceId, existingBindingInstanceId);
    if (row.connector_instance_id === legacyBindingInstanceId) {
      row.connector_instance_id = existingBindingInstanceId;
    }
  }
  if (
    row.connector_instance_id &&
    existingBindingInstanceId &&
    existingBindingInstanceId !== row.connector_instance_id
  ) {
    throw new Error(`Conflicting local-device connector instance migration for ${oldConnectorId}`);
  }
  if (legacyInstanceId && existingBindingInstanceId && existingBindingInstanceId !== legacyInstanceId) {
    throw new Error(`Conflicting legacy local-device rows for ${oldConnectorId}`);
  }
  if (
    await localDeviceMigrationIsTombstoned(
      client,
      row,
      connectorKey,
      sourceBindingKey,
      existingBindingInstanceId,
      legacyInstanceId
    )
  ) {
    return null;
  }
  return { existingBindingInstanceId, legacyInstanceId };
}

async function localDeviceMigrationIsTombstoned(
  client: PoolClient,
  row: LocalDeviceMigrationRow,
  connectorKey: string,
  sourceBindingKey: string,
  existingBindingInstanceId: string | null,
  legacyInstanceId: string | null
): Promise<boolean> {
  if (row.connector_instance_id || existingBindingInstanceId || legacyInstanceId) {
    return false;
  }
  const tombstone = await client.query(
    `SELECT connector_instance_id FROM connector_instance_tombstones
      WHERE owner_subject_id = $1 AND connector_id = $2 AND source_kind = 'local_device'
        AND source_binding_key = $3 LIMIT 1`,
    [row.owner_subject_id, connectorKey, sourceBindingKey]
  );
  return tombstone.rows.length > 0;
}

/**
 * Authoritative connector-scoped tables the identity migration rewrites in
 * the SAME transaction as the identity change.
 *
 * These are not reconstructible from anything else: `record_changes` is the
 * retained change-history authority, `version_counter` is per-stream record
 * history state, `blobs`/`blob_bindings` carry payload bindings, and the
 * schedule/run tables are operator/audit state. A connector-id rewrite here
 * is safe only once the exact connector-instance identity and every
 * collision check has succeeded, so it stays inside the fail-closed
 * transaction and never becomes best-effort background work.
 */
const PG_LOCAL_DEVICE_AUTHORITATIVE_REWRITE_TABLES = [
  "connector_state",
  "grant_connector_state",
  "connector_detail_gaps",
  "records",
  "record_changes",
  "version_counter",
  "blobs",
  "blob_bindings",
  "connector_schedules",
  "controller_active_runs",
  "run_history",
  "scheduler_last_run_times",
] as const;

/**
 * Derived projection tables the identity migration deliberately does NOT
 * rewrite inline.
 *
 * Their source of truth is canonical `records` plus the registered manifest,
 * and the ordinary reconcile path already rebuilds them
 * (`search-index-reconcile.ts`). Rewriting them here was the incident: the
 * two largest tables on the deployment (24 GB `lexical_search_index`, 9.8 GB
 * `record_changes`) were both scanned before the server bound a listener,
 * because `connector_id` is only a residual filter on every instance-leading
 * index these tables have.
 *
 * A stale legacy `connector_id` here is not merely cosmetic: the semantic
 * reads in `postgres-search.ts` (`postgresListSemanticConnectorInstanceIds`,
 * `postgresListSemanticStreamsForConnector`) select BY `connector_id`, so a
 * legacy-keyed projection row is invisible to them. That is why these rows
 * are deleted rather than repointed — the same disposition
 * `mergeEquivalentPostgresConnectorInstances` already applies to
 * `PG_REBUILDABLE_INSTANCE_REFERENCE_TABLES` — and why the scope is marked
 * dirty in the identity transaction so the read surface reports the backlog
 * honestly until the rebuild lands.
 */
const PG_LOCAL_DEVICE_DERIVED_PROJECTION_TABLES = [
  "lexical_search_index",
  "lexical_search_meta",
  "semantic_search_blob",
  "semantic_search_meta",
  "semantic_search_backfill_progress",
] as const;

/**
 * Source rows committed per transaction. Small on purpose: the batch is the
 * crash-resume granularity, and each batch commits its identity writes, its
 * authoritative rewrites, its projection-repair marks, and its cursor
 * advance together. A larger batch buys nothing (the per-row work dominates)
 * and costs a longer lock hold plus more repeated work after a crash.
 */
const PG_LOCAL_DEVICE_MIGRATION_DEFAULT_BATCH_SIZE = 25;

/**
 * Batch size, overridable so a test can force observable batch boundaries.
 *
 * Batch boundaries ARE the crash-resume semantics, and at the default size a
 * small fixture fits in one batch — which would make a resume oracle assert
 * nothing. The override exists for that oracle, not as a tuning knob:
 * production leaves the variable unset and gets the default.
 */
function pgLocalDeviceMigrationBatchSize(): number {
  const raw = Number.parseInt(process.env.PDPP_LOCAL_DEVICE_MIGRATION_BATCH_SIZE ?? "", 10);
  return Number.isInteger(raw) && raw > 0 ? raw : PG_LOCAL_DEVICE_MIGRATION_DEFAULT_BATCH_SIZE;
}

const PG_LOCAL_DEVICE_MIGRATION_LEASE_MS = 15 * 60 * 1000;

export interface LocalDeviceCanonicalizationReceipt {
  /** Rows this run actually mutated, summed across authoritative tables. */
  readonly changedRows: number;
  /** Source rows this run committed. Zero on a boot that skipped the phase. */
  readonly processedSourceRows: number;
  /** Projection scopes this run enqueued for post-readiness repair. */
  readonly repairScopesEnqueued: number;
  /** `true` when a durable `complete` receipt made this boot skip the data phase. */
  readonly skippedByReceipt: boolean;
}

interface LocalDeviceRowOutcome {
  readonly changedRows: number;
  readonly repairScopes: number;
}

/**
 * Rewrite one authoritative table's legacy connector-id references for a
 * single connector instance, returning the rows actually changed.
 *
 * The `connector_id IS DISTINCT FROM $1` guard is a COST guard, not the
 * correctness mechanism — the ledger receipt is what makes the migration
 * exactly-once. It matters because the pre-guard statement issued a write
 * for every matching row on every boot even when the value was already
 * canonical, and because the returned count is the only honest way to say
 * "this run changed nothing" without inferring it from
 * `pg_stat_user_tables`.
 */
async function rewritePostgresAuthoritativeConnectorId(
  client: PoolClient,
  table: string,
  {
    connectorInstanceId,
    newConnectorId,
    oldConnectorId,
  }: {
    connectorInstanceId: string;
    newConnectorId: string;
    oldConnectorId: string;
  }
): Promise<number> {
  const result = await client.query(
    `UPDATE ${pgIdentifier(table)}
        SET connector_id = $1
      WHERE connector_id = $2
        AND connector_instance_id = $3
        AND connector_id IS DISTINCT FROM $1`,
    [newConnectorId, oldConnectorId, connectorInstanceId]
  );
  return result.rowCount ?? 0;
}

/**
 * Drop this instance's legacy-keyed projection rows and enqueue the affected
 * scopes for post-readiness rebuild.
 *
 * The streams are read from the projection tables themselves (not from
 * `records`) because a scope only needs repair if a legacy-keyed projection
 * row exists for it — enqueuing every stream the connector ever wrote would
 * hand the maintenance sweep work it does not need to do.
 *
 * The dirty mark always runs on the caller's transaction client. The caller
 * may also ask this helper to delete the projection rows in the same
 * transaction; exact duplicate coalescence delays deletion until the merge
 * routine can decide whether the class is legacy-only or two-sided. A dirty
 * mark that survived a rolled-back identity change would point the sweep at
 * a scope whose canonical identity does not exist yet.
 */
async function enqueuePostgresLocalDeviceProjectionRepair(
  scope: SystemScope,
  client: PoolClient,
  {
    connectorInstanceId,
    newConnectorId,
    nowIso,
    oldConnectorId,
    deleteProjectionRows = true,
    repairConnectorInstanceId = connectorInstanceId,
    scopeConnectorInstanceIds = [connectorInstanceId],
  }: {
    connectorInstanceId: string;
    deleteProjectionRows?: boolean;
    newConnectorId: string;
    nowIso: string;
    oldConnectorId: string;
    /** The canonical identity that owns the rebuilt projection. */
    repairConnectorInstanceId?: string;
    /** Instance ids whose stream-keyed projections identify dirty scopes. */
    scopeConnectorInstanceIds?: readonly string[];
  }
): Promise<number> {
  requireSystemScope(scope);
  const scopes = new Set<string>();
  await sequentially(PG_LOCAL_DEVICE_DERIVED_PROJECTION_TABLES, async (table) => {
    if (!(await hasPostgresColumn(client, table, "connector_instance_id"))) {
      return;
    }
    // `semantic_search_blob` is keyed by scope_key, not stream. Its rows are
    // rebuilt from the same per-stream backfill as the rest, so it only
    // contributes the delete; the stream set comes from the stream-keyed
    // projections.
    if (await hasPostgresColumn(client, table, "stream")) {
      const streams = await client.query<{ stream: string }>(
        `SELECT DISTINCT stream FROM ${pgIdentifier(table)}
          WHERE connector_id = $1 AND connector_instance_id = ANY($2::text[])`,
        [oldConnectorId, scopeConnectorInstanceIds]
      );
      for (const { stream } of streams.rows) {
        scopes.add(stream);
      }
    }
    if (deleteProjectionRows) {
      await client.query(`DELETE FROM ${pgIdentifier(table)} WHERE connector_id = $1 AND connector_instance_id = $2`, [
        oldConnectorId,
        connectorInstanceId,
      ]);
    }
  });

  await sequentially([...scopes].sort(), async (stream) => {
    // Deliberately inlined rather than imported from
    // `stores/search-index-dirty-store.ts`: that module imports THIS one, and
    // `postgres-storage.ts` is a leaf on purpose so schema bootstrap cannot
    // be made to depend on store initialization order. The statement is a
    // equivalent to `markSearchIndexDirtyPostgres` with a full check,
    // including the in-statement `revision` increment the reconcile clear CAS's on;
    // `postgres-boot-migration-resume.test.ts` asserts the two stay
    // equivalent, so a drift in either shows up as a test failure rather
    // than a silently un-reconciled scope.
    await client.query(
      `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision, operator_parked, needs_full_check, marks_since_full_check)
       VALUES ($1, $2, $3, 1, $4, 1, 0, 1, 0)
       ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
         connector_id = excluded.connector_id,
         dirty = 1,
         needs_full_check = 1,
         marks_since_full_check = 0,
         marked_at = excluded.marked_at,
         attempts = CASE WHEN search_index_dirty.operator_parked = 0 THEN 0 ELSE search_index_dirty.attempts END,
         next_attempt_at = CASE WHEN search_index_dirty.operator_parked = 0 THEN NULL ELSE search_index_dirty.next_attempt_at END,
         revision = search_index_dirty.revision + 1`,
      [repairConnectorInstanceId, newConnectorId, stream, nowIso]
    );
  });
  return scopes.size;
}

async function migratePostgresLocalDeviceConnectorRow(
  scope: SystemScope,
  client: PoolClient,
  row: LocalDeviceMigrationRow & Record<string, unknown>
): Promise<LocalDeviceRowOutcome> {
  requireSystemScope(scope);
  // The live enrollment path keys this binding by its stable collector
  // name. device_id/source_instance_id are per-enrollment facts, so using
  // them here makes a completed enrollment look like a conflicting second
  // connector instance on every later boot.
  const sourceBindingIdentity = {
    kind: "local_device",
    local_binding_name: row.local_binding_id,
  };
  const sourceBinding = {
    device_id: row.device_id,
    kind: "local_device",
    local_binding_name: row.local_binding_id,
    source_instance_id: row.source_instance_id,
  };
  const sourceBindingKey = makeConnectorInstanceSourceBindingKey(sourceBindingIdentity);
  // Relocate legacy `local-device:<id>:<source>` rows to the bare canonical
  // connector key, mirroring the SQLite migration and the live ingest/read
  // paths. Connection isolation is carried by connector_instance_id. See
  // canonicalize-connector-keys design Decision 7.
  const connectorKey = canonicalConnectorKey(row.connector_id) ?? row.connector_id;
  const newConnectorId = connectorKey;
  const oldConnectorId = legacyLocalDeviceConnectorId(row.connector_id, row.source_instance_id);

  const identity = await resolveLocalDeviceMigrationIdentity(
    scope,
    client,
    row,
    connectorKey,
    oldConnectorId,
    sourceBinding,
    sourceBindingKey
  );
  if (!identity) {
    return { changedRows: 0, repairScopes: 0 };
  }
  const { existingBindingInstanceId, legacyInstanceId } = identity;

  const connectorInstanceId =
    row.connector_instance_id ||
    existingBindingInstanceId ||
    legacyInstanceId ||
    makeConnectorInstanceId(row.owner_subject_id, connectorKey, "local_device", sourceBindingKey);
  const now = new Date().toISOString();
  const manifest = {
    connector_id: connectorKey,
    display_name: (row.display_name as string) || connectorKey,
    streams: [],
  };

  await client.query(
    `INSERT INTO connectors(connector_id, manifest, created_at)
     VALUES($1, $2::jsonb, $3)
     ON CONFLICT(connector_id) DO NOTHING`,
    [connectorKey, JSON.stringify(manifest), row.created_at || now]
  );

  // Existing connector lifecycle is owner authority. The device row is
  // migration input only and may remain active after a zero-cascade revoke.
  await client.query(
    `INSERT INTO connector_instances(
       connector_instance_id, owner_subject_id, connector_id, display_name, status,
       source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
     )
     VALUES($1, $2, $3, $4, $5, 'local_device', $6, $7::jsonb, $8, $9, $10)
     ON CONFLICT (connector_instance_id) DO UPDATE
       SET owner_subject_id = EXCLUDED.owner_subject_id,
           connector_id = EXCLUDED.connector_id,
           display_name = EXCLUDED.display_name,
           source_kind = EXCLUDED.source_kind,
           source_binding_key = EXCLUDED.source_binding_key,
           source_binding_json = EXCLUDED.source_binding_json,
           updated_at = GREATEST(connector_instances.updated_at, EXCLUDED.updated_at)`,
    [
      connectorInstanceId,
      row.owner_subject_id,
      connectorKey,
      row.display_name,
      row.status === "revoked" ? "revoked" : "active",
      sourceBindingKey,
      JSON.stringify(sourceBinding),
      row.created_at,
      row.updated_at || now,
      row.status === "revoked" ? row.revoked_at || row.updated_at || now : null,
    ]
  );

  await client.query(
    `UPDATE device_source_instances
        SET connector_instance_id = $1,
            connector_id = $2,
            updated_at = CASE WHEN updated_at > $3 THEN updated_at ELSE $3 END
      WHERE device_id = $4 AND source_instance_id = $5`,
    [connectorInstanceId, connectorKey, now, row.device_id, row.source_instance_id]
  );

  let changedRows = 0;
  await sequentially(PG_LOCAL_DEVICE_AUTHORITATIVE_REWRITE_TABLES, async (table) => {
    changedRows += await rewritePostgresAuthoritativeConnectorId(client, table, {
      connectorInstanceId,
      newConnectorId,
      oldConnectorId,
    });
  });

  const repairScopes = await enqueuePostgresLocalDeviceProjectionRepair(scope, client, {
    connectorInstanceId,
    newConnectorId,
    nowIso: now,
    oldConnectorId,
  });
  return { changedRows, repairScopes };
}

/**
 * Versioned, exactly-once, crash-resumable local-device canonicalization.
 *
 * WHAT CHANGED AND WHY (2026-08-29)
 *
 * This ran as an unconditional boot migration with no durable completion
 * marker. Every restart enumerated every `device_source_instances` row and
 * issued one `UPDATE` per row per table across 17 tables — including the
 * deployment's two largest, `lexical_search_index` (24 GB) and
 * `record_changes` (9.8 GB) — inside a single transaction that had to commit
 * before the server bound a listener. `EXPLAIN` on the production shape
 * confirmed the statements use the instance-leading primary keys with
 * `connector_id` as a residual FILTER, so an already-canonical instance still
 * walked millions of index entries to update zero rows. The whole operation
 * committed once at the end, so any later error rolled everything back and
 * the next boot repeated it from the beginning.
 *
 * The three separable defects, and the three separate fixes:
 *
 *  1. NO COMPLETION RECEIPT. The guard was table shape plus row presence, not
 *     "this migration completed." Fixed by the migration ledger
 *     (`postgres-migration-ledger.ts`): a `complete` row makes this function
 *     return without reading `device_source_instances` at all.
 *
 *  2. NO RESUME BOUNDARY. One transaction for the whole table meant a crash
 *     lost all progress. Fixed by committing per batch, with the cursor
 *     advance in the SAME transaction as the batch's writes — a cursor that
 *     committed separately would skip a batch after a crash between the two
 *     commits.
 *
 *  3. PROJECTION REWRITES ON THE READINESS PATH. Fixed by removing the
 *     derived tables from the identity transaction entirely; their stale
 *     legacy-keyed rows are dropped and the scope is enqueued to the
 *     EXISTING `search_index_dirty` queue that the post-listen maintenance
 *     sweep already drains, with the read surface already disclosing that
 *     backlog honestly (`routes/rs-read.ts`).
 *
 * Fail-closed behavior is unchanged and deliberately NOT relaxed: every
 * collision, ambiguity, and unknown-reference check in
 * `resolveLocalDeviceMigrationIdentity` /
 * `mergeEquivalentPostgresConnectorInstances` still throws, the batch rolls
 * back, and the ledger records `blocked` — never `complete`. A blocked
 * migration re-attempts on the next boot (an operator may have reconciled the
 * collision since) but can never be mistaken for a finished one.
 */
/**
 * Fail closed when two local-device `connector_instances` rows still describe
 * the same real binding and both hold owned state.
 *
 * WHY THIS SURVIVES THE COMPLETION RECEIPT
 *
 * The ledger retires the migration's ROW-REWRITING work — the multi-GB,
 * pre-listen index walks that were the incident. It must not retire the
 * safety property, and `device-enroll-postgres-admission-decoupling.test.ts`
 * ("D9: restart rejects colliding duplicate-owned state without changing
 * either identity") states that property as a per-RESTART contract, not a
 * one-time migration check. Gating the check behind the receipt regressed
 * that test, which is how the distinction surfaced.
 *
 * So the two are separated by cost, not by trust: this sentinel reads only
 * `connector_instances` (bounded by an owner's connection count, not by
 * record volume), joins it to itself on the binding identity carried in
 * `source_binding_json`, and confirms both claimants hold `connector_state`
 * before refusing. It issues no UPDATE, touches no projection, and never
 * looks at `records`, `record_changes`, or the search tables.
 *
 * The thrown message deliberately matches
 * `mergeEquivalentPostgresConnectorInstances`'s wording: an operator seeing
 * this on a converged deployment is looking at the same unresolved
 * condition, reached by a different route, and should not have to learn a
 * second vocabulary for it.
 */
async function assertNoUnresolvedPostgresLocalDeviceBindingCollision(client: PoolClient): Promise<void> {
  const collisions = await client.query<{ canonical_id: string; legacy_id: string }>(
    `SELECT canonical.connector_instance_id AS canonical_id,
            legacy.connector_instance_id    AS legacy_id
       FROM connector_instances canonical
        JOIN connector_instances legacy
         ON legacy.owner_subject_id = canonical.owner_subject_id
        AND legacy.connector_id     = canonical.connector_id
        AND legacy.source_kind      = 'local_device'
        AND legacy.source_binding_json = canonical.source_binding_json
        AND legacy.source_binding_key <> canonical.source_binding_key
        AND legacy.connector_instance_id > canonical.connector_instance_id
      WHERE canonical.source_kind = 'local_device'
        AND canonical.source_binding_json <> '{}'::jsonb
        AND EXISTS(SELECT 1 FROM connector_state WHERE connector_instance_id = canonical.connector_instance_id
                      AND stream NOT LIKE '$changes/%' AND stream <> '$last_changes')
        AND EXISTS(SELECT 1 FROM connector_state WHERE connector_instance_id = legacy.connector_instance_id
                      AND stream NOT LIKE '$changes/%' AND stream <> '$last_changes')
      ORDER BY canonical.connector_instance_id, legacy.connector_instance_id
      LIMIT 1`
  );
  const [collision] = collisions.rows;
  if (collision) {
    throw new Error(
      `Cannot coalesce local-device connector instance ${collision.legacy_id} → ${collision.canonical_id}: connector_state has colliding owned state; manual reconciliation required.`
    );
  }
}

interface ExactLocalDeviceBindingClass {
  readonly canonicalId: string;
  readonly connectorId: string;
  readonly connectorInstanceIds: readonly string[];
  readonly legacyIds: readonly string[];
}

interface LocalDeviceBindingCandidate {
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly owner_subject_id: string;
  readonly source_binding_json: unknown;
  readonly source_binding_key: string;
}

/**
 * Returns the stable local-device key only for a complete enrolled binding.
 *
 * This is the same identity reduction the enrollment and migration paths use:
 * device and source ids identify an enrollment, while `local_binding_name`
 * identifies the enduring connection. Keeping it here lets the COMPLETE
 * receipt path recognize a stale full-binding key without reopening the
 * migration input table.
 */
function stablePostgresLocalDeviceBindingKey(sourceBinding: unknown): string | null {
  if (!sourceBinding || typeof sourceBinding !== "object" || Array.isArray(sourceBinding)) {
    return null;
  }
  const localBindingName = (sourceBinding as { local_binding_name?: unknown }).local_binding_name;
  if (typeof localBindingName !== "string" || localBindingName.length === 0) {
    return null;
  }
  return makeConnectorInstanceSourceBindingKey({ kind: "local_device", local_binding_name: localBindingName });
}

let postgresLocalDeviceDuplicateDiscoveryHookForTest:
  | ((bindingClass: ExactLocalDeviceBindingClass) => Promise<void> | void)
  | null = null;

/** Narrow test seam for a writer that commits after discovery but before the class locks. */
export function __setPostgresLocalDeviceDuplicateDiscoveryHookForTest(
  hook: ((bindingClass: ExactLocalDeviceBindingClass) => Promise<void> | void) | null
): void {
  postgresLocalDeviceDuplicateDiscoveryHookForTest = hook;
}

/**
 * Read the complete duplicate class rooted at one stable-key canonical id.
 *
 * A COMPLETE canonicalization receipt forbids reading
 * `device_source_instances`: it is the migration's unbounded input table.
 * The durable connector-instance binding already contains all identity facts
 * needed to recognize a post-enrollment stale full-binding key. Repeating
 * this query after the deterministic instance locks are held remains the
 * identity/source-binding revalidation boundary; it deliberately does not
 * trust a pre-transaction candidate.
 */
async function findExactPostgresLocalDeviceBindingClass(
  client: PoolClient,
  canonicalId?: string
): Promise<ExactLocalDeviceBindingClass | null> {
  const candidates = await client.query<LocalDeviceBindingCandidate>(
    `SELECT connector_instance_id, owner_subject_id, connector_id, source_binding_key, source_binding_json
       FROM connector_instances
      WHERE source_kind = 'local_device'
        AND source_binding_json <> '{}'::jsonb
        ${canonicalId ? "AND connector_instance_id = $1" : ""}
      ORDER BY connector_instance_id`,
    canonicalId ? [canonicalId] : []
  );
  for (const canonical of candidates.rows) {
    const stableKey = stablePostgresLocalDeviceBindingKey(canonical.source_binding_json);
    if (stableKey === null || canonical.source_binding_key !== stableKey) {
      continue;
    }
    // biome-ignore lint/performance/noAwaitInLoops: candidate iteration stops at the first stable duplicate class; serial queries keep its identity selection deterministic.
    const legacy = await client.query<{ connector_instance_id: string }>(
      `SELECT connector_instance_id
         FROM connector_instances
        WHERE owner_subject_id = $1
          AND connector_id = $2
          AND source_kind = 'local_device'
          AND source_binding_json = $3::jsonb
          AND source_binding_key <> $4
          AND connector_instance_id <> $5
        ORDER BY connector_instance_id`,
      [
        canonical.owner_subject_id,
        canonical.connector_id,
        stableJson(canonical.source_binding_json),
        canonical.source_binding_key,
        canonical.connector_instance_id,
      ]
    );
    if (legacy.rows.length > 0) {
      const legacyIds = legacy.rows.map((row) => row.connector_instance_id);
      return {
        canonicalId: canonical.connector_instance_id,
        connectorId: canonical.connector_id,
        connectorInstanceIds: [canonical.connector_instance_id, ...legacyIds].sort(),
        legacyIds,
      };
    }
  }
  return null;
}

async function assertPostgresConnectorInstanceClassCanMerge(
  client: PoolClient,
  bindingClass: ExactLocalDeviceBindingClass
): Promise<void> {
  const existingTables: string[] = [];
  await sequentially(PG_LEGACY_REWRITE_INSTANCE_REFERENCE_TABLES, async (table) => {
    if (await hasPostgresColumn(client, table, "connector_instance_id")) {
      existingTables.push(table);
    }
  });

  const references = await client.query<{ table_name: string }>(
    `SELECT table_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND column_name = 'connector_instance_id'
        AND table_name <> 'connector_instances'`
  );
  await sequentially(references.rows, async ({ table_name: table }) => {
    if (existingTables.includes(table)) {
      return;
    }
    const present = await client.query(
      `SELECT 1 FROM ${pgIdentifier(table)} WHERE connector_instance_id = ANY($1::text[]) LIMIT 1`,
      [bindingClass.legacyIds]
    );
    if ((present.rowCount ?? 0) > 0) {
      throw new Error(
        `Cannot coalesce local-device connector instance class ${bindingClass.canonicalId}: unhandled reference in ${table}; manual reconciliation required.`
      );
    }
  });

  await sequentially(existingTables, async (table) => {
    if (PG_REBUILDABLE_INSTANCE_REFERENCE_TABLES.has(table)) {
      return;
    }
    const uniqueCols = pgUniqueColumnsForLegacyRewrite(table);
    if (uniqueCols === null) {
      return;
    }
    if (uniqueCols.length === 0 || PG_ANY_TWO_OWNERS_TABLES.has(table)) {
      // Some tables (singleton rows, or connector_state/grant_connector_state
      // by policy below) must never have two class members each own an
      // authoritative row, even when their per-key columns differ. A
      // same-stream-only collision check would let a legacy row on stream A
      // and a canonical row on stream B both survive the preflight, then
      // silently combine two independently owned state histories that were
      // never reconciled. Fail closed on any two-sided ownership instead.
      const owners = await client.query<{ count: string }>(
        `SELECT count(DISTINCT connector_instance_id)::text AS count
           FROM ${pgIdentifier(table)}
          WHERE connector_instance_id = ANY($1::text[])`,
        [bindingClass.connectorInstanceIds]
      );
      if (Number(owners.rows[0]?.count ?? 0) > 1) {
        throw new Error(
          `Cannot coalesce local-device connector instance ${bindingClass.legacyIds[0]} → ${bindingClass.canonicalId}: ${table} has colliding owned state; manual reconciliation required.`
        );
      }
      return;
    }
    const collision = await client.query(
      `SELECT 1
         FROM ${pgIdentifier(table)}
        WHERE connector_instance_id = ANY($1::text[])
        GROUP BY ${uniqueCols.join(", ")}
       HAVING count(DISTINCT connector_instance_id) > 1
        LIMIT 1`,
      [bindingClass.connectorInstanceIds]
    );
    if ((collision.rowCount ?? 0) > 0) {
      throw new Error(
        `Cannot coalesce local-device connector instance ${bindingClass.legacyIds[0]} → ${bindingClass.canonicalId}: ${table} has colliding owned state; manual reconciliation required.`
      );
    }
  });
}

/**
 * Coalesce an exact post-enrollment legacy/stable duplicate after the
 * canonicalization receipt is complete. A complete equivalence class is
 * locked, revalidated, preflighted, and merged in one transaction. If a
 * supported writer changes the class after discovery, this loop either sees
 * that newer shape before mutation or rolls back and retries from scratch.
 */
async function coalesceExactPostgresLocalDeviceBindingDuplicates(
  scope: SystemScope,
  client: PoolClient
): Promise<number> {
  requireSystemScope(scope);
  let repairScopesEnqueued = 0;
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: each completed class changes the next class discovery and must commit independently.
    const discovered = await findExactPostgresLocalDeviceBindingClass(client);
    if (!discovered) {
      return repairScopesEnqueued;
    }
    await postgresLocalDeviceDuplicateDiscoveryHookForTest?.(discovered);

    await client.query("BEGIN");
    try {
      await acquireConnectorInstanceXactLocks(client, discovered.connectorInstanceIds);
      const revalidated = await findExactPostgresLocalDeviceBindingClass(client, discovered.canonicalId);
      if (
        !revalidated ||
        revalidated.connectorInstanceIds.length !== discovered.connectorInstanceIds.length ||
        revalidated.connectorInstanceIds.some((id, index) => id !== discovered.connectorInstanceIds[index])
      ) {
        await client.query("ROLLBACK");
        continue;
      }
      await discardPostgresStateChanges(scope, client, revalidated.connectorInstanceIds);
      await assertPostgresConnectorInstanceClassCanMerge(client, revalidated);
      for (const legacyId of revalidated.legacyIds) {
        // biome-ignore lint/performance/noAwaitInLoops: each generic merger operates on the same locked class transaction.
        repairScopesEnqueued += await enqueuePostgresLocalDeviceProjectionRepair(scope, client, {
          connectorInstanceId: legacyId,
          deleteProjectionRows: false,
          newConnectorId: revalidated.connectorId,
          nowIso: new Date().toISOString(),
          oldConnectorId: revalidated.connectorId,
          repairConnectorInstanceId: revalidated.canonicalId,
          scopeConnectorInstanceIds: [revalidated.canonicalId, legacyId],
        });
        // A COMPLETE receipt is the authority that the source table already
        // points at the stable identity. This branch may not even inspect
        // that unbounded migration input; ordinary/blocked/resume claims use
        // the default path above and keep its source-row rewrite intact.
        await mergeEquivalentPostgresConnectorInstances(scope, client, legacyId, revalidated.canonicalId, {
          skipDeviceSourceInstanceRewrite: true,
        });
      }
      await client.query("COMMIT");
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Rollback failure must not hide the coalescence failure.
      }
      throw err;
    }
  }
}

/**
 * One-time rename of connector ids that older collectors spelled with
 * underscores. The receipt makes later boots skip the scan; a failure leaves
 * the receipt `blocked`, never `complete`, so the next boot tries again.
 */
async function migratePostgresRenamedConnectorIds(
  client: PoolClient,
  { log = NOOP_STORAGE_LOG }: { log?: StorageLog } = {}
): Promise<void> {
  const claim = await claimPostgresMigration(client, CONNECTOR_ID_RENAME_MIGRATION_ID, {
    leaseDurationMs: PG_LOCAL_DEVICE_MIGRATION_LEASE_MS,
    leaseOwner: `${process.pid}@${POSTGRES_MIGRATION_LEASE_OWNER_NONCE}`,
    nowIso: new Date().toISOString(),
  });
  if (!claim) {
    return;
  }
  let result: ConnectorIdRenameResult;
  try {
    result = await migrateRenamedConnectorIdsPostgres(client);
  } catch (err) {
    try {
      await blockPostgresMigration(client, CONNECTOR_ID_RENAME_MIGRATION_ID, {
        error: err instanceof Error ? err.message : String(err),
        nowIso: new Date().toISOString(),
      });
    } catch {
      // A ledger write failure must not hide the original migration error.
    }
    throw err;
  }
  await completePostgresMigration(client, CONNECTOR_ID_RENAME_MIGRATION_ID, { nowIso: new Date().toISOString() });
  const summary = describeConnectorIdRename(result);
  if (summary) {
    log(`[PDPP] ${summary}`);
  }
}

/** Records the check value of each grant that has none (see `lib/grant-digest.ts`). */
export async function fillPostgresGrantDigests(client: Pick<PoolClient, "query">): Promise<void> {
  const { rows } = await client.query<{ grant_id: string; grant_json: unknown }>(UNRECORDED_GRANTS_SQL);
  for (const row of rows) {
    // The guard keeps a value that another process recorded, or a grant it changed, since the read.
    await client.query("UPDATE grants SET grant_digest = $1 WHERE grant_id = $2 AND grant_digest IS NULL AND grant_json = $3::jsonb", [
      grantDigestOrNull(row.grant_json),
      row.grant_id,
      JSON.stringify(row.grant_json),
    ]);
  }
}

async function migratePostgresGrantRequiredFields(client: PoolClient): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [GRANT_REQUIRED_FIELDS_MIGRATION_ID]);
    const done = await client.query(
      "SELECT 1 FROM storage_migration_ledger WHERE migration_id=$1 AND status='complete'", [GRANT_REQUIRED_FIELDS_MIGRATION_ID]);
    if (done.rows.length > 0) {
      await client.query("COMMIT");
      return;
    }
    // Seal the restored copies and the one-time receipt against concurrent old-version writers.
    await client.query("LOCK TABLE grants, agent_connect_attempts IN SHARE ROW EXCLUSIVE MODE");
    const grants = await client.query<{ grant_id: string; grant_json: string }>("SELECT grant_id, grant_json::text FROM grants");
    const attempts = await client.query<{ id: string; grant_id: string; grant_json: string | null; response_json: string | null }>(
      "SELECT id, grant_id, grant_json::text, response_json FROM agent_connect_attempts WHERE grant_id IS NOT NULL");
    const copies = new Map<string, typeof attempts.rows>();
    for (const row of attempts.rows) {
      const list = copies.get(row.grant_id) ?? [];
      list.push(row);
      copies.set(row.grant_id, list);
    }
    let changedRows = 0;
    for (const row of grants.rows) {
      const empty = upgradeGrantRequiredFields(row.grant_json, () => undefined);
      if (empty === undefined) continue;
      const { rows } = await client.query<GrantRequiredFieldsEvidence>(
        GRANT_REQUIRED_FIELDS_EVIDENCE_SQL.replace("?", "$1"), [row.grant_id]);
      const issue = await client.query<{ data_json: unknown }>(
        GRANT_REQUIRED_FIELDS_ISSUANCE_SQL.replace("?", "$1"), [row.grant_id]);
      const issueData = issue.rows[0]?.data_json;
      const requiredFor = retainedFieldsFor(row.grant_json, rows, issueData);
      const upgraded = rows.length === 0 && issueData === undefined ? empty : upgradeGrantRequiredFields(row.grant_json, requiredFor);
      if (upgraded === undefined) continue;
      await client.query("UPDATE grants SET grant_json=$1::jsonb, grant_digest=NULL WHERE grant_id=$2", [upgraded, row.grant_id]);
      for (const copy of copies.get(row.grant_id) ?? []) {
        const grant = upgradeGrantReplayCopy(copy.grant_json, row.grant_id, requiredFor);
        const response = upgradeGrantReplayResponse(copy.response_json, row.grant_id, requiredFor);
        if (grant !== undefined || response !== undefined) {
          await client.query(
            "UPDATE agent_connect_attempts SET grant_json=COALESCE($1::jsonb,grant_json), response_json=COALESCE($2,response_json) WHERE id=$3",
            [grant ?? null, response ?? null, copy.id]);
        }
      }
      changedRows += 1;
    }
    const now = new Date().toISOString();
    await client.query(`INSERT INTO storage_migration_ledger(migration_id,status,attempt_count,changed_rows,started_at,updated_at,completed_at)
      VALUES($1,'complete',1,$2,$3,$3,$3)
      ON CONFLICT(migration_id) DO UPDATE SET status='complete',attempt_count=storage_migration_ledger.attempt_count+1,
        changed_rows=EXCLUDED.changed_rows,updated_at=EXCLUDED.updated_at,completed_at=EXCLUDED.completed_at`,
      [GRANT_REQUIRED_FIELDS_MIGRATION_ID, changedRows, now]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

const RETIRED_SOURCE_FIELD_MIGRATION_ID = "retired_collection_source_ids_v1";
const RETIRED_SOURCE_FIELD_MAX_PASSES = 5;

async function postgresRetiredSourceFieldIds(client: PoolClient): Promise<string[]> {
  const rows = await client.query<{ connector_id: string; kind: string; manifest: string; record_json: string | null }>(
    `SELECT connector_id,'connector' AS kind,manifest::text AS manifest,NULL::text AS record_json FROM connectors WHERE manifest::text LIKE '%legacy_source_ids%'
     UNION ALL SELECT connector_id,'activation',canonical_manifest_json,record_json FROM connector_activations
       WHERE canonical_manifest_json LIKE '%legacy_source_ids%' OR record_json LIKE '%legacy_source_ids%'
     UNION ALL SELECT connector_id,'install',record_json,NULL FROM connector_installs WHERE record_json LIKE '%legacy_source_ids%'`
  );
  const ids = new Set<string>();
  for (const row of rows.rows) {
    if (row.kind === "activation") {
      if (row.record_json === null) {
        throw new Error("activation record is missing");
      }
      if (rewriteRetiredSourceFieldActivation(row.record_json, row.manifest).changed) {
        ids.add(row.connector_id);
      }
    } else if (row.kind === "connector") {
      if (rewriteRetiredSourceFieldManifest(row.manifest) !== row.manifest) {
        ids.add(row.connector_id);
      }
    } else {
      const record = JSON.parse(row.manifest) as Record<string, unknown>;
      if (record.manifest && typeof record.manifest === "object") {
        const manifest = JSON.stringify(record.manifest);
        if (rewriteRetiredSourceFieldManifest(manifest) !== manifest) {
          ids.add(row.connector_id);
        }
      }
    }
  }
  return [...ids].sort();
}

async function migratePostgresRetiredCollectionSourceField(client: PoolClient): Promise<void> {
  const receipt = await client.query<{ status: string }>(
    "SELECT status FROM storage_migration_ledger WHERE migration_id=$1",
    [RETIRED_SOURCE_FIELD_MIGRATION_ID]
  );
  const done = receipt.rows[0]?.status === "complete";
  let ids = await postgresRetiredSourceFieldIds(client);
  if (done && ids.length === 0) {
    return;
  }
  if (!done && ids.length === 0) {
    const exists = await client.query("SELECT 1 FROM connectors UNION ALL SELECT 1 FROM connector_activations UNION ALL SELECT 1 FROM connector_installs LIMIT 1");
    if (exists.rows.length === 0) {
      return;
    }
  }
  let changedRows = 0;
  for (let pass = 0; pass < RETIRED_SOURCE_FIELD_MAX_PASSES; pass += 1) {
    for (const connectorId of ids) {
      // One client and per-connector locks require serial transactions.
      // biome-ignore lint/performance/noAwaitInLoops: each transaction must complete before the next begins.
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('connector_source_ownership'))");
        await client.query("SELECT pg_advisory_xact_lock(hashtext('connector_activation'), hashtext($1))", [connectorId]);
        // Match uninstall's install-before-activation row lock order.
        const install = await client.query<{ record_json: string }>("SELECT record_json FROM connector_installs WHERE connector_id=$1 FOR UPDATE", [connectorId]);
        const activation = await client.query<{
          activation_id: string;
          canonical_manifest_json: string;
          record_json: string;
        }>("SELECT activation_id,canonical_manifest_json,record_json FROM connector_activations WHERE connector_id=$1 FOR UPDATE", [connectorId]);
        const [row] = activation.rows;
        if (row) {
          const next = rewriteRetiredSourceFieldActivation(row.record_json, row.canonical_manifest_json);
          if (next.changed) {
            await client.query(`INSERT INTO connector_activation_source_identity_evidence
              (connector_id,old_activation_id,canonical_manifest_json,preserved_at)
              VALUES($1,$2,$3,to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ON CONFLICT DO NOTHING`,
            [connectorId, row.activation_id, next.oldCanonicalManifestJson]);
            await client.query(`UPDATE connector_activations SET record_json=$1,canonical_manifest_json=$2,
              manifest_revision=$3,activation_id=$4 WHERE connector_id=$5 AND activation_id=$6`,
            [next.recordJson, next.canonicalManifestJson, next.manifestRevision, next.activationId, connectorId, row.activation_id]);
            changedRows += 1;
          }
        }
        const registry = await client.query<{ manifest: unknown }>("SELECT manifest FROM connectors WHERE connector_id=$1 FOR UPDATE", [connectorId]);
        if (registry.rows[0]) {
          const raw = typeof registry.rows[0].manifest === "string" ? registry.rows[0].manifest : JSON.stringify(registry.rows[0].manifest);
          const next = rewriteRetiredSourceFieldManifest(raw);
          if (next !== raw) {
            await client.query("UPDATE connectors SET manifest=$1::jsonb WHERE connector_id=$2", [next, connectorId]);
            changedRows += 1;
          }
        }
        if (install.rows[0]) {
          const record = JSON.parse(install.rows[0].record_json) as Record<string, unknown>;
          if (record.manifest && typeof record.manifest === "object") {
            const before = JSON.stringify(record.manifest);
            const next = rewriteRetiredSourceFieldManifest(before);
            if (next !== before) {
              await client.query("UPDATE connector_installs SET record_json=$1 WHERE connector_id=$2", [JSON.stringify({ ...record, manifest: JSON.parse(next) }), connectorId]);
              changedRows += 1;
            }
          }
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('connector_source_ownership'))");
      // A writer that does not take this advisory lock can insert after the scan;
      // the boot-time scan repairs that row on the next start, even with a receipt.
      ids = await postgresRetiredSourceFieldIds(client);
      if (ids.length > 0) {
        if (pass === RETIRED_SOURCE_FIELD_MAX_PASSES - 1) {
          throw new Error(`${RETIRED_SOURCE_FIELD_MIGRATION_ID}: legacy rows were still arriving after ${RETIRED_SOURCE_FIELD_MAX_PASSES} passes`);
        }
        await client.query("ROLLBACK");
        continue;
      }
      if (done && changedRows === 0) {
        await client.query("COMMIT");
        return;
      }
      await client.query(`INSERT INTO storage_migration_ledger(migration_id,status,attempt_count,changed_rows,started_at,updated_at,completed_at)
        VALUES($1,'complete',1,$2::bigint,to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
        ON CONFLICT(migration_id) DO UPDATE SET status='complete',attempt_count=storage_migration_ledger.attempt_count+1,
          changed_rows=EXCLUDED.changed_rows,updated_at=EXCLUDED.updated_at,completed_at=EXCLUDED.completed_at`,
      [RETIRED_SOURCE_FIELD_MIGRATION_ID, changedRows]);
      await client.query("COMMIT");
      return;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
}

async function migratePostgresLocalDeviceConnectorInstances(
  scope: SystemScope,
  client: PoolClient,
  { log = NOOP_STORAGE_LOG }: { log?: StorageLog } = {}
): Promise<LocalDeviceCanonicalizationReceipt> {
  requireSystemScope(scope);
  const skipped: LocalDeviceCanonicalizationReceipt = {
    changedRows: 0,
    processedSourceRows: 0,
    repairScopesEnqueued: 0,
    skippedByReceipt: true,
  };

  const claim = await claimPostgresMigration(client, LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID, {
    leaseDurationMs: PG_LOCAL_DEVICE_MIGRATION_LEASE_MS,
    leaseOwner: `${process.pid}@${POSTGRES_MIGRATION_LEASE_OWNER_NONCE}`,
    nowIso: new Date().toISOString(),
  });
  if (!claim) {
    // The receipt retires the historical row scan, not exact identities
    // created after it completed. Reject conflicting state first, then merge
    // only exact one-sided duplicates through the existing fail-closed path.
    await assertNoUnresolvedPostgresLocalDeviceBindingCollision(client);
    return {
      ...skipped,
      repairScopesEnqueued: await coalesceExactPostgresLocalDeviceBindingDuplicates(scope, client),
    };
  }

  let { cursor } = claim;
  let changedRows = 0;
  let processedSourceRows = 0;
  let repairScopesEnqueued = 0;

  for (;;) {
    // Keyset page over the SAME total order the cursor records, so a resumed
    // boot re-reads exactly the rows the previous boot did not commit. Read
    // outside the transaction: a page that turns out to be empty must not
    // leave an open transaction behind, and every row it returns is
    // re-validated by the fail-closed identity resolution inside the
    // transaction anyway.
    //
    // The ordering key changed from `(created_at, source_instance_id)` to
    // `source_instance_id` alone. A keyset cursor needs a UNIQUE, stable,
    // never-rewritten column, and `source_instance_id` is the table's
    // primary key while `created_at` is a mutable text timestamp that would
    // make the resume boundary ambiguous. The previous order carried no
    // semantics: each source row's canonicalization is independent, and
    // every cross-row interaction (coalescence, collision, tombstone) is
    // resolved by `resolveLocalDeviceMigrationIdentity` from the DATA, not
    // from the position a row happens to occupy in the scan.
    // biome-ignore lint/performance/noAwaitInLoops: Batches are sequential by contract — each page's cursor is only valid after the previous page committed, and concurrency here would defeat the resume boundary.
    const page = await client.query<LocalDeviceMigrationRow & Record<string, unknown>>(
      `SELECT
         dsi.source_instance_id,
         dsi.device_id,
         dsi.connector_id,
         dsi.connector_instance_id,
         dsi.local_binding_id,
         COALESCE(dsi.display_name, de.display_name, dsi.local_binding_id) AS display_name,
         dsi.status,
         dsi.created_at,
         dsi.updated_at,
         dsi.revoked_at,
         de.owner_subject_id
       FROM device_source_instances dsi
       JOIN device_exporters de ON de.device_id = dsi.device_id
       WHERE $1::text IS NULL OR dsi.source_instance_id > $1::text
       ORDER BY dsi.source_instance_id
       LIMIT $2`,
      [cursor, pgLocalDeviceMigrationBatchSize()]
    );
    if (page.rows.length === 0) {
      break;
    }

    await client.query("BEGIN");
    try {
      let batchChangedRows = 0;
      let batchRepairScopes = 0;
      await sequentially(page.rows, async (row) => {
        const outcome = await migratePostgresLocalDeviceConnectorRow(scope, client, row);
        batchChangedRows += outcome.changedRows;
        batchRepairScopes += outcome.repairScopes;
      });
      const batchCursor = String(page.rows.at(-1)?.source_instance_id);
      // Same transaction as the batch's writes. See the function doc: a
      // cursor that commits separately is not a resume boundary.
      await advancePostgresMigrationCursor(client, LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID, {
        changedRows: batchChangedRows,
        cursor: batchCursor,
        nowIso: new Date().toISOString(),
      });
      await client.query("COMMIT");
      cursor = batchCursor;
      changedRows += batchChangedRows;
      processedSourceRows += page.rows.length;
      repairScopesEnqueued += batchRepairScopes;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Rollback failure must not hide the original migration error.
      }
      // `blocked` is written on its own connection state AFTER the rollback,
      // so the receipt survives the discarded batch. It is never `complete`:
      // a fail-closed stop must not let a later boot skip the data phase.
      try {
        await blockPostgresMigration(client, LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID, {
          error: err instanceof Error ? err.message : String(err),
          nowIso: new Date().toISOString(),
        });
      } catch {
        // A ledger write failure must not hide the original migration error.
      }
      throw err;
    }
  }

  await completePostgresMigration(client, LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID, {
    nowIso: new Date().toISOString(),
  });
  if (processedSourceRows > 0) {
    log(
      `[PDPP] Local-device canonicalization: ${processedSourceRows} source rows, ${changedRows} authoritative rows changed, ${repairScopesEnqueued} projection scopes queued for post-readiness repair`
    );
  }
  return { changedRows, processedSourceRows, repairScopesEnqueued, skippedByReceipt: false };
}

/**
 * Read-only view of the local-device canonicalization receipt, for the boot
 * path and for tests that must assert a second boot skipped the data phase
 * without inferring it from timing.
 */
export async function readPostgresLocalDeviceCanonicalizationReceipt(): Promise<{
  attemptCount: number;
  changedRows: number;
  cursor: string | null;
  lastError: string | null;
  status: string;
} | null> {
  const client = await getPostgresPool().connect();
  try {
    const row = await readPostgresMigrationLedgerRow(client, LOCAL_DEVICE_CANONICALIZATION_MIGRATION_ID);
    return row
      ? {
          attemptCount: row.attemptCount,
          changedRows: row.changedRows,
          cursor: row.cursor,
          lastError: row.lastError,
          status: row.status,
        }
      : null;
  } finally {
    client.release();
  }
}

const PG_LEGACY_REWRITE_INSTANCE_REFERENCE_TABLES = [
  "connector_instance_credentials",
  "connector_state",
  "grant_connector_state",
  "records",
  "record_changes",
  "version_counter",
  "blobs",
  "blob_bindings",
  "lexical_search_index",
  "lexical_search_meta",
  "semantic_search_rowid",
  "semantic_search_blob",
  "semantic_search_meta",
  "semantic_search_backfill_progress",
  "connector_detail_gaps",
  "connector_summary_evidence",
  "manifest_write_violations",
  "connector_attention_records",
  "connector_schedules",
  "controller_active_runs",
  "run_history",
  "scheduler_last_run_times",
  "device_source_instances",
];

// Derived projections are deliberately not merged value-by-value when both
// identities hold rows: their source-of-truth is canonical storage, and a
// value-level merge would preserve stale legacy indexes/evidence. All other
// tables remain authoritative or operator/audit state and fail closed on a
// uniqueness collision in mergeEquivalentPostgresConnectorInstances.
const PG_REBUILDABLE_INSTANCE_REFERENCE_TABLES = new Set([
  "lexical_search_index",
  "lexical_search_meta",
  "semantic_search_rowid",
  "semantic_search_blob",
  "semantic_search_meta",
  "semantic_search_backfill_progress",
  "connector_summary_evidence",
]);

// connector_state and grant_connector_state are keyed per-stream, but a
// same-stream-only collision check is not sufficient: a legacy identity can
// authoritatively own state for one stream while a live writer commits new
// state for a different stream on the canonical identity between discovery
// and lock acquisition. Both sides then own part of the class's state, on
// different streams, and a stream-keyed rewrite would silently combine two
// state histories that were never reconciled. Treat any two-sided ownership
// in these two tables as a fail-closed collision, exactly like the singleton
// tables above, regardless of which streams are involved.
const PG_ANY_TWO_OWNERS_TABLES = new Set(["connector_state", "grant_connector_state"]);

function pgUniqueColumnsForLegacyRewrite(table: string): readonly string[] | null {
  switch (table) {
    case "connector_instance_credentials":
      return [];
    case "connector_state":
      return ["stream"];
    case "grant_connector_state":
      return ["grant_id", "stream"];
    case "records":
      return ["stream", "record_key"];
    case "record_changes":
      return ["stream", "version"];
    case "version_counter":
      return ["stream"];
    case "blob_bindings":
      return ["blob_id", "stream", "record_key", "json_path"];
    case "lexical_search_index":
      return ["stream", "record_key", "field"];
    case "lexical_search_meta":
      return ["stream"];
    case "connector_detail_gaps":
      return ["grant_id", "stream", "parent_stream", "record_key", "detail_locator_json"];
    case "connector_summary_evidence":
      return [];
    case "manifest_write_violations":
      return ["stream", "manifest_generation"];
    case "semantic_search_meta":
      return ["stream"];
    case "semantic_search_backfill_progress":
      return ["stream"];
    case "semantic_search_rowid":
      return ["scope_key", "record_key"];
    case "semantic_search_blob":
      return ["scope_key", "record_key"];
    case "connector_schedules":
      return [];
    case "controller_active_runs":
      return [];
    case "scheduler_last_run_times":
      return [];
    default:
      return null;
  }
}

function pgIdentifier(identifier: string): string {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}

async function migratePostgresLegacyConnectorInstancesToDefaultAccount(
  scope: SystemScope,
  client: PoolClient
): Promise<void> {
  requireSystemScope(scope);
  // Steady state: no legacy rows and the exact validated source_kind CHECK
  // already installed (and no other source_kind check beside it) means the
  // drop/re-add/validate cycle below would only take locks for no change.
  const steady = await client.query<{ current: boolean }>(
    `SELECT (
       NOT EXISTS (SELECT 1 FROM connector_instances WHERE source_kind = 'legacy')
       AND (SELECT count(*) FROM pg_constraint
             WHERE conrelid = 'connector_instances'::regclass AND contype = 'c'
               AND pg_get_constraintdef(oid) ILIKE '%source_kind%') = 1
       AND EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'connector_instances'::regclass AND contype = 'c'
                      AND conname = 'connector_instances_source_kind_check' AND convalidated
                      AND pg_get_constraintdef(oid) =
                        'CHECK ((source_kind = ANY (ARRAY[''account''::text, ''local_device''::text, ''browser_collector''::text, ''manual''::text])))')
     ) AS current`
  );
  if (steady.rows[0]?.current === true) {
    return;
  }
  await client.query("BEGIN");
  try {
    // Relax/replace the source_kind CHECK constraint inside the same
    // transaction as the rewrite. A failed rewrite must not leave schema
    // DDL advanced while data remains unmigrated.
    const checkInfo = await client.query(
      `SELECT conname
         FROM pg_constraint
        WHERE conrelid = 'connector_instances'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%source_kind%'`
    );
    await sequentially(checkInfo.rows, async (row) => {
      await client.query(`ALTER TABLE connector_instances DROP CONSTRAINT IF EXISTS ${pgIdentifier(row.conname)}`);
    });
    await client.query(
      `ALTER TABLE connector_instances
         ADD CONSTRAINT connector_instances_source_kind_check
         CHECK (source_kind IN ('account', 'local_device', 'browser_collector', 'manual'))
         NOT VALID`
    );

    const legacyRows = await client.query(
      `SELECT connector_instance_id, owner_subject_id, connector_id, display_name, status, created_at, updated_at, revoked_at
         FROM connector_instances
        WHERE source_kind = 'legacy'
        ORDER BY connector_instance_id`
    );

    // Determine which referencing tables actually have a connector_instance_id column.
    const existingTables: string[] = [];
    await sequentially(PG_LEGACY_REWRITE_INSTANCE_REFERENCE_TABLES, async (table) => {
      if (await hasPostgresColumn(client, table, "connector_instance_id")) {
        existingTables.push(table);
      }
    });

    await sequentially(legacyRows.rows, async (legacy) => {
      const oldId = legacy.connector_instance_id;
      const newId = makeConnectorInstanceId(legacy.owner_subject_id, legacy.connector_id, "account", "default");
      const now = new Date().toISOString();
      const dest = await client.query(
        `SELECT connector_instance_id
           FROM connector_instances
          WHERE owner_subject_id = $1
            AND connector_id = $2
            AND source_kind = 'account'
            AND source_binding_key = 'default'
          LIMIT 1`,
        [legacy.owner_subject_id, legacy.connector_id]
      );

      if (dest.rows.length === 0) {
        if (oldId === newId) {
          await client.query(
            `UPDATE connector_instances
                SET source_kind = 'account',
                    source_binding_key = 'default',
                    source_binding_json = $1::jsonb,
                    updated_at = $2
              WHERE connector_instance_id = $3`,
            ['{"kind":"default_account"}', now, oldId]
          );
          return;
        }
        const conflict = await client.query(
          "SELECT 1 FROM connector_instances WHERE connector_instance_id = $1 LIMIT 1",
          [newId]
        );
        if ((conflict.rowCount ?? 0) > 0) {
          throw new Error(
            `Cannot migrate legacy connector_instance ${oldId} → ${newId}: destination id already exists for a non-default-account row.`
          );
        }
        await client.query(
          `UPDATE connector_instances
              SET connector_instance_id = $1,
                  source_kind = 'account',
                  source_binding_key = 'default',
                  source_binding_json = $2::jsonb,
                  updated_at = $3
            WHERE connector_instance_id = $4`,
          [newId, '{"kind":"default_account"}', now, oldId]
        );
        await sequentially(existingTables, async (table) => {
          await client.query(`UPDATE ${table} SET connector_instance_id = $1 WHERE connector_instance_id = $2`, [
            newId,
            oldId,
          ]);
        });
        return;
      }

      const destId = dest.rows[0].connector_instance_id;
      await sequentially(existingTables, async (table) => {
        const uniqueCols = pgUniqueColumnsForLegacyRewrite(table);
        if (uniqueCols === null) {
          await client.query(`UPDATE ${table} SET connector_instance_id = $1 WHERE connector_instance_id = $2`, [
            destId,
            oldId,
          ]);
          return;
        }
        if (uniqueCols.length === 0) {
          const both = await client.query(
            `SELECT
               EXISTS(SELECT 1 FROM ${table} WHERE connector_instance_id = $1) AS legacy_present,
               EXISTS(SELECT 1 FROM ${table} WHERE connector_instance_id = $2) AS dest_present`,
            [oldId, destId]
          );
          if (both.rows[0].legacy_present && both.rows[0].dest_present) {
            throw new Error(
              `Cannot migrate legacy connector_instance ${oldId} → ${destId}: both ids hold a row in ${table} keyed solely on connector_instance_id; manual reconciliation required.`
            );
          }
          if (both.rows[0].legacy_present) {
            await client.query(`UPDATE ${table} SET connector_instance_id = $1 WHERE connector_instance_id = $2`, [
              destId,
              oldId,
            ]);
          }
          return;
        }
        const keys = await client.query(
          `SELECT ${uniqueCols.join(", ")} FROM ${table} WHERE connector_instance_id = $1`,
          [oldId]
        );
        await sequentially(keys.rows, async (k) => {
          const params = [destId, ...uniqueCols.map((c) => k[c])];
          const whereClause = uniqueCols.map((c, i) => `${c} IS NOT DISTINCT FROM $${i + 2}`).join(" AND ");
          const conflict = await client.query(
            `SELECT 1 FROM ${table}
              WHERE connector_instance_id = $1 AND ${whereClause}
              LIMIT 1`,
            params
          );
          if ((conflict.rowCount ?? 0) > 0) {
            throw new Error(
              `Cannot migrate legacy connector_instance ${oldId} → ${destId}: ${table} has a colliding row on (${uniqueCols.join(", ")}) = (${uniqueCols.map((c) => k[c]).join(", ")}); manual reconciliation required.`
            );
          }
        });
        await client.query(`UPDATE ${table} SET connector_instance_id = $1 WHERE connector_instance_id = $2`, [
          destId,
          oldId,
        ]);
      });
      await client.query("DELETE FROM connector_instances WHERE connector_instance_id = $1", [oldId]);
    });
    await client.query("ALTER TABLE connector_instances VALIDATE CONSTRAINT connector_instances_source_kind_check");
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

// Widen the source_kind CHECK to admit `browser_collector` alongside the
// existing account/local_device/manual kinds. Idempotent: no-op once the
// constraint already names `browser_collector`. A database created or last
// migrated before the browser-collector enrollment primitive carries the
// narrower CHECK; without this a `browser_collector` enrollment would be
// rejected by the constraint. See add-browser-collector-enrollment-primitive.
async function migratePostgresConnectorInstancesSourceKindBrowserCollector(client: PoolClient): Promise<void> {
  const checkInfo = await client.query(
    `SELECT conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid = 'connector_instances'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%source_kind%'`
  );
  const alreadyWidened = checkInfo.rows.some((row) => String(row.def).includes("browser_collector"));
  if (alreadyWidened) {
    return;
  }
  await client.query("BEGIN");
  try {
    await sequentially(checkInfo.rows, async (row) => {
      await client.query(`ALTER TABLE connector_instances DROP CONSTRAINT IF EXISTS ${pgIdentifier(row.conname)}`);
    });
    await client.query(
      `ALTER TABLE connector_instances
         ADD CONSTRAINT connector_instances_source_kind_check
         CHECK (source_kind IN ('account', 'local_device', 'browser_collector', 'manual'))`
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

// Boot-safe spine source schema migration. This installs the
// `source_kind`/`source_id` columns and their index and drops the superseded
// `provider_id` column. It is bounded, idempotent DDL only — it does NOT scan
// or rewrite `spine_events` rows.
//
// The per-row value backfill that previously lived here ran a full
// `SELECT … FROM spine_events` plus per-row `UPDATE` inside one long
// transaction on every boot. On a large spine (~361k rows on the public
// reference deployment) that stalled startup for ~90–120s and held a
// transaction whose locks blocked owner reads. It could never converge
// because ~8.9k events are legitimately sourceless (token/consent/disclosure
// events with no data source), so `deriveSpineSource` correctly returns null
// and they stay NULL forever. The backfill now lives in an explicit operator
// maintenance script (`scripts/backfill-spine-source/`).
//
// NULL legacy `source_*` columns are tolerable: unfiltered correlation
// summaries derive source from canonical event payloads or runtime actor
// fallback when the columns are NULL. Source-*filtered* spine correlations
// under-count not-yet-backfilled legacy rows, which the maintenance script
// repairs on demand. See
// openspec/changes/harden-startup-data-backfills.
async function migratePostgresSpineSourceColumns(client: PoolClient): Promise<void> {
  await ensurePostgresColumns(client, "spine_events", [
    { name: "source_kind", definition: "TEXT" },
    { name: "source_id", definition: "TEXT" },
  ]);

  if (await hasPostgresColumn(client, "spine_events", "provider_id")) {
    await client.query("ALTER TABLE spine_events DROP COLUMN provider_id");
  }

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_pg_spine_events_source
      ON spine_events(source_kind, source_id, occurred_at, recorded_at)
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_pg_spine_events_trace_recent
      ON spine_events(occurred_at DESC, event_seq DESC, trace_id)
      WHERE trace_id IS NOT NULL
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_pg_spine_events_run_recent
      ON spine_events(occurred_at DESC, event_seq DESC, run_id)
      WHERE run_id IS NOT NULL
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_pg_spine_events_grant_recent
      ON spine_events(occurred_at DESC, event_seq DESC, grant_id)
      WHERE grant_id IS NOT NULL
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_pg_spine_events_source_run_summary
      ON spine_events(source_kind, source_id, run_id, occurred_at DESC)
      WHERE run_id IS NOT NULL
  `);
}

/**
 * Migrate `blob_bindings` to include `json_path` in the primary key.
 *
 * Pre-migration: PRIMARY KEY (blob_id, connector_id, stream, record_key).
 * Post-migration: PRIMARY KEY (blob_id, connector_id, stream, record_key, json_path)
 * with json_path TEXT NOT NULL DEFAULT '@record' and a CHECK constraint
 * enforcing json_path = '@record' OR json_path LIKE '/%'.
 *
 * Legacy rows backfill via the column DEFAULT ('@record') — matches their
 * existing record-level semantics. Also installs the explicit
 * `uniq_blobs_sha256` UNIQUE index on `blobs(sha256)`.
 *
 * Idempotent: skips when json_path is already present.
 *
 * See docs/reference/binary-content-invariant-design-brief.md §4.6.
 */
async function migratePostgresBlobBindingsJsonPath(client: PoolClient, log: StorageLog): Promise<void> {
  const hasJsonPath = await hasPostgresColumn(client, "blob_bindings", "json_path");
  if (hasJsonPath) {
    // Even if the column exists, repair a dropped/widened shape CHECK and
    // make sure the sha256 unique index is in place. Both are catalog-first
    // / IF NOT EXISTS, so a current catalog issues no DDL.
    await ensurePostgresCheckConstraint(
      client,
      "blob_bindings",
      "blob_bindings_json_path_shape",
      "CHECK (json_path = '@record' OR json_path LIKE '/%')",
      "CHECK (((json_path = '@record'::text) OR (json_path ~~ '/%'::text)))",
      log
    );
    await client.query("CREATE UNIQUE INDEX IF NOT EXISTS uniq_blobs_sha256 ON blobs(sha256)");
    return;
  }

  await client.query("BEGIN");
  try {
    // 1) Add the column with a backfill default. NOT NULL is satisfied by
    //    the DEFAULT for every existing row.
    await ensurePostgresColumns(client, "blob_bindings", [
      { definition: "TEXT NOT NULL DEFAULT '@record'", name: "json_path" },
    ]);

    // 2) Replace the primary key. Postgres lets us drop + add the PK
    //    constraint without rebuilding the table.
    await client.query(`
      ALTER TABLE blob_bindings
        DROP CONSTRAINT IF EXISTS blob_bindings_pkey
    `);
    await client.query(`
      ALTER TABLE blob_bindings
        ADD CONSTRAINT blob_bindings_pkey
        PRIMARY KEY (blob_id, connector_id, stream, record_key, json_path)
    `);

    // 3) Install the CHECK constraint, exact-text guarded.
    await ensurePostgresCheckConstraint(
      client,
      "blob_bindings",
      "blob_bindings_json_path_shape",
      "CHECK (json_path = '@record' OR json_path LIKE '/%')",
      "CHECK (((json_path = '@record'::text) OR (json_path ~~ '/%'::text)))",
      log
    );

    // 4) Sha256 uniqueness — make the existing implicit guarantee explicit.
    await client.query("CREATE UNIQUE INDEX IF NOT EXISTS uniq_blobs_sha256 ON blobs(sha256)");

    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Optional cleanup is fail-open during additive migration.
    }
    throw err;
  }
}

async function migratePostgresManifestWriteViolations(scope: SystemScope, client: PoolClient): Promise<void> {
  requireSystemScope(scope);
  const column = await client.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'manifest_write_violations'
        AND column_name = 'manifest_fingerprint'`
  );
  if (column.rowCount === 0) {
    return;
  }
  await client.query("BEGIN");
  try {
    // A legacy NOT NULL `manifest_fingerprint` column cannot coexist with the
    // generation-keyed writer: keeping it would make every current write fail
    // even after adding the new primary-key column. Rebuild the small
    // provenance table so its schema, not merely its primary key, expresses
    // the durable-generation contract.
    await client.query("ALTER TABLE manifest_write_violations RENAME TO manifest_write_violations_legacy_generation");
    await client.query(`CREATE TABLE manifest_write_violations (
      connector_instance_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      manifest_generation BIGINT NOT NULL,
      provenance TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      PRIMARY KEY(connector_instance_id, stream, manifest_generation)
    )`);
    await client.query(`INSERT INTO manifest_write_violations(
      connector_instance_id, stream, manifest_generation, provenance, observed_at
    )
    SELECT connector_instance_id, stream,
           -ROW_NUMBER() OVER (PARTITION BY connector_instance_id, stream ORDER BY observed_at, manifest_fingerprint),
           provenance, observed_at
      FROM manifest_write_violations_legacy_generation`);
    await client.query("DROP TABLE manifest_write_violations_legacy_generation");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function migratePostgresDeviceExporterColumns(
  scope: SystemScope,
  client: PoolClient,
  log: StorageLog
): Promise<void> {
  requireSystemScope(scope);
  await ensurePostgresColumns(client, "device_exporters", [
    { name: "agent_version", definition: "TEXT" },
    { name: "collector_protocol_version", definition: "TEXT" },
    { name: "last_heartbeat_at", definition: "TEXT" },
    { name: "last_error_json", definition: "JSONB" },
  ]);
  await ensurePostgresColumns(client, "device_enrollment_codes", [
    { name: "connector_id", definition: "TEXT NOT NULL DEFAULT 'unknown'" },
    { name: "local_binding_id", definition: "TEXT NOT NULL DEFAULT 'default'" },
    { name: "display_name", definition: "TEXT" },
    { name: "collection_scope_json", definition: "JSONB" },
  ]);
  await ensurePostgresColumns(client, "device_source_instances", [
    { name: "connector_instance_id", definition: "TEXT" },
    { name: "source_kind", definition: "TEXT" },
    { name: "last_error_json", definition: "JSONB" },
    { name: "last_heartbeat_at", definition: "TEXT" },
    { name: "last_heartbeat_status", definition: "TEXT" },
    { name: "records_pending", definition: "INTEGER" },
    { name: "outbox_diagnostics_json", definition: "JSONB" },
    { name: "manifest_generation", definition: "BIGINT" },
  ]);
  await ensurePostgresColumns(client, "device_ingest_batch_outcomes", [
    { name: "connector_instance_id", definition: "TEXT NOT NULL DEFAULT ''" },
    { name: "connector_id", definition: "TEXT NOT NULL DEFAULT ''" },
    { name: "batch_seq", definition: "INTEGER NOT NULL DEFAULT 0" },
    { name: "record_count", definition: "INTEGER NOT NULL DEFAULT 0" },
    { name: "durable_prefix_count", definition: "INTEGER NOT NULL DEFAULT 0" },
    { name: "manifest_fingerprint", definition: "TEXT NOT NULL DEFAULT ''" },
    { name: "semantic_capability_identity", definition: "TEXT NOT NULL DEFAULT ''" },
    { name: "record_positions_json", definition: "TEXT" },
    { name: "accepted_at", definition: "TEXT" },
  ]);
  await ensurePostgresColumnNullability(client, "device_ingest_batch_outcomes", "http_status", false);
  await ensurePostgresColumnNullability(client, "device_ingest_batch_outcomes", "response_json", false);
  await client.query(`
    UPDATE device_ingest_batch_outcomes
       SET status = 'accepted',
           accepted_at = COALESCE(accepted_at, created_at),
           record_count = CASE
             WHEN record_count > 0 THEN record_count
             WHEN response_json ? 'accepted_record_count'
               THEN GREATEST(0, COALESCE((response_json->>'accepted_record_count')::integer, 0))
             ELSE 0
           END,
           durable_prefix_count = CASE
             WHEN record_count > 0 THEN record_count
             WHEN response_json ? 'accepted_record_count'
               THEN GREATEST(0, COALESCE((response_json->>'accepted_record_count')::integer, 0))
             ELSE 0
           END
     WHERE status = 'accepted'
       AND accepted_at IS NULL
  `);
  // Drop only differently-named legacy status/durable checks (the unnamed
  // fresh-table checks this migration replaces); the named checks below are
  // exact-text ensured, so a current catalog issues no ALTER TABLE.
  const legacyChecks = await client.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = 'device_ingest_batch_outcomes'::regclass
        AND contype = 'c'
        AND conname NOT IN (
          'device_ingest_batch_outcomes_state_check',
          'device_ingest_batch_outcomes_prefix_check',
          'device_ingest_batch_outcomes_accepted_complete_check'
        )
        AND (
          pg_get_constraintdef(oid) LIKE '%status%'
          OR pg_get_constraintdef(oid) LIKE '%durable_prefix_count%'
        )`
  );
  for (const row of legacyChecks.rows) {
    // biome-ignore lint/performance/noAwaitInLoops: sequential DDL on one client.
    await client.query(
      `ALTER TABLE device_ingest_batch_outcomes DROP CONSTRAINT ${quotePostgresIdentifier(row.conname)}`
    );
  }
  await ensurePostgresCheckConstraint(
    client,
    "device_ingest_batch_outcomes",
    "device_ingest_batch_outcomes_state_check",
    "CHECK (status IN ('processing', 'accepted'))",
    "CHECK ((status = ANY (ARRAY['processing'::text, 'accepted'::text])))",
    log
  );
  await ensurePostgresCheckConstraint(
    client,
    "device_ingest_batch_outcomes",
    "device_ingest_batch_outcomes_prefix_check",
    "CHECK (durable_prefix_count >= 0 AND durable_prefix_count <= record_count)",
    "CHECK (((durable_prefix_count >= 0) AND (durable_prefix_count <= record_count)))",
    log
  );
  await ensurePostgresCheckConstraint(
    client,
    "device_ingest_batch_outcomes",
    "device_ingest_batch_outcomes_accepted_complete_check",
    "CHECK (status <> 'accepted' OR durable_prefix_count = record_count)",
    "CHECK (((status <> 'accepted'::text) OR (durable_prefix_count = record_count)))",
    log
  );
}
